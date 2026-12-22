import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { resolveGeminiHome } from "./steer-queue.ts";

export const STEER_HOOK_NAME = "bb-antigravity-steer";
export const STEER_HOOK_SCRIPT_FILENAME = "agy-steer-hook.mjs";
const MANIFEST_FILENAME = ".google-antigravity-acp.json";

function shellQuoteIfNeeded(filePath: string): string {
  if (/^[A-Za-z0-9_./:-]+$/u.test(filePath)) return filePath;
  return "'" + filePath.replace(/'/gu, "'\\''") + "'";
}

export function renderSteerHookScript(nodePath: string | null): string {
  const shebang = nodePath ? `#!${nodePath}` : "#!/usr/bin/env node";
  return `${shebang}
// Installed by bb-plugin-google-antigravity-acp for mid-turn steer delivery.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;

function failOpen() {
  process.stdout.write("{}\\n");
}

function resolveGeminiHome() {
  const explicit = process.env.GEMINI_HOME && process.env.GEMINI_HOME.trim();
  if (explicit) return explicit;
  const home = (process.env.HOME && process.env.HOME.trim()) || os.homedir();
  return path.join(home, ".gemini");
}

function isSafeSessionId(id) {
  return typeof id === "string" && id.length > 0 && id !== "." && id !== ".." && SESSION_ID_RE.test(id);
}

function drainSteers(sessionId, queueDir) {
  const queuePath = path.join(queueDir, sessionId + ".jsonl");
  if (!fs.existsSync(queuePath)) return [];
  const nonce = crypto.randomBytes(6).toString("hex");
  const drainingPath = path.join(queueDir, sessionId + ".draining." + process.pid + "." + nonce + ".jsonl");
  try {
    fs.renameSync(queuePath, drainingPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return [];
    throw err;
  }
  let raw = "";
  try {
    raw = fs.readFileSync(drainingPath, "utf8");
  } finally {
    try { fs.unlinkSync(drainingPath); } catch {}
  }
  const entries = [];
  for (const line of raw.split(/\\r?\\n/u)) {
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
        entries.push(parsed);
      }
    } catch {}
  }
  return entries;
}

function appendAck(sessionId, ids, queueDir) {
  if (ids.length === 0) return;
  fs.mkdirSync(queueDir, { recursive: true, mode: 0o700 });
  const ackPath = path.join(queueDir, sessionId + ".ack.jsonl");
  const now = Date.now();
  const payload =
    ids
      .map((clientRequestId) => JSON.stringify({ clientRequestId, via: "hook", acceptedAt: now }))
      .join("\\n") + "\\n";
  fs.appendFileSync(ackPath, payload, { encoding: "utf8", mode: 0o600 });
}

function formatSteerReason(entries) {
  const body =
    entries.length === 1
      ? entries[0].text
      : entries.map((e, i) => "[" + (i + 1) + "] " + e.text).join("\\n\\n");
  return (
    "[Mid-turn message from the user — this tool call was paused (not executed) so you can read the user's message first. " +
    "After reading it, adjust your plan or re-run the tool call if it is still needed:]\\n\\n" +
    body
  );
}

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    failOpen();
    return;
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    failOpen();
    return;
  }
  const sessionId =
    payload?.conversationId ??
    payload?.conversation_id ??
    payload?.sessionId ??
    payload?.session_id;
  if (!isSafeSessionId(sessionId)) {
    failOpen();
    return;
  }

  const queueDir = path.join(resolveGeminiHome(), "config", "bb-steer-queue");
  const entries = drainSteers(sessionId, queueDir);
  if (entries.length === 0) {
    failOpen();
    return;
  }

  appendAck(
    sessionId,
    entries.map((e) => e.clientRequestId),
    queueDir,
  );
  process.stdout.write(
    JSON.stringify({
      decision: "deny",
      reason: formatSteerReason(entries),
    }) + "\\n",
  );
}

main().catch(() => {
  failOpen();
});
`;
}

export function mergeSteerHooksJson(existingRaw: string | null, hookScriptPath: string): string | null {
  let parsed: Record<string, unknown> = {};
  if (existingRaw !== null && existingRaw.trim().length > 0) {
    try {
      const value = JSON.parse(existingRaw);
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return null;
      }
      parsed = value as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  const command = `${shellQuoteIfNeeded(hookScriptPath)} pre-tool`;
  const next: Record<string, unknown> = {
    ...parsed,
    [STEER_HOOK_NAME]: {
      PreToolUse: [
        {
          matcher: ".*",
          hooks: [
            {
              type: "command",
              command,
              timeout: 10,
            },
          ],
        },
      ],
    },
  };
  return JSON.stringify(next, null, 2) + "\n";
}

export interface ResolveNodePathOptions {
  explicitNodePath?: string | null;
  installDir?: string;
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  skipDefaultManifest?: boolean;
}

export function resolveNodePathForHook(options: ResolveNodePathOptions = {}): string | null {
  if (options.explicitNodePath && options.explicitNodePath.trim()) {
    return options.explicitNodePath.trim();
  }
  const env = options.env ?? process.env;
  const envNode = env.ANTIGRAVITY_NODE_PATH?.trim();
  if (envNode && fs.existsSync(envNode)) {
    return envNode;
  }

  const candidates = [
    options.installDir ? path.join(options.installDir, MANIFEST_FILENAME) : null,
    options.skipDefaultManifest
      ? null
      : path.join(os.homedir(), ".local", "opt", "agy-acp-server", MANIFEST_FILENAME),
  ].filter((p): p is string => Boolean(p));

  for (const manifestPath of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (typeof parsed?.nodePath === "string" && parsed.nodePath.trim() && fs.existsSync(parsed.nodePath)) {
        return parsed.nodePath.trim();
      }
    } catch {}
  }

  const execPath = options.execPath ?? process.execPath;
  if (execPath && /^node(\.exe)?$/iu.test(path.basename(execPath))) {
    return execPath;
  }
  return null;
}

function atomicWriteIfChanged(targetPath: string, content: string, mode: number): boolean {
  try {
    const current = fs.readFileSync(targetPath, "utf8");
    if (current === content) return false;
  } catch {}
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`,
  );
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
  try {
    fs.chmodSync(tmpPath, mode);
  } catch {}
  fs.renameSync(tmpPath, targetPath);
  return true;
}

export interface EnsureSteerHooksOptions {
  geminiHome?: string;
  nodePath?: string | null;
  installDir?: string;
  notes?: string[];
}

export interface EnsureSteerHooksResult {
  ok: boolean;
  scriptPath: string;
  hooksJsonPath: string;
  error: string | null;
}

export function ensureSteerHooksInstalled(options: EnsureSteerHooksOptions = {}): EnsureSteerHooksResult {
  const geminiHome = options.geminiHome?.trim() || resolveGeminiHome();
  const configDir = path.join(geminiHome, "config");
  const scriptPath = path.join(configDir, STEER_HOOK_SCRIPT_FILENAME);
  const hooksJsonPath = path.join(configDir, "hooks.json");

  try {
    const nodePath = resolveNodePathForHook({
      explicitNodePath: options.nodePath,
      installDir: options.installDir,
    });
    const scriptContent = renderSteerHookScript(nodePath);
    const scriptChanged = atomicWriteIfChanged(scriptPath, scriptContent, 0o755);

    const existingHooks = fs.existsSync(hooksJsonPath) ? fs.readFileSync(hooksJsonPath, "utf8") : null;
    const mergedHooks = mergeSteerHooksJson(existingHooks, scriptPath);
    if (mergedHooks === null) {
      const msg = `Skipped updating ${hooksJsonPath}: existing file is not valid JSON object.`;
      options.notes?.push(msg);
      return { ok: false, scriptPath, hooksJsonPath, error: msg };
    }
    const hooksChanged = atomicWriteIfChanged(hooksJsonPath, mergedHooks, 0o644);
    if (scriptChanged || hooksChanged) {
      options.notes?.push(`Installed mid-turn steer hook in ${hooksJsonPath}.`);
    }
    return { ok: true, scriptPath, hooksJsonPath, error: null };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    options.notes?.push(`Could not install mid-turn steer hook: ${message}`);
    return { ok: false, scriptPath, hooksJsonPath, error: message };
  }
}
