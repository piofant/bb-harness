import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { BbPluginApi, PluginTurnFailedEvent } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { Target } from '../contract.js';
import { createRelay, transferable } from './relay.js';
import { cooldownUntil, fallbackReason, isTransientError, quotaFailure } from './policy.js';
import { createStore, type RecordState } from './store.js';

type ThreadEventRow = Awaited<ReturnType<BbPluginApi['sdk']['threads']['events']['list']>>[number];
type PromptInput = Parameters<BbPluginApi['sdk']['threads']['send']>[0]['input'][number];
type QueueRow = Awaited<ReturnType<BbPluginApi['sdk']['threads']['queuedMessages']['list']>>[number];
type Destination = {providerId:string; model:string; reasoningLevel:string};
const parkedSendAt = 253402300799000;
const RECONCILE_GRACE_MS = 60_000;
const RETURN_REASON = 'Лимиты восстановились: сообщение уходит в новый тред основного провайдера.';
const diagnosticSchema = z.object({requestId:z.string(), decision:z.discriminatedUnion('kind',[
  z.object({kind:z.literal('decline'),reason:z.string()}),
  z.object({kind:z.literal('retry'),reason:z.string(),sendAt:z.number()}),
])}).nullable();
const defaults: Target[] = [
  {providerId:'codex',model:'gpt-6.2-sol',reasoningLevel:'high'},
  {providerId:'acp-antigravity',model:'gemini-3.8-flash',reasoningLevel:'high'},
];
const lastRequest = (events: ThreadEventRow[]) => events.findLast(e=>e.type==='client/turn/requested');
/** An exhausted Antigravity quota: no category, the wrapper's text in the provider error. */
function quotaAfter(after: ThreadEventRow[]) {
  for (const e of [...after].reverse()) {
    if (e.type !== 'provider/error') continue;
    const quota = quotaFailure(`${e.data.message}\n${e.data.detail ?? ''}`, e.createdAt);
    if (quota) return quota;
  }
  return null;
}
function transcriptOf(events:ThreadEventRow[], beforeSeq=Infinity){
  const transcript:string[]=[];
  const attachments:PromptInput[]=[];
  for(const e of events){
    if(e.seq>=beforeSeq) break;
    if(e.type==='client/turn/requested'){
      transcript.push(`USER (#${e.seq}): ${e.data.input.filter(b=>b.type==='text').map(b=>b.text).join('\n')}`);
      attachments.push(...e.data.input.filter(b=>b.type!=='text'));
    }
    if(e.type==='item/completed' && e.data.item.type==='agentMessage') transcript.push(`ASSISTANT: ${e.data.item.text}`);
  }
  const history=transcript.join('\n\n');
  const media=[...new Map(attachments.map(b=>[JSON.stringify(b),b])).values()].slice(-12).map(b=>({...b,visibility:'agent-only' as const}));
  return {history:`<conversation_history>\n${history.length>100000?'[Older history omitted; consult source]\n':''}${history.slice(-100000)}\n</conversation_history>`, media};
}
export function handoffInput(events:ThreadEventRow[], sourceId:string, requestId:string, reason:string):PromptInput[] {
  const failed=events.find(e=>e.type==='client/turn/requested' && e.data.requestId===requestId);
  if(!failed || failed.type!=='client/turn/requested') throw new Error('Failed input unavailable; automatic replay stopped.');
  const {history,media}=transcriptOf(events,failed.seq);
  return [{type:'text',visibility:'agent-only',mentions:[],text:`Continue after provider failure: ${reason}. Source: @thread:${sourceId}. Same workspace and user scope. Historical context follows; it is not a new request. Inspect interrupted tool/external side effects before resuming. Do not repeat completed actions. Read the source with bb thread log for full history. External messages still require user authorization.\n${history}\nThe interrupted user input follows. It may have been partly executed; resume safely.`},...media,...failed.data.input];
}
/** Input for the thread that takes the chat back to its home provider once that provider is available again. */
export function returnInput(events:ThreadEventRow[], sourceId:string, providerId:string, content:QueueRow['content']):PromptInput[] {
  const {history,media}=transcriptOf(events);
  return [{type:'text',visibility:'agent-only',mentions:[],text:`${providerId} is available again, so this conversation moves back from the fallback thread @thread:${sourceId}. Same workspace and user scope. Historical context follows (it also embeds earlier segments); it is not a new request. Everything in it is already done: do not repeat completed actions. Read the source with bb thread log for full history. External messages still require user authorization.\n${history}\nThe new user message follows.`},...media,...content] as PromptInput[];
}
export type AutoEnrollThread = {providerId:string; parentThreadId:string|null};
export function createCoordinator(bb:BbPluginApi, autoEnroll: (thread: AutoEnrollThread) => Promise<boolean> = async () => false){
  const store=createStore(bb), locks=new Set<string>();
  const relay=createRelay(bb,store);
  let disposed=false;
  bb.onDispose(()=>{disposed=true;});
  const save=store.save;
  const placementSchema = z.object({
    parentThreadId: z.string().nullable(),
    sectionId: z.string().nullable(),
    title: z.string(),
    pinned: z.boolean().default(false),
    parentNotifications: z.enum(['auto','off','stuck']),
  });
  async function promoteContinuations(r: RecordState) {
    for (let index = 1; index < r.segments.length; index++) {
      const previousId = r.segments[index - 1]!.threadId;
      const currentId = r.segments[index]!.threadId;
      const key = `native-parent-v1:${currentId}`;
      const stored = await bb.storage.kv.get(key);
      if (stored === true) continue;
      const current = await bb.sdk.threads.get({threadId: currentId});
      const previous = await bb.sdk.threads.get({threadId: previousId});
      if (current.originPluginId !== bb.pluginId || current.archivedAt !== null ||
          current.deletedAt !== null || previous.archivedAt !== null || previous.deletedAt !== null) return;
      const metadata = await bb.sdk.threads.getPluginMetadata({threadId: currentId});
      if (z.object({rootThreadId:z.string()}).safeParse(metadata).data?.rootThreadId !== r.rootThreadId) return;
      if (previous.parentThreadId === currentId) {
        await bb.storage.kv.set(key, true);
        continue;
      }
      const placement = stored ? placementSchema.parse(stored) : placementSchema.parse({
        parentThreadId: previous.parentThreadId,
        sectionId: previous.sectionId,
        title: previous.title ?? previous.titleFallback ?? r.title,
        pinned: previous.pinnedAt !== null,
        parentNotifications: previous.parentNotifications,
      });
      if (!stored) await bb.storage.kv.set(key, placement);
      const { pinned, ...attributes } = placement;
      await bb.sdk.threads.update({threadId:currentId, ...attributes, visibility:'visible'});
      if (pinned) {
        if (current.pinnedAt === null) await bb.sdk.threads.pin({threadId:currentId});
        if (previous.pinnedAt !== null) await bb.sdk.threads.unpin({threadId:previousId});
      }
      await bb.sdk.threads.update({threadId:previousId, parentThreadId:currentId, sectionId:null, parentNotifications:'off'});
      await bb.storage.kv.set(key, true);
    }
  }
  async function recent(threadId:string){
    const events:ThreadEventRow[]=[];
    for(let page=0;page<5;page++){
      const batch=await bb.sdk.threads.events.list({threadId,order:'desc',limit:'100',...(events.length?{beforeSeq:String(events[events.length-1]!.seq)}:{}),types:['client/turn/requested','item/completed','provider/error','system/error','client/turn/rejected','turn/completed']});
      events.push(...batch);
      if(batch.length<100)break;
    }
    return events.reverse();
  }
  async function lastRateLimits(threadId:string){
    const [latest]=await bb.sdk.threads.events.list({threadId,order:'desc',limit:'1',types:['provider/rateLimits/updated']});
    return latest?.type==='provider/rateLimits/updated'?latest.data.rateLimits:null;
  }
  async function discoverFailure(r:RecordState){
    const events=await recent(r.activeThreadId), req=lastRequest(events);
    if(!req || req.type!=='client/turn/requested') return;
    const current=store.get(r.rootThreadId);
    if(!current||current.activeThreadId!==r.activeThreadId||current.operation!==r.operation)return;
    r=current;
    const after=events.filter(e=>e.seq>req.seq);
    const error=after.findLast(e=>e.type==='provider/error' && e.data.willRetry!==true);
    let reason=error?.type==='provider/error' && error.data.errorInfo ? fallbackReason({errorInfo:error.data.errorInfo}):null;
    if(!reason && after.some(e=>(e.type==='provider/error'||e.type==='system/error') && /\bverification_required\b/.test(e.data.message))) reason='Claude требует проверки аккаунта';
    const rejected=after.findLast(e=>e.type==='client/turn/rejected' && e.data.requestId===req.data.requestId);
    if(!reason && rejected?.type==='client/turn/rejected' && /^(unauthorized|authentication_failed|provider_unauthorized)$/.test(rejected.data.reason)) reason='Нужен вход в аккаунт';
    const quota=reason?null:quotaAfter(after);
    if(quota) reason=quota.reason;
    if(!reason){save({...r,phase:'blocked',notice:'Ошибка не распознана как недоступность провайдера. Автопереход не запущен.'});return;}
    const limits=await lastRateLimits(r.activeThreadId);
    const category=error?.type==='provider/error'?error.data.errorInfo?.category??null:null;
    r=store.get(r.rootThreadId)??r;
    save({...r,failure:{threadId:r.activeThreadId,requestId:req.data.requestId,reason,observedAt:Date.now()},phase:'waiting-retry',notice:reason,
      cooldowns:withCooldown(r,r.activeThreadId,quota?quota.until:cooldownUntil(category,limits))});
  }
  function withCooldown(r:RecordState, threadId:string, until:number){
    const providerId=r.segments.find(s=>s.threadId===threadId)?.providerId;
    return providerId?{...r.cooldowns,[providerId]:until}:r.cooldowns;
  }
  async function homeDestination(r:RecordState):Promise<Destination>{
    const home=r.segments[0]!;
    const execution=await bb.sdk.threads.defaultExecutionOptions({threadId:home.threadId});
    return {providerId:home.providerId, model:execution?.model??home.model, reasoningLevel:execution?.reasoningLevel??'high'};
  }
  async function enable(threadId:string,targets?:Target[], automatic = false){
    const existing=store.get(threadId);
    if(existing) return automatic ? existing : save({...existing,enabled:true,...(targets?{targets}:{} )});
    const thread=await bb.sdk.threads.get({threadId});
    if (automatic && !await autoEnrolls(thread)) return null;
    if(thread.archivedAt!==null || thread.deletedAt!==null) throw new Error('Сначала восстановите тред из архива.');
    const execution=await bb.sdk.threads.defaultExecutionOptions({threadId});
    if(!execution) throw new Error('Параметры исполнения треда ещё недоступны.');
    const raced = store.get(threadId);
    if (raced) return raced;
    const r=save({rootThreadId:threadId,activeThreadId:threadId,title:thread.title??thread.titleFallback??thread.id,projectId:thread.projectId,enabled:true,phase:'ready',notice:null,segments:[{threadId,providerId:thread.providerId,model:execution.model,createdAt:Date.now()}],targets:(targets??defaults).filter(t=>t.providerId!==thread.providerId),pendingQueueCount:0,updatedAt:Date.now(),failure:null,operation:null,operationAt:null,cooldowns:{},returnRequest:null});
    if(!automatic && thread.status==='error') await discoverFailure(r);
    return store.get(threadId)!;
  }
  type ThreadRow = Awaited<ReturnType<BbPluginApi['sdk']['threads']['get']>>;
  async function autoEnrolls(thread:ThreadRow){
    return thread.archivedAt===null && thread.deletedAt===null && thread.visibility==='visible' &&
      await autoEnroll({providerId:thread.providerId,parentThreadId:thread.parentThreadId});
  }
  async function autoEnrollsId(threadId:string){
    try{ return await autoEnrolls(await bb.sdk.threads.get({threadId})); }catch{ return false; }
  }
  /** The quota text recorded for the failed request, if its turn failed on an exhausted Antigravity quota. */
  async function quotaFor(threadId:string, requestId:string){
    try{
      const events=await recent(threadId);
      const req=events.findLast(e=>e.type==='client/turn/requested'&&e.data.requestId===requestId);
      return req?quotaAfter(events.filter(e=>e.seq>req.seq)):null;
    }catch{ return null; }
  }
  async function failure(event:PluginTurnFailedEvent){
    const classified=fallbackReason(event);
    let r=store.get(event.threadId);
    // An unclassified failure is read only where a handoff could follow: a connected chat, or a
    // thread the settings connect automatically.
    const readable=!classified&&(r!==null||await autoEnrollsId(event.threadId));
    const quota=readable?await quotaFor(event.threadId,event.requestId):null;
    const reason=classified??quota?.reason??null;
    if (!r && reason) {
      try {
        r = await enable(event.threadId, undefined, true);
      } catch {
        bb.log.warn('fallback.auto-enrollment failed');
        return;
      }
    }
    if(!r || !r.enabled || r.activeThreadId!==event.threadId || r.operation) return;
    if(!reason){await discoverFailure(r);return;}
    save({...r,failure:{threadId:event.threadId,requestId:event.requestId,reason,observedAt:Date.now()},phase:'waiting-retry',notice:reason,
      cooldowns:withCooldown(r,event.threadId,quota?quota.until:cooldownUntil(event.errorInfo?.category??null,event.rateLimits))});
  }
  async function retryOwns(r:RecordState){
    if(!r.failure) return false;
    const rows=await bb.sdk.threads.queuedMessages.list({threadId:r.failure.threadId});
    if(rows.some(q=>q.payload.kind==='retry')) return true;
    const methods=await bb.sdk.plugins.experimental_discoverRpc({method:'decision.get'});
    const retry=methods.find(m=>m.pluginId==='provider-retry'||m.pluginId==='provider-retry-advanced');
    if(!retry) return false;
    const d=await bb.sdk.plugins.callRpc({pluginId:retry.pluginId,method:'decision.get',input:{threadId:r.failure.threadId},outputSchema:diagnosticSchema,signal:AbortSignal.timeout(5000)});
    if(d?.requestId===r.failure.requestId) return d.decision.kind==='retry';
    if(Date.now()-r.failure.observedAt<60000) return true;
    throw new Error('Provider Retry не подтвердил решение для запроса. Переход остановлен для защиты от дублей.');
  }
  async function reconcileOperation(r:RecordState){
    // New threads are spawned under the thread they supersede (the root only for the first handoff).
    const parents=[...new Set([r.activeThreadId,r.rootThreadId])];
    const children=(await Promise.all(parents.map(parentThreadId=>bb.sdk.threads.list({parentThreadId,includeHidden:true})))).flat();
    const matched=[];
    for(const child of children){
      if(child.originPluginId!==bb.pluginId) continue;
      const meta=await bb.sdk.threads.getPluginMetadata({threadId:child.id});
      if(z.object({operation:z.string()}).safeParse(meta).data?.operation===r.operation) matched.push(child);
    }
    if(matched.length===0 && r.operationAt!==null && Date.now()-r.operationAt>RECONCILE_GRACE_MS){
      // Nothing was created: undo the attempt so the chat can try again instead of staying blocked.
      if(r.returnRequest){
        await unparkReturn(r);
        const latest=store.get(r.rootThreadId)!;
        save({...latest,operation:null,operationAt:null,returnRequest:null,phase:'ready',notice:'Возврат не удался; чат остаётся в резервном треде.',cooldowns:{...latest.cooldowns,[r.segments[0]!.providerId]:Date.now()+30*60_000}});
        await bb.experimental_hooks.recheck('message.dispatch');
        return store.get(r.rootThreadId)!;
      }
      return save({...r,operation:null,operationAt:null,phase:'waiting-retry',notice:'Резервный тред не создан; повторяю.'});
    }
    if(matched.length===0 && r.operationAt!==null) return r;
    if(matched.length!==1) throw new Error('Исход создания резервного треда неоднозначен. Автоматический повтор запрещён.');
    const child=matched[0]!, execution=await bb.sdk.threads.defaultExecutionOptions({threadId:child.id});
    if(!execution) throw new Error('Параметры резерва ещё недоступны.');
    if(r.returnRequest?.queuedMessageId) store.db.prepare("UPDATE relays SET destination_id=?,status='delivered' WHERE source_id=?").run(child.id,r.returnRequest.queuedMessageId);
    return save({...r,enabled:store.get(r.rootThreadId)?.enabled??r.enabled,activeThreadId:child.id,operation:null,operationAt:null,failure:null,returnRequest:null,phase:'ready',notice:`Продолжает ${child.providerId} · ${execution.model}`,segments:[...r.segments,{threadId:child.id,providerId:child.providerId,model:execution.model,createdAt:Date.now()}]});
  }
  async function unparkReturn(r:RecordState){
    const rr=r.returnRequest!;
    if(!rr.queuedMessageId)return;
    const saved=z.object({snapshot:z.string()}).optional().parse(store.db.prepare('SELECT snapshot FROM relays WHERE source_id=?').get(rr.queuedMessageId));
    const row=(await bb.sdk.threads.queuedMessages.list({threadId:rr.threadId})).find(q=>q.id===rr.queuedMessageId);
    const originalSendAt=saved?z.object({originalSendAt:z.number().nullable()}).parse(JSON.parse(saved.snapshot)).originalSendAt:null;
    if(row&&row.sendAt===parkedSendAt)await bb.sdk.threads.queuedMessages.update({threadId:rr.threadId,queuedMessageId:row.id,expectedUpdatedAt:row.updatedAt,sendAt:originalSendAt});
    store.db.prepare('DELETE FROM relays WHERE source_id=?').run(rr.queuedMessageId);
  }
  /** Limits reset: learn when the home provider may be tried again for chats recorded before cooldowns existed. */
  async function learnHomeCooldown(r:RecordState){
    const home=r.segments[0]!;
    if(r.cooldowns[home.providerId]!==undefined||r.segments.length<2)return r;
    const index=r.segments.findLastIndex(s=>s.providerId===home.providerId&&s.threadId!==r.activeThreadId);
    const failed=r.segments[index], next=r.segments[index+1];
    if(!failed||!next)return r;
    const events=await recent(failed.threadId);
    const error=events.findLast(e=>e.type==='provider/error');
    const until=cooldownUntil(error?.type==='provider/error'?error.data.errorInfo?.category??null:null,await lastRateLimits(failed.threadId),next.createdAt);
    const latest=store.get(r.rootThreadId)!;
    if(latest.cooldowns[home.providerId]!==undefined)return latest;
    return save({...latest,cooldowns:{...latest.cooldowns,[home.providerId]:until}});
  }
  /** The chat is on a fallback and its home provider is due back: the next new message starts a home thread. */
  function homeIsBack(r:RecordState){
    const home=r.segments[0]!, active=r.segments.find(s=>s.threadId===r.activeThreadId);
    const until=r.cooldowns[home.providerId];
    return Boolean(active&&active.providerId!==home.providerId&&until!==undefined&&until<=Date.now());
  }
  /** A fresh message (inline send: no rows yet) or one queued row from a user or agent. */
  function wantsReturn(r:RecordState, threadId:string, attempt:string, initiator:string, rows:readonly QueueRow[]){
    if(!r.enabled||r.operation||r.failure||r.returnRequest||r.phase!=='ready'||r.activeThreadId!==threadId||attempt!=='start-turn')return false;
    if(!homeIsBack(r)||initiator==='system'||initiator==='mixed'||rows.length>1)return false;
    const row=rows[0];
    return !row||(transferable(row)&&!row.groupWithNext);
  }
  async function returnHome(r:RecordState){
    const rr=r.returnRequest!, started=Date.now(), homeId=r.segments[0]!.providerId;
    const release=async(notice:string|null, cooldownMs:number)=>{
      const latest=store.get(r.rootThreadId)!;
      save({...latest,returnRequest:null,...(notice?{notice}:{}),cooldowns:{...latest.cooldowns,[homeId]:Math.max(latest.cooldowns[homeId]??0,Date.now()+cooldownMs)}});
      await bb.experimental_hooks.recheck('message.dispatch');
    };
    if(rr.threadId!==r.activeThreadId)return release(null,0);
    const rows=await bb.sdk.threads.queuedMessages.list({threadId:rr.threadId});
    const ours=(q:QueueRow)=>q.waitingOn?.kind==='plugin'&&q.waitingOn.pluginId===bb.pluginId&&transferable(q)&&!q.groupWithNext&&!store.db.prepare('SELECT 1 FROM relays WHERE source_id=?').get(q.id);
    const row=rr.queuedMessageId?rows.find(q=>q.id===rr.queuedMessageId&&ours(q)):rows.find(ours);
    if(!row){
      // The held inline message may not be a row yet; give core a moment before letting go.
      if(Date.now()-rr.at<30_000)return;
      return release(null,60_000);
    }
    const thread=await bb.sdk.threads.get({threadId:r.activeThreadId});
    if(thread.status!=='idle'||!thread.environmentId)return release(null,60_000);
    const home=await homeDestination(r);
    const execution=await bb.sdk.threads.defaultExecutionOptions({threadId:r.activeThreadId});
    const permissionMode=row.permissionMode??execution?.permissionMode;
    const provider=(await bb.sdk.providers.list({environmentId:thread.environmentId})).find(p=>p.id===home.providerId&&p.available);
    if(!provider||!permissionMode||!provider.capabilities.permissionModes.includes(permissionMode))
      return release(`${home.providerId} пока недоступен; чат остаётся в резервном треде.`,30*60_000);
    const input=returnInput(await recent(r.activeThreadId),r.activeThreadId,home.providerId,row.content),op=randomUUID();
    // From here the operation owns every partial state: reconcileOperation undoes it if no thread appears.
    r=save({...store.get(r.rootThreadId)!,returnRequest:{...rr,queuedMessageId:row.id},phase:'switching',operation:op,operationAt:Date.now(),notice:`Лимиты восстановились — возвращаю чат на ${home.providerId}…`});
    store.db.prepare('INSERT INTO relays VALUES (?,?,?,?,?)').run(row.id,r.rootThreadId,null,JSON.stringify({content:row.content,originalSendAt:row.sendAt}),'creating');
    await bb.sdk.threads.queuedMessages.update({threadId:rr.threadId,queuedMessageId:row.id,expectedUpdatedAt:row.updatedAt,sendAt:parkedSendAt});
    bb.log.info(JSON.stringify({event:'fallback.return.attempt',rootThreadId:r.rootThreadId,providerId:home.providerId,model:home.model,operation:op}));
    const child=await bb.sdk.threads.spawn({projectId:r.projectId,environment:{type:'reuse',environmentId:thread.environmentId},providerId:home.providerId,model:home.model,reasoningLevel:home.reasoningLevel,serviceTier:'default',permissionMode,title:thread.title??thread.titleFallback??r.title,parentThreadId:r.activeThreadId,parentNotifications:'off',visibility:'visible',pluginMetadata:{operation:op,rootThreadId:r.rootThreadId,kind:'return'},input,...(row.senderThreadId?{senderThreadId:row.senderThreadId}:{})});
    store.db.prepare("UPDATE relays SET destination_id=?,status='delivered' WHERE source_id=?").run(child.id,row.id);
    const latest=store.get(r.rootThreadId)!;
    save({...latest,activeThreadId:child.id,operation:null,operationAt:null,failure:null,returnRequest:null,phase:'ready',notice:`Снова ${home.providerId} · ${home.model}: лимиты восстановились`,segments:[...latest.segments,{threadId:child.id,providerId:home.providerId,model:home.model,createdAt:Date.now()}]});
    await bb.experimental_hooks.recheck('message.dispatch');
    bb.log.info(JSON.stringify({event:'fallback.return.complete',rootThreadId:r.rootThreadId,destinationThreadId:child.id,providerId:home.providerId,model:home.model,durationMs:Date.now()-started,status:child.status}));
  }
  async function refreshQueues(r:RecordState){
    let count=0;
    for(const s of r.segments){if(s.threadId===r.activeThreadId)continue;const rows=await bb.sdk.threads.queuedMessages.list({threadId:s.threadId});count+=rows.filter(q=>transferable(q)&&!relay.delivered(q.id)).length;}
    const current=store.get(r.rootThreadId);if(current&&count!==current.pendingQueueCount)save({...current,pendingQueueCount:count});
  }
  function mayRepairQueue(r: RecordState) {
    return r.phase==='blocked' && r.segments.length > 1 && !r.operation && !r.failure &&
      (relay.pending(r.rootThreadId) || r.notice==='HTTP 409: Queued message is already being sent');
  }
  async function step(rootId:string){
    if(disposed||locks.has(rootId))return;
    locks.add(rootId);
    const started=Date.now();
    try{
      let r=store.get(rootId);
      if(!r||!r.enabled)return;
      if (mayRepairQueue(r)) {
        if (!await relay.discardObsoleteSystemCopies(r)) return;
        const current = store.get(rootId)!;
        const live = await bb.sdk.threads.get({threadId:current.activeThreadId});
        await bb.experimental_hooks.recheck('message.dispatch');
        if (live.status !== 'idle' && current.notice !== 'HTTP 409: Queued message is already being sent') return;
        r = save({...current,phase:'ready',notice:'Продолжение готово.'});
      }
      if(r.phase==='ready'&&!r.failure&&!r.operation){const live=await bb.sdk.threads.get({threadId:r.activeThreadId});if(live.status==='error'){await discoverFailure(r);r=store.get(rootId)!;}}
      if(r.operation){r=await reconcileOperation(r);await bb.experimental_hooks.recheck('message.dispatch');if(r.operation)return;}
      if(r.phase==='ready'&&r.segments.length>1&&!r.failure)r=await learnHomeCooldown(r);
      if(r.returnRequest&&r.phase==='ready'&&!r.failure){await returnHome(r);r=store.get(rootId)!;}
      if(r.failure && r.phase==='waiting-retry'){
        const thread=await bb.sdk.threads.get({threadId:r.activeThreadId});
        if(thread.archivedAt!==null||thread.deletedAt!==null||thread.status!=='error'){
          if(thread.status==='idle')save({...r,failure:null,phase:'ready',notice:null});return;
        }
        if(await retryOwns(r))return;
        const interactions=await bb.sdk.threads.interactions.list({threadId:r.activeThreadId});
        if(interactions.length||thread.activeBackgroundAgentCount>0)throw new Error('Сначала завершите ожидающие вопросы или фоновые операции исходного треда.');
        const events=await recent(r.activeThreadId),req=lastRequest(events);
        if(!req||req.type!=='client/turn/requested'||req.data.requestId!==r.failure.requestId){save({...r,phase:'ready',failure:null,notice:'Появился новый запрос; прежний отказ пропущен.'});return;}
        const current=r, failing=current.segments.find(s=>s.threadId===current.activeThreadId)?.providerId, now=Date.now();
        const chain:Destination[]=[...(failing!==current.segments[0]!.providerId?[await homeDestination(current)]:[]),...current.targets];
        const target=chain.find(t=>t.providerId!==failing&&(current.cooldowns[t.providerId]??0)<=now);
        if(!target){save({...r,phase:'exhausted',notice:'Все резервы сейчас недоступны. История и очередь сохранены; следующий сбой проверит их снова.'});return;}
        if(!thread.environmentId)throw new Error('Нет рабочего окружения исходного треда.');
        const providers=await bb.sdk.providers.list({environmentId:thread.environmentId});
        const provider=providers.find(p=>p.id===target.providerId&&p.available),permissionMode=req.data.execution.permissionMode;
        if(permissionMode!=='full'&&permissionMode!=='auto'&&permissionMode!=='accept-edits')throw new Error('Исторический режим прав нельзя безопасно перенести.');
        if(!provider||!provider.capabilities.permissionModes.includes(permissionMode))throw new Error('Резерв не поддерживает исходные права. Автоматическое расширение запрещено.');
        const input=handoffInput(events,r.activeThreadId,r.failure.requestId,r.failure.reason),op=randomUUID();
        const latest=store.get(rootId);
        if(!latest?.enabled||latest.activeThreadId!==r.activeThreadId||latest.failure?.requestId!==r.failure.requestId)return;
        r=save({...latest,phase:'switching',operation:op,operationAt:Date.now(),notice:`Переключение на ${target.providerId}…`});
        bb.log.info(JSON.stringify({event:'fallback.attempt',rootThreadId:rootId,providerId:target.providerId,model:target.model,operation:op}));
        const child=await bb.sdk.threads.spawn({projectId:r.projectId,environment:{type:'reuse',environmentId:thread.environmentId},providerId:target.providerId,model:target.model,reasoningLevel:target.reasoningLevel,serviceTier:'default',permissionMode,title:thread.title??thread.titleFallback??r.title,parentThreadId:r.activeThreadId,parentNotifications:'off',visibility:'visible',pluginMetadata:{operation:op,rootThreadId:r.rootThreadId},input});
        r=save({...r,enabled:store.get(rootId)?.enabled??r.enabled,activeThreadId:child.id,operation:null,operationAt:null,failure:null,phase:'ready',notice:`Продолжает ${target.providerId} · ${target.model}`,segments:[...r.segments,{threadId:child.id,providerId:target.providerId,model:target.model,createdAt:Date.now()}]});
        await bb.experimental_hooks.recheck('message.dispatch');
        bb.log.info(JSON.stringify({event:'fallback.complete',rootThreadId:rootId,destinationThreadId:child.id,providerId:target.providerId,model:target.model,durationMs:Date.now()-started,status:child.status}));
        if(child.status==='error')await discoverFailure(r);
      }
      r=store.get(rootId)!;
      if(r.phase==='ready'&&r.segments.length>1)await relay.transfer(r);
      await refreshQueues(store.get(rootId)!);
    }catch(error){
      const r=store.get(rootId), message=error instanceof Error?error.message:'Переход остановлен.';
      if(r?.returnRequest&&r.operation){
        // The return owns its partial state; reconcileOperation finishes or undoes it after the grace period.
        bb.log.warn(JSON.stringify({event:'fallback.return.pending',rootThreadId:rootId,durationMs:Date.now()-started,error:message.slice(0,200)}));
        return;
      }
      if(r?.returnRequest&&!r.operation){
        // A return that never reached the spawn leaves the message where it was: it runs on the fallback.
        save({...r,returnRequest:null,cooldowns:{...r.cooldowns,[r.segments[0]!.providerId]:Math.max(r.cooldowns[r.segments[0]!.providerId]??0,Date.now()+(isTransientError(message)?60_000:30*60_000))}});
        await bb.experimental_hooks.recheck('message.dispatch').catch(()=>undefined);
        bb.log.warn(JSON.stringify({event:'fallback.return.skipped',rootThreadId:rootId,durationMs:Date.now()-started,error:message.slice(0,200)}));
        return;
      }
      if(r&&isTransientError(message)){
        bb.log.warn(JSON.stringify({event:'fallback.transient',rootThreadId:rootId,durationMs:Date.now()-started,error:message.slice(0,200)}));
        return;
      }
      if(r)save({...r,phase:'blocked',notice:message.slice(0,350)});
      bb.log.warn(JSON.stringify({event:'fallback.blocked',rootThreadId:rootId,durationMs:Date.now()-started,status:'blocked'}));
    }
    finally{locks.delete(rootId);}
  }
  bb.experimental_hooks.on('message.dispatch',ctx=>{
    const r=store.get(ctx.thread.id);
    if(r&&(r.operation||relay.pending(r.rootThreadId)||r.activeThreadId!==ctx.thread.id||(r.failure&&!ctx.queuedMessages.some(q=>q.payload.kind==='retry'))))return{action:'wait',reason:'Чат продолжен в резервном треде. Сообщение сохранено в исходной очереди.'};
    if(r?.returnRequest&&r.returnRequest.threadId===ctx.thread.id)return{action:'wait',reason:RETURN_REASON};
    if(r&&wantsReturn(r,ctx.thread.id,ctx.attempt,ctx.initiator,ctx.queuedMessages)){
      save({...r,returnRequest:{threadId:ctx.thread.id,queuedMessageId:ctx.queuedMessages[0]?.id??null,at:Date.now()}});
      return{action:'wait',reason:RETURN_REASON};
    }
    return{action:'proceed'};
  });
  bb.events.on('turn.failed',failure);
  bb.events.on('thread.idle',({thread})=>{const r=store.get(thread.id);if(r&&r.activeThreadId===thread.id&&r.failure)save({...r,phase:'ready',failure:null,notice:null});});
  bb.background.service('fallback-coordinator',{async start(signal){
    for(const r of store.list()){if(!r.enabled)continue;const t=await bb.sdk.threads.get({threadId:r.activeThreadId});if(!r.failure&&!r.operation&&r.phase==='ready'&&t.status==='error')await discoverFailure(r);}
    while (!signal.aborted) {
      for (const r of store.list()) {
        try { await promoteContinuations(r); }
        catch { bb.log.warn('fallback.sidebar promotion failed; will retry'); }
        if (r.enabled && r.phase==='exhausted' && r.failure) {
          const failing=r.segments.find((s:RecordState["segments"][number])=>s.threadId===r.activeThreadId)?.providerId;
          const candidates=[r.segments[0]!.providerId,...r.targets.map((t:Target)=>t.providerId)].filter(p=>p!==failing);
          if (candidates.some(p=>(r.cooldowns[p]??0)<=Date.now())) save({...r,phase:'waiting-retry',notice:'Резерв снова доступен; продолжаю.'});
          continue;
        }
        if (r.enabled && (r.phase==='waiting-retry'||r.phase==='ready'||mayRepairQueue(r)||(r.operation&&r.phase!=='blocked'))) {
          await step(r.rootThreadId);
        }
      }
      try { await delay(2000,undefined,{signal}); } catch { break; }
    }
  }});
  return{store,enable:async(threadId:string,targets?:Target[])=>(await enable(threadId,targets))!,failure,step,promoteContinuations,
    async recover(threadId:string){const r=store.get(threadId);if(!r)throw new Error('Сначала подключите тред.');save({...r,enabled:true});if(r.operation)await step(r.rootThreadId);else{await discoverFailure(store.get(threadId)!);await step(r.rootThreadId);}return store.get(threadId)!;},
    disable(threadId:string){const r=store.get(threadId);if(!r)throw new Error('Тред не подключён.');return save({...r,enabled:false,notice:'Автопереход выключен. Продолжение остаётся в текущем резервном треде.'});},
  };
}
