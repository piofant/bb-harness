// Pure logic of «Тихие треды» (quiet worker threads), modelled on T3 Code's
// orchestration v2: a worker thread stays out of the thread list while it
// works and comes back the moment it needs the user — a question or an
// approval, a failure, or finished work nobody has looked at yet. Once the
// user has seen it and it stays quiet for a while it settles and leaves again.
// No I/O and no SDK imports, so the server and the tests share it.

/** The subset of bb's thread DTO this plugin reads. */
export interface QuietThread {
  id: string;
  title: string | null;
  titleFallback?: string | null;
  status: string;
  parentThreadId: string | null;
  archivedAt: number | null;
  deletedAt?: number | null;
  visibility?: string;
  originPluginId?: string | null;
  lastReadAt: number | null;
  latestAttentionAt: number;
  createdAt: number;
  updatedAt: number;
  hasPendingInteraction?: boolean;
  /** Live background work (bb's thread list `activity`). */
  activity?: {
    activeBackgroundAgentCount?: number;
    activeBackgroundCommandCount?: number;
    activeWorkflowCount?: number;
  } | null;
  activeBackgroundAgentCount?: number;
}

/** Per-thread record kept in plugin storage. */
export interface Managed {
  /** The visibility this plugin last set; null until it sets one. */
  applied: "visible" | "hidden" | null;
  /** The user changed visibility by hand: stop managing this thread. */
  released?: boolean;
  /** When the plugin started managing the thread. */
  since?: number;
  /**
   * When the last turn ended, and whether it failed. bb does not raise a
   * child thread's attention when its turn ends (the parent gets the
   * result), so the plugin keeps the time itself, as T3 compares a run's
   * completedAt with lastVisitedAt.
   */
  endedAt?: number;
  failed?: boolean;
  /** The last time the user opened or wrote to the thread (after creation). */
  seenAt?: number;
}

export type QuietState =
  | "asks" // a question form, approval or plan review is waiting
  | "failed" // the turn or the thread errored and nobody looked yet
  | "done" // finished, unread
  | "working" // running, nothing for the user
  | "settled"; // seen and quiet

/** Statuses during which the agent is still busy. */
const WORKING = new Set(["active", "starting", "pending", "stopping"]);

/** When the thread last wanted the user: bb's attention or a recorded turn end. */
export function attentionAt(t: QuietThread, rec?: Managed): number {
  return Math.max(t.latestAttentionAt || 0, rec?.endedAt ?? 0);
}

export function isUnread(t: QuietThread, rec?: Managed): boolean {
  return (t.lastReadAt ?? 0) < attentionAt(t, rec);
}

/**
 * Still busy: a running turn, or background work the turn left running (an
 * agent that started `sleep` in the background ends its turn and is woken
 * when it finishes — T3 counts held background work as working too).
 */
export function isBusy(t: QuietThread): boolean {
  if (WORKING.has(t.status)) return true;
  const a = t.activity;
  return (
    (a?.activeBackgroundAgentCount ?? 0) > 0 ||
    (a?.activeBackgroundCommandCount ?? 0) > 0 ||
    (a?.activeWorkflowCount ?? 0) > 0 ||
    (t.activeBackgroundAgentCount ?? 0) > 0
  );
}

/**
 * A finished turn counts as «done» only after the thread stayed idle this
 * long. Agents often end a turn while a backgrounded command still runs and
 * are woken when it ends (bb sees the command as completed), so without the
 * pause a worker would pop up mid-work. T3 holds a short grace for the same
 * back-to-back runs. Questions and failures still show at once.
 */
export const DONE_GRACE_MS = 45_000;

export function stateOf(t: QuietThread, rec?: Managed, now?: number): QuietState {
  if (t.hasPendingInteraction) return "asks";
  if (isBusy(t)) return "working";
  if (!isUnread(t, rec)) return "settled";
  if (t.status === "error" || rec?.failed) return "failed";
  if (now !== undefined && rec?.endedAt !== undefined && now - rec.endedAt < DONE_GRACE_MS) return "working";
  return "done";
}

/** Shown in the thread list: anything that wants the user. */
export function needsUser(state: QuietState): boolean {
  return state === "asks" || state === "failed" || state === "done";
}

/**
 * A thread the user has just looked at stays in the list this long: it does
 * not vanish under their cursor when they open it, nor while they talk to it.
 */
export const SETTLE_AFTER_MS = 10 * 60_000;

/** The user looked at or wrote to the thread within the grace period. */
export function recentlySeen(t: QuietThread, rec: Managed | undefined, now: number): boolean {
  const seen = rec?.seenAt ?? 0;
  return seen > 0 && now - seen < SETTLE_AFTER_MS;
}

/**
 * The visibility the plugin wants for a managed thread, or null to leave it
 * as it is (archived or deleted threads, and a thread inside its grace
 * period).
 */
export function desiredVisibility(
  t: QuietThread,
  rec: Managed | undefined,
  now: number,
): "visible" | "hidden" | null {
  if (t.archivedAt != null || t.deletedAt != null) return null;
  const state = stateOf(t, rec, now);
  if (needsUser(state)) return "visible";
  // Working or settled: out of the list, unless the user is in it right now.
  return recentlySeen(t, rec, now) ? null : "hidden";
}

