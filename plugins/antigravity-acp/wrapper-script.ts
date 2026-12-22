export interface WrapperScriptOptions {
  nodePath: string | null;
  realBinaryPath: string | null;
}

export function renderWrapperScript(opts: WrapperScriptOptions): string {
  const shebang = opts.nodePath ? `#!${opts.nodePath}` : "#!/usr/bin/env node";
  return `${shebang}

// agy-acp-wrapper
/**
 * Antigravity ACP usage proxy. The installer pins both the Node interpreter
 * and the real server path so this file remains self-contained on PATH.
 */
const INSTALLED_REAL_BINARY = ${JSON.stringify(opts.realBinaryPath)};

process.removeAllListeners("warning");

const { spawn, spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { randomBytes } = require("node:crypto");
const { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync } = require("node:fs");
const { constants: { signals } } = require("node:os");
const { homedir } = require("node:os");
const { dirname, join } = require("node:path");
const readline = require("node:readline");

function resolveRealBinary() {
  if (process.env.ANTIGRAVITY_REAL_SERVER_PATH) {
    return process.env.ANTIGRAVITY_REAL_SERVER_PATH;
  }
  if (INSTALLED_REAL_BINARY && existsSync(INSTALLED_REAL_BINARY)) {
    return INSTALLED_REAL_BINARY;
  }

  const isWindows = process.platform === "win32";
  const binaryName = isWindows ? "agy_acp_server.exe" : "agy_acp_server.par";
  const rawBinaryName = isWindows ? "agy_acp_server_raw.exe" : "agy_acp_server_raw.par";

  let wrapperDir = null;
  try {
    wrapperDir = dirname(realpathSync(process.argv[1]));
  } catch {}
  if (wrapperDir) {
    const adjacentRaw = join(wrapperDir, rawBinaryName);
    if (existsSync(adjacentRaw)) return adjacentRaw;
  }

  const optPath = join(homedir(), ".local", "opt", "agy-acp-server", binaryName);
  if (existsSync(optPath)) return optPath;

  const rawBin = join(homedir(), ".local", "bin", rawBinaryName);
  if (existsSync(rawBin)) return rawBin;

  const pathDirs = (process.env.PATH ?? "").split(isWindows ? ";" : ":");
  let selfReal = null;
  try {
    selfReal = realpathSync(process.argv[1]);
  } catch {}
  for (const dir of pathDirs) {
    const candidate = join(dir || ".", binaryName);
    if (!existsSync(candidate)) continue;
    try {
      if (selfReal && realpathSync(candidate) === selfReal) continue;
    } catch {}
    return candidate;
  }

  throw new Error(
    \`Antigravity server binary "\${binaryName}" not found. Run "bb google-antigravity-acp install" to install it.\`,
  );
}

function parsePbVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  while (offset < buf.length) {
    const byte = BigInt(buf[offset++]);
    result |= (byte & 0x7fn) << shift;
    if (!(byte & 0x80n)) {
      const value = Number(result);
      if (!Number.isSafeInteger(value) || value < 0) throw new Error("invalid protobuf integer");
      return [value, offset];
    }
    shift += 7n;
    if (shift > 63n) throw new Error("invalid protobuf varint");
  }
  throw new Error("truncated protobuf varint");
}

function parsePb(buf) {
  const fields = [];
  let offset = 0;
  while (offset < buf.length) {
    let tag;
    [tag, offset] = parsePbVarint(buf, offset);
    const fieldNum = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (wireType === 0) {
      let value;
      [value, offset] = parsePbVarint(buf, offset);
      fields.push({ fieldNum, wireType, value });
    } else if (wireType === 2) {
      let length;
      [length, offset] = parsePbVarint(buf, offset);
      if (offset + length > buf.length) throw new Error("truncated protobuf field");
      const value = buf.subarray(offset, offset + length);
      offset += length;
      fields.push({ fieldNum, wireType, value });
    } else if (wireType === 1) {
      if (offset + 8 > buf.length) throw new Error("truncated protobuf field");
      offset += 8;
    } else if (wireType === 5) {
      if (offset + 4 > buf.length) throw new Error("truncated protobuf field");
      offset += 4;
    } else {
      throw new Error("unsupported protobuf wire type");
    }
  }
  return fields;
}

function extractContextUsage(dbPath) {
  // Synchronous by design: local single-row indexed reads are fast and throttled, a worker thread is not worth it.
  if (!existsSync(dbPath)) return null;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db
      .prepare(
        "SELECT metadata FROM steps WHERE step_type = 15 AND metadata IS NOT NULL ORDER BY idx DESC LIMIT 1",
      )
      .get();
    if (!row || !row.metadata) return null;
    const fields = parsePb(row.metadata);
    let used = null;
    let size = null;
    for (const field of fields) {
      if (field.fieldNum === 9) {
        if (field.wireType !== 2) return null;
        const usageFields = parsePb(field.value);
        let first = null;
        let second = null;
        for (const nested of usageFields) {
          if (nested.fieldNum !== 5 && nested.fieldNum !== 2) continue;
          if (nested.wireType !== 0 || !Number.isSafeInteger(nested.value) || nested.value < 0) return null;
          if (nested.fieldNum === 5) first = nested.value;
          if (nested.fieldNum === 2) second = nested.value;
        }
        // Server builds put prompt tokens in field 2 and omit field 5, so treat either as optional.
        if (first !== null || second !== null) {
          const total = (first ?? 0) + (second ?? 0);
          if (!Number.isSafeInteger(total) || total < 0) return null;
          used = total;
        }
      }
      if (field.fieldNum === 24) {
        if (field.wireType !== 2) return null;
        const sizeFields = parsePb(field.value);
        for (const nested of sizeFields) {
          if (nested.fieldNum !== 4) continue;
          if (nested.wireType !== 0 || !Number.isSafeInteger(nested.value) || nested.value < 0) return null;
          size = nested.value;
        }
      }
    }
    if (used === null || size === null || size === 0 || used > size) return null;
    return { used, size };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function signalNumber(signal) {
  return typeof signals[signal] === "number" ? signals[signal] : 1;
}

// UserPromptSubmit hooks, same contract as Claude Code and Codex: JSON {hook_event_name,
// prompt, session_id} on stdin, {hookSpecificOutput: {additionalContext}} on stdout. The
// Antigravity SDK ignores context injection from its own hooks.json, so the proxy appends
// the context to session/prompt itself. Config: <GEMINI_HOME>/config/prompt_hooks.json,
// {"UserPromptSubmit": [{"command": "...", "timeout": 3}]}. Any failure forwards the prompt as is.
const SYSTEM_OPEN = "<system_instructions>";
const HOOKS_BUDGET_MS = 5000; // all hooks together; the proxy is blocked while they run
const HOOK_CONTEXT_MAX = 10000; // characters, like Claude Code's cap on additionalContext
const SYSTEM_CLOSE = "</system_instructions>";

function loadPromptHooks(path) {
  let config;
  try {
    config = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
  const hooks = Array.isArray(config?.UserPromptSubmit) ? config.UserPromptSubmit : [];
  return hooks.filter((hook) => hook && typeof hook.command === "string" && hook.command.trim());
}

function promptText(prompt) {
  let text = prompt
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\\n");
  // bb prepends its own instructions to the user's message.
  if (text.trimStart().startsWith(SYSTEM_OPEN)) {
    const end = text.indexOf(SYSTEM_CLOSE);
    if (end >= 0) text = text.slice(end + SYSTEM_CLOSE.length);
  }
  return text.trim();
}

function runPromptHook(hook, input, remainingMs) {
  const seconds = Math.min(Math.max(Number(hook.timeout) || 3, 0.1), 10, remainingMs / 1000);
  const shell = process.platform === "win32" ? ["cmd", ["/c", hook.command]] : ["/bin/sh", ["-c", hook.command]];
  const result = spawnSync(shell[0], shell[1], {
    input,
    encoding: "utf8",
    timeout: seconds * 1000,
    killSignal: "SIGKILL",
    maxBuffer: 1 << 20,
    stdio: ["pipe", "pipe", "ignore"],
  });
  // A hook that leaves a background child holds stdout open past the timeout; its answer still counts.
  if (result.status !== 0 || !result.stdout?.trim()) return null;
  let output;
  try {
    output = JSON.parse(result.stdout);
  } catch {
    return null;
  }
  const context = output?.hookSpecificOutput?.additionalContext;
  return typeof context === "string" && context.trim() ? context.trim() : null;
}

// Returns the rewritten session/prompt line, or null to forward the original untouched.
function withPromptHookContext(msg, hooksPath) {
  const hooks = loadPromptHooks(hooksPath);
  if (hooks.length === 0) return null;
  const text = promptText(msg.params.prompt);
  if (!text) return null;
  const input = JSON.stringify({
    hook_event_name: "UserPromptSubmit",
    prompt: text,
    session_id: process.env.BB_THREAD_ID || msg.params.sessionId || "",
    cwd: process.cwd(),
  });
  const deadline = Date.now() + HOOKS_BUDGET_MS;
  const contexts = [];
  for (const hook of hooks) {
    const remainingMs = deadline - Date.now();
    if (remainingMs < 100) break;
    const context = runPromptHook(hook, input, remainingMs);
    if (context) contexts.push(context);
  }
  if (contexts.length === 0) return null;
  const joined = contexts.join("\\n\\n").slice(0, HOOK_CONTEXT_MAX);
  // Tagged so the model can tell injected context from the user's own words.
  const block = \`<hook_context source="UserPromptSubmit">\\n\${joined}\\n</hook_context>\`;
  msg.params.prompt = [...msg.params.prompt, { type: "text", text: block }];
  return JSON.stringify(msg);
}

function main() {
  const realBin = resolveRealBinary();
  const child = spawn(realBin, process.argv.slice(2), {
    stdio: ["pipe", "pipe", "inherit"],
    env: process.env,
  });
  const pendingClientRequests = new Map();
  const lastUsedBySession = new Map();
  const lastIntermediateReadAt = new Map();
  const outQueue = [];
  const outputDrainWaiters = [];
  const geminiHome = process.env.GEMINI_HOME || join(homedir(), ".gemini");
  const promptHooksPath = join(geminiHome, "config", "prompt_hooks.json");
  const steerQueueDir = join(geminiHome, "config", "bb-steer-queue");
  const STEER_SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;
  const MAX_STEER_FOLLOWUPS = 20;
  let nextSteerFollowupId = -1;

  const isSafeSteerSessionId = (id) =>
    typeof id === "string" && id.length > 0 && id !== "." && id !== ".." && STEER_SESSION_ID_RE.test(id);

  const isCompactPrompt = (prompt) => {
    if (!Array.isArray(prompt)) return false;
    let text = prompt
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\\n");
    if (text.trimStart().startsWith("<system_instructions>")) {
      const end = text.indexOf("</system_instructions>");
      if (end >= 0) text = text.slice(end + "</system_instructions>".length);
    }
    return text.trim().startsWith("/compact");
  };

  const drainSteerQueue = (sessionId) => {
    if (!isSafeSteerSessionId(sessionId)) return [];
    const queuePath = join(steerQueueDir, sessionId + ".jsonl");
    if (!existsSync(queuePath)) return [];
    const drainingPath = join(
      steerQueueDir,
      sessionId + ".draining." + process.pid + "." + randomBytes(6).toString("hex") + ".jsonl",
    );
    try {
      renameSync(queuePath, drainingPath);
    } catch (err) {
      if (err && err.code === "ENOENT") return [];
      return [];
    }
    let raw = "";
    try {
      raw = readFileSync(drainingPath, "utf8");
    } catch {
      return [];
    } finally {
      try { unlinkSync(drainingPath); } catch {}
    }
    const entries = [];
    for (const l of raw.split(/\\r?\\n/u)) {
      if (!l.trim()) continue;
      try {
        const parsed = JSON.parse(l);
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
  };

  const appendSteerAck = (sessionId, ids) => {
    if (!isSafeSteerSessionId(sessionId) || ids.length === 0) return;
    try {
      mkdirSync(steerQueueDir, { recursive: true, mode: 0o700 });
      const ackPath = join(steerQueueDir, sessionId + ".ack.jsonl");
      const now = Date.now();
      const payload =
        ids.map((clientRequestId) => JSON.stringify({ clientRequestId, via: "wrapper", acceptedAt: now })).join("\\n") +
        "\\n";
      appendFileSync(ackPath, payload, { encoding: "utf8", mode: 0o600 });
    } catch {}
  };

  const clearSteerQueueFile = (sessionId) => {
    if (!isSafeSteerSessionId(sessionId)) return;
    try { unlinkSync(join(steerQueueDir, sessionId + ".jsonl")); } catch {}
  };
  let acceptingClientInput = true;
  let extractionErrorLogged = false;
  let rlOutClosed = false;
  let pumpBlocked = false;
  let pumping = false;
  let outputAbandoned = false;

  const errorMessage = (err) => err?.message || String(err);
  const logWrapperError = (err) => {
    process.stderr.write(\`[agy-acp-wrapper] \${errorMessage(err)}\\n\`);
  };
  // A server stopped mid-compaction leaves a RUNNING checkpoint in the session DB, and every
  // later prompt then fails with "could not find doneCh for checkpoint". The optional
  // repair script (installed next to the real server) fixes the DB before the server opens it;
  // it skips a DB another process holds. Any failure loads the session as is.
  const sessionRepairScript = join(dirname(realBin), "agy_session_repair.py");
  const repairSessionBeforeLoad = (sessionId) => {
    // Session ids are UUIDs; anything else (dots, slashes) never reaches the script.
    if (typeof sessionId !== "string" || !/^[A-Za-z0-9-]{8,128}$/.test(sessionId)) return;
    if (!existsSync(sessionRepairScript)) return;
    try {
      const res = spawnSync("python3", [sessionRepairScript, "fix", sessionId, "--on-load"], {
        encoding: "utf8",
        timeout: 15_000, // up to 8 s waiting for a timer pass, then the repair itself
        env: process.env,
      });
      if (res.error) logWrapperError(res.error);
      else if (res.stdout && !res.stdout.includes('"result": "clean"') && !res.stdout.includes('"result": "missing"')) {
        // repaired, skipped (e.g. nothing to build from) or a failed check: worth a log line.
        process.stderr.write(\`[agy-acp-wrapper] session repair: \${res.stdout.trim()}\\n\`);
      }
    } catch (err) {
      logWrapperError(err);
    }
  };
  const logExtractionError = (err) => {
    if (extractionErrorLogged) return;
    extractionErrorLogged = true;
    logWrapperError(err);
  };

  const isBusyError = (err) => {
    const code = err?.code;
    const message = String(err?.message || err).toLowerCase();
    return String(code).includes("SQLITE_BUSY") || String(code).includes("SQLITE_LOCKED") || message.includes("sqlite_busy") || message.includes("locked");
  };

  const getDbPath = (sessionId) => sessionId
    ? join(geminiHome, "antigravity-acp", "conversations", String(sessionId) + ".db")
    : null;

  const readUsage = (sessionId) => {
    const dbPath = getDbPath(sessionId);
    if (!dbPath) return null;
    try {
      return { usage: extractContextUsage(dbPath), busy: false };
    } catch (err) {
      if (isBusyError(err)) return { usage: null, busy: true };
      logExtractionError(err);
      return { usage: null, busy: false };
    }
  };

  const resolveOutputDrainWaiters = () => {
    if (!outputAbandoned && (!rlOutClosed || outQueue.length > 0 || pumpBlocked)) return;
    while (outputDrainWaiters.length) outputDrainWaiters.shift()();
  };

  const waitForOutputDrain = () => {
    if (outputAbandoned || (rlOutClosed && outQueue.length === 0 && !pumpBlocked)) return Promise.resolve();
    return new Promise((resolve) => outputDrainWaiters.push(resolve));
  };

  let pump = () => {};

  // Gemini writes file links as [name](file:///abs/path), which bb does not open; a plain
  // absolute path does. Text arrives in ~80-character chunks, so a chunk tail that could be
  // the start of such a link is held back and prepended to the session's next chunk of the
  // same message, or flushed before any other line for that session (tool call, response to
  // session/prompt|load|resume) and when the agent's output ends.
  // "](file:////" (one slash more) so that a tail ending in "](file:///" waits for the next
  // character: four slashes are a UNC host (file:////host/share) and are left alone.
  const FILE_LINK_PREFIX = "](file:////";
  const fileLinkCarry = new Map(); // sessionId -> { text, template }
  const END_OF_OUTPUT = Symbol("end-of-output");
  const isTextChunk = (msg) =>
    msg?.method === "session/update" &&
    typeof msg.params?.sessionId === "string" &&
    msg.params.update?.sessionUpdate === "agent_message_chunk" &&
    msg.params.update.content?.type === "text" &&
    typeof msg.params.update.content.text === "string";
  const rewriteFileLinks = (text) => text.replace(/\\]\\(file:\\/\\/(?=\\/(?!\\/))/g, "](");
  const fileLinkTail = (text) => {
    for (let n = Math.min(FILE_LINK_PREFIX.length - 1, text.length); n > 0; n -= 1) {
      if (FILE_LINK_PREFIX.startsWith(text.slice(-n))) return n;
    }
    return 0;
  };
  // The template may be stored as a held chunk's envelope, so never mutate it.
  const withText = (template, text) => {
    const msg = JSON.parse(JSON.stringify(template));
    msg.params.update.content.text = text;
    return JSON.stringify(msg);
  };
  const flushFileLinkCarry = (sessionId) => {
    const held = fileLinkCarry.get(sessionId);
    if (!held) return;
    fileLinkCarry.delete(sessionId);
    pipeLine(process.stdout, rlOut, withText(held.template, held.text) + "\\n");
  };
  const flushAllFileLinkCarry = () => {
    for (const sessionId of [...fileLinkCarry.keys()]) flushFileLinkCarry(sessionId);
  };
  // Returns the line to forward for a text chunk, or null when the whole chunk is held back.
  const rewriteTextChunk = (msg, line) => {
    const sessionId = msg.params.sessionId;
    let held = fileLinkCarry.get(sessionId);
    // A held tail belongs to its own message; never glue it into another one.
    if (held && held.template.params.update.messageId !== msg.params.update.messageId) {
      flushFileLinkCarry(sessionId);
      held = undefined;
    }
    fileLinkCarry.delete(sessionId);
    const original = msg.params.update.content.text;
    // Cut the undecided tail first: rewriting it early would turn "](file:///" + "/host"
    // into "](//host". A held tail is a strict prefix of a link, so it never needs rewriting.
    const text = (held ? held.text : "") + original;
    const keep = fileLinkTail(text);
    if (keep > 0) fileLinkCarry.set(sessionId, { text: text.slice(-keep), template: msg });
    const out = rewriteFileLinks(text.slice(0, text.length - keep));
    if (!out) return null;
    return !held && keep === 0 && out === original ? line : withText(msg, out);
  };

  // Gemini narrates its work between tool calls, and about one status in seven comes out in
  // English ("Running tsc…"), while the user reads Russian. Text with a few Cyrillic letters
  // streams at once. Text with no Cyrillic is held: if it is a short status that ends at a tool
  // call, it is sent as a thought (folded like Gemini's own reasoning); otherwise it stays a
  // message. Held text never waits long: undecided text goes out after a short pause, English
  // after a longer one. The server's own English error texts (quota, account check, lost
  // session, MCP) get a Russian first line with what to do; the original stays below.
  const RU_LETTERS_TO_STREAM = 5;
  const UNDECIDED_IDLE_MS = 1500;
  const ENGLISH_IDLE_MS = 10000;
  const STATUS_MAX_CHARS = 400; // longer English text, or several paragraphs, is an answer
  const PROBE_MAX_CHARS = 6000;
  const messageState = new Map(); // sessionId -> { phase: "probe" | "stream", text, template, timer }
  const proseLetters = (text) => {
    const stripped = text
      .replace(/(\\x60\\x60\\x60|~~~)[\\s\\S]*?(\\1|$)/g, " ")
      .replace(/\\x60[^\\x60]*\\x60/g, " ")
      .replace(/^(?: {4}|\\t).*$/gm, " ")
      .replace(/\\[[^\\]]*\\]\\([^)]*\\)/g, " ")
      .replace(/https?:\\/\\/\\S+/g, " ")
      .replace(/\\/[\\w./-]+/g, " ")
      .replace(/[\\w-]+\\.[A-Za-z]{1,5}\\b/g, " ") // file names
      .replace(/\\b[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)+\\b/g, " ") // kebab-case, snake_case
      .replace(/\\b[a-z]+[A-Z][A-Za-z0-9]*\\b/g, " "); // camelCase
    const cyr = (stripped.match(/[\\u0400-\\u04FF]/g) || []).length;
    const lat = (stripped.match(/[A-Za-z]/g) || []).length;
    return { cyr, lat };
  };
  const looksRussian = ({ cyr, lat }) => cyr >= RU_LETTERS_TO_STREAM && cyr >= 0.1 * (cyr + lat);
  const looksEnglish = ({ cyr, lat }) => lat >= 3 && cyr < 0.1 * (cyr + lat);
  const isShortStatus = (text) => text.trim().length <= STATUS_MAX_CHARS && !/\\n\\s*\\n/.test(text.trim());
  const RU_UNITS = { day: "дн.", days: "дн.", hour: "ч", hours: "ч", minute: "мин", minutes: "мин", second: "с", seconds: "с" };
  const ruDuration = (text) =>
    text
      .replace(/(\\d+(?:\\.\\d+)?) (days?|hours?|minutes?|seconds?)/g, (_, n, unit) => n + " " + RU_UNITS[unit])
      .replace(/,? and /g, " ")
      .replace(/, /g, " ");
  // Only the start of a short message is matched, so an answer that merely mentions an
  // error is left alone.
  const providerErrorLead = (text) => {
    const t = text.trim();
    if (t.length > 2000) return null;
    const head = t.slice(0, 300);
    if (t.startsWith("Usage Limit Reached")) {
      const inDelay = t.match(/reset in ([^\\n]+?)(?:\\.(?=\\s|$)|$)/m);
      const onDate = t.match(/reset on ([^\\n]+?)\\.?$/m);
      const when = inDelay ? ", сброс через " + ruDuration(inDelay[1]) : onDate ? ", сброс " + onDate[1] : "";
      return "⚠️ Квота Gemini на этот период кончилась" + when + ". Продолжить сейчас можно в Codex.";
    }
    const execError = t.startsWith("Agent execution error:");
    if (execError && /Verify your account/i.test(head)) {
      return "⚠️ Google просит подтвердить аккаунт Antigravity (ошибка 403): пройди проверку в приложении Antigravity и повтори сообщение.";
    }
    if (t.startsWith("Agent connection was lost") || (execError && /could not find doneCh|Failed to rebuild agent|Session not found/.test(head))) {
      return "⚠️ Сессия Gemini оборвалась на стороне провайдера. Повтори сообщение; не поможет — продолжи в новом треде или в Codex.";
    }
    const mcp = t.match(/^The MCP server '([^']+)' failed to initialize/);
    if (mcp) return "⚠️ Не запустился MCP-сервер «" + mcp[1] + "», Gemini работает без него.";
    if (execError) return "⚠️ Gemini завершил ход с ошибкой провайдера, подробности ниже.";
    return null;
  };
  const emitTextAs = (template, text, kind) => {
    const msg = JSON.parse(JSON.stringify(template));
    msg.params.update.sessionUpdate = kind;
    msg.params.update.content.text = text;
    pipeLine(process.stdout, rlOut, JSON.stringify(msg) + "\\n");
  };
  // Streams text through the file-link rewriter (which may hold a short tail).
  const streamText = (template, text, line) => {
    const msg = JSON.parse(JSON.stringify(template));
    msg.params.update.content.text = text;
    const out = rewriteTextChunk(msg, line ?? JSON.stringify(msg));
    if (out !== null) pipeLine(process.stdout, rlOut, out + "\\n");
  };
  const clearTimer = (state) => {
    if (state?.timer) clearTimeout(state.timer);
    if (state) state.timer = null;
  };
  // An exhausted quota arrives as an ordinary message ("Usage Limit Reached … will reset in
  // 2 days, 11 hours.") followed by a normal end of turn, so bb records a finished turn and the
  // conversation-fallback plugin never hands the chat to Codex. When that message is the last
  // text of a session/prompt reply, the reply becomes a JSON-RPC error carrying the Russian
  // lead and the original text (the reset time is parsed from it). History replayed by
  // session/load keeps such messages as text.
  const quotaReplies = new Map(); // sessionId -> error message for the pending session/prompt reply
  const isQuotaText = (text) => {
    const t = text.trim();
    return t.startsWith("Usage Limit Reached") && t.length <= 2000;
  };
  const takeQuotaReply = (sessionId) => {
    const state = messageState.get(sessionId);
    if (state?.phase !== "probe" || !isQuotaText(state.text)) return;
    messageState.delete(sessionId);
    clearTimer(state);
    quotaReplies.set(sessionId, providerErrorLead(state.text) + "\\n\\n" + state.text.trim());
  };
  // Held text that saw no boundary for a while goes out as a normal message; the rest of
  // that message streams.
  const releaseHeld = (sessionId) => {
    const state = messageState.get(sessionId);
    if (!state || state.phase !== "probe") return;
    // A quota message waits for the reply it will turn into an error.
    if (isQuotaText(state.text) && sessionBusy(sessionId)) {
      clearTimer(state);
      return;
    }
    clearTimer(state);
    const text = state.text;
    messageState.set(sessionId, { phase: "stream", text: "", template: state.template, timer: null });
    if (text) streamText(state.template, text, null);
  };
  const armTimer = (sessionId, state, ms) => {
    clearTimer(state);
    state.timer = setTimeout(() => releaseHeld(sessionId), ms);
    state.timer.unref?.();
  };
  // A message ends at any other line for its session; cause says what ended it.
  const endMessage = (sessionId, cause) => {
    const state = messageState.get(sessionId);
    // A quota message waits for its reply through usage and command updates; a tool call or new
    // text means the turn went on, so it is shown as a message.
    if (cause === "other" && state?.phase === "probe" && isQuotaText(state.text) && sessionBusy(sessionId)) return;
    messageState.delete(sessionId);
    clearTimer(state);
    if (state?.phase === "probe" && state.text) {
      const english = looksEnglish(proseLetters(state.text));
      const text = rewriteFileLinks(state.text);
      if (english && cause === "tool_call" && isShortStatus(state.text)) {
        emitTextAs(state.template, text, "agent_thought_chunk");
        return;
      }
      const lead = english ? providerErrorLead(state.text) : null;
      emitTextAs(state.template, lead ? lead + "\\n\\n" + text : text, "agent_message_chunk");
      return;
    }
    flushFileLinkCarry(sessionId);
  };
  const onTextChunk = (msg, line) => {
    const sessionId = msg.params.sessionId;
    let state = messageState.get(sessionId);
    if (state && state.template.params.update.messageId !== msg.params.update.messageId) {
      endMessage(sessionId, "message");
      state = undefined;
    }
    if (state?.phase === "stream") {
      state.template = msg;
      streamText(msg, msg.params.update.content.text, line);
      return;
    }
    const text = (state ? state.text : "") + msg.params.update.content.text;
    const letters = proseLetters(text);
    if (looksRussian(letters) || text.length > PROBE_MAX_CHARS || !sessionBusy(sessionId)) {
      clearTimer(state);
      messageState.set(sessionId, { phase: "stream", text: "", template: msg, timer: null });
      streamText(msg, text, state ? null : line);
      return;
    }
    // The deadline runs from the first held chunk and is not extended by later ones; it only
    // changes when the text turns out to be English (which may wait longer to be folded).
    const kind = looksEnglish(letters) ? "english" : "undecided";
    const next = { phase: "probe", text, template: msg, timer: state?.timer ?? null, timerKind: state?.timerKind };
    messageState.set(sessionId, next);
    if (!next.timer || next.timerKind !== kind) {
      armTimer(sessionId, next, kind === "english" ? ENGLISH_IDLE_MS : UNDECIDED_IDLE_MS);
      next.timerKind = kind;
    }
  };
  // When any step fails (a command timeout, an MCP error, a refused steer), the server marks every
  // open tool call as failed and attaches that step's error. File reads stay open until the end of
  // the turn, so reads that had finished were shown as failed. A failed update
  // for an open read whose error names neither the read's path nor its file name is passed on as
  // completed; the read stays tracked, since the server may flush it again later in the turn.
  const openReads = new Map(); // sessionId + " " + toolCallId -> { sessionId, path }
  const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "cancelled"]);
  const fixReadFlush = (msg) => {
    const u = msg.params?.update;
    if (!u || typeof u.toolCallId !== "string") return null;
    if (u.sessionUpdate !== "tool_call" && u.sessionUpdate !== "tool_call_update") return null;
    const key = msg.params.sessionId + " " + u.toolCallId;
    const known = openReads.get(key);
    if (!TERMINAL_TOOL_STATUSES.has(u.status)) {
      if (u.kind === "read" || known) {
        const path = u.locations?.[0]?.path || known?.path || "";
        openReads.set(key, { sessionId: msg.params.sessionId, path });
      }
      return null;
    }
    if (!known) return null;
    if (u.status !== "failed" || !known.path) {
      openReads.delete(key);
      return null;
    }
    const output = (typeof u.rawOutput === "string" ? u.rawOutput : JSON.stringify(u.rawOutput ?? "")) + JSON.stringify(u.content ?? "");
    const fileName = known.path.slice(known.path.lastIndexOf("/") + 1);
    if (output.includes(known.path) || (fileName && output.includes(fileName))) {
      openReads.delete(key);
      return null; // the read's own error
    }
    const out = JSON.parse(JSON.stringify(msg));
    out.params.update.status = "completed";
    delete out.params.update.rawOutput;
    delete out.params.update.content;
    return JSON.stringify(out);
  };
  const forgetReads = (sessionId) => {
    for (const [id, read] of openReads) if (read.sessionId === sessionId) openReads.delete(id);
  };
  // Only the start of a tool (or its permission prompt) marks the text before it as a status;
  // tool_call_update can come from a tool still running in the background.
  const TOOL_BOUNDARY_UPDATES = new Set(["tool_call"]);
  // Text is held only while a request for its session is in flight; a late chunk after the
  // reply streams at once instead of waiting into the next turn.
  const sessionBusy = (sessionId) => {
    for (const request of pendingClientRequests.values()) if (request?.sessionId === sessionId) return true;
    return false;
  };

  const pipeLine = (dest, rl, data) => {
    if (dest === process.stdout && outputAbandoned) return true;
    const written = dest.write(data);
    if (!written) {
      if (dest === process.stdout) {
        // Stop reading the child until the client drains.
        pumpBlocked = true;
        rlOut.pause();
        dest.once("drain", () => {
          pumpBlocked = false;
          rlOut.resume();
          pump();
          resolveOutputDrainWaiters();
        });
      } else {
        rl.pause();
        dest.once("drain", () => rl.resume());
      }
    }
    return written;
  };

  const emitUsageUpdate = (sessionId, usage) => {
    if (!usage || lastUsedBySession.get(sessionId)?.used === usage.used && lastUsedBySession.get(sessionId)?.size === usage.size) {
      return;
    }
    lastUsedBySession.set(sessionId, usage);
    pipeLine(
      process.stdout,
      rlOut,
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "usage_update", used: usage.used, size: usage.size },
        },
      }) + "\\n",
    );
  };

  const maybeEmitUsageUpdate = (sessionId) => {
    if (!sessionId) return;
    const lastRead = lastIntermediateReadAt.get(sessionId);
    const now = Date.now();
    if (lastRead !== undefined && now - lastRead < 750) return;
    lastIntermediateReadAt.set(sessionId, now);
    const result = readUsage(sessionId);
    if (!result?.busy) {
      emitUsageUpdate(sessionId, result?.usage);
    }
  };

  const handlePromptResponse = (request, msg, line) => {
    const sessionId = request?.sessionId ?? null;
    const finishPromptResponse = (usage) => {
      emitUsageUpdate(sessionId, usage);

      const quota = sessionId ? quotaReplies.get(sessionId) : undefined;
      if (sessionId) quotaReplies.delete(sessionId);
      if (quota !== undefined && !msg?.error && msg?.result?.stopReason === "end_turn") {
        const failedId = request?.originalId !== undefined ? request.originalId : msg?.id;
        pipeLine(
          process.stdout,
          rlOut,
          JSON.stringify({ jsonrpc: "2.0", id: failedId, error: { code: -32000, message: quota } }) + "\\n",
        );
        return;
      }

      if (
        sessionId &&
        !request?.isCompact &&
        !msg?.error &&
        msg?.result?.stopReason === "end_turn"
      ) {
        const steers = drainSteerQueue(sessionId);
        if (steers.length > 0) {
          const followupCount = request?.followupCount ?? 0;
          if (followupCount < MAX_STEER_FOLLOWUPS) {
            appendSteerAck(sessionId, steers.map((e) => e.clientRequestId));
            const syntheticId = nextSteerFollowupId--;
            const body =
              steers.length === 1
                ? steers[0].text
                : steers.map((e, i) => "[" + (i + 1) + "] " + e.text).join("\\n\\n");
            pendingClientRequests.set(syntheticId, {
              method: "session/prompt",
              sessionId,
              originalId: request.originalId,
              followupCount: followupCount + 1,
              isCompact: false,
            });
            pipeLine(
              child.stdin,
              rlOut,
              JSON.stringify({
                jsonrpc: "2.0",
                id: syntheticId,
                method: "session/prompt",
                params: {
                  sessionId,
                  prompt: [{ type: "text", text: body }],
                },
              }) + "\\n",
            );
            return;
          }
          process.stderr.write("[agy-acp-wrapper] steer follow-up cap reached (" + MAX_STEER_FOLLOWUPS + "); settling turn\\n");
        }
      }

      const originalId = request?.originalId !== undefined ? request.originalId : msg?.id;
      const outLine = msg && msg.id !== originalId ? JSON.stringify({ ...msg, id: originalId }) : line;
      pipeLine(process.stdout, rlOut, outLine + "\\n");
    };

    const first = readUsage(sessionId);
    if (!first?.busy) {
      finishPromptResponse(first?.usage);
      return;
    }

    pumpBlocked = true;
    let retries = 0;
    const retry = () => {
      const next = readUsage(sessionId);
      if (!next?.busy || retries >= 2) {
        pumpBlocked = false;
        finishPromptResponse(next?.usage);
        pump();
        resolveOutputDrainWaiters();
        return;
      }
      retries += 1;
      setTimeout(retry, 50);
    };
    setTimeout(retry, 50);
  };

  const rlIn = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rlIn.on("line", (line) => {
    if (!acceptingClientInput) return;
    if (line.trim()) {
      try {
        const msg = JSON.parse(line);
        if (msg?.method === "session/prompt" && Array.isArray(msg.params?.prompt)) {
          try {
            line = withPromptHookContext(msg, promptHooksPath) ?? line;
          } catch (err) {
            logWrapperError(err);
          }
        }
        if (msg?.method === "session/cancel" && msg.params?.sessionId) {
          clearSteerQueueFile(msg.params.sessionId);
        }
        if (msg?.method === "session/load" || msg?.method === "session/resume") {
          repairSessionBeforeLoad(msg.params?.sessionId);
        }
        if (msg && msg.method !== undefined && msg.id !== undefined) {
          const trackedMethods = new Set(["session/prompt", "session/load", "session/resume"]);
          pendingClientRequests.set(msg.id, {
            method: msg.method,
            sessionId: trackedMethods.has(msg.method) ? msg.params?.sessionId ?? null : null,
            originalId: msg.id,
            followupCount: 0,
            isCompact: msg.method === "session/prompt" ? isCompactPrompt(msg.params?.prompt) : false,
          });
        }
      } catch {}
    }
    // The rendered source must preserve the normal child.stdin.write(line + "\\n") form.
    pipeLine(child.stdin, rlIn, line + "\\n");
  });
  rlIn.on("close", () => {
    acceptingClientInput = false;
    if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
  });

  const rlOut = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rlOut.on("close", () => {
    // Flush held link tails only after every queued line has been processed.
    outQueue.push(END_OF_OUTPUT);
    rlOutClosed = true;
    pump();
    resolveOutputDrainWaiters();
  });
  rlOut.on("line", (line) => {
    outQueue.push(line);
    pump();
  });

  // Drain the queue iteratively until empty or a step blocks the pump.
  pump = () => {
    if (pumping) return;
    pumping = true;
    try {
      while (!pumpBlocked && !outputAbandoned && outQueue.length > 0) {
        processLine(outQueue.shift());
      }
    } finally {
      pumping = false;
    }
    resolveOutputDrainWaiters();
  };

  const processLine = (line) => {
    if (line === END_OF_OUTPUT) {
      for (const sessionId of [...messageState.keys()]) endMessage(sessionId, "end");
      flushAllFileLinkCarry();
      return;
    }
    if (!line.trim()) {
      pipeLine(process.stdout, rlOut, line + "\\n");
    } else {
      let msg;
      let parseFailed = false;
      try {
        msg = JSON.parse(line);
      } catch {
        parseFailed = true;
        pipeLine(process.stdout, rlOut, line + "\\n");
      }
      if (!parseFailed && msg && typeof msg === "object") {
        const isResponse = msg && typeof msg === "object" && msg.method === undefined && ("result" in msg || "error" in msg) && pendingClientRequests.has(msg.id);
        const request = isResponse ? pendingClientRequests.get(msg.id) : null;
        if (isResponse) pendingClientRequests.delete(msg.id);

        // Text held from this session (a reply, or history replayed by session/load) ends here.
        // Only an ordinary end of turn becomes an error: a cancelled turn or the server's own error
        // keeps the quota text as a message.
        if (isResponse && request?.method === "session/prompt" && request.sessionId && !msg.error && msg.result?.stopReason === "end_turn") {
          takeQuotaReply(request.sessionId);
        }
        if (isResponse && request?.sessionId) endMessage(request.sessionId, "response");
        if (isResponse && request?.sessionId) forgetReads(request.sessionId);
        if (isResponse && request?.method === "session/prompt") {
          handlePromptResponse(request, msg, line);
        } else if (isTextChunk(msg)) {
          onTextChunk(msg, line);
        } else {
          // Gemini's own thoughts run alongside a message and do not end it.
          const kind = msg.params?.update?.sessionUpdate;
          if (msg.params?.sessionId && kind !== "agent_thought_chunk") {
            const toolBoundary = TOOL_BOUNDARY_UPDATES.has(kind) || msg.method === "session/request_permission";
            endMessage(msg.params.sessionId, toolBoundary ? "tool_call" : "other");
          }
          // Forward the child line before deriving any intermediate usage event.
          const fixedRead = msg.method === "session/update" ? fixReadFlush(msg) : null;
          pipeLine(process.stdout, rlOut, (fixedRead ?? line) + "\\n");
          if (msg.method === "session/update") {
            const updateKind = msg.params?.update?.sessionUpdate;
            if (updateKind === "tool_call" || updateKind === "plan") {
              maybeEmitUsageUpdate(msg.params?.sessionId);
            }
          }
        }
      } else if (!parseFailed) {
        pipeLine(process.stdout, rlOut, line + "\\n");
      }
    }
  };

  child.stdin.on("close", () => {
    acceptingClientInput = false;
  });
  child.stdin.on("error", (err) => {
    acceptingClientInput = false;
    logWrapperError(err);
  });
  child.stdout.on("error", (err) => {
    logWrapperError(err);
  });
  process.stdout.on("error", (err) => {
    acceptingClientInput = false;
    if (err.code === "EPIPE") {
      // The client went away: drop pending output and stop cleanly.
      outputAbandoned = true;
      outQueue.length = 0;
      pumpBlocked = false;
      rlOut.resume();
      process.exitCode = 0;
      resolveOutputDrainWaiters();
      if (!child.killed) child.kill("SIGTERM");
    } else {
      logWrapperError(err);
    }
  });
  process.stdin.on("error", (err) => {
    logWrapperError(err);
  });

  child.on("error", (err) => {
    acceptingClientInput = false;
    logWrapperError(new Error(\`Antigravity wrapper child error: \${err.message}\`));
  });
  child.on("close", async (code, signal) => {
    acceptingClientInput = false;
    rlIn.close();
    await waitForOutputDrain();
    // A client disconnect (EPIPE) is a clean exit, not an agent failure.
    if (!outputAbandoned) process.exitCode = code ?? (signal ? 128 + signalNumber(signal) : 1);
  });

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      if (!child.killed) child.kill(signal);
    });
  }
}

main();
`;
}
