import { describe, expect, it } from "vitest";
import { buildPrompt, clip } from "../classifier";
import {
  DEFAULT_POLICY as P,
  choose,
  explicitTarget,
  heuristicAssessment,
  parseAssessment,
  supportsThreadProvider,
  avoidsCodex,
  explicitApplies,
} from "../policy";

const a = (difficulty: number, kind: "code" | "text" | "other" = "other") => ({ difficulty, kind, reason: "" });

describe("explicitTarget", () => {
  it.each([
    // requests
    ["сделай кодексом что сэкономить токены", "codex"],
    ["реализовывай кодексом ток чтоб сэкономить токены", "codex"],
    ["снизь визуал ок. реализовывай кодексом ток чтоб сэкономить токены", "codex"],
    ["реализуй это кодексом", "codex"],
    ["Делай кодексом, экономь токены", "codex"],
    ["делай через кодекс", "codex"],
    ["делегируй кодексу", "codex"],
    ["кодексом сделай", "codex"],
    ["давай опусом", "opus"],
    ["use sonnet for this", "sonnet"],
    ["switch to opus", "opus"],
    // questions, mentions, negations (review H1)
    ["не делай кодексом, сделай сам", null],
    ["что пишет кодекс в логах?", null],
    ["почему пишет кодекс ошибку", null],
    ["что делал кодекс вчера", null],
    ["использует ли кодекс MCP?", null],
    ["жалоба на кодекс", null],
    ["посмотри, что ответил на это кодекс", null],
    ["what is wrong with codex", null],
    ["problem with opus output", null],
    ["давай сравним opus и sonnet", null],
    ["почему кодекс упал вчера?", null],
    ["наверно кодекс упал", null],
    ["кодекс и опус — в чём разница", null],
    ["", null],
  ])("%s → %s", (text, want) => {
    expect(explicitTarget(text)).toBe(want);
  });
});

describe("explicitApplies", () => {
  it("new thread: any explicit target", () => expect(explicitApplies("new-thread", null, "codex")).toBe(true));
  it("Claude thread: Opus/Sonnet yes, Codex no", () => {
    expect(explicitApplies("thread", "claude-code", "opus")).toBe(true);
    expect(explicitApplies("thread", "claude-code", "codex")).toBe(false);
  });
  it("Codex thread and no target: no", () => {
    expect(explicitApplies("thread", "codex", "opus")).toBe(false);
    expect(explicitApplies("new-thread", null, null)).toBe(false);
  });
});

describe("choose: new thread", () => {
  const base = { scope: "new-thread" as const, currentProvider: null, explicit: null, policy: P };
  it("easy → Sonnet", () => expect(choose({ ...base, assessment: a(10) })?.model).toBe(P.sonnetModel));
  it("threshold is exclusive: 40 is not easy", () => expect(choose({ ...base, assessment: a(40, "other") })?.model).toBe(P.opusModel));
  it("medium code → Codex", () => {
    const c = choose({ ...base, assessment: a(55, "code") });
    expect(c).toMatchObject({ providerId: "codex", model: P.codexModel, reasoningLevel: P.codexReasoning });
  });
  it("text: Sonnet only when trivial", () => {
    expect(choose({ ...base, assessment: a(15, "text") })?.model).toBe(P.sonnetModel);
    expect(choose({ ...base, assessment: a(30, "text") })?.model).toBe(P.opusModel);
  });
  it("medium text → Opus", () => expect(choose({ ...base, assessment: a(55, "text") })?.model).toBe(P.opusModel));
  it("hard code → Opus", () => expect(choose({ ...base, assessment: a(85, "code") })?.model).toBe(P.opusModel));
  it("explicit beats difficulty", () => expect(choose({ ...base, explicit: "codex", assessment: a(95, "text") })?.providerId).toBe("codex"));
  it("no assessment → middle (Opus for non-code)", () => expect(choose({ ...base, assessment: null })?.model).toBe(P.opusModel));
});

