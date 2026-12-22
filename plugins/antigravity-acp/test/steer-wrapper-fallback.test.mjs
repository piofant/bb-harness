import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

import { renderWrapperScript } from "../wrapper-script.ts";
import { enqueueSteer, readAckedIds, resolveSteerQueueDir } from "../steer-queue.ts";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-wrapper-steer-"));
}

function createFakeAgent(dir, scriptBody) {
  const agentPath = path.join(dir, "fake-agent.mjs");
  fs.writeFileSync(agentPath, `#!${process.execPath}\n${scriptBody}\n`, { mode: 0o755 });
  return agentPath;
}

function runWrapperSession(wrapperPath, env, onMessage, initialMessages) {
  return new Promise((resolve, reject) => {
    const child = spawn(wrapperPath, [], { env, stdio: ["pipe", "pipe", "pipe"] });
    const received = [];
    let outBuf = "";
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.stdout.on("data", (d) => {
      outBuf += d.toString("utf8");
      while (true) {
        const idx = outBuf.indexOf("\n");
        if (idx === -1) break;
        const line = outBuf.slice(0, idx).trim();
        outBuf = outBuf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        received.push(msg);
        onMessage(msg, (out) => child.stdin.write(JSON.stringify(out) + "\n"), () => child.stdin.end());
      }
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, received, stderr }));
    for (const m of initialMessages) {
      child.stdin.write(JSON.stringify(m) + "\n");
    }
  });
}

test("wrapper withholds end_turn, chains negative-ID follow-up without prompt_hooks, writes wrapper ack, and restores original id", async () => {
  const dir = makeTempDir();
  try {
    const geminiHome = path.join(dir, ".gemini");
    const queueDir = resolveSteerQueueDir(geminiHome);
    fs.mkdirSync(path.join(geminiHome, "config"), { recursive: true });

    // UserPromptSubmit hook that adds HOOK_CTX — must fire on initial prompt ONLY, NOT on chained follow-up
    const promptHookScript = path.join(dir, "prompt-hook.mjs");
    fs.writeFileSync(
      promptHookScript,
      `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ hookSpecificOutput: { additionalContext: "HOOK_CTX" } }) + "\\n");\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(geminiHome, "config", "prompt_hooks.json"),
      JSON.stringify({ UserPromptSubmit: [{ command: promptHookScript, timeout: 3 }] }),
      "utf8",
    );

    const fakeAgent = createFakeAgent(
      dir,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "session/prompt") {
    const text = (msg.params?.prompt || []).map((b) => b.text || "").join(" | ");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ECHO(" + msg.id + "):" + text } } },
    }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`,
    );

    const wrapperPath = path.join(dir, "wrapper.cjs");
    fs.writeFileSync(
      wrapperPath,
      renderWrapperScript({ nodePath: process.execPath, realBinaryPath: fakeAgent }),
      { mode: 0o755 },
    );

    // Enqueue a late steer before initial prompt finishes (simulating steer during final text generation)
    enqueueSteer("sess-w1", { clientRequestId: "req-w1", text: "add summary", createdAt: 1 }, queueDir);

    const { received } = await runWrapperSession(
      wrapperPath,
      { ...process.env, HOME: dir, GEMINI_HOME: geminiHome },
      (msg, _send, done) => {
        if (msg.id === 101) done();
      },
      [
        {
          jsonrpc: "2.0",
          id: 101,
          method: "session/prompt",
          params: { sessionId: "sess-w1", prompt: [{ type: "text", text: "hello" }] },
        },
      ],
    );

    const chunks = received
      .filter((m) => m.method === "session/update" && m.params?.update?.sessionUpdate === "agent_message_chunk")
      .map((m) => m.params.update.content.text);

    assert.equal(chunks.length, 2, `Expected 2 agent chunks, got ${JSON.stringify(chunks)}`);
    assert.match(chunks[0], /ECHO\(101\):.*hello/);
    const renderedHasPromptHooks = fs.readFileSync(wrapperPath, "utf8").includes("withPromptHookContext");
    if (renderedHasPromptHooks) {
      assert.match(chunks[0], /HOOK_CTX/);
    }
    assert.match(chunks[1], /ECHO\(-1\):add summary/);
    assert.doesNotMatch(chunks[1], /HOOK_CTX/, "prompt_hooks must NOT run on chained steer follow-up");

    const promptReplies = received.filter((m) => m.result?.stopReason === "end_turn");
    assert.equal(promptReplies.length, 1);
    assert.equal(promptReplies[0].id, 101);

    const acked = readAckedIds("sess-w1", queueDir);
    assert.equal(acked.has("req-w1"), true);
    const ackRaw = fs.readFileSync(path.join(queueDir, "sess-w1.ack.jsonl"), "utf8");
    assert.match(ackRaw, /"via":"wrapper"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("wrapper does NOT chain on /compact, cancelled, or error responses", async () => {
  const dir = makeTempDir();
  try {
    const geminiHome = path.join(dir, ".gemini");
    const queueDir = resolveSteerQueueDir(geminiHome);

    const fakeAgent = createFakeAgent(
      dir,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "session/prompt") {
    const text = (msg.params?.prompt || []).map((b) => b.text || "").join("");
    if (text === "/compact") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    } else if (text === "cancel-me") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "boom" } }) + "\\n");
    }
  }
});
`,
    );

    const wrapperPath = path.join(dir, "wrapper.cjs");
    fs.writeFileSync(
      wrapperPath,
      renderWrapperScript({ nodePath: process.execPath, realBinaryPath: fakeAgent }),
      { mode: 0o755 },
    );

    enqueueSteer("sess-skip", { clientRequestId: "req-s1", text: "should not drain", createdAt: 1 }, queueDir);

    let responses = 0;
    const { received } = await runWrapperSession(
      wrapperPath,
      { ...process.env, HOME: dir, GEMINI_HOME: geminiHome },
      (msg, _send, done) => {
        if (msg.id !== undefined) {
          responses++;
          if (responses === 3) done();
        }
      },
      [
        { jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "sess-skip", prompt: [{ type: "text", text: "/compact" }] } },
        { jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "sess-skip", prompt: [{ type: "text", text: "cancel-me" }] } },
        { jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: "sess-skip", prompt: [{ type: "text", text: "err-me" }] } },
      ],
    );

    assert.equal(received.filter((m) => m.id !== undefined).length, 3);
    assert.equal(readAckedIds("sess-skip", queueDir).size, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("wrapper clears pending steer queue on incoming session/cancel", async () => {
  const dir = makeTempDir();
  try {
    const geminiHome = path.join(dir, ".gemini");
    const queueDir = resolveSteerQueueDir(geminiHome);

    const fakeAgent = createFakeAgent(
      dir,
      `
