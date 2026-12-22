// Pure aggregation for «Контекст»: folds a thread's raw events into a small,
// JSON-serialisable state, then summarises it for the panel. No I/O here, so
// the server can process events incrementally (by seq) and persist the state.
//
// Cost of a call is estimated from the usedTokens delta between consecutive
// `thread/contextWindowUsage/updated` readings, split across the calls
// completed in that interval (by their text length when all have one, else
// evenly). bb keeps only the last reading of a finished turn, so for old turns
// the interval spans the whole turn — there the delta would be smeared across
// every call, and we fall back to text length / 4.
//
// Subagents: their calls carry `parentToolCallId`, and their own turns start
// with a `turn/started` that has one; neither is in this thread's context.

export const STATE_VERSION = 4;

/** Only these event types are fetched; reasoning/message deltas never reach us. */
export const EVENT_TYPES = [
  "client/turn/requested",
  "turn/started",
  "turn/input/accepted",
  "turn/completed",
  "item/completed",
  "item/delegation/completed",
  "thread/contextWindowUsage/updated",
  "thread/compacted",
] as const;

const PROMPT_PREVIEW = 80;
const TITLE_MAX = 100;
const ENTRY_TOP = 8;
const LABEL_MAX = 200;
const MAX_TURNS = 200;
const MAX_PROMPTS = 50;
const MAX_PENDING = 300;
const MAX_SPLIT = 12;
const TOP_KEEP = 20;
const MAX_GROUPS = 200;
const MAX_SKILLS = 200;
const RECENT_IDS = 500;
const KEY_MAX = 100;
const MAX_NESTED = 200;

export const TURNS_SHOWN = 30;
export const TOP_SHOWN = 10;
export const GROUPS_SHOWN = 15;
export const SKILLS_SHOWN = 30;

/** Items that are model text or bookkeeping, not calls whose output fills the context. */
const NON_CALL_ITEMS = new Set([
  "reasoning",
  "agentMessage",
  "userMessage",
  "contextCompaction",
  "planSteps",
  "plan",
  "error",
  "backgroundTask",
]);

const TYPE_LABEL: Record<string, string> = {
  commandExecution: "Bash",
  fileRead: "Read",
  fileChange: "Edit",
  listFiles: "List",
  webSearch: "WebSearch",
  webFetch: "WebFetch",
  imageView: "Image",
  imageGeneration: "ImageGen",
  delegation: "Agent",
};

export interface LensEvent {
  seq: number;
  type: string;
  createdAt?: number;
  scope?: { kind?: string; turnId?: string } | null;
  data?: unknown;
}

interface TurnRec {
  id: string;
  prompt: string | null;
  promptTokens: number;
  startedAt: number | null;
  completedAt: number | null;
  status: string | null;
  startUsed: number | null;
  firstUsed: number | null;
  endUsed: number | null;
  readings: number;
  compacted: boolean;
  compactedFrom: number | null;
  compactedTo: number | null;
  calls: number;
  callTokens: number;
}

interface PendingCall {
  key: string;
  title: string;
  turnId: string | null;
  fallback: number;
}

interface CallRec {
  key: string;
  title: string;
  tokens: number;
  measured: boolean;
}

interface GroupRec {
  count: number;
  tokens: number;
}

export interface SnapshotEntry {
  label: string;
  tokens: number;
}

export interface SnapshotCategory {
  id: string;
  label: string;
  kind: string;
  tokens: number;
  entryCount: number;
  entries: SnapshotEntry[];
  restTokens: number;
}

export interface SnapshotCompact {
  capturedAt: string | null;
  model: string | null;
  usedTokens: number | null;
  contextWindowTokens: number | null;
  autoCompactAtTokens: number | null;
  categories: SnapshotCategory[];
}

