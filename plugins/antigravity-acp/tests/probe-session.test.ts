import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { antigravityHome, removeProbeSession } from "../probe-session.ts";

const ID = "6d21eec2-1b62-4819-8342-445dfa8a3320";
const OTHER = "17391734-1b62-4819-8342-445dfa8a3320";

function home() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-probe-"));
  for (const id of [ID, OTHER]) {
    fs.mkdirSync(path.join(root, "brain", id, ".system_generated"), { recursive: true });
    fs.mkdirSync(path.join(root, "conversations"), { recursive: true });
    for (const ext of [".db", ".db-shm", ".db-wal", ".meta"]) fs.writeFileSync(path.join(root, "conversations", id + ext), "x");
  }
  return root;
}

test("removes exactly the probe session's files and brain folder", () => {
  const root = home();
  const removed = removeProbeSession(ID, root);
  assert.equal(removed.length, 5);
  assert.equal(fs.existsSync(path.join(root, "brain", ID)), false);
  assert.deepEqual(fs.readdirSync(path.join(root, "conversations")).sort(), [".db", ".db-shm", ".db-wal", ".meta"].map((e) => OTHER + e).sort());
  assert.ok(fs.existsSync(path.join(root, "brain", OTHER)));
});

test("ignores anything that is not a session id", () => {
  const root = home();
  for (const bad of [undefined, "", "..", "../brain", ID + "/..", "*", 42]) assert.deepEqual(removeProbeSession(bad, root), []);
  assert.equal(fs.readdirSync(path.join(root, "conversations")).length, 8);
});

test("follows GEMINI_HOME, then the server's HOME, like the wrapper", () => {
  assert.equal(antigravityHome({ GEMINI_HOME: "/x/g", HOME: "/h" }), "/x/g/antigravity-acp");
  assert.equal(antigravityHome({ HOME: "/h" }), "/h/.gemini/antigravity-acp");
});
