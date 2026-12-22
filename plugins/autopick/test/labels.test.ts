import { describe, expect, it } from "vitest";
import { bindToRequest, chipText, labelForMessage, prettyModel, type PickLabel } from "../labels";

const label = (decidedAt: number, sentAt: number, over: Partial<PickLabel> = {}): PickLabel => ({
  decidedAt,
  sentAt,
  providerId: "claude-code",
  model: "claude-opus-5-5",
  difficulty: 55,
  reason: "r",
  source: "classifier",
  ...over,
});

describe("prettyModel", () => {
  it.each([
    ["claude-opus-5-5", "Opus 5.5"],
    ["claude-sonnet-5-5", "Sonnet 5.5"],
    ["claude-opus-4-8", "Opus 4.8"],
    ["claude-sonnet-5", "Sonnet 5"],
    ["gpt-6.1-sol", "GPT-6.1 Sol"],
    ["gpt-6-luna", "GPT-6 Luna"],
    ["default", "default"],
  ])("%s → %s", (id, want) => expect(prettyModel(id)).toBe(want));
});

describe("chipText", () => {
  it("Claude with score", () => expect(chipText(label(0, 0))).toBe("Opus 5.5 · 55/100"));
  it("Codex shows reasoning", () =>
    expect(chipText(label(0, 0, { providerId: "codex", model: "gpt-6.1-sol", reasoningLevel: "high", difficulty: 45 }))).toBe("GPT-6.1 Sol high · 45/100"));
  it("explicit request", () => expect(chipText(label(0, 0, { difficulty: null, source: "explicit" }))).toBe("Opus 5.5 · по просьбе"));
});

describe("labelForMessage", () => {
  const picks = [label(1_000, 5_000, { model: "claude-sonnet-5-5" }), label(60_000, 64_000)];
  it("matches the message created between pick and send", () => expect(labelForMessage(picks, 4_000)?.model).toBe("claude-sonnet-5-5"));
  it("tolerates the message landing just after the send", () => expect(labelForMessage(picks, 65_500)?.model).toBe("claude-opus-5-5"));
  it("a plain Enter message later gets no chip", () => expect(labelForMessage(picks, 120_000)).toBeNull());
  it("a message before any pick gets no chip", () => expect(labelForMessage(picks, -1)).toBeNull());
  it("overlapping windows: the latest pick wins", () =>
    expect(labelForMessage([label(1_000, 9_000, { model: "a" }), label(8_000, 9_500, { model: "b" })], 9_000)?.model).toBe("b"));
  it("no labels", () => expect(labelForMessage([], 1)).toBeNull());
});

describe("seq-bound labels (review: plain Enter right after Авто)", () => {
  const bound = [label(1_000, 5_000, { seq: 24 })];
  it("the auto message gets its chip", () => expect(labelForMessage(bound, 4_000, 24)?.seq).toBe(24));
  it("a plain Enter message a second later gets none", () => expect(labelForMessage(bound, 6_000, 30)).toBeNull());
  it("even inside the old time window", () => expect(labelForMessage(bound, 4_500, 25)).toBeNull());
});

describe("bindToRequest", () => {
  const req = (seq: number, createdAt: number, initiator = "user") => ({ seq, createdAt, initiator, model: "m", reasoningLevel: null });
  it("earliest user request after the pick", () =>
    expect(bindToRequest(1_000, [req(30, 9_000), req(24, 2_000), req(10, -500)], new Set())?.seq).toBe(24));
  it("skips seqs that already carry a label", () => expect(bindToRequest(1_000, [req(24, 2_000), req(30, 3_000)], new Set([24]))?.seq).toBe(30));
  it("ignores system and agent messages", () => expect(bindToRequest(1_000, [req(24, 2_000, "system")], new Set())).toBeNull());
  it("nothing after the pick", () => expect(bindToRequest(10_000, [req(24, 2_000)], new Set())).toBeNull());
});
