import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  resolveGeminiHome,
  resolveSteerQueueDir,
  validateSessionId,
  enqueueSteer,
  drainSteers,
  appendAck,
  readAckedIds,
  clearSessionQueue,
  pruneStaleQueueFiles,
  formatSteerReason,
  formatSteerFollowupPrompt,
} from "../steer-queue.ts";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-steer-queue-"));
}

test("validateSessionId accepts safe IDs and rejects traversal or empty", () => {
  assert.equal(validateSessionId("abc-123_XYZ.0"), true);
  assert.equal(validateSessionId(""), false);
  assert.equal(validateSessionId("."), false);
  assert.equal(validateSessionId(".."), false);
  assert.equal(validateSessionId("../evil"), false);
  assert.equal(validateSessionId("a/b"), false);
  assert.equal(validateSessionId("has space"), false);
});

test("resolveGeminiHome respects GEMINI_HOME, HOME, and defaults cleanly", () => {
  assert.equal(resolveGeminiHome({ GEMINI_HOME: "/custom/gem" }), "/custom/gem");
  assert.equal(resolveGeminiHome({ HOME: "/custom/home" }), path.join("/custom/home", ".gemini"));
  assert.equal(
    resolveSteerQueueDir("/custom/gem"),
    path.join("/custom/gem", "config", "bb-steer-queue"),
  );
});

test("enqueueSteer and drainSteers preserve FIFO order and drain atomically once", () => {
  const dir = makeTempDir();
  try {
    enqueueSteer("sess-1", { clientRequestId: "req-1", text: "first", createdAt: 100 }, dir);
    enqueueSteer("sess-1", { clientRequestId: "req-2", text: "second", createdAt: 200 }, dir);

    const drained1 = drainSteers("sess-1", dir);
    assert.deepEqual(drained1, [
      { clientRequestId: "req-1", text: "first", createdAt: 100 },
      { clientRequestId: "req-2", text: "second", createdAt: 200 },
    ]);

    const drained2 = drainSteers("sess-1", dir);
    assert.deepEqual(drained2, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("drainSteers skips malformed JSON lines and isolates sessions", () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(
      path.join(dir, "sess-bad.jsonl"),
      `{"clientRequestId":"r1","text":"good","createdAt":1}\nNOT_JSON\n{"missing":"fields"}\n{"clientRequestId":"r2","text":"also good","createdAt":2}\n`,
      "utf8",
    );
    enqueueSteer("sess-other", { clientRequestId: "r3", text: "other", createdAt: 3 }, dir);

    const bad = drainSteers("sess-bad", dir);
    assert.deepEqual(bad.map((e) => e.clientRequestId), ["r1", "r2"]);

    const other = drainSteers("sess-other", dir);
    assert.deepEqual(other.map((e) => e.clientRequestId), ["r3"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("appendAck, readAckedIds, and clearSessionQueue manage queue, ack, and orphaned draining files", () => {
  const dir = makeTempDir();
  try {
    assert.equal(readAckedIds("sess-a", dir).size, 0);
    enqueueSteer("sess-a", { clientRequestId: "req-a1", text: "hi", createdAt: 1 }, dir);
    const orphanDraining = path.join(dir, "sess-a.draining.99999.abcdef.jsonl");
    fs.writeFileSync(orphanDraining, "{}\n", "utf8");
    appendAck("sess-a", ["req-a1", "req-a2"], dir, "hook", 500);

    const acked = readAckedIds("sess-a", dir);
    assert.equal(acked.has("req-a1"), true);
    assert.equal(acked.has("req-a2"), true);
    assert.equal(acked.size, 2);

    const ackRaw = fs.readFileSync(path.join(dir, "sess-a.ack.jsonl"), "utf8");
    assert.match(ackRaw, /"via":"hook"/);

    clearSessionQueue("sess-a", dir);
    assert.deepEqual(drainSteers("sess-a", dir), []);
    assert.equal(readAckedIds("sess-a", dir).size, 0);
    assert.equal(fs.existsSync(orphanDraining), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pruneStaleQueueFiles removes files older than maxAgeMs and keeps fresh ones", () => {
  const dir = makeTempDir();
  try {
    const oldFile = path.join(dir, "old.jsonl");
    const freshFile = path.join(dir, "fresh.jsonl");
    fs.writeFileSync(oldFile, "{}\n", "utf8");
    fs.writeFileSync(freshFile, "{}\n", "utf8");
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000);
    fs.utimesSync(oldFile, oldTime, oldTime);

    pruneStaleQueueFiles(dir, 24 * 3600 * 1000);
    assert.equal(fs.existsSync(oldFile), false);
    assert.equal(fs.existsSync(freshFile), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("formatSteerReason and formatSteerFollowupPrompt format single and batched steers", () => {
  const single = [{ clientRequestId: "1", text: "stop and pivot", createdAt: 1 }];
  const reason1 = formatSteerReason(single);
  assert.match(reason1, /Mid-turn message from the user/);
  assert.match(reason1, /stop and pivot/);

  const multi = [
    { clientRequestId: "1", text: "first note", createdAt: 1 },
    { clientRequestId: "2", text: "second note", createdAt: 2 },
  ];
  const reason2 = formatSteerReason(multi);
  assert.match(reason2, /first note/);
  assert.match(reason2, /second note/);

  const followup = formatSteerFollowupPrompt(multi);
  assert.match(followup, /first note/);
  assert.match(followup, /second note/);
});
