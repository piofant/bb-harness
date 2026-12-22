// Pure routing policy: which provider/model one message should run on.
// No bb or process access here, so tests exercise it directly.

export type TaskKind = "code" | "text" | "other";
export type ScopeKind = "new-thread" | "thread";
export type Source = "explicit" | "classifier" | "heuristic";

export interface Assessment {
  difficulty: number; // 0..100
  kind: TaskKind;
  reason: string;
}

export interface PolicySettings {
  sonnetBelow: number;
  /** Texts for people go to Sonnet only when they are this trivial. */
  textSonnetBelow: number;
  codexBelow: number;
  opusModel: string;
  sonnetModel: string;
  codexModel: string;
  codexReasoning: string;
  codexLightModel: string;
  codexLightReasoning: string;
}

export const DEFAULT_POLICY: PolicySettings = {
  sonnetBelow: 40,
  textSonnetBelow: 20,
  codexBelow: 70,
  opusModel: "claude-opus-5-5",
  sonnetModel: "claude-sonnet-5-5",
  codexModel: "gpt-6.1-sol",
  codexReasoning: "high",
  codexLightModel: "gpt-6-luna",
  codexLightReasoning: "medium",
};

export interface Choice {
  providerId: string;
  model: string;
  reasoningLevel?: string;
  label: string;
}

export interface Decision {
  /** Set by the server for each decide call. */
  id?: string;
  /** null: leave the composer's pickers as they are. */
  choice: Choice | null;
  difficulty: number | null;
  kind: TaskKind | null;
  reason: string;
  source: Source | "skipped";
}

export type ExplicitTarget = "codex" | "opus" | "sonnet";

const LETTER = "\\p{L}\\p{N}_";
const NOT_LETTER = `(?:^|[^${LETTER}])`;
const END = `(?=$|[^${LETTER}])`;
// Imperatives only: "пишет", "делал", "использует" are questions about a model, not requests.
const IMPERATIVE =
  "(?:сделай|делай|реализуй|реализовывай|напиши|пиши|запусти|отдай|отдавай|используй|возьми|делегируй|переключи(?:сь)?|давай|use|delegate|switch)";
// Words allowed between the verb and the model: "реализуй это кодексом", "делай через кодекс", "switch to opus".
const FILLER = "(?:это|его|её|ее|их|через|на|с|все|всё|ток|только|пожалуйста|to)";
const TARGET = "(кодекс(?:ом|у)?|codex|опус(?:ом|е)?|opus|соннет(?:ом|е)?|sonnet)";
const FORWARD_RE = new RegExp(
  `${NOT_LETTER}(не\\s+)?${IMPERATIVE}(?:\\s+${FILLER}){0,2}\\s+${TARGET}${END}`,
  "giu",
);
// "кодексом сделай"
const BACKWARD_RE = new RegExp(`${NOT_LETTER}(кодексом|опусом|соннетом)\\s+(не\\s+)?${IMPERATIVE}${END}`, "giu");

function targetOf(name: string): ExplicitTarget {
  const n = name.toLowerCase();
  if (n.startsWith("кодекс") || n === "codex") return "codex";
  if (n.startsWith("опус") || n === "opus") return "opus";
  return "sonnet";
}

/** The model the user asks for by name, or null. A negated request ("не делай кодексом") does not count. */
export function explicitTarget(text: string): ExplicitTarget | null {
  for (const m of text.matchAll(FORWARD_RE)) {
    if (!m[1] && m[2]) return targetOf(m[2]);
  }
  for (const m of text.matchAll(BACKWARD_RE)) {
    if (m[1] && !m[2]) return targetOf(m[1]);
  }
  return null;
}

/**
 * Whether an explicit request may change the model. In a Claude thread "сделай кодексом" asks the
 * agent to delegate, so it must not switch the provider (that would hand the chat to a new thread).
 */
export function explicitApplies(scope: ScopeKind, currentProvider: string | null, explicit: ExplicitTarget | null): boolean {
  if (explicit === null) return false;
  if (scope === "new-thread") return true;
  return currentProvider === "claude-code" && explicit !== "codex";
}

// "у кодекса кончились лимиты", "без кодекса", "не кодексом", "делай сам": keep Codex out.
const AVOID_CODEX_RE = new RegExp(
  [
    `(?:^|[^${LETTER}])(?:без|не)\\s+(?:кодекс\\p{L}*|codex)`,
    `(?:кодекс\\p{L}*|codex)(?:\\s+[${LETTER}]+){0,2}\\s+(?:лимит|кончил|законч|выжрал|упал|недоступ|не\\s+работ)`,
    `(?:^|[^${LETTER}])(?:делай|сделай)\\s+сам`,
  ].join("|"),
  "iu",
);