export interface LensState {
  version: number;
  lastSeq: number;
  events: number;
  lastUsed: number | null;
  lastWindow: number | null;
  estimated: boolean | null;
  /** Baseline for delta attribution; null right after a compaction. */
  prevUsed: number | null;
  prevUsedTurn: string | null;
  compactionOpen: boolean;
  lastCompactionSeq: number | null;
  awaitingCompactedTo: string | null;
  /** The reading before the last compaction: bb echoes it once after it, and that echo is skipped. */
  staleUsed: number | null;
  snapshot: SnapshotCompact | null;
  snapshotSeq: number | null;
  prompts: Record<string, { text: string; tokens: number }>;
  promptOrder: string[];
  turns: TurnRec[];
  turnsTotal: number;
  currentTurnId: string | null;
  pending: PendingCall[];
  groups: Record<string, GroupRec>;
  top: CallRec[];
  totalCalls: number;
  /** Calls made inside subagents: shown in the thread, not in its context. */
  subagentCalls: number;
  skills: Record<string, number>;
  recentItemIds: string[];
  /** Subagent turns (turn/started with parentToolCallId): every event in them is skipped. */
  nestedTurns: { id: string; at: number | null }[];
}

// ---- summary (what the RPC returns) ----

export interface TurnSummary {
  turnId: string;
  prompt: string | null;
  startedAt: number | null;
  durationMs: number | null;
  running: boolean;
  status: string | null;
  growth: number | null;
  growthApprox: boolean;
  compacted: boolean;
  compactedFrom: number | null;
  compactedTo: number | null;
  calls: number;
}

export interface LensSummary {
  /** Set by the server: false when a read stopped at its page cap. */
  complete: boolean;
  lastSeq: number;
  events: number;
  header: {
    usedTokens: number | null;
    windowTokens: number | null;
    percent: number | null;
    autoCompactAtTokens: number | null;
    estimated: boolean;
  };
  snapshot: (SnapshotCompact & { stale: boolean }) | null;
  turns: TurnSummary[];
  turnsTotal: number;
  tools: {
    totalCalls: number;
    subagentCalls: number;
    totalTokens: number;
    groups: { tool: string; count: number; tokens: number }[];
    moreGroups: number;
    top: { tool: string; title: string; tokens: number; measured: boolean }[];
  };
  skills: {
    loaded: { name: string; count: number }[];
    loadedTotal: number;
    listedCount: number | null;
    listedTokens: number | null;
  };
}

export interface LiveUsage {
  usedTokens: number | null;
  modelContextWindow: number | null;
  estimated?: boolean | null;
}

// ---- small helpers ----

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max).join("") + "…" : text;
}

function tailCut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? "…" + chars.slice(chars.length - max).join("") : text;
}

/** The last two path segments: «references/backend-sdk.md». */
function shortPath(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return tailCut(parts.length > 2 ? parts.slice(-2).join("/") : path, 60);
}

/** Prototype-free record, so tool or skill names like "constructor" are plain keys. */
function dict<T>(from?: Record<string, T>): Record<string, T> {
  const out = Object.create(null) as Record<string, T>;
  if (from) for (const key of Object.keys(from)) out[key] = from[key]!;
  return out;
}

function own<T>(rec: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

function textLength(v: unknown): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === "string") return v.length;
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v.reduce((n: number, x: string) => n + x.length, 0);
  try {
    return JSON.stringify(v)?.length ?? 0;
  } catch {
    return 0;
  }
}

export function createState(): LensState {
  return {
    version: STATE_VERSION,
    lastSeq: 0,
    events: 0,
    lastUsed: null,
    lastWindow: null,
    estimated: null,
    prevUsed: null,
    prevUsedTurn: null,
    compactionOpen: false,
    lastCompactionSeq: null,
    awaitingCompactedTo: null,
    staleUsed: null,
    snapshot: null,
    snapshotSeq: null,
    prompts: dict(),
    promptOrder: [],
    turns: [],
    turnsTotal: 0,
    currentTurnId: null,
    pending: [],
    groups: dict(),
    top: [],
    totalCalls: 0,
    subagentCalls: 0,
    skills: dict(),
    recentItemIds: [],
    nestedTurns: [],
  };
}

/** A persisted state from another code version is rebuilt from scratch. */
export function isCurrentState(v: unknown): v is LensState {
  return isObj(v) && v.version === STATE_VERSION && typeof v.lastSeq === "number";
}

