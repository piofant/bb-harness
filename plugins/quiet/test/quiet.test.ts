import { describe, expect, it } from "vitest";
import {
  board,
  desiredVisibility,
  DONE_GRACE_MS,
  FORGET_AFTER_MS,
  isWorker,
  plan,
  prune,
  relTime,
  SETTLE_AFTER_MS,
  stateOf,
  type Managed,
  type QuietThread,
} from "../lib/quiet";

const NOW = Date.UTC(2026, 11, 10, 22, 0, 0);
const MIN = 60_000;
const CREATED = NOW - 60 * MIN;

/** A child thread as bb reports it: read at spawn, attention never raised. */
function t(over: Partial<QuietThread> = {}): QuietThread {
  return {
    id: "thr_w",
    title: "Рабочий",
    status: "idle",
    parentThreadId: "thr_p",
    archivedAt: null,
    visibility: "visible",
    originPluginId: null,
    lastReadAt: CREATED + 50,
    latestAttentionAt: CREATED + 20,
    createdAt: CREATED,
    updatedAt: NOW - 10 * MIN,
    hasPendingInteraction: false,
    ...over,
  };
}
const rec = (over: Partial<Managed> = {}): Managed => ({ applied: "hidden", since: CREATED, ...over });

describe("stateOf", () => {
  it("a pending question wins over running", () => {
    expect(stateOf(t({ status: "active", hasPendingInteraction: true }), rec())).toBe("asks");
  });
  it("running statuses are working", () => {
    for (const status of ["active", "starting", "pending", "stopping"]) {
      expect(stateOf(t({ status }), rec())).toBe("working");
    }
  });
  // Live finding: an agent backgrounds `sleep`, ends its turn, and is woken later.
  it("an idle thread with background work running is still working", () => {
    expect(stateOf(t({ activity: { activeBackgroundCommandCount: 1 } }), rec({ endedAt: NOW - MIN }))).toBe("working");
    expect(stateOf(t({ activity: { activeBackgroundAgentCount: 1 } }), rec({ endedAt: NOW - MIN }))).toBe("working");
    expect(stateOf(t({ activity: { activeBackgroundCommandCount: 0 } }), rec({ endedAt: NOW - MIN }))).toBe("done");
  });
  // Live finding: Claude Code backgrounds `sleep`, bb marks it completed, the turn ends, the agent wakes later.
  it("a turn that just ended stays working for the grace period, then is done", () => {
    expect(stateOf(t(), rec({ endedAt: NOW - 10_000 }), NOW)).toBe("working");
    expect(stateOf(t(), rec({ endedAt: NOW - DONE_GRACE_MS }), NOW)).toBe("done");
    expect(stateOf(t(), rec({ endedAt: NOW - 10_000, failed: true }), NOW)).toBe("failed");
    expect(stateOf(t({ hasPendingInteraction: true }), rec({ endedAt: NOW - 10_000 }), NOW)).toBe("asks");
  });
  // Live finding: bb does not raise a child's attention when its turn ends.
  it("a child whose turn ended after the last read is done, even with attention unchanged", () => {
    expect(stateOf(t(), rec({ endedAt: NOW - 2 * MIN }))).toBe("done");
  });
  it("a failed turn is failed until read", () => {
    expect(stateOf(t(), rec({ endedAt: NOW - 2 * MIN, failed: true }))).toBe("failed");
    expect(stateOf(t({ status: "error" }), rec({ endedAt: NOW - 2 * MIN }))).toBe("failed");
    expect(stateOf(t({ lastReadAt: NOW - MIN }), rec({ endedAt: NOW - 2 * MIN, failed: true }))).toBe("settled");
  });
  it("root threads use bb's own attention", () => {
    expect(stateOf(t({ parentThreadId: null, lastReadAt: NOW - 20 * MIN, latestAttentionAt: NOW - 5 * MIN }))).toBe(
      "done",
    );
    expect(stateOf(t({ parentThreadId: null }))).toBe("settled");
  });
});

describe("desiredVisibility", () => {
  it("hides while working, shows when it needs the user", () => {
    expect(desiredVisibility(t({ status: "active" }), rec(), NOW)).toBe("hidden");
    expect(desiredVisibility(t({ hasPendingInteraction: true }), rec(), NOW)).toBe("visible");
    expect(desiredVisibility(t(), rec({ endedAt: NOW - MIN, failed: true }), NOW)).toBe("visible");
    expect(desiredVisibility(t(), rec({ endedAt: NOW - MIN }), NOW)).toBe("visible");
  });
  it("a settled worker nobody looked at lately is hidden", () => {
    expect(desiredVisibility(t(), rec(), NOW)).toBe("hidden");
  });
  it("does not hide a thread the user is in (opened or wrote to it lately)", () => {
    const seen = rec({ seenAt: NOW - 2 * MIN });
    expect(desiredVisibility(t({ status: "active" }), seen, NOW)).toBeNull();
    expect(desiredVisibility(t({ lastReadAt: NOW - 2 * MIN }), seen, NOW)).toBeNull();
    expect(desiredVisibility(t({ status: "active" }), rec({ seenAt: NOW - SETTLE_AFTER_MS }), NOW)).toBe("hidden");
  });
  it("leaves archived and deleted threads alone", () => {
    expect(desiredVisibility(t({ status: "active", archivedAt: NOW }), rec(), NOW)).toBeNull();
    expect(desiredVisibility(t({ status: "active", deletedAt: NOW }), rec(), NOW)).toBeNull();
  });
});