export function avoidsCodex(text: string): boolean {
  return AVOID_CODEX_RE.test(text);
}

function opus(p: PolicySettings): Choice {
  return { providerId: "claude-code", model: p.opusModel, label: "Opus" };
}
function sonnet(p: PolicySettings): Choice {
  return { providerId: "claude-code", model: p.sonnetModel, label: "Sonnet" };
}
function codex(p: PolicySettings): Choice {
  return { providerId: "codex", model: p.codexModel, reasoningLevel: p.codexReasoning, label: "Codex" };
}
function codexLight(p: PolicySettings): Choice {
  return {
    providerId: "codex",
    model: p.codexLightModel,
    reasoningLevel: p.codexLightReasoning,
    label: "Codex light",
  };
}

/** Providers whose threads this plugin re-routes message by message. */
export function supportsThreadProvider(providerId: string | null | undefined): boolean {
  return providerId === "claude-code" || providerId === "codex";
}

/**
 * Pick the target for one message. In a thread the provider never changes:
 * a provider switch there would hand the conversation off to a new thread.
 */
export function choose(args: {
  scope: ScopeKind;
  currentProvider: string | null;
  explicit: ExplicitTarget | null;
  assessment: Assessment | null;
  policy: PolicySettings;
  noCodex?: boolean;
}): Choice | null {
  const { scope, currentProvider, explicit, assessment, policy, noCodex = false } = args;
  const d = assessment?.difficulty ?? 50;
  const kind = assessment?.kind ?? "other";
  const easyBelow = kind === "text" ? Math.min(policy.sonnetBelow, policy.textSonnetBelow) : policy.sonnetBelow;

  if (scope === "thread") {
    if (currentProvider === "claude-code") {
      if (explicit === "opus") return opus(policy);
      if (explicit === "sonnet") return sonnet(policy);
      return d < easyBelow ? sonnet(policy) : opus(policy);
    }
    if (currentProvider === "codex") {
      return d < policy.sonnetBelow ? codexLight(policy) : codex(policy);
    }
    return null;
  }

  if (explicit === "codex") return codex(policy);
  if (explicit === "opus") return opus(policy);
  if (explicit === "sonnet") return sonnet(policy);
  if (d < easyBelow) return sonnet(policy);
  if (kind === "code" && d < policy.codexBelow && !noCodex) return codex(policy);
  return opus(policy);
}

const HARD_WORDS =
  /(спроектир|архитектур|миграц|рефактор|почему|разбер|отлад|дебаг|баг|безопасн|прод(?![\p{L}])|продакшн|выкат|деплой|исследу|сравни|стратеги|design|architect|migrat|debug|security|investigat)/iu;
const CODE_WORDS =
  /(\.(py|ts|tsx|js|go|rs|sql|sh|yaml|json)\b|функци|класс(?!н)|тест|pytest|код|скрипт|репозитор|коммит|ветк|плагин|api|endpoint|commit|bug|refactor|function|deploy)/iu;
const TEXT_WORDS = /(текст|пост(?!ав)|письм|сообщени|перепиши|переведи|резюме|статью|абзац|док(?![\p{L}])|описани)/iu;

/** Used when the classifier is unavailable. Starts mid-scale so an outage does not silently push everything to Sonnet. */
export function heuristicAssessment(text: string): Assessment {
  const trimmed = text.trim();
  let difficulty = 45;
  if (HARD_WORDS.test(trimmed)) difficulty += 35;
  if (trimmed.length > 600) difficulty += 20;
  else if (trimmed.length > 200) difficulty += 10;
  if (trimmed.length < 40 && !HARD_WORDS.test(trimmed)) difficulty -= 20;
  difficulty = Math.max(0, Math.min(100, difficulty));
  const kind: TaskKind = CODE_WORDS.test(trimmed) ? "code" : TEXT_WORDS.test(trimmed) ? "text" : "other";
  return { difficulty, kind, reason: "оценка по словам (классификатор недоступен)" };
}

/** Accept the classifier's JSON only when every field is in range. */
export function parseAssessment(value: unknown): Assessment | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  const difficulty = v.difficulty;
  const kind = v.kind;
  if (typeof difficulty !== "number" || !Number.isFinite(difficulty) || difficulty < 0 || difficulty > 100) return null;
  if (kind !== "code" && kind !== "text" && kind !== "other") return null;
  const reason = typeof v.reason === "string" ? v.reason.trim().slice(0, 200) : "";
  return { difficulty: Math.round(difficulty), kind, reason };
}