/** Revives a state parsed from JSON (records back to prototype-free), or null. */
export function restoreState(v: unknown): LensState | null {
  if (!isCurrentState(v)) return null;
  const state = v as LensState;
  if (!isObj(state.groups) || !isObj(state.skills) || !isObj(state.prompts) || !Array.isArray(state.nestedTurns)) return null;
  state.groups = dict(state.groups);
  state.skills = dict(state.skills);
  state.prompts = dict(state.prompts);
  return state;
}

// ---- turns ----

function findTurn(state: LensState, id: string | null): TurnRec | null {
  if (id === null) return null;
  for (let i = state.turns.length - 1; i >= 0; i--) {
    if (state.turns[i]!.id === id) return state.turns[i]!;
  }
  return null;
}

function ensureTurn(state: LensState, id: string, at: number | null): TurnRec {
  const found = findTurn(state, id);
  if (found) return found;
  const turn: TurnRec = {
    id,
    prompt: null,
    promptTokens: 0,
    startedAt: at,
    completedAt: null,
    status: null,
    startUsed: state.prevUsed,
    firstUsed: null,
    endUsed: null,
    readings: 0,
    compacted: false,
    compactedFrom: null,
    compactedTo: null,
    calls: 0,
    callTokens: 0,
  };
  state.turns.push(turn);
  state.turnsTotal += 1;
  if (state.turns.length > MAX_TURNS) state.turns.splice(0, state.turns.length - MAX_TURNS);
  return turn;
}

function eventTurn(state: LensState, ev: LensEvent): TurnRec | null {
  const id = ev.scope?.kind === "turn" ? (ev.scope.turnId ?? null) : null;
  if (id) return ensureTurn(state, id, num(ev.createdAt));
  return findTurn(state, state.currentTurnId);
}

// ---- calls ----

function callKey(item: Obj): string {
  const type = str(item.type) ?? "item";
  if (type === "toolCall") {
    const tool = str(item.tool) || "tool";
    const server = str(item.server);
    return cut(oneLine(server ? `${server} · ${tool}` : tool), KEY_MAX);
  }
  return own(TYPE_LABEL, type) ?? cut(type, KEY_MAX);
}

function presentationTitle(item: Obj): string | null {
  const p = item.presentation;
  return isObj(p) ? str(p.title) : null;
}

function callTitle(item: Obj): string {
  const type = str(item.type);
  let title: string | null = null;
  if (type === "commandExecution") title = str(item.command);
  else if (type === "fileRead") {
    const path = str(item.path);
    title = path ? shortPath(path) : null;
  } else if (type === "fileChange") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const paths = changes.map((c) => (isObj(c) ? str(c.path) : null)).filter((p): p is string => !!p);
    title = paths.length ? paths.map(shortPath).join(", ") : null;
  } else if (type === "webFetch") title = str(item.url);
  else if (type === "webSearch") {
    const queries = Array.isArray(item.queries) ? item.queries.filter((q): q is string => typeof q === "string") : [];
    title = queries.length ? queries.join("; ") : str(item.query);
  }
  else if (type === "delegation") title = str(item.label);
  else if (type === "toolCall") {
    const pt = presentationTitle(item);
    const tool = str(item.tool);
    const server = str(item.server);
    if (pt && pt !== tool && pt !== server) title = pt;
    else {
      // The tool name is shown next to the title already; describe the input.
      let args = "";
      try {
        args = isObj(item.arguments) && Object.keys(item.arguments).length ? JSON.stringify(item.arguments) : "";
      } catch {
        args = "";
      }
      title = args || tool;
    }
  }
  title = title ?? presentationTitle(item) ?? callKey(item);
  return cut(oneLine(title), TITLE_MAX);
}

/** Stored length of a field, or its original length when bb truncated it. */
function fieldLength(item: Obj, field: string): number {
  const truncation = isObj(item.truncation) ? item.truncation : null;
  const info = truncation && isObj(truncation[field]) ? truncation[field] : null;
  const original = info ? num(info.originalLength) : null;
  return original !== null ? original : textLength(item[field]);
}

