import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import type { LensEvent } from "../lib/analyze";

const EVENTS = JSON.parse(
  readFileSync(new URL("./fixtures/claude-thread.json", import.meta.url), "utf8"),
) as LensEvent[];

type ListArgs = { threadId: string; afterSeq?: string; limit?: string; order?: string; types?: readonly string[] };

/** Serves the fixture the way GET /threads/:id/events pages it. */
function eventsServer(source: () => LensEvent[]) {
  return async (args: ListArgs) => {
    const after = Number(args.afterSeq ?? 0);
    const limit = Number(args.limit ?? 100);
    expect(limit).toBeLessThanOrEqual(100);
    expect(args.types?.length).toBeGreaterThan(0);
    return source()
      .filter((e) => e.seq > after && (!args.types || args.types.includes(e.type)))
      .slice(0, limit);
  };
}

function host(source: () => LensEvent[]) {
  return createFakePluginHost({
    pluginId: "context-lens",
    sdk: {
      threads: {
        events: { list: eventsServer(source) },
        context: async () => ({ usage: { usedTokens: 300_000, modelContextWindow: 1_000_000, estimated: true } }),
      },
    } as never,
  });
}

describe("context.analyze", () => {
  it("pages through every event, then reads only new ones", async () => {
    let visible = EVENTS.slice(0, 300);
    const { bb, harness } = host(() => visible);
    await plugin(bb);

    const first = (await harness.behavior.callRpc("context.analyze", { threadId: "thr_x" })) as {
      header: { usedTokens: number; percent: number };
      lastSeq: number;
      turns: unknown[];
    };
    expect(first.header).toMatchObject({ usedTokens: 300_000, percent: 30 });
    expect(first.lastSeq).toBe(EVENTS[299]!.seq);
    const calls = () => harness.inspection.sdk.callsTo("threads.events.list") as [ListArgs][];
    expect(calls()).toHaveLength(4); // 100 + 100 + 100 + an empty page

    visible = EVENTS;
    const second = (await harness.behavior.callRpc("context.analyze", { threadId: "thr_x" })) as { lastSeq: number; events: number };
    expect(second.lastSeq).toBe(EVENTS.at(-1)!.seq);
    expect(second.events).toBe(EVENTS.length);
    expect(calls()[4]![0].afterSeq).toBe(String(EVENTS[299]!.seq));
    await harness.lifecycle.dispose();
  });

  it("keeps folded state across a reload", async () => {
    const { bb, harness } = host(() => EVENTS);
    await plugin(bb);
    await harness.behavior.callRpc("context.analyze", { threadId: "thr_y" });
    expect(harness.inspection.sdk.callsTo("threads.events.list").length).toBeGreaterThan(1);

    const next = await harness.lifecycle.reload(plugin);
    const out = (await next.harness.behavior.callRpc("context.analyze", { threadId: "thr_y" })) as { events: number };
    // The reloaded plugin starts from the persisted state: one incremental read.
    const after = next.harness.inspection.sdk.callsTo("threads.events.list") as [ListArgs][];
    expect(after).toHaveLength(1);
    expect(after.at(-1)![0].afterSeq).toBe(String(EVENTS.at(-1)!.seq));
    expect(out.events).toBe(EVENTS.length);
    await next.harness.lifecycle.dispose();
  });

  it("runs concurrent reads of one thread one after another", async () => {
    const { bb, harness } = host(() => EVENTS);
    await plugin(bb);
    const [a, b] = (await Promise.all([
      harness.behavior.callRpc("context.analyze", { threadId: "thr_z" }),
      harness.behavior.callRpc("context.analyze", { threadId: "thr_z" }),
    ])) as { events: number }[];
    expect(a!.events).toBe(EVENTS.length);
    expect(b!.events).toBe(EVENTS.length);
    await harness.lifecycle.dispose();
  });

  it("answers not_found for a missing thread", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "context-lens",
      sdk: {
        threads: {
          events: {
            list: async () => {
              throw Object.assign(new Error("HTTP 404: Thread not found"), { status: 404 });
            },
          },
          context: async () => ({ usage: null }),
        },
      } as never,
    });
    await plugin(bb);
    await expect(harness.behavior.callRpc("context.analyze", { threadId: "thr_missing" })).rejects.toMatchObject({
      code: "not_found",
    });
    await harness.lifecycle.dispose();
  });

  it("rejects bad input", async () => {
    const { bb, harness } = host(() => []);
    await plugin(bb);
    await expect(harness.behavior.callRpc("context.analyze", { threadId: "" })).rejects.toThrow();
    await harness.lifecycle.dispose();
  });

  it("tracks a running Claude Code thread in the background and forgets deleted ones", async () => {
    const { bb, harness } = host(() => EVENTS);
    await plugin(bb);
    const thread = makeThreadResponse({ id: "thr_bg", providerId: "claude-code" });
    await harness.behavior.emitThreadEvent("experimental_thread.events", { thread, sequence: 1 });
    await new Promise((r) => setTimeout(r, 1800));
    expect(harness.inspection.sdk.callsTo("threads.events.list").length).toBeGreaterThan(0);
    expect(harness.inspection.realtimeSignals).toContainEqual(
      expect.objectContaining({ channel: "thread-updated", payload: { threadId: "thr_bg" } }),
    );

    await harness.behavior.emitThreadEvent("thread.deleted", { thread });
    const before = harness.inspection.sdk.callsTo("threads.events.list").length;
    const other = makeThreadResponse({ id: "thr_other", providerId: "codex" });
    await harness.behavior.emitThreadEvent("experimental_thread.events", { thread: other, sequence: 1 });
    await new Promise((r) => setTimeout(r, 1800));
    expect(harness.inspection.sdk.callsTo("threads.events.list").length).toBe(before);
    await harness.lifecycle.dispose();
  });
});

