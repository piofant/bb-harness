// bb-plugin-context-lens — «Контекст»: what fills a thread's model context.
//
// One RPC, `context.analyze({ threadId })`, folds the thread's events into a
// small state (lib/analyze.ts) and returns a bounded summary. The state is
// processed incrementally by event seq and persisted in the plugin's SQLite,
// because bb drops a finished turn's intermediate context readings: only a
// state that saw them while the turn ran keeps per-call deltas.
import { experimental_PluginRpcRefusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import { rpcContract, type ContextSummary } from "./contract";
import { THREAD_UPDATED } from "./lib/channel";
import {
  EVENT_TYPES,
  applyEvents,
  createState,
  restoreState,
  summarize,
  type LensEvent,
  type LensState,
  type LiveUsage,
} from "./lib/analyze";

export { rpcContract };

const PAGE = 100; // server maximum for thread events
const MAX_PAGES_PER_PASS = 1000;
const MEMORY_CAP = 40;
const DB_CAP = 1000;
const BACKGROUND_DEBOUNCE_MS = 1500;
const BACKGROUND_CONCURRENCY = 2;
const SAVE_EVERY_PAGES = 20; // a reload mid-read resumes from here
const DELETED_CAP = 500;

export interface ContextLensOptions {
  debounceMs?: number;
  maxPagesPerPass?: number;
}

interface Pass {
  state: LensState;
  /** false when the page cap stopped the read before the end of the history */
  complete: boolean;
}

function isNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { status, code } = error as { status?: unknown; code?: unknown };
  return status === 404 || code === "not_found";
}

