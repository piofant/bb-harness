import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";

import { createSteerBridge, extractSteerText } from "../steer-bridge.ts";
import { appendAck, drainSteers, resolveSteerQueueDir } from "../steer-queue.ts";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-steer-bridge-"));
}

function createFakeStdout() {
  const lines = [];
  let buf = "";
  const stream = new Writable({
    write(chunk, _enc, cb) {
      buf += chunk.toString("utf8");
      while (true) {
        const idx = buf.indexOf("\n");
        if (idx === -1) break;
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) lines.push(JSON.parse(line));
      }
      cb();
    },
  });
  return { stream, lines };
}

test("extractSteerText formats text, localFile, localImage, and inline image blocks", () => {
  assert.equal(extractSteerText("plain steer"), "plain steer");
  assert.equal(
    extractSteerText([
      { type: "text", text: "check this" },
      { type: "localFile", path: "/tmp/a.ts" },
      { type: "localImage", path: "/tmp/b.png" },
      { type: "image", mimeType: "image/png", data: "AAA" },
    ]),
    "check this\n[Attached file: /tmp/a.ts]\n[Attached image: /tmp/b.png]\n[Attached inline image]",
  );
  assert.equal(
    extractSteerText([{ type: "localFile", path: "/tmp/only.txt" }]),
    "[Attached file: /tmp/only.txt]",
  );
});