// ---- review fixes ----

function cmdEvents(count: number, turnId = "t1"): LensEvent[] {
  const out: LensEvent[] = [{ seq: 1, type: "turn/started", createdAt: 1, scope: { kind: "turn", turnId }, data: {} }];
  for (let i = 2; i <= count; i++) {
    out.push({
      seq: i,
      type: "item/completed",
      createdAt: i,
      scope: { kind: "turn", turnId },
      data: { item: { type: "commandExecution", id: `c${i}`, command: "ls", aggregatedOutput: "" } },
    });
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("review fixes: server", () => {
  it("9. refuses thread ids that are not thr_*", async () => {
    const { bb, harness } = host(() => []);
    await plugin(bb);
    await expect(harness.behavior.callRpc("context.analyze", { threadId: "../../x" })).rejects.toThrow();
    await expect(harness.behavior.callRpc("context.analyze", { threadId: "thr_ABC" })).rejects.toThrow();
    await harness.lifecycle.dispose();
  });

  it("6. never runs one thread in two background slots and re-runs it once when it changed meanwhile", async () => {
    const started: string[] = [];
    let inFlightA = 0;
    let maxInFlightA = 0;
    const { bb, harness } = createFakePluginHost({
      pluginId: "context-lens",
      sdk: {
        threads: {
          events: {
            list: async (args: ListArgs) => {
              started.push(args.threadId);
              if (args.threadId === "thr_a") {
                inFlightA += 1;
                maxInFlightA = Math.max(maxInFlightA, inFlightA);
                await sleep(300);
                inFlightA -= 1;
              }
              return [];
            },
          },
          context: async () => ({ usage: null }),
        },
      } as never,
    });
    await plugin(bb, { debounceMs: 20 });
    const a = makeThreadResponse({ id: "thr_a", providerId: "claude-code" });
    const b = makeThreadResponse({ id: "thr_b", providerId: "claude-code" });
    await harness.behavior.emitThreadEvent("experimental_thread.events", { thread: a, sequence: 1 });
    await sleep(60); // A's pass is running now
    await harness.behavior.emitThreadEvent("experimental_thread.events", { thread: a, sequence: 2 });
    await harness.behavior.emitThreadEvent("experimental_thread.events", { thread: b, sequence: 1 });
    await sleep(80);
    expect(started.filter((id) => id === "thr_b")).toHaveLength(1); // B got the free slot at once
    expect(started.filter((id) => id === "thr_a")).toHaveLength(1);
    await sleep(700);
    expect(started.filter((id) => id === "thr_a")).toHaveLength(2); // dirty → exactly one re-run
    expect(maxInFlightA).toBe(1);
    await harness.lifecycle.dispose();
  });

  it("7. stops paging on dispose, aborts the request and saves progress every 20 pages", async () => {
    const events = cmdEvents(3000);
    const signals: (AbortSignal | undefined)[] = [];
    let calls = 0;
    const options = {
      pluginId: "context-lens",
      sdk: {
        threads: {
          events: {
            list: async (args: ListArgs & { signal?: AbortSignal }) => {
              calls += 1;
              signals.push(args.signal);
              await sleep(5);
              return eventsServer(() => events)(args);
            },
          },
          context: async () => ({ usage: null }),
        },
      } as never,
    };
    const { bb, harness } = createFakePluginHost(options);
    await plugin(bb);
    const pending = harness.behavior.callRpc("context.analyze", { threadId: "thr_big" }).catch((e: unknown) => e);
    while (calls < 25) await sleep(5);
    const next = await harness.lifecycle.reload(plugin);
    const callsAtDispose = calls;
    await pending;
    await sleep(50);
    expect(calls - callsAtDispose).toBeLessThanOrEqual(1); // at most the page already in flight
    expect(signals[0]?.aborted).toBe(true);

    let firstAfter: string | undefined;
    next.harness.sdk.stub("threads.events.list", async (args: ListArgs) => {
      firstAfter ??= args.afterSeq ?? "none";
      return eventsServer(() => events)(args);
    });
    const out = (await next.harness.behavior.callRpc("context.analyze", { threadId: "thr_big" })) as { events: number };
    expect(Number(firstAfter)).toBeGreaterThanOrEqual(2000); // resumed from a periodic save
    expect(out.events).toBe(3000);
    await next.harness.lifecycle.dispose();
  });

  it("nit: flags an incomplete read when the page cap is hit, then continues", async () => {
    const events = cmdEvents(450);
    const { bb, harness } = host(() => events);
    await plugin(bb, { maxPagesPerPass: 2 });
    const first = (await harness.behavior.callRpc("context.analyze", { threadId: "thr_cap" })) as { complete: boolean; events: number };
    expect(first).toMatchObject({ complete: false, events: 200 });
    await harness.behavior.callRpc("context.analyze", { threadId: "thr_cap" });
    const third = (await harness.behavior.callRpc("context.analyze", { threadId: "thr_cap" })) as { complete: boolean; events: number };
    expect(third).toMatchObject({ complete: true, events: 450 });
    await harness.lifecycle.dispose();
  });

  it("nit: does not write state back for a thread that turned out deleted", async () => {
    const events = cmdEvents(250);
    let page = 0;
    const { bb, harness } = createFakePluginHost({
      pluginId: "context-lens",
      sdk: {
        threads: {
          events: {
            list: async (args: ListArgs) => {
              page += 1;
              if (page === 2) throw Object.assign(new Error("HTTP 404: Thread not found"), { status: 404 });
              return eventsServer(() => events)(args);
            },
          },
          context: async () => ({ usage: null }),
        },
      } as never,
    });
    await plugin(bb);
    await expect(harness.behavior.callRpc("context.analyze", { threadId: "thr_gone" })).rejects.toMatchObject({ code: "not_found" });
    const row = bb.storage.database().prepare("SELECT count(*) AS n FROM lens_state WHERE thread_id = ?").get("thr_gone") as { n: number };
    expect(row.n).toBe(0);
    await harness.lifecycle.dispose();
  });
});
