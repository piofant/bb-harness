import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createFakePluginHost,makeThreadResponse,makeTurnFailedEvent,experimental_scanPublicSdkOnly} from '@get-bb/plugin-sdk/testing';
import {createCoordinator,handoffInput} from '../src/coordinator.js';
import {autoEnrollAllowed,fallbackReason,quotaFailure} from '../src/policy.js';

const text=(value:string)=>({type:'text' as const,text:value,mentions:[]});
function fixture(options:{retry?:boolean;mode?:'full'|'auto';ambiguous?:boolean;auto?:boolean}={}){
 const execution={model:'claude-sonnet-4-6',reasoningLevel:'high',permissionMode:options.mode??'full',serviceTier:'default',source:'client/turn/requested' as const};
 const req={id:'e1',threadId:'root',seq:1,createdAt:1,scope:{kind:'thread' as const},type:'client/turn/requested' as const,data:{requestId:'request',input:[text('remember nonce-abc')],execution}};
 let children:ReturnType<typeof makeThreadResponse>[]=[],spawnCount=0;
 const h=createFakePluginHost({pluginId:'claude-codex-fallback',sdk:{threads:{
  get:async({threadId})=>makeThreadResponse({id:threadId,projectId:'p',environmentId:'env',providerId:threadId==='root'?'claude-code':'codex',status:threadId==='root'?'error':'idle'}),
  defaultExecutionOptions:async()=>execution,
  events:{list:async()=>[req] as any},
  interactions:{list:async()=>[]},queuedMessages:{list:async()=>[]},
  list:async()=>children,
  getPluginMetadata:async()=>({operation:operation}),
  spawn:async(args)=>{spawnCount++;operation=String(args.pluginMetadata?.operation);children=[makeThreadResponse({id:'child',projectId:'p',environmentId:'env',providerId:'codex',status:'idle',originPluginId:'claude-codex-fallback'})];if(options.ambiguous)throw new Error('lost response');return children[0]!;},
 },providers:{list:async()=>[{id:'codex',available:true,capabilities:{permissionModes:['full']}}] as any},plugins:{experimental_discoverRpc:async()=>options.retry?[{pluginId:'provider-retry'}] as any:[],callRpc:async()=>({requestId:'request',decision:{kind:'retry',reason:'limit',sendAt:Date.now()+100000}}) as any}}});
 let operation='';
 return{...h,c:createCoordinator(h.bb, async () => options.auto === true),get spawnCount(){return spawnCount;},req};
}
test('verification is eligible; policy/context/unknown failures are not',()=>{
 for(const category of ['policy-violation','context-window-exceeded','bad-request'])assert.equal(fallbackReason({errorInfo:{category} as any}),null);
 assert.equal(fallbackReason({errorInfo:null}),null);
 assert.match(fallbackReason({errorInfo:{category:'unauthorized',providerCode:'verification_required'} as any})!,/проверки/);
});
test('real SQLite state and one attributed child despite duplicate/concurrent notifications',async()=>{
 const h=fixture();try{
 await h.c.enable('root');
 await h.c.failure(makeTurnFailedEvent({threadId:'root',requestId:'request',errorInfo:{category:'unauthorized',httpStatusCode:403,providerCode:'verification_required'}}));
 await Promise.all([h.c.step('root'),h.c.step('root')]);
 assert.equal(h.spawnCount,1);assert.equal(h.c.store.get('root')!.activeThreadId,'child');
 await h.c.failure(makeTurnFailedEvent({threadId:'root',requestId:'request'}));await h.c.step('root');assert.equal(h.spawnCount,1);
 const call=h.harness.inspection.sdk.callsTo('threads.spawn')[0];assert.ok(call);assert.equal(h.c.store.list().length,1);
 assert.equal((call[0] as any).model,'gpt-6.2-sol');
 assert.equal((call[0] as any).reasoningLevel,'high');
 assert.equal((call[0] as any).visibility,'visible');
 assert.equal((call[0] as any).parentThreadId,'root');
 assert.equal((call[0] as any).title,h.c.store.get('root')!.title);
 }finally{await h.harness.lifecycle.dispose();}
});
test('provider-retry ownership prevents handoff',async()=>{
 const h=fixture({retry:true});try{await h.c.enable('root');await h.c.failure(makeTurnFailedEvent({threadId:'root',requestId:'request',errorInfo:{category:'rate-limit'}}));await h.c.step('root');assert.equal(h.spawnCount,0);assert.equal(h.c.store.get('root')!.phase,'waiting-retry');}finally{await h.harness.lifecycle.dispose();}
});
test('permission incompatibility fails closed',async()=>{
 const h=fixture({mode:'auto'});try{await h.c.enable('root');await h.c.failure(makeTurnFailedEvent({threadId:'root',requestId:'request',errorInfo:{category:'unauthorized'}}));await h.c.step('root');assert.equal(h.spawnCount,0);assert.equal(h.c.store.get('root')!.phase,'blocked');}finally{await h.harness.lifecycle.dispose();}
});
test('ambiguous spawn reconciles existing operation without creating a second child',async()=>{
 const h=fixture({ambiguous:true});try{await h.c.enable('root');await h.c.failure(makeTurnFailedEvent({threadId:'root',requestId:'request',errorInfo:{category:'unauthorized'}}));await h.c.step('root');assert.equal(h.c.store.get('root')!.phase,'blocked');await h.c.step('root');assert.equal(h.spawnCount,1);assert.equal(h.c.store.get('root')!.activeThreadId,'child');}finally{await h.harness.lifecycle.dispose();}
});
test('handoff contains interrupted input and refuses missing input',()=>{
 const h=fixture();try{assert.match(JSON.stringify(handoffInput([h.req] as any,'root','request','verification')),/nonce-abc/);assert.throws(()=>handoffInput([],'root','missing','failure'));}finally{void h.harness.lifecycle.dispose();}
});
test('public SDK imports only',async()=>{const result=await experimental_scanPublicSdkOnly(new URL('..',import.meta.url).pathname,{allow:[/^react$/, /^react-dom$/, /^@radix-ui\/react-(slot|checkbox|dialog)$/, /^class-variance-authority$/, /^clsx$/, /^tailwind-merge$/, /^@\/(components|lib)\//, /^vitest$/, /^@testing-library\/react$/]});assert.deepEqual(result.violations,[]);assert.deepEqual(result.privateDependencies,[]);});

test('queue copy retains exact attachments/schedule and originals, never sends twice',async()=>{
 const h=fixture();try{
 await h.c.enable('root');await h.c.failure(makeTurnFailedEvent({threadId:'root',requestId:'request',errorInfo:{category:'unauthorized'}}));await h.c.step('root');
 const original={id:'q1',updatedAt:7,content:[text('next'),{type:'localImage',path:'/same/image.png'}],payload:{kind:'inline'},groupWithNext:false,permissionMode:'full',sendAt:9000000000000,senderThreadId:null};
 const dest:any[]=[];
 h.harness.sdk.stub('threads.queuedMessages.list',async({threadId}:any)=>threadId==='root'?[original]:dest);
 h.harness.sdk.stub('threads.queuedMessages.create',async(args:any)=>{const row={id:'copy',content:args.input,updatedAt:10,sendAt:null};dest.push(row);return row;});
 h.harness.sdk.stub('threads.queuedMessages.update',async(args:any)=>{if(args.threadId==='root')return original;dest[0].sendAt=args.sendAt;return dest[0];});
 await h.c.step('root');await h.c.step('root');
 assert.equal(h.harness.inspection.sdk.callsTo('threads.queuedMessages.create').length,1);
 assert.deepEqual(dest[0].content,original.content);assert.equal(dest[0].sendAt,original.sendAt);
 assert.equal(h.harness.inspection.sdk.callsTo('threads.queuedMessages.delete').length,0);
 assert.equal(h.c.store.get('root')!.pendingQueueCount,0);
 }finally{await h.harness.lifecycle.dispose();}
});
test('ambiguous queue create retains original and does not create another copy',async()=>{
 const h=fixture();try{
 await h.c.enable('root');await h.c.failure(makeTurnFailedEvent({threadId:'root',requestId:'request',errorInfo:{category:'unauthorized'}}));await h.c.step('root');
 const row={id:'q1',updatedAt:7,content:[text('must survive')],payload:{kind:'inline'},groupWithNext:false,permissionMode:'full',sendAt:null};
 h.harness.sdk.stub('threads.queuedMessages.list',async({threadId}:any)=>threadId==='root'?[row]:[]);
 h.harness.sdk.stub('threads.queuedMessages.update',async()=>row);
 h.harness.sdk.stub('threads.queuedMessages.create',async()=>{throw new Error('ambiguous timeout');});
 await h.c.step('root');await h.c.step('root');
 assert.equal(h.c.store.get('root')!.phase,'blocked');assert.equal(h.harness.inspection.sdk.callsTo('threads.queuedMessages.create').length,1);assert.equal(h.harness.inspection.sdk.callsTo('threads.queuedMessages.delete').length,0);
 }finally{await h.harness.lifecycle.dispose();}
});
test('SQLite conversation survives plugin reload',async()=>{
 const h=fixture();try{
 await h.c.enable('root');await h.c.failure(makeTurnFailedEvent({threadId:'root',requestId:'request',errorInfo:{category:'unauthorized'}}));await h.c.step('root');
 let restored:ReturnType<typeof createCoordinator>|undefined;
 await h.harness.lifecycle.reload(bb=>{restored=createCoordinator(bb);});
 assert.equal(restored!.store.get('root')!.activeThreadId,'child');assert.equal(restored!.store.get('child')!.segments.length,2);
 await restored!.step('root');assert.equal(h.spawnCount,1);
 }finally{await h.harness.lifecycle.dispose();}
});
test('second unavailable provider advances to Antigravity and exhaustion stops',async()=>{
 const h=fixture();try{
 await h.c.enable('root');await h.c.failure(makeTurnFailedEvent({threadId:'root',requestId:'request',errorInfo:{category:'unauthorized'}}));await h.c.step('root');
 h.harness.sdk.stub('threads.get',async({threadId}:any)=>makeThreadResponse({id:threadId,projectId:'p',environmentId:'env',providerId:'codex',status:'error'}));
 h.harness.sdk.stub('providers.list',async()=>[{id:'acp-antigravity',available:true,capabilities:{permissionModes:['full']}}]);
 h.harness.sdk.stub('threads.spawn',async(args:any)=>makeThreadResponse({id:'gemini',projectId:'p',environmentId:'env',providerId:args.providerId,status:'idle'}));
 await h.c.failure(makeTurnFailedEvent({threadId:'child',requestId:'request',errorInfo:{category:'overloaded'}}));await h.c.step('root');
 assert.equal(h.c.store.get('root')!.activeThreadId,'gemini');assert.equal(h.c.store.get('root')!.segments[2]!.providerId,'acp-antigravity');
 await h.c.failure(makeTurnFailedEvent({threadId:'gemini',requestId:'request',errorInfo:{category:'overloaded'}}));await h.c.step('root');assert.equal(h.c.store.get('root')!.phase,'exhausted');
 }finally{await h.harness.lifecycle.dispose();}
});
test('disable during in-flight spawn is retained and prevents subsequent recovery',async()=>{
 const h=fixture();try{
 await h.c.enable('root');await h.c.failure(makeTurnFailedEvent({threadId:'root',requestId:'request',errorInfo:{category:'unauthorized'}}));
 let release!:(child:ReturnType<typeof makeThreadResponse>)=>void,entered!:()=>void;
 const started=new Promise<void>(resolve=>{entered=resolve;});
 h.harness.sdk.stub('threads.spawn',async()=>{entered();return new Promise<ReturnType<typeof makeThreadResponse>>(resolve=>{release=resolve;});});
 const task=h.c.step('root');await started;h.c.disable('root');release(makeThreadResponse({id:'late-child',providerId:'codex',status:'idle'}));await task;
 assert.equal(h.c.store.get('root')!.enabled,false);assert.equal(h.c.store.get('root')!.activeThreadId,'late-child');
 }finally{await h.harness.lifecycle.dispose();}
});

 test('explicit targets update connected chats while ordinary enable preserves configuration',async()=>{
 const h=fixture();try{
 await h.c.enable('root');
 const targets=[{providerId:'codex' as const,model:'gpt-6.2-sol',reasoningLevel:'high' as const}];
 await h.c.enable('root',targets);await h.c.enable('root');
 assert.deepEqual(h.c.store.get('root')!.targets,targets);
 assert.equal(h.c.store.get('root')!.segments.length,1);
 }finally{await h.harness.lifecycle.dispose();}
 });

test('global mode enrolls a fresh Claude failure and respects a per-thread opt-out', async () => {
 const h = fixture({auto:true});
 try {
  const failure = makeTurnFailedEvent({threadId:'root',requestId:'request',errorInfo:{category:'unauthorized'}});
  await h.c.failure(failure);
  assert.equal(h.c.store.get('root')?.phase,'waiting-retry');
  h.c.disable('root');
  await h.c.failure(failure);
  await h.c.step('root');
  assert.equal(h.c.store.get('root')?.enabled,false);
  assert.equal(h.spawnCount,0);
  await h.c.enable('root');
  await h.c.step('root');
  assert.equal(h.c.store.get('root')?.activeThreadId,'child');
 } finally { await h.harness.lifecycle.dispose(); }
});

test('sidebar promotion resumes after a partial swap and preserves the outer position', async () => {
 const h = fixture();
 try {
  await h.c.enable('root');
  await h.c.failure(makeTurnFailedEvent({threadId:'root',requestId:'request',errorInfo:{category:'unauthorized'}}));
  await h.c.step('root');
  const chat = h.c.store.get('root')!;
  let root = makeThreadResponse({id:'root',title:'Inherited title',parentThreadId:'outer',sectionId:'section'});
  let child = makeThreadResponse({id:'child',title:'Temporary title',parentThreadId:'root',originPluginId:'claude-codex-fallback'});
  h.harness.sdk.stub('threads.get',async ({threadId}) => threadId==='root' ? root : child);
  h.harness.sdk.stub('threads.getPluginMetadata',async () => ({rootThreadId:'root'}));
  let interrupt = true;
  h.harness.sdk.stub('threads.update',async ({threadId,...patch}) => {
   if (threadId==='child') return child = {...child,...patch};
   if (interrupt) { interrupt = false; throw new Error('interrupted'); }
   return root = {...root,...patch};
  });
  await assert.rejects(h.c.promoteContinuations(chat), /interrupted/);
  assert.equal(child.parentThreadId,'outer');
  await h.c.promoteContinuations(chat);
  await h.c.promoteContinuations(chat);
  assert.equal(child.title,'Inherited title');
  assert.equal(child.sectionId,'section');
  assert.equal(root.parentThreadId,'child');
  assert.equal(root.sectionId,null);
  let reloaded: ReturnType<typeof createCoordinator> | undefined;
  await h.harness.lifecycle.reload(bb => { reloaded = createCoordinator(bb); });
  await reloaded!.promoteContinuations(reloaded!.store.get('root')!);
  assert.equal(child.title,'Inherited title');
  assert.equal(root.parentThreadId,'child');
 } finally { await h.harness.lifecycle.dispose(); }
});


test('409 repair removes only the verified stale sidebar copy and keeps the original', async () => {
 const h = fixture();
 try {
  await h.c.enable('root');
  await h.c.failure(makeTurnFailedEvent({threadId:'root',requestId:'request',errorInfo:{category:'unauthorized'}}));
  await h.c.step('root');
  const chat = h.c.store.get('root')!;
  const content = [text('[bb system]\n\n@thread:thr_test is no longer a child of this thread.')];
  const source = {id:'system-original',initiator:'system',sendAt:253402300799000,content,payload:{kind:'inline'}};
  const exact = {id:'system-copy',sendAt:null,state:'waiting',content,waitingOn:{kind:'plugin',pluginId:'claude-codex-fallback'}};
  let destination: unknown[] = [{...exact,content:[text('modified')]}];
  h.harness.sdk.stub('threads.queuedMessages.list',async({threadId}) => (threadId==='root'?[source]:destination) as any);
  h.harness.sdk.stub('threads.queuedMessages.delete',async () => {destination=[];return {} as any;});
  h.c.store.db.prepare('INSERT INTO relays VALUES (?,?,?,?,?)')
   .run(source.id, 'root', exact.id, JSON.stringify({content}), 'created');
  h.c.store.save({...chat,phase:'blocked',notice:'HTTP 409: Queued message is already being sent'});
  await h.c.step('root');
  assert.equal(h.c.store.get('root')?.phase,'blocked');
  assert.equal(h.harness.inspection.sdk.callsTo('threads.queuedMessages.delete').length,0);
  destination=[exact];
  await h.c.step('root');
  await h.c.step('root');
  assert.equal(h.c.store.get('root')?.phase,'ready');
  assert.deepEqual(h.harness.inspection.sdk.callsTo('threads.queuedMessages.delete'),[[{threadId:'child',queuedMessageId:exact.id}]]);
  assert.equal(h.harness.inspection.sdk.callsTo('threads.queuedMessages.create').length,0);
 } finally { await h.harness.lifecycle.dispose(); }
});

// ---- Return home after limits reset (2026-12-12) ----
import {cooldownUntil,isTransientError} from '../src/policy.js';
const limits=(resetsAtMs:number)=>({providerId:'claude-code',status:'blocked' as const,kind:'subscription-window' as const,windows:[{providerKey:'seven_day',label:'Weekly limit',status:'blocked' as const,resetsAtMs}],reachedReason:'seven_day',overageStatus:null,overageReason:null});
const userRow=(id:string,body:string)=>({id,initiator:'user',payload:{kind:'inline'},groupWithNext:false,sendAt:null as number|null,content:[text(body)],permissionMode:'full',updatedAt:5,senderThreadId:null,state:'waiting',waitingOn:{kind:'plugin',pluginId:'claude-codex-fallback',reason:'held'}});
async function onCodex(h:ReturnType<typeof fixture>,resetsAtMs:number){
 await h.c.enable('root');
 await h.c.failure(makeTurnFailedEvent({threadId:'root',requestId:'request',errorInfo:{category:'rate-limit',httpStatusCode:429,providerCode:'rate_limit_event'},rateLimits:limits(resetsAtMs) as any}));
 await h.c.step('root');
 assert.equal(h.c.store.get('root')!.activeThreadId,'child');
 h.harness.sdk.stub('providers.list',async()=>[{id:'codex',available:true,capabilities:{permissionModes:['full']}},{id:'claude-code',available:true,capabilities:{permissionModes:['full']}},{id:'acp-antigravity',available:true,capabilities:{permissionModes:['full']}}] as any);
}
const dispatch=(h:ReturnType<typeof fixture>,threadId:string,rows:unknown[],initiator='user')=>(h.harness.inspection.registrations.hooks['message.dispatch'] as any)({thread:{id:threadId},attempt:'start-turn',initiator,queuedMessages:rows});

test('cooldown follows the blocked window reset, otherwise an hour for limits',()=>{
 assert.equal(cooldownUntil('rate-limit',limits(5_000_000) as any,0),5_060_000);
 assert.equal(cooldownUntil('rate-limit',null,0),3_600_000);
 assert.equal(cooldownUntil('overloaded',null,0),900_000);
 assert.ok(isTransientError('fetch failed'));assert.ok(!isTransientError('Резерв не поддерживает исходные права.'));
});
test('before the limit resets the next message stays on the fallback',async()=>{
 const h=fixture();try{
  await onCodex(h,Date.now()+3_600_000);
  assert.deepEqual(await dispatch(h,'child',[userRow('q9','still codex')]),{action:'proceed'});
  assert.equal(h.c.store.get('root')!.returnRequest,null);
 }finally{await h.harness.lifecycle.dispose();}
});
test('after the limit resets the next message returns the chat to Claude once, with history and without a second copy',async()=>{
 const h=fixture();try{
  await onCodex(h,Date.now()-120_000);
  const row=userRow('q9','hello again');
  assert.equal((await dispatch(h,'child',[],'system')).action,'proceed');
  const decision=await dispatch(h,'child',[]);
  assert.equal(decision.action,'wait');
  assert.equal(h.c.store.get('root')!.returnRequest?.queuedMessageId,null);
  h.harness.sdk.stub('threads.queuedMessages.list',async({threadId}:any)=>threadId==='child'?[row]:[]);
  h.harness.sdk.stub('threads.queuedMessages.update',async(args:any)=>{row.sendAt=args.sendAt;return row as any;});
  const spawned:any[]=[];
  h.harness.sdk.stub('threads.spawn',async(args:any)=>{spawned.push(args);return makeThreadResponse({id:'home2',projectId:'p',environmentId:'env',providerId:args.providerId,status:'starting'});});
  await h.c.step('root');await h.c.step('root');
  assert.equal(spawned.length,1);
  assert.equal(spawned[0].providerId,'claude-code');
  assert.equal(spawned[0].parentThreadId,'child');
  assert.match(JSON.stringify(spawned[0].input),/hello again/);
  assert.match(JSON.stringify(spawned[0].input),/remember nonce-abc|conversation_history/);
  const chat=h.c.store.get('root')!;
  assert.equal(chat.activeThreadId,'home2');assert.equal(chat.phase,'ready');assert.equal(chat.returnRequest,null);
  assert.deepEqual(chat.segments.map(s=>s.providerId),['claude-code','codex','claude-code']);
  assert.equal(row.sendAt,253402300799000);
  assert.equal(h.harness.inspection.sdk.callsTo('threads.queuedMessages.create').length,0);
  // A message that still lands in the old Codex thread is held there and relayed, not run on Codex.
  assert.equal((await dispatch(h,'child',[userRow('q10','late')])).action,'wait');
 }finally{await h.harness.lifecycle.dispose();}
});
test('when the fallback fails after Claude is back, Claude is preferred over the next fallback',async()=>{
 const h=fixture();try{
  await onCodex(h,Date.now()-120_000);
  h.harness.sdk.stub('threads.get',async({threadId}:any)=>makeThreadResponse({id:threadId,projectId:'p',environmentId:'env',providerId:threadId==='root'?'claude-code':'codex',status:'error'}));
  const spawned:any[]=[];
  h.harness.sdk.stub('threads.spawn',async(args:any)=>{spawned.push(args);return makeThreadResponse({id:'home2',projectId:'p',environmentId:'env',providerId:args.providerId,status:'idle'});});
  await h.c.failure(makeTurnFailedEvent({threadId:'child',requestId:'request',errorInfo:{category:'overloaded'}}));await h.c.step('root');
  assert.equal(spawned[0]?.providerId,'claude-code');
 }finally{await h.harness.lifecycle.dispose();}
});
test('a network hiccup during handoff does not block the chat; a lost spawn is retried after the grace period',async()=>{
 const h=fixture();try{
  await h.c.enable('root');
  await h.c.failure(makeTurnFailedEvent({threadId:'root',requestId:'request',errorInfo:{category:'rate-limit'}}));
  let calls=0;
  h.harness.sdk.stub('threads.spawn',async()=>{calls++;if(calls===1)throw new Error('fetch failed');return makeThreadResponse({id:'child2',projectId:'p',environmentId:'env',providerId:'codex',status:'idle'});});
  h.harness.sdk.stub('threads.list',async()=>[]);
  await h.c.step('root');
  assert.notEqual(h.c.store.get('root')!.phase,'blocked');
  await h.c.step('root');assert.equal(calls,1);
  h.c.store.save({...h.c.store.get('root')!,operationAt:Date.now()-120_000});
  await h.c.step('root');await h.c.step('root');
  assert.equal(calls,2);assert.equal(h.c.store.get('root')!.activeThreadId,'child2');
 }finally{await h.harness.lifecycle.dispose();}
});

async function heldReturn(h:ReturnType<typeof fixture>){
 await onCodex(h,Date.now()-120_000);
 const row=userRow('q9','hello again');
 h.harness.sdk.stub('threads.queuedMessages.list',async({threadId}:any)=>threadId==='child'?[row]:[]);
 assert.equal((await dispatch(h,'child',[])).action,'wait');
 return row;
}
test('a failed park does not freeze the chat: after the grace period the message runs on the fallback',async()=>{
 const h=fixture();try{
  await heldReturn(h);
  h.harness.sdk.stub('threads.queuedMessages.update',async()=>{throw new Error('HTTP 409: Queued message changed');});
  h.harness.sdk.stub('threads.list',async()=>[]);
  await h.c.step('root');
  assert.notEqual(h.c.store.get('root')!.phase,'blocked');
  h.c.store.save({...h.c.store.get('root')!,operationAt:Date.now()-120_000});
  await h.c.step('root');
  const chat=h.c.store.get('root')!;
  assert.equal(chat.operation,null);assert.equal(chat.returnRequest,null);assert.equal(chat.activeThreadId,'child');
  assert.ok(chat.cooldowns['claude-code']!>Date.now());
  assert.equal(h.c.store.db.prepare('SELECT count(*) n FROM relays').get().n,0);
  assert.deepEqual(await dispatch(h,'child',[userRow('q11','next')]),{action:'proceed'});
 }finally{await h.harness.lifecycle.dispose();}
});
test('a definite spawn error during return is undone, not blocked, and the parked message is released',async()=>{
 const h=fixture();try{
  const row=await heldReturn(h);
  h.harness.sdk.stub('threads.queuedMessages.update',async(args:any)=>{row.sendAt=args.sendAt;return row as any;});
  h.harness.sdk.stub('threads.spawn',async()=>{throw new Error('HTTP 400: bad model');});
  h.harness.sdk.stub('threads.list',async()=>[]);
  await h.c.step('root');
  assert.equal(h.c.store.get('root')!.phase,'switching');assert.equal(row.sendAt,253402300799000);
  h.c.store.save({...h.c.store.get('root')!,operationAt:Date.now()-120_000});
  await h.c.step('root');
  assert.equal(row.sendAt,null);assert.equal(h.c.store.get('root')!.phase,'ready');
 }finally{await h.harness.lifecycle.dispose();}
});

// --- Antigravity quota: the antigravity-acp wrapper fails the turn with Google's text ---------
const QUOTA_TEXT='⚠️ Квота Gemini на этот период кончилась, сброс через 2 дн. 11 ч. Продолжить сейчас можно в Codex.\n\nUsage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 2 days, 11 hours.';
const HOUR_MS=3600_000;
function geminiFixture(options:{auto?:(providerId:string)=>boolean;detail?:string}={}){
 const execution={model:'gemini-4-neon',reasoningLevel:'high',permissionMode:'full',serviceTier:'default',source:'client/turn/requested' as const};
 const req={id:'e1',threadId:'root',seq:1,createdAt:1,scope:{kind:'thread' as const},type:'client/turn/requested' as const,data:{requestId:'request',input:[text('посчитай метрики')],execution}};
 const err={id:'e2',threadId:'root',seq:2,createdAt:5_000_000,scope:{kind:'thread' as const},type:'provider/error' as const,data:{message:'Provider error',detail:options.detail??QUOTA_TEXT}};
 let children:ReturnType<typeof makeThreadResponse>[]=[],operation='',spawned:any[]=[];
 const h=createFakePluginHost({pluginId:'claude-codex-fallback',sdk:{threads:{
  get:async({threadId})=>makeThreadResponse({id:threadId,projectId:'p',environmentId:'env',providerId:threadId==='root'?'acp-antigravity':'codex',status:threadId==='root'?'error':'idle'}),
  defaultExecutionOptions:async()=>execution,
  events:{list:async(args:any)=>(args.types??[]).includes('provider/rateLimits/updated')?[]:[err,req] as any},
  interactions:{list:async()=>[]},queuedMessages:{list:async()=>[]},
  list:async()=>children,
  getPluginMetadata:async()=>({operation}),
  spawn:async(args)=>{spawned.push(args);operation=String(args.pluginMetadata?.operation);children=[makeThreadResponse({id:'child',projectId:'p',environmentId:'env',providerId:'codex',status:'idle',originPluginId:'claude-codex-fallback'})];return children[0]!;},
 },providers:{list:async()=>[{id:'codex',available:true,capabilities:{permissionModes:['full']}}] as any},plugins:{experimental_discoverRpc:async()=>[{pluginId:'provider-retry'}] as any,callRpc:async()=>({requestId:'request',decision:{kind:'decline',reason:'not-retryable'}}) as any}}});
 const auto=options.auto??(()=>false);
 return{...h,c:createCoordinator(h.bb,async thread=>auto(thread.providerId)),spawned,err};
}
test('quota text gives the reset time plus its smallest unit; other text is not a quota',()=>{
 assert.equal(quotaFailure(QUOTA_TEXT,1000)!.until,1000+(2*24+11)*HOUR_MS+HOUR_MS);
 assert.equal(quotaFailure('Usage Limit Reached\n\nYour limit will reset in 1 hour, 5 minutes. Try again later.',0)!.until,HOUR_MS+5*60_000+60_000);
 assert.equal(quotaFailure('Usage Limit Reached\n\nYour limit will reset in 30 seconds.',0)!.until,30_000+60_000);
 const on=Date.parse('2026-12-22T10:00:00Z');
 assert.equal(quotaFailure('Usage Limit Reached\n\nYour limit will reset on 2026-12-22T10:00:00Z.',on-HOUR_MS)!.until,on+60_000);
 assert.equal(quotaFailure('Usage Limit Reached',0)!.until,3*HOUR_MS);
 assert.equal(quotaFailure('Internal error: Session not found: abc',0),null);
});
test('settings connect top-level Gemini chats only, Claude chats as before',()=>{
 const on={autoEnrollClaude:true,autoEnrollAntigravity:true};
 assert.equal(autoEnrollAllowed(on,{providerId:'acp-antigravity',parentThreadId:null}),true);
 assert.equal(autoEnrollAllowed(on,{providerId:'acp-antigravity',parentThreadId:'thr_parent'}),false);
 assert.equal(autoEnrollAllowed({autoEnrollClaude:true},{providerId:'acp-antigravity',parentThreadId:null}),false);
 assert.equal(autoEnrollAllowed(on,{providerId:'claude-code',parentThreadId:'thr_parent'}),true);
 assert.equal(autoEnrollAllowed(on,{providerId:'codex',parentThreadId:null}),false);
});
test('an Antigravity chat out of quota is enrolled and continues on Codex; Gemini waits for its reset',async()=>{
 const h=geminiFixture({auto:p=>p==='acp-antigravity'});try{
 await h.c.failure(makeTurnFailedEvent({threadId:'root',requestId:'request',errorInfo:null}));
 const r=h.c.store.get('root')!;
 assert.equal(r.phase,'waiting-retry');assert.equal(r.notice,'Кончилась квота Gemini');
 assert.equal(r.cooldowns['acp-antigravity'],h.err.createdAt+(2*24+11)*HOUR_MS+HOUR_MS);
 assert.deepEqual(r.targets.map(t=>t.providerId),['codex']);
 await h.c.step('root');
 assert.equal(h.spawned.length,1);assert.equal(h.spawned[0].providerId,'codex');assert.equal(h.spawned[0].model,'gpt-6.2-sol');
 assert.match(JSON.stringify(h.spawned[0].input),/посчитай метрики/);
 assert.equal(h.c.store.get('root')!.activeThreadId,'child');
 }finally{await h.harness.lifecycle.dispose();}
});
test('without the Antigravity setting a quota failure is left alone and its events are not read',async()=>{
 const h=geminiFixture({auto:p=>p==='claude-code'});try{
 await h.c.failure(makeTurnFailedEvent({threadId:'root',requestId:'request',errorInfo:null}));
 assert.equal(h.c.store.get('root'),null);assert.equal(h.spawned.length,0);
 assert.equal(h.harness.inspection.sdk.callsTo('threads.events.list').length,0);
 }finally{await h.harness.lifecycle.dispose();}
});
test('an unclassified Antigravity error that is not a quota does not enroll the chat',async()=>{
 const h=geminiFixture({auto:()=>true,detail:'Internal error: Session not found: abc'});try{
 await h.c.failure(makeTurnFailedEvent({threadId:'root',requestId:'request',errorInfo:null}));
 assert.equal(h.c.store.get('root'),null);
 }finally{await h.harness.lifecycle.dispose();}
});
test('a chat enrolled by hand finds the quota when it recovers a failed thread',async()=>{
 const h=geminiFixture();try{
 await h.c.enable('root');
 const r=h.c.store.get('root')!;
 assert.equal(r.phase,'waiting-retry');assert.equal(r.failure?.reason,'Кончилась квота Gemini');
 assert.equal(r.cooldowns['acp-antigravity'],h.err.createdAt+(2*24+11)*HOUR_MS+HOUR_MS);
 }finally{await h.harness.lifecycle.dispose();}
});
