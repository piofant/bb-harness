// bb-plugin-quiet — «Тихие треды»: worker threads stay hidden while they work
// and show up when they need the user (question, failure, finished work),
// like T3 Code's orchestration v2. A worker is any child thread created after
// the plugin is installed that no plugin made for itself. The «Внимание» page
// lists everything that waits on the user and how many workers are running.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  board,
  DONE_GRACE_MS,
  isBusy,
  isWorker,
  needsUser,
  plan,
  prune,
  stateOf,
  type Board,
  type Managed,
  type QuietThread,
} from "./lib/quiet";

const KEY_PREFIX = "m:";
const LEGACY_KEY = "managed.v1";
/** Records the minute sweep still checks: not hidden, or active within a day. */
const HOT_MS = 24 * 60 * 60_000;
const CHANGED = "quiet-changed";
const PAGE = 200;
const MAX_PAGES = 25;
const SWEEP_MS = 60_000;
/** A read event this close to creation is the spawn's own prompt, not the user. */
const SPAWN_READ_MS = 15_000;
/** Server-side cache of the board, shared by the page and the badge. */
const BOARD_TTL_MS = 3_000;

const rowSchema = z.object({
  id: z.string(),
  title: z.string(),
  parentTitle: z.string().nullable(),
  state: z.enum(["asks", "failed", "done", "working", "settled"]),
  at: z.number(),
});
const boardSchema = z.object({
  asks: z.array(rowSchema),
  failed: z.array(rowSchema),
  done: z.array(rowSchema),
  working: z.array(rowSchema),
  settled: z.array(rowSchema),
});
export type QuietBoard = z.infer<typeof boardSchema>;
export type QuietRow = z.infer<typeof rowSchema>;

export const rpcContract = defineRpcContract({
  board: { input: z.null(), output: boardSchema },
  settle: {
    input: z.object({ ids: z.array(z.string()).min(1).max(500) }),
    output: z.object({ settled: z.number() }),
  },
});

const json = (v: unknown) => JSON.stringify(v);

