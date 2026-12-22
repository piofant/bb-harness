import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import {
  clearSessionQueue,
  enqueueSteer,
  pruneStaleQueueFiles,
  readAckedIds,
  resolveGeminiHome,
  resolveSteerQueueDir,
  validateSessionId,
} from "./steer-queue.ts";
import { ensureSteerHooksInstalled } from "./steer-hook-script.ts";

export interface ProviderBridgeLike {
  handleLine(line: string): void | Promise<void>;
  onClose?(): void | Promise<void>;
}

interface ThreadSteerState {
  threadId: string;
  providerThreadId: string | null;
  geminiHome: string;
  activeTurn: boolean;
  isCompacting: boolean;
  pendingClientRequestIds: Set<string>;
  ackedClientRequestIds: Set<string>;
  watcher: fs.FSWatcher | null;
  pollTimer: ReturnType<typeof setInterval> | null;
}

export interface CreateSteerBridgeOptions {
  stdoutStream?: NodeJS.WritableStream;
  defaultGeminiHome?: string;
  pollIntervalMs?: number;
  ensureHooks?: (opts: { geminiHome: string }) => { ok: boolean };
}

const NO_ACTIVE_TURN_ERROR_CODE = -32001;

export function extractSteerText(input: unknown): string {
  if (typeof input === "string") return input.trim();
  if (Array.isArray(input)) {
    const parts: string[] = [];
    for (const block of input) {
      if (typeof block === "string") {
        if (block.trim()) parts.push(block.trim());
        continue;
      }
      if (!block || typeof block !== "object") continue;
      const obj = block as Record<string, unknown>;
      if (obj.type === "localFile" && typeof obj.path === "string" && obj.path.trim()) {
        parts.push(`[Attached file: ${obj.path.trim()}]`);
      } else if (obj.type === "localImage" && typeof obj.path === "string" && obj.path.trim()) {
        parts.push(`[Attached image: ${obj.path.trim()}]`);
      } else if (obj.type === "image") {
        parts.push("[Attached inline image]");
      } else if (typeof obj.text === "string" && obj.text.trim()) {
        parts.push(obj.text.trim());
      }
    }
    return parts.join("\n").trim();
  }
  if (input && typeof input === "object" && typeof (input as Record<string, unknown>).text === "string") {
    return ((input as Record<string, unknown>).text as string).trim();
  }
  return "";
}

function extractGeminiHomeFromParams(params: Record<string, unknown> | undefined, fallback: string): string {
  const launchEnv = (params?.acpLaunchSpec as { env?: Record<string, unknown> } | undefined)?.env;
  if (typeof launchEnv?.GEMINI_HOME === "string" && launchEnv.GEMINI_HOME.trim()) {
    return launchEnv.GEMINI_HOME.trim();
  }
  const optEnv = (params?.options as { envVars?: Record<string, unknown> } | undefined)?.envVars;
  if (typeof optEnv?.GEMINI_HOME === "string" && optEnv.GEMINI_HOME.trim()) {
    return optEnv.GEMINI_HOME.trim();
  }
  return fallback;
}

