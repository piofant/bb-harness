import assert from "node:assert/strict";
import { chmod, copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { renderWrapperScript } from "../wrapper-script.ts";

// The wrapper runs <real server dir>/agy_session_repair.py before session/load and
// session/resume, so a session left with an orphaned checkpoint is fixed before the server
// opens it. Here the "repair script" only records how it was called.
async function runWrapper({ withRepairScript, requests }) {
  const root = await mkdtemp(join(tmpdir(), "agy-repair-wrapper-"));
  const geminiHome = join(root, "gemini");
  await mkdir(join(geminiHome, "antigravity-acp", "conversations"), { recursive: true });
  const wrapper = join(root, "agy_acp_server.par");
  await writeFile(wrapper, renderWrapperScript({ nodePath: process.execPath, realBinaryPath: null }), { mode: 0o755 });
  const fake = join(root, "fake-agent.mjs");
  await copyFile(join(process.cwd(), "test/fixtures/fake-agent.mjs"), fake);
  await chmod(fake, 0o755);
  const mark = join(root, "repair-calls.txt");
  if (withRepairScript) {
    await writeFile(
      join(root, "agy_session_repair.py"),
      "import os, sys\nopen(os.environ['REPAIR_MARK'], 'a').write(' '.join(sys.argv[1:]) + '\\n')\n" +
        "print('{\"session\": \"x\", \"result\": \"repaired\"}')\n",
    );
  }
  const child = spawn(wrapper, [], {
    env: { ...process.env, ANTIGRAVITY_REAL_SERVER_PATH: fake, GEMINI_HOME: geminiHome, REPAIR_MARK: mark },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  child.stdout.resume();
  for (const request of requests) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...request }) + "\n");
  child.stdin.end();
  const code = await new Promise((resolve) => child.once("close", resolve));
  const calls = existsSync(mark) ? (await readFile(mark, "utf8")).trim().split("\n").filter(Boolean) : [];
  await rm(root, { recursive: true, force: true });
  return { code, calls, stderr };
}

test("repairs the session before session/load and session/resume, not before prompts", async () => {
  const { code, calls, stderr } = await runWrapper({
    withRepairScript: true,
    requests: [
      { id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } },
      { id: 2, method: "session/load", params: { sessionId: "17666acc-a1e3-4fd0-ac2d-c286ed80b522", cwd: "/", mcpServers: [] } },
      { id: 3, method: "session/resume", params: { sessionId: "abc-12345" } },
      { id: 4, method: "session/prompt", params: { sessionId: "abc-12345", prompt: [] } },
    ],
  });
  assert.equal(code, 0, stderr);
  assert.deepEqual(calls, [
    "fix 17666acc-a1e3-4fd0-ac2d-c286ed80b522 --on-load",
    "fix abc-12345 --on-load",
  ]);
  assert.match(stderr, /session repair: .*"repaired"/);
});

test("ignores unsafe session ids", async () => {
  const { code, calls } = await runWrapper({
    withRepairScript: true,
    requests: [
      { id: 1, method: "session/load", params: { sessionId: "../../etc/passwd" } },
      { id: 2, method: "session/load", params: { sessionId: 42 } },
      { id: 3, method: "session/load", params: {} },
      { id: 4, method: "session/load", params: { sessionId: "x.db" } },
      { id: 5, method: "session/load", params: { sessionId: "short" } },
    ],
  });
  assert.equal(code, 0);
  assert.deepEqual(calls, []);
});

test("loads normally when the repair script is not installed", async () => {
  const { code, calls, stderr } = await runWrapper({
    withRepairScript: false,
    requests: [{ id: 1, method: "session/load", params: { sessionId: "abc-12345" } }],
  });
  assert.equal(code, 0, stderr);
  assert.deepEqual(calls, []);
  assert.doesNotMatch(stderr, /session repair/);
});
