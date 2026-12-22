import { describe, expect, it } from "vitest";
import { categoryLabel, formatClock, formatDuration, formatGrowth, formatTokens, plural } from "../lib/format";

describe("formatTokens", () => {
  it.each([
    [0, "0"],
    [850, "850"],
    [5598, "5,6K"],
    [5000, "5K"],
    [9_960, "10K"],
    [148_200, "148K"],
    [999_400, "999K"],
    [999_600, "1M"],
    [1_000_000, "1M"],
    [1_250_000, "1,3M"],
    [-67_885, "−68K"],
  ])("%d → %s", (n, text) => {
    expect(formatTokens(n)).toBe(text);
  });
});

describe("formatGrowth", () => {
  it("signs non-zero values", () => {
    expect(formatGrowth(12_400)).toBe("+12K");
    expect(formatGrowth(-500)).toBe("−500");
    expect(formatGrowth(0)).toBe("0");
  });
});

describe("formatDuration", () => {
  it("uses seconds, minutes, hours", () => {
    expect(formatDuration(42_865)).toBe("43 с");
    expect(formatDuration(206_343)).toBe("3 мин");
    expect(formatDuration(80 * 60_000)).toBe("1 ч 20 мин");
    expect(formatDuration(120 * 60_000)).toBe("2 ч");
  });
});

describe("formatClock", () => {
  it("returns null for missing or invalid input", () => {
    expect(formatClock(null)).toBeNull();
    expect(formatClock("nope")).toBeNull();
    expect(formatClock("2026-12-02T08:19:26.083Z")).toMatch(/^\d{2}:\d{2}$/);
  });
});

describe("plural", () => {
  const forms = ["вызов", "вызова", "вызовов"] as const;
  it.each([
    [1, "вызов"],
    [2, "вызова"],
    [5, "вызовов"],
    [11, "вызовов"],
    [21, "вызов"],
    [112, "вызовов"],
  ])("%d → %s", (n, word) => {
    expect(plural(n, forms)).toBe(word);
  });
});

describe("categoryLabel", () => {
  it("translates known categories and keeps unknown ones", () => {
    expect(categoryLabel("Memory files")).toBe("Файлы памяти");
    expect(categoryLabel("MCP tools (deferred)")).toBe("MCP-инструменты (отложено)");
    expect(categoryLabel("System tools (deferred)")).toBe("Системные инструменты (отложено)");
    expect(categoryLabel("Something new")).toBe("Something new");
  });
});

describe("turnStatusLabel", () => {
  it("translates bb turn statuses", async () => {
    const { turnStatusLabel } = await import("../lib/format");
    expect(turnStatusLabel("completed")).toBeNull();
    expect(turnStatusLabel(null)).toBeNull();
    expect(turnStatusLabel("interrupted")).toBe("прерван");
    expect(turnStatusLabel("failed")).toBe("ошибка");
    expect(turnStatusLabel("weird")).toBeNull();
  });
});