/** Characters this call put into the context: its input and its output. */
export function callChars(item: Obj): number {
  let n = 0;
  for (const field of ["command", "aggregatedOutput", "result", "resultText", "summary", "url", "prompt", "query", "queries", "results"]) {
    n += fieldLength(item, field);
  }
  if (isObj(item.arguments) && Object.keys(item.arguments).length) n += textLength(item.arguments);
  if (Array.isArray(item.changes)) {
    for (const c of item.changes) {
      if (isObj(c)) n += textLength(c.diff) + textLength(c.path);
    }
  }
  return n;
}

function skillName(item: Obj): string | null {
  if (item.type === "toolCall" && item.tool === "Skill" && isObj(item.arguments)) {
    const s = str(item.arguments.skill);
    const name = s ? oneLine(s) : "";
    return name ? cut(name, KEY_MAX) : null;
  }
  if (item.type === "fileRead") {
    const path = str(item.path);
    const m = path ? /([^/]+)\/SKILL\.md$/.exec(path) : null;
    return m ? cut(m[1]!, KEY_MAX) : null;
  }
  return null;
}

function addTop(state: LensState, rec: CallRec): void {
  const top = state.top;
  if (top.length >= TOP_KEEP && rec.tokens <= top[top.length - 1]!.tokens) return;
  let i = top.length;
  while (i > 0 && top[i - 1]!.tokens < rec.tokens) i--;
  top.splice(i, 0, rec);
  if (top.length > TOP_KEEP) top.length = TOP_KEEP;
}

function finalize(state: LensState, call: PendingCall, tokens: number, measured: boolean): void {
  const group = own(state.groups, call.key);
  if (group) group.tokens += tokens;
  const turn = findTurn(state, call.turnId);
  if (turn) turn.callTokens += tokens;
  addTop(state, { key: call.key, title: call.title, tokens, measured });
}

function flushFallback(state: LensState): void {
  for (const call of state.pending) finalize(state, call, call.fallback, false);
  state.pending = [];
}

function isCallItem(type: string): boolean {
  return !NON_CALL_ITEMS.has(type);
}

function onItem(state: LensState, ev: LensEvent, item: Obj): void {
  const type = str(item.type);
  if (!type) return;
  if (str(item.parentToolCallId)) {
    // A subagent's own item (a call, or even its compaction): it stays in the
    // subagent's context, not in this thread's.
    if (isCallItem(type)) state.subagentCalls += 1;
    return;
  }
  if (type === "contextCompaction") {
    onCompaction(state, ev);
    return;
  }
  if (!isCallItem(type)) return;
  const id = str(item.id);
  if (id) {
    if (state.recentItemIds.includes(id)) return;
    state.recentItemIds.push(id);
    if (state.recentItemIds.length > RECENT_IDS) state.recentItemIds.splice(0, state.recentItemIds.length - RECENT_IDS);
  }
  let key = callKey(item);
  let group = own(state.groups, key);
  if (!group) {
    if (Object.keys(state.groups).length >= MAX_GROUPS) key = "…";
    group = own(state.groups, key) ?? (state.groups[key] = { count: 0, tokens: 0 });
  }
  group.count += 1;
  state.totalCalls += 1;
  const turn = eventTurn(state, ev);
  if (turn) turn.calls += 1;
  const skill = skillName(item);
  if (skill && (Object.hasOwn(state.skills, skill) || Object.keys(state.skills).length < MAX_SKILLS)) {
    state.skills[skill] = (own(state.skills, skill) ?? 0) + 1;
  }
  const call: PendingCall = {
    key,
    title: callTitle(item),
    turnId: turn?.id ?? null,
    fallback: Math.ceil(callChars(item) / 4),
  };
  state.pending.push(call);
  if (state.pending.length > MAX_PENDING) {
    const old = state.pending.shift()!;
    finalize(state, old, old.fallback, false);
  }
}

// ---- compaction & usage ----