import readline from "node:readline";
let promptId = null;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    // Russian so the wrapper streams it at once (text without Cyrillic is held as a possible English status).
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Начинаю работу: читаю файлы проекта и смотрю, что уже сделано" } } },
    }) + "\\n");
  } else if (msg.method === "session/cancel" && promptId !== null) {
    // Even if end_turn races with cancel, queue must already have been cleared by wrapper
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`,
    );

    const wrapperPath = path.join(dir, "wrapper.cjs");
    fs.writeFileSync(
      wrapperPath,
      renderWrapperScript({ nodePath: process.execPath, realBinaryPath: fakeAgent }),
      { mode: 0o755 },
    );

    enqueueSteer("sess-cancel", { clientRequestId: "req-c1", text: "stale steer", createdAt: 1 }, queueDir);

    const { received } = await runWrapperSession(
      wrapperPath,
      { ...process.env, HOME: dir, GEMINI_HOME: geminiHome },
      (msg, send, done) => {
        if (msg.method === "session/update") {
          send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-cancel" } });
        } else if (msg.id === 50) {
          done();
        }
      },
      [
        {
          jsonrpc: "2.0",
          id: 50,
          method: "session/prompt",
          params: { sessionId: "sess-cancel", prompt: [{ type: "text", text: "work" }] },
        },
      ],
    );

    assert.equal(received.filter((m) => m.id === 50).length, 1);
    assert.equal(readAckedIds("sess-cancel", queueDir).size, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("wrapper enforces 20-followup cap with stderr warning", async () => {
  const dir = makeTempDir();
  try {
    const geminiHome = path.join(dir, ".gemini");
    const queueDir = resolveSteerQueueDir(geminiHome);

    const fakeAgent = createFakeAgent(
      dir,
      `
import readline from "node:readline";
import fs from "node:fs";
import path from "node:path";
const queueFile = path.join(process.env.GEMINI_HOME, "config", "bb-steer-queue", "sess-cap.jsonl");
let count = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "session/prompt") {
    count++;
    // Always re-enqueue a steer so we hit the 20-followup cap
    fs.mkdirSync(path.dirname(queueFile), { recursive: true });
    fs.appendFileSync(queueFile, JSON.stringify({ clientRequestId: "cap-" + count, text: "more " + count, createdAt: count }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`,
    );

    const wrapperPath = path.join(dir, "wrapper.cjs");
    fs.writeFileSync(
      wrapperPath,
      renderWrapperScript({ nodePath: process.execPath, realBinaryPath: fakeAgent }),
      { mode: 0o755 },
    );

    const { received, stderr } = await runWrapperSession(
      wrapperPath,
      { ...process.env, HOME: dir, GEMINI_HOME: geminiHome },
      (msg, _send, done) => {
        if (msg.id === 77) done();
      },
      [
        {
          jsonrpc: "2.0",
          id: 77,
          method: "session/prompt",
          params: { sessionId: "sess-cap", prompt: [{ type: "text", text: "loop" }] },
        },
      ],
    );

    assert.equal(received.filter((m) => m.id === 77).length, 1);
    assert.match(stderr, /cap/i);
    assert.equal(readAckedIds("sess-cap", queueDir).size, 20);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
