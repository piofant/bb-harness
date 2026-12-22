import assert from "node:assert/strict";
import { chmod, copyFile, mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline";
import test from "node:test";
import { renderWrapperScript } from "../wrapper-script.ts";

// When a step fails, the Antigravity server marks every open tool call as failed with that step's
// error. Reads stay open until the end of the turn, so finished reads showed up as failed.
async function runTurn(script) {
  const root = await mkdtemp(join(tmpdir(), "agy-read-flush-"));
  const geminiHome = join(root, "gemini");
  await mkdir(join(geminiHome, "config"), { recursive: true });
  const wrapper = join(root, "agy_acp_server.par");
  await writeFile(wrapper, renderWrapperScript({ nodePath: process.execPath, realBinaryPath: null }), { mode: 0o755 });
  const fake = join(root, "chunk-agent.mjs");
  await copyFile(join(process.cwd(), "test/fixtures/chunk-agent.mjs"), fake);
  await chmod(fake, 0o755);
  const child = spawn(wrapper, [], {
    env: { ...process.env, ANTIGRAVITY_REAL_SERVER_PATH: fake, GEMINI_HOME: geminiHome, CHUNK_SCRIPT: JSON.stringify(script) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = [];
  let stderr = "";
  child.stderr.on("data", (c) => { stderr += c; });
  readline.createInterface({ input: child.stdout }).on("line", (l) => lines.push(JSON.parse(l)));
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "session/prompt",
    params: { sessionId: "s1", prompt: [{ type: "text", text: "hi" }] } }) + "\n");
  child.stdin.end();
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 0, stderr);
  return lines.filter((l) => l.params?.update?.toolCallId).map((l) => l.params.update);
}

const read = (id, path) => ({ sessionUpdate: "tool_call", toolCallId: id, kind: "read", status: "in_progress", title: "Read", locations: [{ path }] });
const command = (id) => ({ sessionUpdate: "tool_call", toolCallId: id, kind: "execute", status: "in_progress", title: "Run" });
const failed = (id, error) => ({ sessionUpdate: "tool_call_update", toolCallId: id, status: "failed", rawOutput: error });

test("a read failed by another step's error is passed on as completed", async () => {
  const timeout = "Command timed out after 600.0s";
  const updates = await runTurn([read("r1", "/tmp/a.md"), command("c1"), failed("r1", timeout), failed("c1", timeout)]);
  const r1 = updates.filter((u) => u.toolCallId === "r1").at(-1);
  const c1 = updates.filter((u) => u.toolCallId === "c1").at(-1);
  assert.equal(r1.status, "completed");
  assert.equal(r1.rawOutput, undefined);
  assert.deepEqual(c1, failed("c1", timeout), "the command that really failed is untouched");
});

test("a read's own error stays failed", async () => {
  const own = failed("r2", "Access to path '/tmp/b.md' is denied");
  const updates = await runTurn([read("r2", "/tmp/b.md"), own]);
  assert.deepEqual(updates.at(-1), own);
});

test("completed reads and other tools pass through unchanged", async () => {
  const done = { sessionUpdate: "tool_call_update", toolCallId: "r3", status: "completed" };
  const updates = await runTurn([read("r3", "/tmp/c.md"), done, command("c2"), failed("c2", "boom")]);
  assert.deepEqual(updates.at(1), done);
  assert.deepEqual(updates.at(-1), failed("c2", "boom"));
});

test("a read without a known path is left as the server sent it", async () => {
  const noPath = { sessionUpdate: "tool_call", toolCallId: "r4", kind: "read", status: "in_progress", title: "Read" };
  const updates = await runTurn([noPath, failed("r4", "Command timed out")]);
  assert.equal(updates.at(-1).status, "failed");
});

test("a read flushed twice in one turn stays completed both times", async () => {
  const updates = await runTurn([read("r5", "/tmp/e.md"), failed("r5", "Command timed out"), failed("r5", "MCP error")]);
  assert.deepEqual(updates.filter((u) => u.toolCallId === "r5").map((u) => u.status), ["in_progress", "completed", "completed"]);
});

test("a read's own error that names only the file stays failed", async () => {
  const own = failed("r6", "e2.md is a binary file");
  const updates = await runTurn([read("r6", "/tmp/x/e2.md"), own]);
  assert.deepEqual(updates.at(-1), own);
});
