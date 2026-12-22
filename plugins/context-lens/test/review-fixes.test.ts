// Regression tests for the independent review of context-lens (02.12).
import { describe, expect, it } from "vitest";
import { applyEvents, createState, restoreState, summarize, type LensEvent, type LensState } from "../lib/analyze";
import { summarySchema } from "../contract";

function builder() {
  let seq = 0;
  const ev = (type: string, data: Record<string, unknown> = {}, turnId?: string): LensEvent => {
    seq += 1;
    return { seq, type, createdAt: 1_000_000 + seq * 1000, scope: turnId ? { kind: "turn", turnId } : { kind: "thread" }, data };
  };
  return {
    ev,
    request: (id: string, text: string) =>
      ev("client/turn/requested", { requestId: id, input: [{ type: "text", text, mentions: [] }] }),
    start: (turnId: string, data: Record<string, unknown> = {}) => ev("turn/started", data, turnId),
    accepted: (turnId: string, requestId: string) => ev("turn/input/accepted", { clientRequestId: requestId }, turnId),
    done: (turnId: string) => ev("turn/completed", { status: "completed" }, turnId),
    usage: (used: number | null, turnId?: string) =>
      ev("thread/contextWindowUsage/updated", { contextWindowUsage: { usedTokens: used, modelContextWindow: 200_000, estimated: true } }, turnId),
    item: (item: Record<string, unknown>, turnId?: string) => ev("item/completed", { item }, turnId),
    cmd: (id: string, turnId: string, output = "") =>
      ev("item/completed", { item: { type: "commandExecution", id, command: "ls", aggregatedOutput: output } }, turnId),
  };
}

function fold(events: LensEvent[], state: LensState = createState()): LensState {
  applyEvents(state, events);
  return state;
}

describe("1. a subagent's compaction", () => {
  it("does not mark the main turn compacted or reset the baseline", () => {
    const b = builder();
    const out = summarize(
      fold([
        b.start("t1"),
        b.usage(1000, "t1"),
        b.cmd("a", "t1"),
        b.item({ type: "contextCompaction", id: "cc", parentToolCallId: "agent-1" }, "t1"),
        b.usage(3000, "t1"),
      ]),
      null,
    );
    expect(out.turns[0]).toMatchObject({ compacted: false, compactedFrom: null });
    expect(out.tools.top).toEqual([{ tool: "Bash", title: "ls", tokens: 2000, measured: true }]);
  });
});

describe("2. tool and skill names that collide with Object.prototype", () => {
  it("counts them as numbers, keeps the summary valid, and survives a save/restore", () => {
    const b = builder();
    const events = [
      b.start("t1"),
      b.item({ type: "toolCall", id: "1", tool: "toString", arguments: {}, result: "x" }, "t1"),
      b.item({ type: "toolCall", id: "2", tool: "Skill", arguments: { skill: "constructor" }, result: "ok" }, "t1"),
      b.item({ type: "toolCall", id: "3", tool: "Skill", arguments: { skill: "__proto__" }, result: "ok" }, "t1"),
      b.item({ type: "toolCall", id: "4", tool: "hasOwnProperty", arguments: {}, result: "x" }, "t1"),
      b.item({ type: "toolCall", id: "5", tool: "Skill", arguments: { skill: "s".repeat(300) }, result: "ok" }, "t1"),
    ];
    const state = fold(events);
    const out = summarize(state, null);
    expect(() => summarySchema.parse(out)).not.toThrow();
    expect(out.skills.loaded).toEqual(
      expect.arrayContaining([
        { name: "constructor", count: 1 },
        { name: "__proto__", count: 1 },
      ]),
    );
    expect(out.tools.groups).toEqual(
      expect.arrayContaining([expect.objectContaining({ tool: "toString", count: 1 }), expect.objectContaining({ tool: "hasOwnProperty", count: 1 })]),
    );
    for (const s of out.skills.loaded) expect(Array.from(s.name).length).toBeLessThanOrEqual(101);

    const restored = restoreState(JSON.parse(JSON.stringify(state)))!;
    expect(restored).not.toBeNull();
    applyEvents(restored, [b.item({ type: "toolCall", id: "6", tool: "Skill", arguments: { skill: "constructor" }, result: "ok" }, "t1")]);
    const again = summarize(restored, null);
    expect(() => summarySchema.parse(again)).not.toThrow();
    expect(again.skills.loaded).toContainEqual({ name: "constructor", count: 2 });
  });

  it("caps long tool names", () => {
    const b = builder();
    const out = summarize(fold([b.start("t1"), b.item({ type: "toolCall", id: "1", tool: "t".repeat(400), result: "x" }, "t1")]), null);
    expect(Array.from(out.tools.groups[0]!.tool).length).toBeLessThanOrEqual(101);
  });
});