function onCompaction(state: LensState, ev: LensEvent): void {
  state.lastCompactionSeq = ev.seq;
  // item/completed(contextCompaction) and thread/compacted describe one event.
  if (state.compactionOpen) return;
  state.compactionOpen = true;
  state.staleUsed = state.lastUsed;
  const turn = eventTurn(state, ev);
  if (turn) {
    turn.compacted = true;
    turn.compactedFrom = state.lastUsed;
    state.awaitingCompactedTo = turn.id;
  }
  flushFallback(state);
  state.prevUsed = null;
  state.prevUsedTurn = null;
}

function compactSnapshot(raw: Obj): SnapshotCompact {
  const cats = Array.isArray(raw.categories) ? raw.categories : [];
  const categories: SnapshotCategory[] = [];
  for (const c of cats.slice(0, 30)) {
    if (!isObj(c)) continue;
    const entries = (Array.isArray(c.entries) ? c.entries : [])
      .filter(isObj)
      .map((e) => ({ label: cut(oneLine(str(e.label) ?? str(e.id) ?? "?"), LABEL_MAX), tokens: num(e.tokens) ?? 0 }))
      .sort((a, b) => b.tokens - a.tokens);
    const top = entries.slice(0, ENTRY_TOP);
    const rest = entries.slice(ENTRY_TOP).reduce((s, e) => s + e.tokens, 0);
    categories.push({
      id: cut(str(c.id) ?? str(c.label) ?? String(categories.length), LABEL_MAX),
      label: cut(oneLine(str(c.label) ?? "?"), LABEL_MAX),
      kind: str(c.kind) ?? "used",
      tokens: num(c.tokens) ?? 0,
      entryCount: entries.length,
      entries: top,
      restTokens: rest,
    });
  }
  return {
    capturedAt: str(raw.capturedAt),
    model: str(raw.model),
    usedTokens: num(raw.usedTokens),
    contextWindowTokens: num(raw.contextWindowTokens),
    autoCompactAtTokens: num(raw.autoCompactAtTokens),
    categories,
  };
}

function onUsage(state: LensState, ev: LensEvent, usage: Obj): void {
  const window = num(usage.modelContextWindow);
  if (window !== null) state.lastWindow = window;
  if (typeof usage.estimated === "boolean") state.estimated = usage.estimated;
  if (isObj(usage.snapshot)) {
    state.snapshot = compactSnapshot(usage.snapshot);
    state.snapshotSeq = ev.seq;
    if (state.snapshot.contextWindowTokens !== null && state.lastWindow === null) {
      state.lastWindow = state.snapshot.contextWindowTokens;
    }
  }
  const used = num(usage.usedTokens);
  if (used === null) return;
  if (state.staleUsed !== null) {
    if (used === state.staleUsed) return;
    state.staleUsed = null;
  }
  state.lastUsed = used;
  state.compactionOpen = false;
  if (state.awaitingCompactedTo !== null) {
    const ct = findTurn(state, state.awaitingCompactedTo);
    if (ct) ct.compactedTo = used;
    state.awaitingCompactedTo = null;
  }
  const turn = eventTurn(state, ev);
  if (turn) {
    if (turn.firstUsed === null) turn.firstUsed = used;
    turn.endUsed = used;
    turn.readings += 1;
  }
  const turnId = turn?.id ?? null;
  const prev = state.prevUsed;
  if (prev !== null && used === prev) {
    // The same API response reported twice; nothing to attribute yet.
    if (state.pending.length === 0) state.prevUsedTurn = turnId;
    return;
  }
  const sameTurn = prev !== null && state.prevUsedTurn === turnId;
  const n = state.pending.length;
  if (prev !== null && used > prev && sameTurn && n > 0 && n <= MAX_SPLIT) {
    const delta = used - prev;
    const weight = state.pending.reduce((sum, c) => sum + c.fallback, 0);
    // By text length when every call has one; a call without visible output
    // (a file read) would get nothing that way, so then split evenly.
    const byLength = state.pending.every((c) => c.fallback > 0);
    for (const call of state.pending) {
      finalize(state, call, Math.round(byLength ? (delta * call.fallback) / weight : delta / n), true);
    }
    state.pending = [];
  } else {
    flushFallback(state);
  }
  state.prevUsed = used;
  state.prevUsedTurn = turnId;
}

