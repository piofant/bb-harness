import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  applyEvents,
  createState,
  isCurrentState,
  summarize,
  type LensEvent,
  type LensState,
} from "../lib/analyze";

function fixture(name: string): LensEvent[] {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as LensEvent[];
}

function fold(events: LensEvent[]): LensState {
  const state = createState();
  applyEvents(state, events);
  return state;
}

/** Tiny event builder with monotonically increasing seq. */
function builder() {
  let seq = 0;
  const ev = (type: string, data: Record<string, unknown> = {}, turnId?: string): LensEvent => {
    seq += 1;
    return {
      seq,
      type,
      createdAt: 1_000_000 + seq * 1000,
      scope: turnId ? { kind: "turn", turnId } : { kind: "thread" },
      data,
    };
  };
  return {
    request: (id: string, text: string) =>
      ev("client/turn/requested", { requestId: id, input: [{ type: "text", text, mentions: [] }] }),
    start: (turnId: string, requestId?: string) => [
      ev("turn/started", {}, turnId),
      ...(requestId ? [ev("turn/input/accepted", { clientRequestId: requestId }, turnId)] : []),
    ],
    done: (turnId: string, status = "completed") => ev("turn/completed", { status }, turnId),
    usage: (used: number | null, turnId?: string, extra: Record<string, unknown> = {}) =>
      ev(
        "thread/contextWindowUsage/updated",
        { contextWindowUsage: { usedTokens: used, modelContextWindow: used === null ? null : 200_000, estimated: true, ...extra } },
        turnId,
      ),
    cmd: (id: string, turnId: string, output = "", extra: Record<string, unknown> = {}) =>
      ev("item/completed", { item: { type: "commandExecution", id, command: "ls", aggregatedOutput: output, ...extra } }, turnId),
    item: (item: Record<string, unknown>, turnId?: string) => ev("item/completed", { item }, turnId),
    compaction: (turnId: string) => [
      ev("item/completed", { item: { type: "contextCompaction", id: `c-${turnId}` } }, turnId),
      ev("thread/compacted", {}, turnId),
    ],
  };
}

const SNAPSHOT = {
  capturedAt: "2026-12-02T08:19:26.083Z",
  model: "claude-opus-5-5",
  usedTokens: 50_000,
  contextWindowTokens: 200_000,
  autoCompactAtTokens: 167_000,
  categories: [
    { id: "sp", label: "System prompt", kind: "used", tokens: 6000, entries: [] },
    {
      id: "sk",
      label: "Skills",
      kind: "used",
      tokens: 1200,
      entries: Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, label: `skill-${i}`, tokens: 100 })),
    },
    { id: "free", label: "Free space", kind: "free", tokens: 150_000, entries: [] },
  ],
};