describe("3. nested subagent turns", () => {
  it("skips every event scoped to a nested turn", () => {
    const b = builder();
    const out = summarize(
      fold([
        b.start("t1"),
        b.usage(1000, "t1"),
        b.start("sub", { parentToolCallId: "agent-1" }),
        b.usage(50_000, "sub"),
        b.cmd("inner", "sub", "zzz"),
        b.done("sub"),
        b.cmd("x", "t1"),
        b.usage(1500, "t1"),
      ]),
      null,
    );
    expect(out.turns.map((t) => t.turnId)).toEqual(["t1"]);
    expect(out.turnsTotal).toBe(1);
    expect(out.header.usedTokens).toBe(1500);
    expect(out.tools.top).toEqual([{ tool: "Bash", title: "ls", tokens: 500, measured: true }]);
    expect(out.tools.subagentCalls).toBe(1);
  });

  it("keeps a turn with a parent id that bb accepted as a root client turn", () => {
    const b = builder();
    const out = summarize(
      fold([
        b.usage(800),
        b.request("r1", "привет"),
        b.start("t1", { parentToolCallId: "toolu_x" }),
        b.accepted("t1", "r1"),
        b.usage(1000, "t1"),
        b.done("t1"),
      ]),
      null,
    );
    expect(out.turns).toHaveLength(1);
    expect(out.turns[0]).toMatchObject({ turnId: "t1", prompt: "привет", growth: 200, growthApprox: false });
  });
});

describe("4. splitting a delta", () => {
  it("is proportional to each call's length estimate when every call has one", () => {
    const b = builder();
    const out = summarize(
      fold([
        b.start("t1"),
        b.usage(1000, "t1"),
        b.cmd("a", "t1", "x".repeat(398)), // 100 tokens by length
        b.cmd("b", "t1", "y".repeat(98)), // 25 tokens by length
        b.usage(2250, "t1"),
      ]),
      null,
    );
    expect(out.tools.top.map((c) => c.tokens)).toEqual([1000, 250]);
  });

  it("is even when some call has no length estimate", () => {
    const b = builder();
    const out = summarize(
      fold([
        b.start("t1"),
        b.usage(1000, "t1"),
        b.cmd("a", "t1", "x".repeat(398)),
        b.item({ type: "fileRead", id: "f", path: "/a/b.md" }, "t1"),
        b.usage(2000, "t1"),
      ]),
      null,
    );
    expect(out.tools.top.map((c) => c.tokens)).toEqual([500, 500]);
  });
});

describe("5. call length", () => {
  it("uses the original length of a truncated output", () => {
    const b = builder();
    const out = summarize(
      fold([
        b.start("t1"),
        b.item(
          {
            type: "toolCall",
            id: "t",
            tool: "get",
            result: "r".repeat(100),
            truncation: { result: { originalLength: 40_000, retainedHeadLength: 50, retainedTailLength: 50 } },
          },
          "t1",
        ),
        b.item(
          {
            type: "commandExecution",
            id: "c",
            command: "",
            aggregatedOutput: "o".repeat(10),
            truncation: { aggregatedOutput: { originalLength: 8000 } },
          },
          "t1",
        ),
      ]),
      null,
    );
    const byTool = Object.fromEntries(out.tools.groups.map((g) => [g.tool, g.tokens]));
    expect(byTool["get"]).toBe(10_000);
    expect(byTool["Bash"]).toBe(2000);
  });

  it("reads webSearch queries", () => {
    const b = builder();
    const out = summarize(
      fold([b.start("t1"), b.item({ type: "webSearch", id: "w", queries: ["q".repeat(40)], resultText: "" }, "t1")]),
      null,
    );
    expect(out.tools.top[0]).toMatchObject({ tool: "WebSearch", title: "q".repeat(40), tokens: 10 });
  });
});

describe("live: compaction followed by a stale echo of the old reading", () => {
  it("takes the first reading that differs from the pre-compaction value", () => {
    const b = builder();
    const out = summarize(
      fold([
        b.start("t1"),
        b.usage(367_699, "t1"),
        b.item({ type: "contextCompaction", id: "cc" }, "t1"),
        b.ev("thread/compacted", {}, "t1"),
        b.usage(null, "t1"),
        b.usage(367_699, "t1"), // bb repeats the reading from before the compaction
        b.usage(81_574, "t1"),
        b.cmd("a", "t1"),
        b.usage(82_574, "t1"),
      ]),
      null,
    );
    expect(out.turns[0]).toMatchObject({ compacted: true, compactedFrom: 367_699, compactedTo: 81_574 });
    expect(out.tools.top).toEqual([{ tool: "Bash", title: "ls", tokens: 1000, measured: true }]);
  });
});
