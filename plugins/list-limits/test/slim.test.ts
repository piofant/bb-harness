import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, groupLimit, hiddenIndexes, loadMoreAction, readLimits } from "../lib/slim";

describe("hiddenIndexes", () => {
  it("hides rows past the limit", () => {
    expect([...hiddenIndexes(7, 4, new Set(), false)]).toEqual([4, 5, 6]);
  });
  it("keeps the open thread", () => {
    expect([...hiddenIndexes(7, 4, new Set([5]), false)]).toEqual([4, 6]);
  });
  it("does not hide a single row", () => {
    expect(hiddenIndexes(5, 4, new Set(), false).size).toBe(0);
  });
  it("shows everything when expanded", () => {
    expect(hiddenIndexes(20, 4, new Set(), true).size).toBe(0);
  });
});

describe("readLimits", () => {
  it("falls back on bad data", () => {
    expect(readLimits({ getItem: () => "{oops" })).toEqual(DEFAULT_LIMITS);
    expect(readLimits({ getItem: () => null })).toEqual(DEFAULT_LIMITS);
  });
  it("clamps values", () => {
    expect(readLimits({ getItem: () => JSON.stringify({ group: 999, children: 0 }) })).toEqual({ group: 50, children: 1 });
  });
});

describe("loadMoreAction", () => {
  it("presses the idle button", () => {
    expect(loadMoreAction("Load more threads", false)).toBe("click");
  });
  it("waits while a page is loading", () => {
    expect(loadMoreAction("Loading…", true)).toBe("wait");
  });
  it("gives the button back after an error", () => {
    expect(loadMoreAction("Retry loading", false)).toBe("show");
  });
});

describe("groupLimit", () => {
  it("shows 4 when few threads are fresh", () => {
    expect(groupLimit(4, 0)).toBe(4);
    expect(groupLimit(4, 4)).toBe(4);
  });
  it("shows 5 when 5 or more are fresh", () => {
    expect(groupLimit(4, 5)).toBe(5);
    expect(groupLimit(4, 12)).toBe(5);
  });
});