describe("Claude Code thread fixture (real shape, scrubbed text)", () => {
  const events = fixture("claude-thread.json");
  const state = fold(events);
  const out = summarize(state, null);

  it("reads the header from the last non-null reading and the snapshot threshold", () => {
    const last = [...events]
      .reverse()
      .map((e) => (e.data as { contextWindowUsage?: { usedTokens: number | null } }).contextWindowUsage?.usedTokens)
      .find((u) => typeof u === "number");
    expect(out.header.usedTokens).toBe(last);
    expect(out.header.windowTokens).toBe(1_000_000);
    expect(out.header.autoCompactAtTokens).toBe(967_000);
    expect(out.header.percent).toBe(Math.round((last! / 1_000_000) * 100));
  });

  it("keeps the latest snapshot, bounded, and marks it stale after the compaction", () => {
    const snap = out.snapshot!;
    expect(snap.stale).toBe(true);
    const byLabel = Object.fromEntries(snap.categories.map((c) => [c.label, c]));
    expect(byLabel["Messages"]!.tokens).toBe(99_282);
    expect(byLabel["Memory files"]!.entryCount).toBe(5);
    expect(byLabel["Memory files"]!.entries[0]).toEqual({ label: "~/.claude/CLAUDE.md", tokens: 5598 });
    expect(byLabel["Custom agents"]!.entryCount).toBe(15);
    expect(byLabel["Custom agents"]!.entries).toHaveLength(8);
    for (const c of snap.categories) {
      expect(c.entries.length).toBeLessThanOrEqual(8);
      const shown = c.entries.reduce((s, e) => s + e.tokens, 0);
      expect(c.restTokens).toBeGreaterThanOrEqual(0);
      if (c.entryCount <= 8) expect(c.restTokens).toBe(0);
      else expect(shown).toBeGreaterThan(0);
    }
    expect(out.skills.listedCount).toBe(238);
    expect(out.skills.listedTokens).toBe(9921);
  });

  it("builds turns newest first with prompts and the compaction", () => {
    expect(out.turns.map((t) => t.turnId)).toEqual(["da61d763d5-t4", "da61d763d5-t2", "daf4d96e25-t1"]);
    const [t4, t2, t1] = out.turns;
    expect(t1!.prompt).toMatch(/^собери из этих заметок/);
    expect(Array.from(t1!.prompt!).length).toBeLessThanOrEqual(81);
    expect(t1!.durationMs).toBeGreaterThan(0);
    expect(t2!.prompt).toBe("/compact");
    expect(t2!.compacted).toBe(true);
    expect(t2!.compactedFrom).toBe(137_525);
    expect(t2!.compactedTo).toBe(69_640);
    // After a compaction there is no baseline; growth is counted from the first reading.
    expect(t4!.growthApprox).toBe(true);
    expect(t4!.growth).toBe(out.header.usedTokens! - 69_640);
  });

  it("attributes reading deltas to the calls between them and skips subagent calls", () => {
    expect(out.tools.top.length).toBeLessThanOrEqual(10);
    expect(out.tools.top.some((c) => c.measured)).toBe(true);
    const tokens = out.tools.top.map((c) => c.tokens);
    expect([...tokens].sort((a, b) => b - a)).toEqual(tokens);
    // Two Reads completed between 77 510 and 97 129 share the 19 619 delta.
    expect(out.tools.top.filter((c) => c.tool === "Read" && c.tokens === 9810)).toHaveLength(2);
    expect(out.tools.subagentCalls).toBeGreaterThan(0);
    const bash = out.tools.groups.find((g) => g.tool === "Bash")!;
    expect(bash.count).toBeGreaterThan(0);
    expect(out.tools.groups.find((g) => g.tool === "chat · get_messages")).toBeDefined();
  });

  it("lists skills the thread actually loaded", () => {
    expect(out.skills.loaded).toContainEqual({ name: "bb-global-skills:bb-plugin-authoring", count: 1 });
  });

  it("folds incrementally to the same state and ignores replayed events", () => {
    const chunked = createState();
    for (let i = 0; i < events.length; i += 7) applyEvents(chunked, events.slice(i, i + 7));
    applyEvents(chunked, events.slice(0, 50)); // replay: seq <= lastSeq
    expect(JSON.stringify(chunked)).toBe(JSON.stringify(state));
  });

  it("stays small: state and summary are bounded JSON", () => {
    expect(isCurrentState(JSON.parse(JSON.stringify(state)))).toBe(true);
    expect(JSON.stringify(state).length).toBeLessThan(60_000);
    expect(JSON.stringify(out).length).toBeLessThan(30_000);
  });
});

describe("Codex thread fixture without a snapshot (real shape, scrubbed text)", () => {
  const out = summarize(fold(fixture("codex-thread.json")), null);

  it("does not crash and reports what it has", () => {
    expect(out.snapshot).toBeNull();
    expect(out.header.usedTokens).toBe(118_695);
    expect(out.header.windowTokens).toBe(258_400);
    expect(out.header.autoCompactAtTokens).toBeNull();
    expect(out.skills.listedCount).toBeNull();
    expect(out.turns.length).toBe(10);
    expect(out.tools.groups.find((g) => g.tool === "Bash")).toBeDefined();
    expect(out.tools.top.every((c) => !c.measured)).toBe(true);
  });
});