// ---- main fold ----

function inputText(data: Obj): string {
  const input = Array.isArray(data.input) ? data.input : [];
  return input
    .map((part) => (isObj(part) && part.type === "text" ? (str(part.text) ?? "") : ""))
    .filter(Boolean)
    .join(" ");
}

function nestedIndex(state: LensState, turnId: string | null): number {
  if (turnId === null) return -1;
  return state.nestedTurns.findIndex((t) => t.id === turnId);
}

/**
 * Events of a subagent's own turn are skipped. bb treats a parented turn as a
 * root turn when a root client request is accepted into it; then it becomes
 * an ordinary turn here too. Returns true when the event should be skipped.
 */
function skipNested(state: LensState, ev: LensEvent, data: Obj): boolean {
  const turnId = ev.scope?.kind === "turn" ? (ev.scope.turnId ?? null) : null;
  const index = nestedIndex(state, turnId);
  if (index < 0) return false;
  const rid = str(data.clientRequestId);
  if (ev.type === "turn/input/accepted" && rid && Object.hasOwn(state.prompts, rid)) {
    const [nested] = state.nestedTurns.splice(index, 1);
    ensureTurn(state, turnId!, nested!.at);
    state.currentTurnId = turnId;
    return false;
  }
  if ((ev.type === "item/completed" || ev.type === "item/delegation/completed") && isObj(data.item)) {
    const type = str(data.item.type);
    if (type && isCallItem(type)) state.subagentCalls += 1;
  }
  return true;
}

export function applyEvents(state: LensState, events: readonly LensEvent[]): void {
  for (const ev of events) {
    if (typeof ev.seq !== "number" || ev.seq <= state.lastSeq) continue;
    state.lastSeq = ev.seq;
    state.events += 1;
    const data = isObj(ev.data) ? ev.data : {};
    if (skipNested(state, ev, data)) continue;
    switch (ev.type) {
      case "client/turn/requested": {
        const id = str(data.requestId);
        if (!id) break;
        const text = inputText(data);
        state.prompts[id] = { text: cut(oneLine(text), PROMPT_PREVIEW), tokens: Math.ceil(text.length / 4) };
        state.promptOrder.push(id);
        while (state.promptOrder.length > MAX_PROMPTS) delete state.prompts[state.promptOrder.shift()!];
        break;
      }
      case "turn/started": {
        const id = ev.scope?.turnId;
        if (!id) break;
        if (str(data.parentToolCallId) && !findTurn(state, id)) {
          state.nestedTurns.push({ id, at: num(ev.createdAt) });
          if (state.nestedTurns.length > MAX_NESTED) state.nestedTurns.splice(0, state.nestedTurns.length - MAX_NESTED);
          break;
        }
        const turn = ensureTurn(state, id, num(ev.createdAt));
        turn.startedAt = num(ev.createdAt) ?? turn.startedAt;
        if (turn.readings === 0) turn.startUsed = state.prevUsed;
        state.currentTurnId = id;
        break;
      }
      case "turn/input/accepted": {
        const turn = eventTurn(state, ev);
        const rid = str(data.clientRequestId);
        const prompt = rid ? own(state.prompts, rid) : undefined;
        if (turn && prompt) {
          if (turn.prompt === null) {
            turn.prompt = prompt.text;
            turn.promptTokens = prompt.tokens;
          }
          delete state.prompts[rid!];
          state.promptOrder = state.promptOrder.filter((x) => x !== rid);
        }
        break;
      }
      case "turn/completed": {
        const turn = eventTurn(state, ev);
        if (turn) {
          turn.completedAt = num(ev.createdAt);
          turn.status = str(data.status) ?? "completed";
        }
        break;
      }
      case "item/completed":
      case "item/delegation/completed": {
        if (isObj(data.item)) onItem(state, ev, data.item);
        break;
      }
      case "thread/contextWindowUsage/updated": {
        if (isObj(data.contextWindowUsage)) onUsage(state, ev, data.contextWindowUsage);
        break;
      }
      case "thread/compacted":
        onCompaction(state, ev);
        break;
      default:
        break;
    }
  }
}