test("rewrites initialize steerMode to inject", async () => {
  const dir = makeTempDir();
  const { stream, lines } = createFakeStdout();
  const forwarded = [];
  const inner = {
    async handleLine(line) {
      forwarded.push(JSON.parse(line));
      const req = JSON.parse(line);
      if (req.method === "initialize") {
        stream.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              capabilities: { steerMode: "queue", canInterrupt: true },
            },
          }) + "\n",
        );
      }
    },
    async onClose() {},
  };

  const bridge = createSteerBridge(inner, {
    stdoutStream: stream,
    defaultGeminiHome: path.join(dir, ".gemini"),
    pollIntervalMs: 20,
    ensureHooks: () => ({ ok: true }),
  });

  try {
    await bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }));
    assert.equal(forwarded.length, 1);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].result.capabilities.steerMode, "inject");
    assert.equal(lines[0].result.capabilities.canInterrupt, true);
  } finally {
    await bridge.onClose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects turn/steer with -32001 staleTurn when no active turn and never forwards turn/steer", async () => {
  const dir = makeTempDir();
  const { stream, lines } = createFakeStdout();
  const forwarded = [];
  const inner = {
    async handleLine(line) {
      forwarded.push(JSON.parse(line));
    },
    async onClose() {},
  };

  const bridge = createSteerBridge(inner, {
    stdoutStream: stream,
    defaultGeminiHome: path.join(dir, ".gemini"),
    pollIntervalMs: 20,
    ensureHooks: () => ({ ok: true }),
  });

  try {
    await bridge.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 42,
        method: "turn/steer",
        params: { threadId: "thr_1", clientRequestId: "c1", input: [{ type: "text", text: "hi" }] },
      }),
    );
    assert.equal(forwarded.length, 0);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].error.code, -32001);
    assert.equal(lines[0].error.data.recovery.kind, "staleTurn");
    assert.equal(lines[0].error.data.recovery.retryable, false);
  } finally {
    await bridge.onClose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("enqueues steer during active turn, replies with threadId, emits input.accepted only after ack and before turn.boundary", async () => {
  const dir = makeTempDir();
  const geminiHome = path.join(dir, ".gemini");
  const queueDir = resolveSteerQueueDir(geminiHome);
  const { stream, lines } = createFakeStdout();
  const forwarded = [];

  const inner = {
    async handleLine(line) {
      const req = JSON.parse(line);
      forwarded.push(req);
      if (req.method === "thread/start") {
        stream.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: { threadId: "thr_live", providerThreadId: "sess_live" },
          }) + "\n",
        );
      } else if (req.method === "turn/start") {
        stream.write(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "thread/delta",
            params: { threadId: "thr_live", deltas: [{ kind: "turn.open" }] },
          }) + "\n",
        );
      }
    },
    async onClose() {},
  };

  const bridge = createSteerBridge(inner, {
    stdoutStream: stream,
    defaultGeminiHome: geminiHome,
    pollIntervalMs: 20,
    ensureHooks: () => ({ ok: true }),
  });

  try {
    await bridge.handleLine(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "thread/start", params: { threadId: "thr_live" } }),
    );
    await bridge.handleLine(
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "turn/start", params: { threadId: "thr_live" } }),
    );

    await bridge.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "turn/steer",
        params: {
          threadId: "thr_live",
          clientRequestId: "req-steer-1",
          input: [{ type: "text", text: "change direction" }],
        },
      }),
    );

    // turn/steer must NOT be forwarded to inner bridge
    assert.equal(forwarded.some((m) => m.method === "turn/steer"), false);
    const steerReply = lines.find((m) => m.id === 3);
    assert.deepEqual(steerReply?.result, { threadId: "thr_live" });

    // Not yet accepted before ack appears!
    assert.equal(
      lines.some((m) => m.method === "thread/delta" && m.params?.deltas?.some((d) => d.kind === "input.accepted")),
      false,
    );

    const queued = drainSteers("sess_live", queueDir);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].text, "change direction");
    assert.equal(queued[0].clientRequestId, "req-steer-1");

    // Simulate hook acknowledging steer, then turn ending immediately
    appendAck("sess_live", ["req-steer-1"], queueDir, "hook");

    stream.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "thread/delta",
        params: { threadId: "thr_live", deltas: [{ kind: "turn.boundary" }] },
      }) + "\n",
    );

    const acceptedIdx = lines.findIndex(
      (m) =>
        m.method === "thread/delta" &&
        m.params?.deltas?.some((d) => d.kind === "input.accepted" && d.clientRequestId === "req-steer-1"),
    );
    const boundaryIdx = lines.findIndex(
      (m) => m.method === "thread/delta" && m.params?.deltas?.some((d) => d.kind === "turn.boundary"),
    );
    assert.ok(acceptedIdx !== -1, "expected input.accepted delta");
    assert.ok(boundaryIdx !== -1, "expected turn.boundary delta");
    assert.ok(acceptedIdx < boundaryIdx, "input.accepted must precede turn.boundary");

    // Subsequent steer after turn.boundary returns -32001 staleTurn
    await bridge.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "turn/steer",
        params: { threadId: "thr_live", clientRequestId: "req-late", input: [{ type: "text", text: "late" }] },
      }),
    );
    assert.equal(lines.find((m) => m.id === 4)?.error?.code, -32001);
  } finally {
    await bridge.onClose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("tracks providerThreadId via thread/identity, isolates per-thread GEMINI_HOME, and clears on thread/stop, thread/discard, and provider.error", async () => {
  const dir = makeTempDir();
  const customGeminiHome = path.join(dir, "custom-gem");
  const queueDir = resolveSteerQueueDir(customGeminiHome);
  const { stream, lines } = createFakeStdout();

  const inner = {
    async handleLine(line) {
      const req = JSON.parse(line);
      if (req.method === "thread/start") {
        // Lazy session: no providerThreadId in initial response
        stream.write(
          JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { threadId: "thr_lazy" } }) + "\n",
        );
      } else if (req.method === "turn/start") {
        stream.write(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "thread/identity",
            params: { threadId: "thr_lazy", providerThreadId: "sess_lazy" },
          }) + "\n",
        );
        stream.write(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "thread/delta",
            params: { threadId: "thr_lazy", deltas: [{ kind: "turn.open" }] },
          }) + "\n",
        );
      }
    },
    async onClose() {},
  };

  const bridge = createSteerBridge(inner, {
    stdoutStream: stream,
    defaultGeminiHome: path.join(dir, "default-gem"),
    pollIntervalMs: 20,
    ensureHooks: () => ({ ok: true }),
  });

  try {
    await bridge.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "thread/start",
        params: { threadId: "thr_lazy", acpLaunchSpec: { env: { GEMINI_HOME: customGeminiHome } } },
      }),
    );
    await bridge.handleLine(
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "turn/start", params: { threadId: "thr_lazy" } }),
    );
    await bridge.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "turn/steer",
        params: { threadId: "thr_lazy", clientRequestId: "c-lazy", input: [{ type: "text", text: "ping" }] },
      }),
    );
    assert.deepEqual(lines.find((m) => m.id === 3)?.result, { threadId: "thr_lazy" });
    assert.equal(fs.existsSync(path.join(queueDir, "sess_lazy.jsonl")), true);

    // thread/stop clears queue and ends activeTurn
    await bridge.handleLine(
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "thread/stop", params: { threadId: "thr_lazy" } }),
    );
    assert.equal(fs.existsSync(path.join(queueDir, "sess_lazy.jsonl")), false);

    // Re-open turn, then settle via provider.error
    await bridge.handleLine(
      JSON.stringify({ jsonrpc: "2.0", id: 5, method: "turn/start", params: { threadId: "thr_lazy" } }),
    );
    stream.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "thread/delta",
        params: {
          threadId: "thr_lazy",
          deltas: [{ kind: "provider.error", message: "boom", settlesTurn: true }],
        },
      }) + "\n",
    );
    await bridge.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "turn/steer",
        params: { threadId: "thr_lazy", clientRequestId: "c-after-err", input: [{ type: "text", text: "nope" }] },
      }),
    );
    assert.equal(lines.find((m) => m.id === 6)?.error?.code, -32001);

    // thread/discard removes thread cleanly
    await bridge.handleLine(
      JSON.stringify({ jsonrpc: "2.0", id: 7, method: "thread/discard", params: { threadId: "thr_lazy" } }),
    );
  } finally {
    await bridge.onClose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects steer during compaction turn with -32001", async () => {
  const dir = makeTempDir();
  const { stream, lines } = createFakeStdout();
  const inner = {
    async handleLine(line) {
      const req = JSON.parse(line);
      if (req.method === "thread/start") {
        stream.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: { threadId: "thr_c", providerThreadId: "sess_c" },
          }) + "\n",
        );
      } else if (req.method === "turn/start") {
        stream.write(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "thread/delta",
            params: {
              threadId: "thr_c",
              deltas: [{ kind: "turn.open" }, { kind: "item.open", key: { channel: "compaction" } }],
            },
          }) + "\n",
        );
      }
    },
    async onClose() {},
  };

  const bridge = createSteerBridge(inner, {
    stdoutStream: stream,
    defaultGeminiHome: path.join(dir, ".gemini"),
    pollIntervalMs: 20,
    ensureHooks: () => ({ ok: true }),
  });

  try {
    await bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "thread/start", params: { threadId: "thr_c" } }));
    await bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "turn/start", params: { threadId: "thr_c" } }));
    await bridge.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "turn/steer",
        params: { threadId: "thr_c", clientRequestId: "c-comp", input: [{ type: "text", text: "wait" }] },
      }),
    );
    assert.equal(lines.find((m) => m.id === 3)?.error?.code, -32001);
  } finally {
    await bridge.onClose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