/**
 * Whether a newly created thread is a worker this plugin should manage: a
 * child of another thread, made by an agent or the user — not a plugin's own
 * helper thread (those stay however their plugin made them).
 */
export function isWorker(t: Pick<QuietThread, "parentThreadId" | "originPluginId">): boolean {
  return t.parentThreadId != null && !t.originPluginId;
}

export type Step =
  | { kind: "none" }
  | { kind: "release" }
  | { kind: "set"; visibility: "visible" | "hidden" };

/**
 * Decide the one update to make for a managed thread. A visibility that
 * differs from what this plugin last applied means the user (or another
 * tool) changed it: release the thread instead of fighting over it. Callers
 * must pass a thread read after the last update they made (fresh fetch).
 */
export function plan(t: QuietThread, rec: Managed, now: number): Step {
  if (rec.released) return { kind: "none" };
  const current = t.visibility === "hidden" ? "hidden" : "visible";
  if (rec.applied !== null && rec.applied !== current) return { kind: "release" };
  const want = desiredVisibility(t, rec, now);
  if (want === null || want === current) return { kind: "none" };
  return { kind: "set", visibility: want };
}

/** Records of threads gone (archived) for a month are dropped. */
export const FORGET_AFTER_MS = 30 * 24 * 60 * 60_000;
export function prune(
  managed: Readonly<Record<string, Managed>>,
  found: ReadonlySet<string>,
  now: number,
): string[] {
  const drop: string[] = [];
  for (const [id, rec] of Object.entries(managed)) {
    if (rec.released) {
      drop.push(id);
      continue;
    }
    if (found.has(id)) continue;
    const last = Math.max(rec.since ?? 0, rec.endedAt ?? 0, rec.seenAt ?? 0);
    if (now - last > FORGET_AFTER_MS) drop.push(id);
  }
  return drop;
}

// ---- the «Внимание» page ------------------------------------------------

export interface Row {
  id: string;
  title: string;
  parentTitle: string | null;
  state: QuietState;
  at: number;
}

export interface Board {
  asks: Row[];
  failed: Row[];
  done: Row[];
  working: Row[];
  settled: Row[];
}

const DATED_TITLE = /^\d\d\.\d\d \| (.+) \| (.+)$/;

/** «дд.мм | тема | область» → «тема»; anything else unchanged. */
export function cleanTitle(title: string): string {
  const m = DATED_TITLE.exec(title);
  return m ? m[1]!.trim() : title;
}

export function displayTitle(t: Pick<QuietThread, "title" | "titleFallback">): string {
  const title = t.title?.trim();
  if (title) return cleanTitle(title);
  const fallback = t.titleFallback?.trim();
  return fallback ? cleanTitle(fallback) : "Без названия";
}

/** How far back finished and failed work is listed (old unread failures are noise). */
export const BOARD_WINDOW_MS = 3 * 24 * 60 * 60_000;
/** Settled workers stay findable on the page for two weeks, newest 50. */
export const SETTLED_WINDOW_MS = 14 * 24 * 60 * 60_000;
export const SETTLED_LIMIT = 50;

/**
 * Sort threads onto the page's shelves. Questions and running threads are
 * listed whatever their age; finished and failed ones from the last few
 * days; settled ones only for managed workers, so hidden work stays findable.
 */
export function board(
  threads: readonly QuietThread[],
  managed: Readonly<Record<string, Managed>>,
  now: number,
): Board {
  const byId = new Map(threads.map((t) => [t.id, t]));
  const out: Board = { asks: [], failed: [], done: [], working: [], settled: [] };
  for (const t of threads) {
    if (t.archivedAt != null || t.deletedAt != null) continue;
    const rec = managed[t.id];
    const mine = rec !== undefined && !rec.released;
    // Hidden threads this plugin does not manage (plugin helpers, threads
    // hidden by hand) are not the user's work queue.
    if (t.visibility === "hidden" && !mine) continue;
    const state = stateOf(t, mine ? rec : undefined, now);
    const at = Math.max(attentionAt(t, mine ? rec : undefined), mine ? (rec.seenAt ?? 0) : 0) || t.updatedAt;
    if (state === "settled") {
      if (!mine || now - at > SETTLED_WINDOW_MS) continue;
    } else if (state !== "working" && state !== "asks" && now - at > BOARD_WINDOW_MS) {
      continue;
    }
    const parent = t.parentThreadId ? byId.get(t.parentThreadId) : undefined;
    out[state].push({
      id: t.id,
      title: displayTitle(t),
      parentTitle: parent ? displayTitle(parent) : null,
      state,
      at,
    });
  }
  for (const key of Object.keys(out) as Array<keyof Board>) out[key].sort((a, b) => b.at - a.at);
  out.settled = out.settled.slice(0, SETTLED_LIMIT);
  return out;
}

const UNITS: Array<[number, string]> = [
  [60_000, "мин"],
  [60 * 60_000, "ч"],
  [24 * 60 * 60_000, "д"],
];

export function relTime(at: number, now: number): string {
  const d = Math.max(0, now - at);
  if (d < 60_000) return "сейчас";
  let label = "";
  for (const [ms, unit] of UNITS) if (d >= ms) label = `${Math.floor(d / ms)} ${unit}`;
  return label;
}