export default async function plugin(bb: BbPluginApi) {
  // ---- managed set (persisted) -------------------------------------------
  // One KV key per thread (no 256 KB ceiling on one value). A record that
  // is gone from `managed` is deleted from storage on its next save.
  const managed: Record<string, Managed> = {};
  for (const key of await bb.storage.kv.list(KEY_PREFIX)) {
    const rec = await bb.storage.kv.get<Managed>(key);
    if (rec && !rec.released) managed[key.slice(KEY_PREFIX.length)] = rec;
    else await bb.storage.kv.delete(key);
  }
  // v0.1 kept everything in one value: move it over once.
  const legacy = await bb.storage.kv.get<Record<string, Managed>>(LEGACY_KEY);
  if (legacy) {
    for (const [id, rec] of Object.entries(legacy)) {
      if (!rec.released && !managed[id]) {
        managed[id] = rec;
        await bb.storage.kv.set(KEY_PREFIX + id, rec);
      }
    }
    await bb.storage.kv.delete(LEGACY_KEY);
  }
  let saveChain: Promise<void> = Promise.resolve();
  function save(id: string): Promise<void> {
    saveChain = saveChain
      .then(() => {
        const rec = managed[id];
        return rec ? bb.storage.kv.set(KEY_PREFIX + id, rec) : bb.storage.kv.delete(KEY_PREFIX + id);
      })
      .catch((e) => bb.log.warn(`save failed ${json({ threadId: id, error: String(e) })}`));
    return saveChain;
  }
  /** Stop managing a thread: forget its record. */
  function forget(id: string): Promise<void> {
    delete managed[id];
    return save(id);
  }

  let boardCache: { at: number; value: Promise<Board> } | null = null;
  function changed(threadId: string) {
    boardCache = null;
    bb.realtime.publish(CHANGED, { threadId });
  }

  // One queue per thread so two jobs never race on the same thread, and each
  // job reads the thread fresh inside the queue (never a stale snapshot).
  const queues = new Map<string, Promise<void>>();
  function enqueue(id: string, job: () => Promise<void>): Promise<void> {
    const prev = queues.get(id) ?? Promise.resolve();
    const next = prev
      .then(job)
      .catch((e) => bb.log.warn(`job failed ${json({ threadId: id, error: String(e) })}`));
    queues.set(id, next);
    void next.finally(() => {
      if (queues.get(id) === next) queues.delete(id);
    });
    return next;
  }

  async function fetchThreads(ids: readonly string[]): Promise<QuietThread[]> {
    const out: QuietThread[] = [];
    for (let i = 0; i < ids.length; i += PAGE) {
      const chunk = ids.slice(i, i + PAGE);
      const batch = await bb.sdk.threads.list({ threadIds: chunk, includeHidden: true, limit: PAGE });
      out.push(...(batch as unknown as QuietThread[]));
    }
    return out;
  }
  /**
   * Claude Code's background shell commands do not show in the list's
   * `activity` counts: an agent that backgrounds `sleep` ends its turn idle
   * and is woken when the command finishes. Ask for the thread's background
   * tasks and count running ones as work in progress.
   */
  async function withBackground(t: QuietThread): Promise<QuietThread> {
    if (t.hasPendingInteraction || isBusy(t) || t.archivedAt != null) return t;
    try {
      const { backgroundTasks } = await bb.sdk.threads.experimental_backgroundTasks.list({ threadId: t.id });
      const running = backgroundTasks.filter((b) => b.taskStatus === "running" || b.taskStatus === "pending").length;
      if (running === 0) return t;
      return { ...t, activity: { ...(t.activity ?? {}), activeBackgroundCommandCount: running } };
    } catch {
      return t; // no runtime loaded: nothing runs in the background
    }
  }

  async function fetchOne(id: string): Promise<QuietThread | undefined> {
    const t = (await fetchThreads([id]))[0];
    return t ? withBackground(t) : undefined;
  }

  /** Must run inside the thread's queue. Records the change on the current record. */
  async function setVisibility(id: string, visibility: "visible" | "hidden"): Promise<void> {
    let applied: "visible" | "hidden" | null = visibility;
    try {
      await bb.sdk.threads.update({ threadId: id, visibility });
    } catch (e) {
      // The update may have landed anyway: adopt whatever is there now, so
      // the next pass does not mistake it for a change by hand. If even that
      // read fails, record nothing and let the next pass re-adopt.
      const t = await fetchOne(id).catch(() => undefined);
      applied = t ? (t.visibility === "hidden" ? "hidden" : "visible") : null;
      bb.log.warn(`update failed ${json({ threadId: id, visibility, error: String(e) })}`);
    }
    const rec = managed[id];
    if (!rec) return; // deleted or released meanwhile
    managed[id] = { ...rec, applied };
    await save(id);
  }

  /** Show a thread (if hidden) and stop managing it. Must run inside its queue. */
  async function showAndForget(id: string): Promise<void> {
    if (!managed[id]) return;
    const t = await fetchThreads([id]).then((r) => r[0]).catch(() => undefined);
    if (t?.visibility === "hidden") {
      await bb.sdk.threads.update({ threadId: id, visibility: "visible" }).catch((e) =>
        bb.log.warn(`show failed ${json({ threadId: id, error: String(e) })}`),
      );
    }
    await forget(id);
    changed(id);
  }

  /** Read the thread now and make the one change it needs. */
  function refresh(id: string, touch?: (rec: Managed, t: QuietThread) => Managed): Promise<void> {
    if (!managed[id]) return Promise.resolve();
    return enqueue(id, async () => {
      const t = await fetchOne(id);
      const rec0 = managed[id];
      if (!t || !rec0) return; // archived (kept until it comes back) or deleted
      const rec = touch ? touch(rec0, t) : rec0;
      const touched = rec !== rec0;
      if (touched) {
        managed[id] = rec;
        await save(id);
      }
      const now = Date.now();
      const step = plan(t, rec, now);
      if (step.kind === "release") {
        bb.log.info(`released: visibility changed by hand ${json({ threadId: id })}`);
        await forget(id);
        changed(id);
        return;
      }
      if (step.kind === "set") {
        await setVisibility(id, step.visibility);
        bb.log.info(`visibility ${json({ threadId: id, visibility: step.visibility, state: stateOf(t, rec, now) })}`);
      }
      // bb never marks a child unread when its turn ends, so opening it would
      // not count as reading it. Mark it unread: bb shows its dot, and opening
      // it marks it read (experimental_thread.read), which settles it.
      const state = stateOf(t, rec, now);
      if ((state === "done" || state === "failed") && (t.lastReadAt ?? 0) >= (t.latestAttentionAt || 0)) {
        await bb.sdk.threads.markUnread({ threadId: id }).catch((e) =>
          bb.log.warn(`markUnread failed ${json({ threadId: id, error: String(e) })}`),
        );
      }
      if (touched || step.kind !== "none") changed(id);
    });
  }

  // ---- events ---------------------------------------------------------------
  bb.events.on("thread.created", ({ thread }) => {
    const t = thread as unknown as QuietThread;
    if (!isWorker(t) || managed[t.id]) return;
    managed[t.id] = { applied: null, since: Date.now() };
    void save(t.id);
    void refresh(t.id);
  });
  bb.events.on("thread.active", ({ thread }) => void refresh(thread.id));
  bb.events.on("interaction.pending", ({ thread }) => void refresh(thread.id));
  bb.events.on("thread.unarchived", ({ thread }) => void refresh(thread.id));
  // A finished turn shows as «done» after DONE_GRACE_MS: look again then.
  const graceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  bb.events.on("thread.idle", ({ thread }) => {
    if (!managed[thread.id]) return;
    void refresh(thread.id, (rec) => ({ ...rec, endedAt: Date.now(), failed: false }));
    clearTimeout(graceTimers.get(thread.id));
    graceTimers.set(
      thread.id,
      setTimeout(() => {
        graceTimers.delete(thread.id);
        void refresh(thread.id);
      }, DONE_GRACE_MS + 1_000),
    );
  });
  bb.events.on("thread.failed", ({ thread }) =>
    void refresh(thread.id, (rec) => ({ ...rec, endedAt: Date.now(), failed: true })),
  );
  bb.events.on("experimental_thread.read", ({ thread }) =>
    void refresh(thread.id, (rec, t) =>
      Date.now() - t.createdAt < SPAWN_READ_MS ? rec : { ...rec, seenAt: Date.now() },
    ),
  );
  // Archiving a worker: give it back to the list so it is findable among
  // archived threads and returns visible if unarchived.
  // and stop managing it, so unarchiving brings it back for good.
  bb.events.on("thread.archived", ({ thread }) => {
    if (managed[thread.id]) void enqueue(thread.id, () => showAndForget(thread.id));
  });
  // Core detaches children when their parent is archived: a detached worker
  // is a top-level thread now, so show it and stop managing it.
  bb.events.on("experimental_thread.parentChanged", ({ thread }) => {
    if (!managed[thread.id] || thread.parentThreadId != null) return;
    void enqueue(thread.id, () => showAndForget(thread.id));
  });
  bb.events.on("thread.deleted", ({ thread }) => {
    if (managed[thread.id]) void enqueue(thread.id, () => forget(thread.id));
  });

  // ---- sweep: settle after the grace period, catch missed events ------------
  async function sweep(): Promise<void> {
    const ids = Object.keys(managed);
    if (ids.length === 0) return;
    const now = Date.now();
    const found = new Set((await fetchThreads(ids)).map((t) => t.id));
    for (const id of prune(managed, found, now)) await enqueue(id, () => forget(id));
    // Cold records (hidden, quiet for a day) wake through thread events.
    for (const id of ids) {
      const rec = managed[id];
      if (!rec || !found.has(id)) continue;
      const last = Math.max(rec.since ?? 0, rec.endedAt ?? 0, rec.seenAt ?? 0);
      if (rec.applied !== "hidden" || now - last < HOT_MS) await refresh(id);
    }
  }
  bb.background.service("sweep", {
    async start(signal) {
      while (!signal.aborted) {
        try {
          await sweep();
        } catch (e) {
          bb.log.warn(`sweep failed ${json({ error: String(e) })}`);
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, SWEEP_MS);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
      }
    },
  });

  // ---- the «Внимание» page -----------------------------------------------
  async function listAll(): Promise<QuietThread[]> {
    const all: QuietThread[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const batch = await bb.sdk.threads.list({ includeHidden: true, limit: PAGE, offset: page * PAGE });
      all.push(...(batch as unknown as QuietThread[]));
      if (batch.length < PAGE) break;
    }
    // Paging a list that changes underneath can repeat a row.
    return [...new Map(all.map((t) => [t.id, t])).values()];
  }

  function getBoard(): Promise<Board> {
    const now = Date.now();
    if (boardCache && now - boardCache.at < BOARD_TTL_MS) return boardCache.value;
    const value = listAll()
      .then((threads) =>
        Promise.all(
          threads.map((t) => {
            const rec = managed[t.id];
            // Only managed workers that would otherwise look finished.
            return rec && t.archivedAt == null && stateOf(t, rec, Date.now()) !== "settled" ? withBackground(t) : t;
          }),
        ),
      )
      .then((threads) => board(threads, managed, Date.now()));
    boardCache = { at: now, value };
    value.catch(() => {
      if (boardCache?.value === value) boardCache = null;
    });
    return value;
  }

  /** «Разобрано»: mark read and, for a managed worker with nothing pending, hide it now. */
  async function settle(ids: readonly string[]): Promise<number> {
    let n = 0;
    for (const id of ids) {
      await enqueue(id, async () => {
        await bb.sdk.threads.markRead({ threadId: id });
        n++;
        const rec = managed[id];
        if (!rec) return;
        const t = await fetchOne(id);
        if (!t || t.visibility === "hidden" || needsUser(stateOf(t, rec, Date.now()))) return;
        // The user said «done with it»: no grace period.
        managed[id] = { ...rec, seenAt: 0 };
        await setVisibility(id, "hidden");
      });
    }
    boardCache = null;
    bb.realtime.publish(CHANGED, { settled: n });
    return n;
  }

  bb.rpc.register(rpcContract, {
    board: () => getBoard(),
    settle: async ({ ids }) => ({ settled: await settle(ids) }),
  });

  // ---- CLI ------------------------------------------------------------------
  const usage = [
    "Usage:",
    "  bb quiet status [--json]      what waits on you, what runs",
    "  bb quiet adopt <thread-id>    manage an existing thread (hidden while it works)",
    "  bb quiet release <thread-id>  stop managing a thread and show it",
    "  bb quiet show-all             show every managed thread and stop managing them",
    "  bb quiet managed [--json]     list managed threads",
  ].join("\n");

  function release(id: string): Promise<void> {
    return enqueue(id, () => showAndForget(id));
  }

  bb.cli.register({
    name: "quiet",
    summary: "Quiet worker threads: hidden while working, shown when they need you",
    commands: [
      { name: "status", summary: "What waits on you and what runs", usage: "bb quiet status [--json]" },
      { name: "adopt", summary: "Manage an existing thread", usage: "bb quiet adopt <thread-id>" },
      { name: "release", summary: "Stop managing a thread and show it", usage: "bb quiet release <thread-id>" },
      { name: "show-all", summary: "Show every managed thread and stop managing", usage: "bb quiet show-all" },
      { name: "managed", summary: "List managed threads", usage: "bb quiet managed [--json]" },
    ],
    async run(argv) {
      const asJson = argv.includes("--json");
      const [command, id] = argv.filter((a) => a !== "--json");
      switch (command) {
        case "status": {
          const b = await getBoard();
          if (asJson) return { exitCode: 0, stdout: json(b) };
          const shelf = (label: string, rows: QuietRow[]) =>
            `${label} (${rows.length})` +
            rows
              .slice(0, 10)
              .map((r) => `\n  ${r.id}  ${r.parentTitle ? `${r.parentTitle} → ` : ""}${r.title}`)
              .join("");
          return {
            exitCode: 0,
            stdout: [
              shelf("Спрашивают", b.asks),
              shelf("Ошибка", b.failed),
              shelf("Готово", b.done),
              shelf("Работают", b.working),
            ].join("\n"),
          };
        }
        case "adopt": {
          if (!id) break;
          const t = await fetchOne(id);
          if (!t) return { exitCode: 1, stderr: `No thread ${id}` };
          managed[id] = { applied: null, since: Date.now() };
          await save(id);
          await refresh(id);
          return { exitCode: 0, stdout: `Managing ${id}` };
        }
        case "release": {
          if (!id || !managed[id]) return { exitCode: 1, stderr: `${id ?? "?"} is not managed` };
          await release(id);
          return { exitCode: 0, stdout: `Released ${id}` };
        }
        case "show-all": {
          const ids = Object.keys(managed);
          for (const k of ids) await release(k);
          return { exitCode: 0, stdout: `Released ${ids.length} threads` };
        }
        case "managed": {
          if (asJson) return { exitCode: 0, stdout: json(managed) };
          const lines = Object.entries(managed).map(
            ([k, v]) => `${k}  ${v.applied ?? "-"}`,
          );
          return { exitCode: 0, stdout: lines.length ? lines.join("\n") : "Nothing managed yet." };
        }
        case undefined:
        case "help":
        case "--help":
          return { exitCode: 0, stdout: usage };
      }
      return { exitCode: 1, stderr: usage };
    },
  });

  bb.log.info(`loaded ${json({ managed: Object.keys(managed).length })}`);
}
