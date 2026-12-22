import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import {
  STEER_HOOK_NAME,
  renderSteerHookScript,
  mergeSteerHooksJson,
  ensureSteerHooksInstalled,
  resolveNodePathForHook,
} from "../steer-hook-script.ts";
import { enqueueSteer, readAckedIds, resolveSteerQueueDir } from "../steer-queue.ts";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-steer-hook-"));
}

test("renderSteerHookScript uses pinned node shebang or env fallback and passes empty queue fast-path", () => {
  const dir = makeTempDir();
  try {
    const geminiHome = path.join(dir, ".gemini");
    const scriptPath = path.join(dir, "agy-steer-hook.mjs");
    const src = renderSteerHookScript(process.execPath);
    assert.ok(src.startsWith(`#!${process.execPath}\n`));
    assert.ok(renderSteerHookScript(null).startsWith("#!/usr/bin/env node\n"));
    fs.writeFileSync(scriptPath, src, { mode: 0o755 });

    const res = spawnSync(scriptPath, ["pre-tool"], {
      input: JSON.stringify({ conversationId: "sess-empty", toolCall: { name: "run_command" } }),
      env: { ...process.env, GEMINI_HOME: geminiHome },
      encoding: "utf8",
    });
    assert.equal(res.status, 0);
    assert.deepEqual(JSON.parse(res.stdout.trim()), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveNodePathForHook never pins Electron execPath when manifest is absent", () => {
  const dir = makeTempDir();
  try {
    const resolved = resolveNodePathForHook({
      installDir: dir,
      execPath: "/Applications/bb.app/Contents/MacOS/Electron",
      env: {},
      skipDefaultManifest: true,
    });
    assert.equal(resolved, null);

    const resolvedNode = resolveNodePathForHook({
      installDir: dir,
      execPath: "/usr/local/bin/node",
      env: {},
      skipDefaultManifest: true,
    });
    assert.equal(resolvedNode, "/usr/local/bin/node");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("steer hook drains pending steers, writes ack with via=hook, and outputs PreToolUse deny reason", () => {
  const dir = makeTempDir();
  try {
    const geminiHome = path.join(dir, ".gemini");
    const queueDir = resolveSteerQueueDir(geminiHome);
    const scriptPath = path.join(dir, "agy-steer-hook.mjs");
    fs.writeFileSync(scriptPath, renderSteerHookScript(process.execPath), { mode: 0o755 });

    enqueueSteer("sess-live", { clientRequestId: "req-1", text: "pivot now", createdAt: 10 }, queueDir);
    enqueueSteer("sess-live", { clientRequestId: "req-2", text: "also check X", createdAt: 20 }, queueDir);

    const res1 = spawnSync(scriptPath, ["pre-tool"], {
      input: JSON.stringify({ conversationId: "sess-live", toolCall: { name: "run_command" } }),
      env: { ...process.env, GEMINI_HOME: geminiHome },
      encoding: "utf8",
    });
    assert.equal(res1.status, 0);
    const out1 = JSON.parse(res1.stdout.trim());
    assert.equal(out1.decision, "deny");
    assert.match(out1.reason, /Mid-turn message from the user/);
    assert.match(out1.reason, /pivot now/);
    assert.match(out1.reason, /also check X/);

    const acked = readAckedIds("sess-live", queueDir);
    assert.equal(acked.has("req-1"), true);
    assert.equal(acked.has("req-2"), true);
    const ackRaw = fs.readFileSync(path.join(queueDir, "sess-live.ack.jsonl"), "utf8");
    assert.match(ackRaw, /"via":"hook"/);

    const res2 = spawnSync(scriptPath, ["pre-tool"], {
      input: JSON.stringify({ conversationId: "sess-live", toolCall: { name: "run_command" } }),
      env: { ...process.env, GEMINI_HOME: geminiHome },
      encoding: "utf8",
    });
    assert.equal(res2.status, 0);
    assert.deepEqual(JSON.parse(res2.stdout.trim()), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("steer hook fails open on invalid stdin or unsafe conversationId", () => {
  const dir = makeTempDir();
  try {
    const scriptPath = path.join(dir, "agy-steer-hook.mjs");
    fs.writeFileSync(scriptPath, renderSteerHookScript(process.execPath), { mode: 0o755 });

    for (const badInput of ["not-json", JSON.stringify({ conversationId: "../bad" }), "{}"]) {
      const res = spawnSync(scriptPath, ["pre-tool"], {
        input: badInput,
        env: { ...process.env, GEMINI_HOME: path.join(dir, ".gemini") },
        encoding: "utf8",
      });
      assert.equal(res.status, 0);
      assert.deepEqual(JSON.parse(res.stdout.trim()), {});
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mergeSteerHooksJson preserves other hooks, quotes paths with spaces, and refuses corrupt JSON", () => {
  const existing = JSON.stringify({
    "user-linter": { PostToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "echo ok" }] }] },
  });
  const merged = mergeSteerHooksJson(existing, "/Users/My Name/.gemini/config/agy-steer-hook.mjs");
  assert.ok(merged);
  const parsed = JSON.parse(merged);
  assert.deepEqual(parsed["user-linter"], JSON.parse(existing)["user-linter"]);
  assert.equal(parsed[STEER_HOOK_NAME].PreToolUse[0].matcher, ".*");
  assert.equal(
    parsed[STEER_HOOK_NAME].PreToolUse[0].hooks[0].command,
    `'/Users/My Name/.gemini/config/agy-steer-hook.mjs' pre-tool`,
  );

  const merged2 = mergeSteerHooksJson(merged, "/Users/My Name/.gemini/config/agy-steer-hook.mjs");
  assert.equal(merged2, merged);

  assert.equal(mergeSteerHooksJson("{broken json", "/tmp/hook.mjs"), null);
});

test("ensureSteerHooksInstalled installs script and hooks.json idempotently", () => {
  const dir = makeTempDir();
  try {
    const geminiHome = path.join(dir, ".gemini");
    const notes = [];
    const r1 = ensureSteerHooksInstalled({ geminiHome, nodePath: process.execPath, notes });
    assert.equal(r1.ok, true);
    assert.equal(fs.existsSync(r1.scriptPath), true);
    assert.equal(fs.existsSync(r1.hooksJsonPath), true);

    const hooks = JSON.parse(fs.readFileSync(r1.hooksJsonPath, "utf8"));
    assert.ok(hooks[STEER_HOOK_NAME]?.PreToolUse?.length === 1);

    const mtime1 = fs.statSync(r1.scriptPath).mtimeMs;
    const r2 = ensureSteerHooksInstalled({ geminiHome, nodePath: process.execPath, notes });
    assert.equal(r2.ok, true);
    assert.equal(fs.statSync(r2.scriptPath).mtimeMs, mtime1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
