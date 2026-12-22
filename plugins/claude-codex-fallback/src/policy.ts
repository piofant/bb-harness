import type { PluginTurnFailedEvent } from "@get-bb/plugin-sdk";

export function fallbackReason(event: Pick<PluginTurnFailedEvent, "errorInfo">): string | null {
  const info = event.errorInfo;
  if (!info) return null;
  if (info.providerCode === "verification_required") return "Claude требует проверки аккаунта";
  switch (info.category) {
    case "unauthorized": return "Нужен вход в аккаунт";
    case "rate-limit": return "Лимит провайдера";
    case "billing": return "Провайдер недоступен из-за оплаты";
    case "connection-failed":
    case "stream-disconnected":
    case "internal":
    case "overloaded": return "Провайдер временно недоступен";
    default: return null;
  }
}

const HOUR = 60 * 60_000;
const TRANSIENT = 15 * 60_000;
type RateLimits = PluginTurnFailedEvent["rateLimits"];

/**
 * When a failed provider is worth trying again. A blocked limit window with a
 * known reset wins (plus a minute of slack); otherwise an hour for limits and
 * account problems, a quarter of an hour for transient outages.
 */
export function cooldownUntil(category: string | null, rateLimits: RateLimits | undefined, now = Date.now()): number {
  const resets = (rateLimits?.windows ?? [])
    .filter(w => w.status === "blocked" && typeof w.resetsAtMs === "number")
    .map(w => w.resetsAtMs as number);
  if (resets.length) return Math.max(...resets) + 60_000;
  if (category === "rate-limit" || category === "billing" || category === "unauthorized" || rateLimits?.status === "blocked") return now + HOUR;
  return now + TRANSIENT;
}

const UNIT_MS: Record<string, number> = {day: 24 * HOUR, hour: HOUR, minute: 60_000, second: 1000};

const UNPARSED_QUOTA_PAUSE = 3 * HOUR;

/**
 * Antigravity reports an exhausted quota as text ("Usage Limit Reached … will reset in 2 days,
 * 11 hours." or "… will reset on <date>."); the antigravity-acp wrapper fails the turn with that
 * text as the error, which BB records as a provider error without a category. The provider is
 * worth trying again after the stated reset, counted from when the error was recorded. Google
 * rounds the delay down to its smallest shown unit, so one such unit is added: coming back before
 * the reset would cost the chat another round of threads. Without a readable time: three hours.
 */
export function quotaFailure(text: string, observedAt = Date.now()): {reason: string; until: number} | null {
  if (!/Usage Limit Reached/.test(text)) return null;
  const reason = "Кончилась квота Gemini";
  const reset = /reset in ([^\n]+?)(?:\.(?=\s|$)|$)/m.exec(text)?.[1] ?? "";
  let ms = 0, smallest = 0;
  for (const [, n, unit] of reset.matchAll(/(\d+(?:\.\d+)?)\s*(day|hour|minute|second)s?/gi)) {
    const unitMs = UNIT_MS[unit!.toLowerCase()]!;
    ms += Number(n) * unitMs;
    smallest = smallest ? Math.min(smallest, unitMs) : unitMs;
  }
  if (ms > 0) return {reason, until: observedAt + ms + Math.max(smallest, 60_000)};
  const on = /reset on ([^\n]+?)\.?$/m.exec(text)?.[1];
  const at = on ? Date.parse(on) : NaN;
  if (Number.isFinite(at) && at > observedAt) return {reason, until: at + 60_000};
  return {reason, until: observedAt + UNPARSED_QUOTA_PAUSE};
}

/** Which new failed chats the settings connect automatically. Gemini threads started by another agent are left to that agent. */
export function autoEnrollAllowed(settings: {autoEnrollClaude?: boolean; autoEnrollAntigravity?: boolean}, thread: {providerId: string; parentThreadId: string | null}): boolean {
  if (thread.providerId === "claude-code") return settings.autoEnrollClaude === true;
  if (thread.providerId === "acp-antigravity") return settings.autoEnrollAntigravity === true && thread.parentThreadId === null;
  return false;
}

/** Network hiccups between the plugin and BB: retry on the next pass instead of blocking the chat. */
export function isTransientError(message: string): boolean {
  return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|socket hang up|network|timed? ?out|HTTP 5\d\d|\b50[234]\b/i.test(message);
}
