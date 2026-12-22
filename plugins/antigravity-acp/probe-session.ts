// Model discovery starts agy_acp_server.par, opens one session to read the model list and kills
// the server. Antigravity keeps every session on disk (conversations/<id>.db and .meta, brain/<id>),
// so each refresh left an empty conversation behind: ~700 a day, 585 MB by 20.12.2026.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function antigravityHome(env: Record<string, string | undefined> = process.env): string {
  return path.join(env.GEMINI_HOME || path.join(env.HOME || os.homedir(), ".gemini"), "antigravity-acp");
}

/** Deletes the files of a session this plugin opened only to list models. Returns the paths removed. */
export function removeProbeSession(sessionId: unknown, home: string = antigravityHome()): string[] {
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) return [];
  const targets = [
    ...[".db", ".db-shm", ".db-wal", ".meta"].map((ext) => path.join(home, "conversations", sessionId + ext)),
    path.join(home, "brain", sessionId),
  ];
  const removed: string[] = [];
  for (const target of targets) {
    if (!fs.existsSync(target)) continue;
    fs.rmSync(target, { recursive: true, force: true });
    removed.push(target);
  }
  return removed;
}
