// Which auto pick belongs to which user message. Pure, so tests cover it directly.

export interface PickLabel {
  /** Event seq of the user message this pick went out with (bb's messageSeq). */
  seq?: number;
  /** When the pick was made (ms). The message is created after this. */
  decidedAt: number;
  /** When the composer accepted the send or the thread was spawned (ms). */
  sentAt: number;
  providerId: string;
  model: string;
  reasoningLevel?: string;
  difficulty: number | null;
  reason: string;
  source: string;
}

const NAMES: Record<string, string> = {
  "claude-opus-5-5": "Opus 5.5",
  "claude-sonnet-5-5": "Sonnet 5.5",
  "claude-haiku-5-5": "Haiku 5.5",
  "claude-fable-5-2": "Fable 5.2",
};

/** "claude-opus-5-5" → "Opus 5.5", "gpt-6.1-sol" → "GPT-6.1 Sol". Unknown ids pass through. */
export function prettyModel(model: string): string {
  if (NAMES[model]) return NAMES[model];
  const gpt = /^gpt-([\d.]+)-(\w+)$/i.exec(model);
  if (gpt) return `GPT-${gpt[1]} ${gpt[2].charAt(0).toUpperCase()}${gpt[2].slice(1)}`;
  const claude = /^claude-(\w+)-(\d+)(?:-(\d+))?$/i.exec(model);
  if (claude) return `${claude[1].charAt(0).toUpperCase()}${claude[1].slice(1)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ""}`;
  return model;
}

/** Short chip text: "Opus 5.5 · 55/100". */
export function chipText(label: PickLabel): string {
  const level = label.providerId === "codex" && label.reasoningLevel ? ` ${label.reasoningLevel}` : "";
  const score = label.difficulty !== null ? ` · ${label.difficulty}/100` : label.source === "explicit" ? " · по просьбе" : "";
  return `${prettyModel(label.model)}${level}${score}`;
}

const BEFORE_MS = 1_000;
const AFTER_MS = 2_000;

/**
 * The pick for one user message. A pick bound to a message seq labels only that message. An
 * unbound pick (bb had not stored the message yet) falls back to time: the message appears
 * between the pick and just after the send was accepted; the latest such pick wins.
 */
export function labelForMessage(labels: readonly PickLabel[], createdAt: number, messageSeq?: number): PickLabel | null {
  if (messageSeq !== undefined) {
    const bound = labels.find((label) => label.seq === messageSeq);
    if (bound) return bound;
  }
  let best: PickLabel | null = null;
  for (const label of labels) {
    if (label.seq !== undefined) continue;
    if (createdAt < label.decidedAt - BEFORE_MS || createdAt > label.sentAt + AFTER_MS) continue;
    if (!best || label.decidedAt > best.decidedAt) best = label;
  }
  return best;
}

export interface TurnRequest {
  seq: number;
  createdAt: number;
  initiator: string | null;
  model: string | null;
  reasoningLevel: string | null;
}

/** The user message a pick went out with: the earliest user turn request after the pick not yet labelled. */
export function bindToRequest(decidedAt: number, requests: readonly TurnRequest[], usedSeqs: ReadonlySet<number>): TurnRequest | null {
  const candidates = requests
    .filter((r) => r.initiator === "user" && r.createdAt >= decidedAt - BEFORE_MS && !usedSeqs.has(r.seq))
    .sort((a, b) => a.seq - b.seq);
  return candidates[0] ?? null;
}