describe("choose: thread keeps its provider", () => {
  it("Claude easy → Sonnet, hard → Opus", () => {
    const base = { scope: "thread" as const, currentProvider: "claude-code", explicit: null, policy: P };
    expect(choose({ ...base, assessment: a(15) })).toMatchObject({ providerId: "claude-code", model: P.sonnetModel });
    expect(choose({ ...base, assessment: a(60, "code") })).toMatchObject({ providerId: "claude-code", model: P.opusModel });
  });
  it("Claude thread ignores an explicit Codex request (no handoff)", () => {
    const c = choose({ scope: "thread", currentProvider: "claude-code", explicit: "codex", assessment: a(80), policy: P });
    expect(c?.providerId).toBe("claude-code");
  });
  it("Codex easy → light, hard → main", () => {
    const base = { scope: "thread" as const, currentProvider: "codex", explicit: null, policy: P };
    expect(choose({ ...base, assessment: a(10) })?.model).toBe(P.codexLightModel);
    expect(choose({ ...base, assessment: a(70) })?.model).toBe(P.codexModel);
  });
  it("other providers are left alone", () => {
    expect(choose({ scope: "thread", currentProvider: "acp-antigravity", explicit: null, assessment: a(90), policy: P })).toBeNull();
    expect(supportsThreadProvider("acp-antigravity")).toBe(false);
    expect(supportsThreadProvider(null)).toBe(false);
  });
});

describe("parseAssessment", () => {
  it("accepts a valid object and rounds", () => expect(parseAssessment({ difficulty: 41.6, kind: "code", reason: " ok " })).toEqual({ difficulty: 42, kind: "code", reason: "ok" }));
  it.each([null, "x", {}, { difficulty: 101, kind: "code" }, { difficulty: -1, kind: "code" }, { difficulty: 5, kind: "poem" }, { difficulty: Number.NaN, kind: "code" }])(
    "rejects %j",
    (v) => expect(parseAssessment(v)).toBeNull(),
  );
  it("missing reason becomes empty", () => expect(parseAssessment({ difficulty: 3, kind: "other" })?.reason).toBe(""));
});

describe("heuristicAssessment", () => {
  it("short plain → easy", () => expect(heuristicAssessment("подними таймаут до 60").difficulty).toBeLessThan(P.sonnetBelow));
  it("medium request is not pushed to Sonnet (review M6)", () =>
    expect(heuristicAssessment("добавь в бота команду /stats с графиком по дням и тестами").difficulty).toBeGreaterThanOrEqual(P.sonnetBelow));
  it("Cyrillic word ends work (review M7)", () => {
    expect(heuristicAssessment("проверь прод").difficulty).toBeGreaterThanOrEqual(P.sonnetBelow);
    expect(heuristicAssessment("обнови док").kind).toBe("text");
    expect(heuristicAssessment("поставь будильник").kind).toBe("other");
    expect(heuristicAssessment("классно вышло").kind).toBe("other");
  });
  it("debugging words → hard", () => expect(heuristicAssessment("разберись, почему падает бот на проде").difficulty).toBeGreaterThanOrEqual(P.sonnetBelow));
  it("code kind", () => expect(heuristicAssessment("поправь функцию в bot.py").kind).toBe("code"));
  it("bounded 0..100", () => {
    const d = heuristicAssessment("спроектируй ".repeat(200)).difficulty;
    expect(d).toBeGreaterThanOrEqual(0);
    expect(d).toBeLessThanOrEqual(100);
  });
});

describe("buildPrompt", () => {
  it("includes previous agent message only when present", () => {
    expect(buildPrompt("го", null)).not.toContain("Последний ответ агента");
    expect(buildPrompt("го", "План: переписать миграцию")).toContain("План: переписать миграцию");
  });
  it("keeps the tail of a long previous message", () => {
    const p = buildPrompt("да", `${"a".repeat(5000)}КОНЕЦ`);
    expect(p).toContain("КОНЕЦ");
    expect(p.length).toBeLessThan(3_200);
  });
});

describe("avoidsCodex", () => {
  it.each([
    ["у кодекса пока выжрались лимиты, делай сам", true],
    ["без кодекса, пожалуйста", true],
    ["не кодексом", true],
    ["codex limit reached? нет, кодекс упал", true],
    ["сделай кодексом", false],
    ["поправь bot.py", false],
  ])("%s → %s", (text, want) => expect(avoidsCodex(text)).toBe(want));
  it("medium code without Codex → Opus", () => {
    expect(choose({ scope: "new-thread", currentProvider: null, explicit: null, assessment: a(55, "code"), policy: P, noCodex: true })?.model).toBe(P.opusModel);
  });
});

describe("clip", () => {
  it("keeps short text", () => expect(clip("  abc ", 10)).toBe("abc"));
  it("keeps head and tail of long text (review L4)", () => {
    const c = clip(`НАЧАЛО${"x".repeat(10_000)}ВОПРОС`, 100);
    expect(c.startsWith("НАЧАЛО")).toBe(true);
    expect(c.endsWith("ВОПРОС")).toBe(true);
    expect(c.length).toBeLessThanOrEqual(100);
  });
});