describe("isWorker", () => {
  it("children made by agents or the user", () => {
    expect(isWorker(t())).toBe(true);
    expect(isWorker(t({ parentThreadId: null }))).toBe(false);
    expect(isWorker(t({ originPluginId: "agents" }))).toBe(false);
  });
});

describe("plan", () => {
  it("hides a fresh running worker", () => {
    expect(plan(t({ status: "active" }), rec({ applied: null }), NOW)).toEqual({ kind: "set", visibility: "hidden" });
  });
  it("does nothing when already right", () => {
    expect(plan(t({ status: "active", visibility: "hidden" }), rec(), NOW)).toEqual({ kind: "none" });
  });
  it("shows a hidden worker that asks", () => {
    expect(plan(t({ visibility: "hidden", hasPendingInteraction: true }), rec(), NOW)).toEqual({
      kind: "set",
      visibility: "visible",
    });
  });
  it("a worker spawned hidden by an agent is shown when it asks", () => {
    expect(plan(t({ visibility: "hidden", hasPendingInteraction: true }), rec({ applied: null }), NOW)).toEqual({
      kind: "set",
      visibility: "visible",
    });
  });
  it("hides a finished worker again once it was read and the grace passed", () => {
    const r = rec({ applied: "visible", endedAt: NOW - 30 * MIN, seenAt: NOW - 20 * MIN });
    expect(plan(t({ lastReadAt: NOW - 20 * MIN }), r, NOW)).toEqual({ kind: "set", visibility: "hidden" });
  });
  it("releases a thread whose visibility the user changed", () => {
    expect(plan(t({ status: "active", visibility: "visible" }), rec({ applied: "hidden" }), NOW)).toEqual({
      kind: "release",
    });
  });
  it("never touches a released thread", () => {
    expect(plan(t({ status: "active" }), rec({ applied: "visible", released: true }), NOW)).toEqual({ kind: "none" });
  });
});

describe("prune", () => {
  it("keeps found and recently active records, drops released and long-gone ones", () => {
    const m: Record<string, Managed> = {
      found: rec({ since: NOW - 2 * FORGET_AFTER_MS }),
      archivedRecently: rec({ since: NOW - MIN }),
      gone: rec({ since: NOW - 2 * FORGET_AFTER_MS }),
      released: rec({ released: true, since: NOW - MIN }),
    };
    expect(prune(m, new Set(["found"]), NOW).sort()).toEqual(["gone", "released"]);
  });
});

describe("board", () => {
  const parent = t({ id: "thr_p", parentThreadId: null, title: "10.12 | оркестратор | сервер", status: "active" });
  it("sorts threads onto shelves with the parent's clean title", () => {
    const m: Record<string, Managed> = {
      a: rec(),
      f: rec({ endedAt: NOW - MIN, failed: true }),
      d: rec({ endedAt: NOW - MIN }),
      w: rec(),
      s: rec({ seenAt: NOW - 30 * MIN }),
    };
    const b = board(
      [
        parent,
        t({ id: "a", hasPendingInteraction: true }),
        t({ id: "f" }),
        t({ id: "d" }),
        t({ id: "w", status: "active", visibility: "hidden" }),
        t({ id: "s", visibility: "hidden" }),
      ],
      m,
      NOW,
    );
    expect(b.asks.map((r) => r.id)).toEqual(["a"]);
    expect(b.failed.map((r) => r.id)).toEqual(["f"]);
    expect(b.done.map((r) => r.id)).toEqual(["d"]);
    expect(b.working.map((r) => r.id).sort()).toEqual(["thr_p", "w"]);
    expect(b.settled.map((r) => r.id)).toEqual(["s"]);
    expect(b.asks[0]!.parentTitle).toBe("оркестратор");
  });
  it("drops old unread failures, archived threads and unmanaged hidden threads", () => {
    const old = NOW - 10 * 24 * 60 * MIN;
    const b = board(
      [
        t({ id: "old", parentThreadId: null, status: "error", lastReadAt: null, latestAttentionAt: old, updatedAt: old }),
        t({ id: "arch", status: "active", archivedAt: NOW }),
        t({ id: "helper", status: "active", visibility: "hidden" }),
      ],
      {},
      NOW,
    );
    expect([...b.failed, ...b.done, ...b.working].map((r) => r.id)).toEqual([]);
  });
  it("lists settled threads only for managed, non-released workers", () => {
    const b = board(
      [t({ id: "mine" }), t({ id: "other" }), t({ id: "rel" })],
      { mine: rec(), rel: rec({ released: true }) },
      NOW,
    );
    expect(b.settled.map((r) => r.id)).toEqual(["mine"]);
  });
});

describe("relTime", () => {
  it("picks the largest unit", () => {
    expect(relTime(NOW - 30_000, NOW)).toBe("сейчас");
    expect(relTime(NOW - 5 * MIN, NOW)).toBe("5 мин");
    expect(relTime(NOW - 3 * 60 * MIN, NOW)).toBe("3 ч");
    expect(relTime(NOW - 2 * 24 * 60 * MIN, NOW)).toBe("2 д");
  });
});
