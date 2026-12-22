import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { Store, RecordState } from './store.js';
// Originals remain held as a durable archive. An ambiguous create is never replayed.
const parkedSendAt = 253402300799000;
type QueueRow = Awaited<ReturnType<BbPluginApi['sdk']['threads']['queuedMessages']['list']>>[number];
export const transferable = (row: QueueRow) => row.initiator !== 'system' && row.payload.kind !== 'retry';

export function createRelay(bb:BbPluginApi,store:Store){
  const pending=(rootId:string)=>Boolean(store.db.prepare("SELECT source_id FROM relays WHERE root_id=? AND status NOT IN ('delivered','discarded-system-copy') LIMIT 1").get(rootId));
  async function transfer(r:RecordState){
    for(const segment of r.segments){
      if(segment.threadId===r.activeThreadId)continue;
      const rows=await bb.sdk.threads.queuedMessages.list({threadId:segment.threadId});
      for(const row of rows){
        if(!store.get(r.rootThreadId)?.enabled)return;
        if(!transferable(row))continue;
        const saved=z.object({status:z.string(),snapshot:z.string()}).optional().parse(store.db.prepare('SELECT status,snapshot FROM relays WHERE source_id=?').get(row.id));
        if(saved){
          if(saved.status!=='delivered')throw new Error('Исход переноса очереди неоднозначен. Оригинал сохранён; автоматический повтор остановлен.');
          if(JSON.stringify(JSON.parse(saved.snapshot).content)!==JSON.stringify(row.content))throw new Error('Сообщение в исходной очереди изменено после переноса. Проверьте обе очереди.');
          continue;
        }
        if(row.groupWithNext)throw new Error('Группа в исходной очереди сохранена. Перед продолжением разделите группу: автоматический перенос группы пока недоступен.');
        const execution=await bb.sdk.threads.defaultExecutionOptions({threadId:r.activeThreadId});
        if(!execution)throw new Error('Нет параметров исполнения для переноса очереди.');
        if(row.permissionMode&&row.permissionMode!==execution.permissionMode)throw new Error('Права сообщения очереди отличаются от резервного треда; оригинал сохранён.');
        store.db.prepare('INSERT INTO relays VALUES (?,?,?,?,?)').run(row.id,r.rootThreadId,null,JSON.stringify({content:row.content,originalSendAt:row.sendAt}),'creating');
        // Persistently park the original before copying: uninstall must not replay it.
        await bb.sdk.threads.queuedMessages.update({threadId:segment.threadId,queuedMessageId:row.id,expectedUpdatedAt:row.updatedAt,sendAt:parkedSendAt});
        const copy=await bb.sdk.threads.queuedMessages.create({threadId:r.activeThreadId,input:row.content,model:execution.model,reasoningLevel:execution.reasoningLevel,permissionMode:execution.permissionMode,...(row.senderThreadId?{senderThreadId:row.senderThreadId}:{})});
        store.db.prepare("UPDATE relays SET destination_id=?,status='created' WHERE source_id=?").run(copy.id,row.id);
        if(row.sendAt!==null)await bb.sdk.threads.queuedMessages.update({threadId:r.activeThreadId,queuedMessageId:copy.id,expectedUpdatedAt:copy.updatedAt,sendAt:row.sendAt});
        const durable=await bb.sdk.threads.queuedMessages.list({threadId:r.activeThreadId});
        if(!durable.some(q=>q.id===copy.id&&JSON.stringify(q.content)===JSON.stringify(row.content)&&q.sendAt===row.sendAt))throw new Error('Не подтверждена запись очереди в резерв. Оригинал сохранён.');
        store.db.prepare("UPDATE relays SET status='delivered' WHERE source_id=?").run(row.id);
      }
    }
    await bb.experimental_hooks.recheck('message.dispatch');
  }
  async function discardObsoleteSystemCopies(r: RecordState) {
    const copies = z.array(z.object({
      source_id:z.string(), destination_id:z.string(), snapshot:z.string(),
    })).parse(store.db.prepare(
      "SELECT source_id,destination_id,snapshot FROM relays WHERE root_id=? AND status IN ('created','discarding-system-copy')",
    ).all(r.rootThreadId));
    let repaired = Boolean(store.db.prepare(
      "SELECT source_id FROM relays WHERE root_id=? AND status='discarded-system-copy' LIMIT 1",
    ).get(r.rootThreadId));
    for (const copy of copies) {
      const destination = (await bb.sdk.threads.queuedMessages.list({threadId:r.activeThreadId}))
        .find(row => row.id === copy.destination_id);
      let original: QueueRow | undefined;
      for (const segment of r.segments) {
        if (segment.threadId === r.activeThreadId) continue;
        original = (await bb.sdk.threads.queuedMessages.list({threadId:segment.threadId}))
          .find(row => row.id === copy.source_id);
        if (original) break;
      }
      const snapshot = z.object({content:z.array(z.unknown())}).parse(JSON.parse(copy.snapshot));
      const notice = z.object({type:z.literal('text'),text:z.string()}).safeParse(snapshot.content[0]);
      if (snapshot.content.length !== 1 || !notice.success ||
          !/^\[bb system\]\n\n@thread:thr_[a-z0-9]+ is no longer a child of this thread\.$/.test(notice.data.text)) continue;
      const exactContent = (row: QueueRow) => JSON.stringify(row.content) === JSON.stringify(snapshot.content);
      if (!original || original.initiator !== 'system' || original.sendAt !== parkedSendAt || !exactContent(original)) continue;
      if (destination) {
        if (destination.sendAt !== null || destination.state !== 'waiting' ||
            destination.waitingOn?.kind !== 'plugin' || destination.waitingOn.pluginId !== bb.pluginId ||
            !exactContent(destination)) continue;
        store.db.prepare("UPDATE relays SET status='discarding-system-copy' WHERE source_id=?").run(copy.source_id);
        await bb.sdk.threads.queuedMessages.delete({threadId:r.activeThreadId,queuedMessageId:copy.destination_id});
      }
      // If BB already consumed or removed this known system copy, there is
      // nothing left to discard. The original notice remains in the archive.
      store.db.prepare("UPDATE relays SET status='discarded-system-copy' WHERE source_id=?").run(copy.source_id);
      repaired = true;
    }
    return repaired && !pending(r.rootThreadId);
  }
  const delivered=(sourceId:string)=>Boolean(store.db.prepare("SELECT source_id FROM relays WHERE source_id=? AND status='delivered'").get(sourceId));
  return{pending,transfer,delivered,discardObsoleteSystemCopies};
}