describe("empty thread", () => {
  it("summarises to empty sections", () => {
    const state = createState();
    applyEvents(state, []);
    const out = summarize(state, null);
    expect(out.header).toEqual({
      usedTokens: null,
      windowTokens: null,
      percent: null,
      autoCompactAtTokens: null,
      estimated: true,
    });
    expect(out.snapshot).toBeNull();
    expect(out.turns).toEqual([]);
    expect(out.tools).toEqual({ totalCalls: 0, subagentCalls: 0, totalTokens: 0, groups: [], moreGroups: 0, top: [] });
    expect(out.skills).toEqual({ loaded: [], loadedTotal: 0, listedCount: null, listedTokens: null });
  });

  it("prefers live usage from threads.context for the header", () => {
    const out = summarize(createState(), { usedTokens: 1500, modelContextWindow: 10_000, estimated: false });
    expect(out.header).toMatchObject({ usedTokens: 1500, windowTokens: 10_000, percent: 15, estimated: false });
  });
});

describe("delta attribution", () => {
  it("splits a delta evenly, waits through duplicate readings, and measures turn growth", () => {
    const b = builder();
    const events = [
      b.request("r1", "hello"),
      ...b.start("t1", "r1"),
      b.usage(1000, "t1"),
      b.cmd("a", "t1"),
      b.cmd("b", "t1"),
      b.usage(3000, "t1"),
      b.usage(3000, "t1"), // the same response reported twice
      b.cmd("c", "t1"),
      b.usage(3000, "t1"),
      b.usage(3500, "t1"),
      b.done("t1"),
    ];
    const out = summarize(fold(events), null);
    expect(out.tools.groups).toEqual([{ tool: "Bash", count: 3, tokens: 2500 }]);
    expect(out.tools.top).toEqual([
      { tool: "Bash", title: "ls", tokens: 1000, measured: true },
      { tool: "Bash", title: "ls", tokens: 1000, measured: true },
      { tool: "Bash", title: "ls", tokens: 500, measured: true },
    ]);
    expect(out.turns[0]).toMatchObject({ prompt: "hello", growth: 2500, growthApprox: true, calls: 3, running: false });
  });

  it("falls back to length / 4 when the interval crosses a turn boundary", () => {
    const b = builder();
    const events = [
      ...b.start("t1"),
      b.usage(3000, "t1"),
      b.done("t1"),
      ...b.start("t2"),
      b.cmd("d", "t2", "x".repeat(398)), // 398 + "ls" = 400 chars → 100 tokens
      b.usage(9000, "t2"),
      b.done("t2"),
    ];
    const out = summarize(fold(events), null);
    expect(out.tools.top).toEqual([{ tool: "Bash", title: "ls", tokens: 100, measured: false }]);
    expect(out.turns[0]).toMatchObject({ turnId: "t2", growth: 6000, growthApprox: false });
  });

  it("does not smear one delta across too many calls", () => {
    const b = builder();
    const events = [...b.start("t1"), b.usage(1000, "t1")];
    for (let i = 0; i < 20; i++) events.push(b.cmd(`c${i}`, "t1", "y".repeat(38)));
    events.push(b.usage(901_000, "t1"));
    const out = summarize(fold(events), null);
    expect(out.tools.groups[0]).toEqual({ tool: "Bash", count: 20, tokens: 20 * 10 });
    expect(out.tools.top.every((c) => !c.measured)).toBe(true);
  });

  it("counts a repeated item id once", () => {
    const b = builder();
    const out = summarize(fold([...b.start("t1"), b.cmd("same", "t1"), b.cmd("same", "t1")]), null);
    expect(out.tools.totalCalls).toBe(1);
  });
});

describe("null usedTokens", () => {
  it("keeps the header empty and estimates turns from prompt and calls", () => {
    const b = builder();
    const events = [
      b.request("r1", "z".repeat(40)),
      ...b.start("t1", "r1"),
      b.usage(null, "t1"),
      b.cmd("a", "t1", "o".repeat(78)),
      b.usage(null, "t1"),
    ];
    const out = summarize(fold(events), null);
    expect(out.header.usedTokens).toBeNull();
    expect(out.header.percent).toBeNull();
    expect(out.tools.top).toEqual([{ tool: "Bash", title: "ls", tokens: 20, measured: false }]);
    expect(out.turns[0]).toMatchObject({ growth: 10 + 20, growthApprox: true, running: true, durationMs: null });
  });
});