// ---- summary ----

function isSkillsCategory(c: SnapshotCategory): boolean {
  return /skill/i.test(c.label);
}

export function summarize(state: LensState, live?: LiveUsage | null): LensSummary {
  const snap = state.snapshot;
  const used = live?.usedTokens ?? state.lastUsed;
  const windowTokens = live?.modelContextWindow ?? state.lastWindow ?? snap?.contextWindowTokens ?? null;
  const percent = used !== null && windowTokens ? Math.round((used / windowTokens) * 100) : null;

  // Calls still waiting for a reading count with their length estimate.
  const pendingByTurn = new Map<string, number>();
  const pendingByKey = new Map<string, number>();
  for (const call of state.pending) {
    if (call.turnId) pendingByTurn.set(call.turnId, (pendingByTurn.get(call.turnId) ?? 0) + call.fallback);
    pendingByKey.set(call.key, (pendingByKey.get(call.key) ?? 0) + call.fallback);
  }

  const turns: TurnSummary[] = state.turns
    .slice(-TURNS_SHOWN)
    .reverse()
    .map((t) => {
      let growth: number | null = null;
      let approx = true;
      if (t.compacted) {
        growth = null;
      } else if (t.startUsed !== null && t.endUsed !== null) {
        growth = t.endUsed - t.startUsed;
        approx = false;
      } else if (t.firstUsed !== null && t.endUsed !== null && t.readings >= 2) {
        growth = t.endUsed - t.firstUsed;
      } else {
        growth = t.promptTokens + t.callTokens + (pendingByTurn.get(t.id) ?? 0);
      }
      const running = t.completedAt === null;
      return {
        turnId: t.id,
        prompt: t.prompt,
        startedAt: t.startedAt,
        durationMs: !running && t.startedAt !== null && t.completedAt !== null ? Math.max(0, t.completedAt - t.startedAt) : null,
        running,
        status: t.status,
        growth,
        growthApprox: approx,
        compacted: t.compacted,
        compactedFrom: t.compactedFrom,
        compactedTo: t.compactedTo,
        calls: t.calls,
      };
    });

  const allGroups = Object.entries(state.groups)
    .map(([tool, g]) => ({ tool, count: g.count, tokens: g.tokens + (pendingByKey.get(tool) ?? 0) }))
    .sort((a, b) => b.tokens - a.tokens || b.count - a.count);
  const totalTokens = allGroups.reduce((s, g) => s + g.tokens, 0);

  const top = [
    ...state.top.map((c) => ({ tool: c.key, title: c.title, tokens: c.tokens, measured: c.measured })),
    ...state.pending.map((c) => ({ tool: c.key, title: c.title, tokens: c.fallback, measured: false })),
  ]
    .filter((c) => c.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, TOP_SHOWN);

  const skillsCat = snap?.categories.find(isSkillsCategory) ?? null;
  const loaded = Object.entries(state.skills)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  return {
    complete: true,
    lastSeq: state.lastSeq,
    events: state.events,
    header: {
      usedTokens: used,
      windowTokens,
      percent,
      autoCompactAtTokens: snap?.autoCompactAtTokens ?? null,
      estimated: live?.estimated ?? state.estimated ?? true,
    },
    snapshot: snap
      ? {
          ...snap,
          stale: state.lastCompactionSeq !== null && state.snapshotSeq !== null && state.lastCompactionSeq > state.snapshotSeq,
        }
      : null,
    turns,
    turnsTotal: state.turnsTotal,
    tools: {
      totalCalls: state.totalCalls,
      subagentCalls: state.subagentCalls,
      totalTokens,
      groups: allGroups.slice(0, GROUPS_SHOWN),
      moreGroups: Math.max(0, allGroups.length - GROUPS_SHOWN),
      top,
    },
    skills: {
      loaded: loaded.slice(0, SKILLS_SHOWN),
      loadedTotal: loaded.length,
      listedCount: skillsCat ? skillsCat.entryCount : null,
      listedTokens: skillsCat ? skillsCat.tokens : null,
    },
  };
}
