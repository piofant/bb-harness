import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export interface SteerEntry {
  clientRequestId: string;
  text: string;
  createdAt: number;
}

export type SteerAckVia = "hook" | "wrapper";

const SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;
export const DEFAULT_STALE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function validateSessionId(sessionId: unknown): sessionId is string {
  if (typeof sessionId !== "string" || sessionId.length === 0) return false;
  if (sessionId === "." || sessionId === "..") return false;
  return SESSION_ID_RE.test(sessionId);
}

export function resolveGeminiHome(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.GEMINI_HOME?.trim();
  if (explicit) return explicit;
  const home = env.HOME?.trim() || os.homedir();
  return path.join(home, ".gemini");
}

export function resolveSteerQueueDir(geminiHome: string = resolveGeminiHome()): string {
  return path.join(geminiHome, "config", "bb-steer-queue");
}

export function getQueuePath(sessionId: string, queueDir: string): string {
  if (!validateSessionId(sessionId)) {
    throw new Error(`Invalid sessionId for steer queue: ${String(sessionId)}`);
  }
  return path.join(queueDir, `${sessionId}.jsonl`);
}

export function getAckPath(sessionId: string, queueDir: string): string {
  if (!validateSessionId(sessionId)) {
    throw new Error(`Invalid sessionId for steer ack: ${String(sessionId)}`);
  }
  return path.join(queueDir, `${sessionId}.ack.jsonl`);
}

function ensureQueueDir(queueDir: string): void {
  fs.mkdirSync(queueDir, { recursive: true, mode: 0o700 });
}

export function enqueueSteer(sessionId: string, entry: SteerEntry, queueDir: string): void {
  const queuePath = getQueuePath(sessionId, queueDir);
  ensureQueueDir(queueDir);
  const line =
    JSON.stringify({
      clientRequestId: entry.clientRequestId,
      text: entry.text,
      createdAt: entry.createdAt,
    }) + "\n";
  fs.appendFileSync(queuePath, line, { encoding: "utf8", mode: 0o600 });
}

export function drainSteers(sessionId: string, queueDir: string): SteerEntry[] {
  if (!validateSessionId(sessionId)) return [];
  const queuePath = path.join(queueDir, `${sessionId}.jsonl`);
  if (!fs.existsSync(queuePath)) return [];

  const nonce = crypto.randomBytes(6).toString("hex");
  const drainingPath = path.join(queueDir, `${sessionId}.draining.${process.pid}.${nonce}.jsonl`);
  try {
    fs.renameSync(queuePath, drainingPath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return [];
    throw err;
  }

  let raw = "";
  try {
    raw = fs.readFileSync(drainingPath, "utf8");
  } finally {
    try {
      fs.unlinkSync(drainingPath);
    } catch {}
  }

  const entries: SteerEntry[] = [];
  for (const line of raw.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.clientRequestId === "string" &&
        typeof parsed.text === "string" &&
        typeof parsed.createdAt === "number"
      ) {
        entries.push({
          clientRequestId: parsed.clientRequestId,
          text: parsed.text,
          createdAt: parsed.createdAt,
        });
      }
    } catch {
      // Skip malformed line
    }
  }
  return entries;
}

export function appendAck(
  sessionId: string,
  clientRequestIds: readonly string[],
  queueDir: string,
  via: SteerAckVia = "hook",
  acceptedAt: number = Date.now(),
): void {
  if (clientRequestIds.length === 0) return;
  const ackPath = getAckPath(sessionId, queueDir);
  ensureQueueDir(queueDir);
  const payload =
    clientRequestIds
      .map((clientRequestId) => JSON.stringify({ clientRequestId, via, acceptedAt }))
      .join("\n") + "\n";
  fs.appendFileSync(ackPath, payload, { encoding: "utf8", mode: 0o600 });
}

export function readAckedIds(sessionId: string, queueDir: string): Set<string> {
  const result = new Set<string>();
  if (!validateSessionId(sessionId)) return result;
  const ackPath = path.join(queueDir, `${sessionId}.ack.jsonl`);
  let raw = "";
  try {
    raw = fs.readFileSync(ackPath, "utf8");
  } catch {
    return result;
  }
  for (const line of raw.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && typeof parsed.clientRequestId === "string") {
        result.add(parsed.clientRequestId);
      }
    } catch {}
  }
  return result;
}

export function clearSessionQueue(sessionId: string, queueDir: string): void {
  if (!validateSessionId(sessionId)) return;
  for (const suffix of [".jsonl", ".ack.jsonl"]) {
    try {
      fs.unlinkSync(path.join(queueDir, `${sessionId}${suffix}`));
    } catch {}
  }
  const drainingPrefix = `${sessionId}.draining.`;
  try {
    for (const name of fs.readdirSync(queueDir)) {
      if (name.startsWith(drainingPrefix) && name.endsWith(".jsonl")) {
        try {
          fs.unlinkSync(path.join(queueDir, name));
        } catch {}
      }
    }
  } catch {}
}

export function pruneStaleQueueFiles(
  queueDir: string,
  maxAgeMs: number = DEFAULT_STALE_MAX_AGE_MS,
): void {
  let names: string[];
  try {
    names = fs.readdirSync(queueDir);
  } catch {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const fullPath = path.join(queueDir, name);
    try {
      const st = fs.statSync(fullPath);
      if (st.isFile() && st.mtimeMs < cutoff) {
        fs.unlinkSync(fullPath);
      }
    } catch {}
  }
}

function joinSteerTexts(entries: readonly SteerEntry[]): string {
  if (entries.length === 1) return entries[0].text;
  return entries.map((e, i) => `[${i + 1}] ${e.text}`).join("\n\n");
}

export function formatSteerReason(entries: readonly SteerEntry[]): string {
  return (
    "[Mid-turn message from the user — this tool call was paused (not executed) so you can read the user's message first. " +
    "After reading it, adjust your plan or re-run the tool call if it is still needed:]\n\n" +
    joinSteerTexts(entries)
  );
}

export function formatSteerFollowupPrompt(entries: readonly SteerEntry[]): string {
  return joinSteerTexts(entries);
}