describe("compaction mid-thread", () => {
  it("marks the turn, resets the baseline and records before → after", () => {
    const b = builder();
    const events = [
      ...b.start("t1"),
      b.usage(100_000, "t1", { snapshot: SNAPSHOT }),
      b.cmd("x", "t1", "q".repeat(198)),
      ...b.compaction("t1"),
      b.usage(null, "t1"),
      b.done("t1"),
      ...b.start("t2"),
      b.usage(30_000, "t2"),
      b.cmd("y", "t2"),
      b.usage(32_000, "t2"),
    ];
    const state = fold(events);
    const out = summarize(state, null);
    const [t2, t1] = out.turns;
    expect(t1).toMatchObject({ compacted: true, compactedFrom: 100_000, compactedTo: 30_000, growth: null });
    expect(t2).toMatchObject({ growth: 2000, growthApprox: true });
    // x finished before the compaction: no delta can be trusted for it.
    expect(out.tools.top).toEqual([
      { tool: "Bash", title: "ls", tokens: 2000, measured: true },
      { tool: "Bash", title: "ls", tokens: 50, measured: false },
    ]);
    expect(out.snapshot!.stale).toBe(true);

    applyEvents(state, [b.usage(33_000, "t2", { snapshot: { ...SNAPSHOT, usedTokens: 33_000 } })]);
    expect(summarize(state, null).snapshot!.stale).toBe(false);
  });
});

describe("tools, skills and caps", () => {
  it("names MCP calls by server and tool, finds loaded skills, skips subagent calls", () => {
    const b = builder();
    const events = [
      ...b.start("t1"),
      b.usage(10_000, "t1", { snapshot: SNAPSHOT }),
      b.item({ type: "toolCall", id: "m", server: "chat", tool: "get_messages", arguments: { chat_id: "1" }, result: "{}", presentation: { title: "chat" } }, "t1"),
      b.item({ type: "toolCall", id: "s", tool: "Skill", arguments: { skill: "ru-proxy" }, result: "Launching skill: ru-proxy" }, "t1"),
      b.item({ type: "fileRead", id: "f", path: "/home/user/.agents/skills/white-pdf/SKILL.md" }, "t1"),
      b.item({ type: "commandExecution", id: "sub", command: "ls", aggregatedOutput: "x", parentToolCallId: "agent-1" }, "t1"),
      b.item({ type: "reasoning", id: "r" }, "t1"),
    ];
    const out = summarize(fold(events), null);
    expect(out.tools.groups.map((g) => g.tool).sort()).toEqual(["Read", "Skill", "chat · get_messages"]);
    expect(out.tools.subagentCalls).toBe(1);
    expect(out.tools.top.find((c) => c.tool === "chat · get_messages")!.title).toBe('{"chat_id":"1"}');
    expect(out.tools.top.find((c) => c.tool === "Skill")!.title).toBe('{"skill":"ru-proxy"}');
    expect(out.skills.loaded).toEqual([
      { name: "ru-proxy", count: 1 },
      { name: "white-pdf", count: 1 },
    ]);
    expect(out.skills).toMatchObject({ loadedTotal: 2, listedCount: 12, listedTokens: 1200 });
    const skills = out.snapshot!.categories.find((c) => c.label === "Skills")!;
    expect(skills.entries).toHaveLength(8);
    expect(skills.restTokens).toBe(400);
  });

  it("cuts long prompts to 80 characters and shows only the newest 30 turns", () => {
    const b = builder();
    const events: LensEvent[] = [];
    for (let i = 0; i < 250; i++) {
      events.push(b.request(`r${i}`, `ход ${i} ` + "слово ".repeat(40)), ...b.start(`t${i}`, `r${i}`), b.done(`t${i}`));
    }
    const state = fold(events);
    const out = summarize(state, null);
    expect(state.turns).toHaveLength(200);
    expect(out.turnsTotal).toBe(250);
    expect(out.turns).toHaveLength(30);
    expect(out.turns[0]!.turnId).toBe("t249");
    expect(out.turns[0]!.prompt!.endsWith("…")).toBe(true);
    expect(Array.from(out.turns[0]!.prompt!).length).toBe(81);
    expect(Object.keys(state.prompts).length).toBe(0);
  });

  it("rejects persisted state from another version", () => {
    expect(isCurrentState({ ...createState(), version: 0 })).toBe(false);
    expect(isCurrentState(null)).toBe(false);
    expect(isCurrentState(createState())).toBe(true);
  });
});