export function createSteerBridge(
  inner: ProviderBridgeLike,
  options: CreateSteerBridgeOptions = {},
): ProviderBridgeLike {
  const stdoutStream = options.stdoutStream ?? process.stdout;
  const defaultGeminiHome = options.defaultGeminiHome ?? resolveGeminiHome();
  const pollIntervalMs = options.pollIntervalMs ?? 150;
  const ensureHooks = options.ensureHooks ?? ((o) => ensureSteerHooksInstalled({ geminiHome: o.geminiHome }));

  const threads = new Map<string, ThreadSteerState>();
  const pendingInitIds = new Set<string>();
  const pendingThreadRequests = new Map<string, { threadId: string; geminiHome: string }>();
  const ensuredGeminiHomes = new Set<string>();

  let stdoutPatched = false;
  let origWrite: typeof stdoutStream.write | null = null;
  let outBuf = "";
  const decoder = new StringDecoder("utf8");

  function writeRaw(line: string): boolean {
    const payload = line.endsWith("\n") ? line : line + "\n";
    if (origWrite) {
      return Boolean(origWrite.call(stdoutStream, payload));
    }
    return Boolean(stdoutStream.write(payload));
  }

  function writeJson(msg: unknown): boolean {
    return writeRaw(JSON.stringify(msg));
  }

  function getOrCreateThread(threadId: string, geminiHome: string = defaultGeminiHome): ThreadSteerState {
    let state = threads.get(threadId);
    if (!state) {
      state = {
        threadId,
        providerThreadId: null,
        geminiHome,
        activeTurn: false,
        isCompacting: false,
        pendingClientRequestIds: new Set(),
        ackedClientRequestIds: new Set(),
        watcher: null,
        pollTimer: null,
      };
      threads.set(threadId, state);
    } else if (geminiHome !== defaultGeminiHome) {
      state.geminiHome = geminiHome;
    }
    return state;
  }

  function stopAckWatching(state: ThreadSteerState): void {
    if (state.watcher) {
      try {
        state.watcher.close();
      } catch {}
      state.watcher = null;
    }
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function flushAckedSteers(state: ThreadSteerState): void {
    if (!state.providerThreadId || state.pendingClientRequestIds.size === 0) return;
    const queueDir = resolveSteerQueueDir(state.geminiHome);
    const acked = readAckedIds(state.providerThreadId, queueDir);
    const newlyAcked: string[] = [];
    for (const id of state.pendingClientRequestIds) {
      if (acked.has(id) && !state.ackedClientRequestIds.has(id)) {
        newlyAcked.push(id);
      }
    }
    if (newlyAcked.length === 0) return;
    for (const id of newlyAcked) {
      state.ackedClientRequestIds.add(id);
      state.pendingClientRequestIds.delete(id);
    }
    writeJson({
      jsonrpc: "2.0",
      method: "thread/delta",
      params: {
        threadId: state.threadId,
        deltas: newlyAcked.map((clientRequestId) => ({
          kind: "input.accepted",
          clientRequestId,
        })),
      },
    });
    if (state.pendingClientRequestIds.size === 0) {
      stopAckWatching(state);
    }
  }

  function startAckWatching(state: ThreadSteerState): void {
    if (state.watcher || state.pollTimer) return;
    const queueDir = resolveSteerQueueDir(state.geminiHome);
    try {
      fs.mkdirSync(queueDir, { recursive: true, mode: 0o700 });
      state.watcher = fs.watch(queueDir, () => {
        flushAckedSteers(state);
      });
      state.watcher.on("error", () => {
        // Fallback poll timer still covers ack detection.
      });
    } catch {
      state.watcher = null;
    }
    state.pollTimer = setInterval(() => {
      flushAckedSteers(state);
    }, pollIntervalMs);
    if (typeof state.pollTimer.unref === "function") {
      state.pollTimer.unref();
    }
  }

  function settleTurn(state: ThreadSteerState, clearFiles: boolean): void {
    flushAckedSteers(state);
    stopAckWatching(state);
    state.pendingClientRequestIds.clear();
    state.ackedClientRequestIds.clear();
    state.activeTurn = false;
    state.isCompacting = false;
    if (clearFiles && state.providerThreadId) {
      clearSessionQueue(state.providerThreadId, resolveSteerQueueDir(state.geminiHome));
    }
  }

  function ensureHooksOnce(geminiHome: string): void {
    if (ensuredGeminiHomes.has(geminiHome)) return;
    ensuredGeminiHomes.add(geminiHome);
    pruneStaleQueueFiles(resolveSteerQueueDir(geminiHome));
    ensureHooks({ geminiHome });
  }

  function interceptStdoutLine(line: string): boolean {
    if (!line.trim()) {
      return writeRaw(line);
    }
    const mightBeTracked =
      pendingInitIds.size > 0 ||
      pendingThreadRequests.size > 0 ||
      line.includes('"thread/delta"') ||
      line.includes('"thread/identity"');
    if (!mightBeTracked) {
      return writeRaw(line);
    }

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line);
    } catch {
      return writeRaw(line);
    }

    if (msg.id !== undefined && msg.id !== null) {
      const idKey = String(msg.id);
      if (pendingInitIds.has(idKey)) {
        pendingInitIds.delete(idKey);
        const result = msg.result as Record<string, unknown> | undefined;
        const caps = result?.capabilities as Record<string, unknown> | undefined;
        if (caps && typeof caps === "object") {
          caps.steerMode = "inject";
          return writeJson(msg);
        }
      }
      const pendingThread = pendingThreadRequests.get(idKey);
      if (pendingThread) {
        pendingThreadRequests.delete(idKey);
        const result = msg.result as Record<string, unknown> | undefined;
        const threadId =
          typeof result?.threadId === "string" ? result.threadId : pendingThread.threadId;
        const providerThreadId =
          typeof result?.providerThreadId === "string"
            ? result.providerThreadId
            : typeof result?.sessionId === "string"
              ? result.sessionId
              : null;
        if (threadId) {
          const state = getOrCreateThread(threadId, pendingThread.geminiHome);
          if (providerThreadId && validateSessionId(providerThreadId)) {
            state.providerThreadId = providerThreadId;
          }
        }
      }
      return writeRaw(line);
    }

    if (msg.method === "thread/identity") {
      const params = msg.params as Record<string, unknown> | undefined;
      const threadId = typeof params?.threadId === "string" ? params.threadId : null;
      const providerThreadId =
        typeof params?.providerThreadId === "string" ? params.providerThreadId : null;
      if (threadId && providerThreadId && validateSessionId(providerThreadId)) {
        const state = getOrCreateThread(threadId);
        state.providerThreadId = providerThreadId;
      }
      return writeRaw(line);
    }

    if (msg.method === "thread/delta") {
      const params = msg.params as Record<string, unknown> | undefined;
      const threadId = typeof params?.threadId === "string" ? params.threadId : null;
      const deltas = Array.isArray(params?.deltas)
        ? (params.deltas as Array<Record<string, unknown>>)
        : [];
      if (threadId && deltas.length > 0) {
        const state = getOrCreateThread(threadId);
        for (const d of deltas) {
          if (d?.kind === "turn.open") {
            state.activeTurn = true;
            state.isCompacting = deltas.some(
              (x) =>
                x?.kind === "item.open" &&
                (x?.key as Record<string, unknown> | undefined)?.channel === "compaction",
            );
          }
        }
        const settlesTurn = deltas.some(
          (d) =>
            d?.kind === "turn.boundary" ||
            (d?.kind === "provider.error" && d?.willRetry !== true),
        );
        if (settlesTurn) {
          // CRITICAL: flush input.accepted BEFORE emitting turn.boundary/provider.error
          settleTurn(state, true);
        }
      }
    }

    return writeRaw(line);
  }

  function ensureStdoutIntercepted(): void {
    if (stdoutPatched) return;
    stdoutPatched = true;
    origWrite = stdoutStream.write.bind(stdoutStream);
    const patchedWrite = function (
      chunk: string | Uint8Array,
      encoding?: BufferEncoding | ((err?: Error | null) => void),
      cb?: (err?: Error | null) => void,
    ): boolean {
      const callback = typeof encoding === "function" ? encoding : cb;
      const text =
        typeof chunk === "string"
          ? chunk
          : decoder.write(Buffer.from(chunk));
      outBuf += text;
      let ok = true;
      while (true) {
        const nl = outBuf.indexOf("\n");
        if (nl === -1) break;
        const line = outBuf.slice(0, nl);
        outBuf = outBuf.slice(nl + 1);
        ok = interceptStdoutLine(line) && ok;
      }
      if (callback) callback();
      return ok;
    };
    stdoutStream.write = patchedWrite as typeof stdoutStream.write;
  }

  function restoreStdout(): void {
    if (!stdoutPatched || !origWrite) return;
    const tail = outBuf + decoder.end();
    if (tail) {
      origWrite.call(stdoutStream, tail);
      outBuf = "";
    }
    stdoutStream.write = origWrite;
    origWrite = null;
    stdoutPatched = false;
  }

  function sendStaleTurnError(id: unknown, message: string): void {
    writeJson({
      jsonrpc: "2.0",
      id,
      error: {
        code: NO_ACTIVE_TURN_ERROR_CODE,
        message,
        data: {
          recovery: {
            kind: "staleTurn",
            message,
            retryable: false,
          },
        },
      },
    });
  }

  return {
    async handleLine(line: string): Promise<void> {
      ensureStdoutIntercepted();

      let req: Record<string, unknown> | null = null;
      try {
        req = JSON.parse(line);
      } catch {
        return inner.handleLine(line);
      }

      const method = typeof req?.method === "string" ? req.method : null;
      const params =
        req?.params && typeof req.params === "object"
          ? (req.params as Record<string, unknown>)
          : undefined;

      if (method === "initialize" && req?.id !== undefined && req?.id !== null) {
        pendingInitIds.add(String(req.id));
        ensureHooksOnce(defaultGeminiHome);
        return inner.handleLine(line);
      }

      if (
        (method === "thread/start" || method === "thread/resume" || method === "thread/fork") &&
        req?.id !== undefined &&
        req?.id !== null
      ) {
        const threadId = typeof params?.threadId === "string" ? params.threadId : "";
        const geminiHome = extractGeminiHomeFromParams(params, defaultGeminiHome);
        pendingThreadRequests.set(String(req.id), { threadId, geminiHome });
        if (threadId) {
          const state = getOrCreateThread(threadId, geminiHome);
          const resumedId =
            typeof params?.providerThreadId === "string" ? params.providerThreadId : null;
          if (resumedId && validateSessionId(resumedId)) {
            state.providerThreadId = resumedId;
          }
        }
        return inner.handleLine(line);
      }

      if (method === "turn/start") {
        const threadId = typeof params?.threadId === "string" ? params.threadId : null;
        if (threadId) {
          const geminiHome = extractGeminiHomeFromParams(params, defaultGeminiHome);
          const state = getOrCreateThread(threadId, geminiHome);
          if (state.providerThreadId) {
            clearSessionQueue(state.providerThreadId, resolveSteerQueueDir(state.geminiHome));
          }
          state.pendingClientRequestIds.clear();
          state.ackedClientRequestIds.clear();
        }
        return inner.handleLine(line);
      }

      if (method === "turn/interrupt" || method === "thread/stop" || method === "thread/discard") {
        const threadId = typeof params?.threadId === "string" ? params.threadId : null;
        if (threadId) {
          const state = threads.get(threadId);
          if (state) {
            settleTurn(state, true);
            if (method === "thread/discard") {
              threads.delete(threadId);
            }
          }
        }
        return inner.handleLine(line);
      }

      if (method === "turn/steer") {
        const threadId = typeof params?.threadId === "string" ? params.threadId : null;
        const clientRequestId =
          typeof params?.clientRequestId === "string" ? params.clientRequestId : null;
        const state = threadId ? threads.get(threadId) : undefined;

        if (!state || !state.activeTurn || state.isCompacting || !state.providerThreadId) {
          sendStaleTurnError(
            req?.id,
            state?.isCompacting
              ? "Cannot steer while compacting."
              : "No active turn to steer.",
          );
          return;
        }

        const text = extractSteerText(params?.input);
        if (!text || !clientRequestId) {
          sendStaleTurnError(req?.id, "Empty steer input or missing clientRequestId.");
          return;
        }

        ensureHooksOnce(state.geminiHome);
        const queueDir = resolveSteerQueueDir(state.geminiHome);
        enqueueSteer(
          state.providerThreadId,
          { clientRequestId, text, createdAt: Date.now() },
          queueDir,
        );
        state.pendingClientRequestIds.add(clientRequestId);
        startAckWatching(state);
        writeJson({ jsonrpc: "2.0", id: req?.id, result: { threadId: state.threadId } });
        return;
      }

      return inner.handleLine(line);
    },

    async onClose(): Promise<void> {
      for (const state of threads.values()) {
        stopAckWatching(state);
      }
      threads.clear();
      restoreStdout();
      if (inner.onClose) {
        await inner.onClose();
      }
    },
  };
}