export default async function plugin(bb: BbPluginApi, options: ContextLensOptions = {}) {
  const debounceMs = options.debounceMs ?? BACKGROUND_DEBOUNCE_MS;
  const maxPages = options.maxPagesPerPass ?? MAX_PAGES_PER_PASS;
  // Aborted on dispose: in-flight reads stop and nothing is written afterwards.
  const lifetime = new AbortController();
  const { signal } = lifetime;

  const db = bb.storage.database();
  bb.storage.migrate(db, [
    `CREATE TABLE IF NOT EXISTS lens_state (
       thread_id TEXT PRIMARY KEY,
       state TEXT NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
  ]);
  const selectState = db.prepare("SELECT state FROM lens_state WHERE thread_id = ?");
  const hasState = db.prepare("SELECT 1 FROM lens_state WHERE thread_id = ?");
  const upsertState = db.prepare(
    "INSERT INTO lens_state (thread_id, state, updated_at) VALUES (?, ?, ?) " +
      "ON CONFLICT(thread_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at",
  );
  const deleteState = db.prepare("DELETE FROM lens_state WHERE thread_id = ?");
  const trimStates = db.prepare(
    "DELETE FROM lens_state WHERE thread_id NOT IN (SELECT thread_id FROM lens_state ORDER BY updated_at DESC LIMIT ?)",
  );

  const memory = new Map<string, LensState>();
  const chains = new Map<string, Promise<Pass>>();
  const deleted = new Set<string>();
  let saves = 0;

  function remember(threadId: string, state: LensState): void {
    memory.delete(threadId);
    memory.set(threadId, state);
    while (memory.size > MEMORY_CAP) memory.delete(memory.keys().next().value!);
  }

  function load(threadId: string): LensState {
    const cached = memory.get(threadId);
    if (cached) return cached;
    const row = selectState.get(threadId) as { state: string } | undefined;
    if (row) {
      try {
        const restored = restoreState(JSON.parse(row.state));
        if (restored) return restored;
      } catch {
        // corrupt row → rebuild from events
      }
    }
    return createState();
  }

  function save(threadId: string, state: LensState): void {
    if (signal.aborted || deleted.has(threadId)) return;
    upsertState.run(threadId, JSON.stringify(state), Date.now());
    if (++saves % 50 === 0) trimStates.run(DB_CAP);
  }

  function forget(threadId: string): void {
    memory.delete(threadId);
    if (!signal.aborted) deleteState.run(threadId);
  }

  function markDeleted(threadId: string): void {
    deleted.add(threadId);
    if (deleted.size > DELETED_CAP) deleted.delete(deleted.values().next().value!);
    forget(threadId);
  }

  function stopIfDisposed(): void {
    if (signal.aborted) throw new Error("context-lens: plugin disposed");
  }

  type ListArgs = Parameters<typeof bb.sdk.threads.events.list>[0];
  const types = EVENT_TYPES as unknown as NonNullable<ListArgs["types"]>;

  async function pass(threadId: string): Promise<Pass> {
    stopIfDisposed();
    const state = load(threadId);
    let saved = state.lastSeq;
    let complete = false;
    let gone = false;
    try {
      for (let page = 1; page <= maxPages; page++) {
        const args: ListArgs = { threadId, limit: String(PAGE), order: "asc", types, signal };
        if (state.lastSeq > 0) args.afterSeq = String(state.lastSeq);
        const rows = (await bb.sdk.threads.events.list(args)) as unknown as LensEvent[];
        stopIfDisposed();
        applyEvents(state, rows);
        if (rows.length < PAGE) {
          complete = true;
          break;
        }
        if (page % SAVE_EVERY_PAGES === 0 && state.lastSeq !== saved) {
          save(threadId, state);
          saved = state.lastSeq;
        }
      }
    } catch (error) {
      gone = isNotFound(error);
      throw error;
    } finally {
      if (gone) {
        // The thread is gone: drop what was folded instead of writing it back.
        forget(threadId);
      } else {
        // Keep whatever was folded, even when a later page failed.
        remember(threadId, state);
        if (state.lastSeq !== saved) save(threadId, state);
      }
    }
    return { state, complete };
  }

  /** Serialised per thread so two readers never fold the same events twice. */
  function refresh(threadId: string): Promise<Pass> {
    const prev = chains.get(threadId) ?? Promise.resolve(null);
    const next = prev.catch(() => null).then(() => pass(threadId));
    chains.set(threadId, next);
    next
      .finally(() => {
        if (chains.get(threadId) === next) chains.delete(threadId);
      })
      .catch(() => {});
    return next;
  }

  async function liveUsage(threadId: string): Promise<LiveUsage | null> {
    try {
      const usage = (await bb.sdk.threads.context({ threadId, signal })).usage;
      if (!usage) return null;
      return {
        usedTokens: usage.usedTokens ?? null,
        modelContextWindow: usage.modelContextWindow ?? null,
        estimated: usage.estimated ?? null,
      };
    } catch {
      return null;
    }
  }

  async function analyze(threadId: string): Promise<ContextSummary> {
    try {
      const [result, live] = await Promise.all([refresh(threadId), liveUsage(threadId)]);
      return { ...summarize(result.state, live), complete: result.complete };
    } catch (error) {
      if (isNotFound(error)) {
        throw new experimental_PluginRpcRefusal({ code: "not_found", message: "Тред не найден" });
      }
      throw error;
    }
  }

  bb.rpc.register(rpcContract, {
    "context.analyze": ({ threadId }) => analyze(threadId),
  });

  // ---- background: keep tracked threads current while they run ----
  // Tracked = opened in the panel before (state exists) or a Claude Code
  // thread, whose intermediate readings bb prunes when the turn ends.
  // A thread is either waiting (queued), running, or neither; new events for
  // a running thread mark it dirty and it runs once more when it finishes.
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const queue: string[] = [];
  const queued = new Set<string>();
  const running = new Set<string>();
  const dirty = new Set<string>();

  function enqueue(threadId: string): void {
    if (signal.aborted) return;
    if (running.has(threadId)) {
      dirty.add(threadId);
      return;
    }
    if (queued.has(threadId)) return;
    queued.add(threadId);
    queue.push(threadId);
    pump();
  }

  function pump(): void {
    while (!signal.aborted && running.size < BACKGROUND_CONCURRENCY && queue.length > 0) {
      const threadId = queue.shift()!;
      queued.delete(threadId);
      running.add(threadId);
      const before = memory.get(threadId)?.lastSeq ?? -1;
      refresh(threadId)
        .then(({ state, complete }) => {
          if (signal.aborted) return;
          if (!complete) dirty.add(threadId); // the page cap stopped it: continue
          if (state.lastSeq !== before) bb.realtime.publish(THREAD_UPDATED, { threadId });
        })
        .catch((error: unknown) => {
          if (signal.aborted) return;
          bb.log.warn(`background pass failed for ${threadId}: ${error instanceof Error ? error.message : String(error)}`);
        })
        .finally(() => {
          running.delete(threadId);
          if (dirty.delete(threadId)) enqueue(threadId);
          pump();
        });
    }
  }

  function schedule(threadId: string): void {
    if (signal.aborted || timers.has(threadId) || deleted.has(threadId)) return;
    timers.set(
      threadId,
      setTimeout(() => {
        timers.delete(threadId);
        enqueue(threadId);
      }, debounceMs),
    );
  }

  bb.events.on("experimental_thread.events", ({ thread }) => {
    const tracked =
      memory.has(thread.id) || thread.providerId === "claude-code" || hasState.get(thread.id) !== undefined;
    if (tracked) schedule(thread.id);
  });

  bb.events.on("thread.deleted", ({ thread }) => {
    markDeleted(thread.id);
  });

  bb.onDispose(() => {
    lifetime.abort();
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    queue.length = 0;
    queued.clear();
    dirty.clear();
  });
}
