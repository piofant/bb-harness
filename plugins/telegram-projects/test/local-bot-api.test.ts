import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  downloadTelegramFile,
  saveTelegramFile,
  setBotApi,
  botApiLocal,
  botFileLimit,
  CLOUD_BOT_API,
} from "../adapters";

const token = async () => "TOKEN";
const signal = new AbortController().signal;
function local(filePath: (root: string) => string, size?: number) {
  const root = mkdtempSync(join(tmpdir(), "tg-local-"));
  mkdirSync(join(root, "TOKEN", "documents"), { recursive: true });
  writeFileSync(join(root, "TOKEN", "documents", "file_1.mp4"), Buffer.alloc(1024, 7));
  setBotApi("http://127.0.0.1:8081", root);
  const real = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    urls.push(String(url));
    return Response.json({ ok: true, result: { file_path: filePath(root), ...(size ? { file_size: size } : {}) } });
  }) as typeof fetch;
  return {
    root,
    urls,
    restore: () => {
      globalThis.fetch = real;
      setBotApi(CLOUD_BOT_API);
      rmSync(root, { recursive: true, force: true });
    },
  };
}
test("bot api: the cloud by default with 20 MB; a local server lifts the limit to 2000 MB; junk falls back to the cloud", () => {
  setBotApi("");
  assert.equal(botApiLocal(), false);
  assert.equal(botFileLimit(), 20 * 1024 * 1024);
  setBotApi("http://127.0.0.1:8081/");
  assert.equal(botApiLocal(), true);
  assert.equal(botFileLimit(), 2000 * 1024 * 1024);
  setBotApi("javascript:alert(1)");
  assert.equal(botApiLocal(), false);
  // The token is in every URL: a server off this machine is never trusted with it.
  for (const far of ["http://evil.example:8081", "https://10.0.0.5:8081", "http://127.0.0.1.evil.com"]) {
    setBotApi(far);
    assert.equal(botApiLocal(), false, far);
  }
});
test("bot api local: calls go to the local server and a file is read from its disk", async () => {
  const t = local((root) => join(root, "TOKEN", "documents", "file_1.mp4"));
  try {
    const bytes = await downloadTelegramFile(token, "id", signal);
    assert.equal(bytes.length, 1024);
    assert.equal(t.urls[0], "http://127.0.0.1:8081/botTOKEN/getFile");
    assert.equal(t.urls.length, 1, "no HTTP download");
  } finally {
    t.restore();
  }
});
test("bot api local: a path outside the server's folder, with .., or through a symlink out of it is refused", async () => {
  for (const bad of [
    () => "/etc/passwd",
    (root: string) => join(root, "TOKEN", "..", "..", "etc", "passwd").replace(/\/\.\.\//, "/../"),
    (root: string) => root + "/TOKEN/documents/../../../etc/passwd",
  ]) {
    const t = local(bad);
    try {
      await assert.rejects(downloadTelegramFile(token, "id", signal), /file_invalid|file_download_failed/);
    } finally {
      t.restore();
    }
  }
  const t = local((root) => join(root, "TOKEN", "documents", "link"));
  try {
    symlinkSync("/etc/hostname", join(t.root, "TOKEN", "documents", "link"));
    await assert.rejects(downloadTelegramFile(token, "id", signal), /file_invalid/);
  } finally {
    t.restore();
  }
});
test("bot api local: a big file is hard-linked into the inbox, a second one with the same name gets (2)", async () => {
  const t = local((root) => join(root, "TOKEN", "documents", "file_1.mp4"), 1024);
  const inbox = mkdtempSync(join(tmpdir(), "inbox-"));
  try {
    const dir = join(inbox, "2026-12-07");
    const first = await saveTelegramFile(token, "id", "Запись встречи.mp4", dir, signal);
    const second = await saveTelegramFile(token, "id", "Запись встречи.mp4", dir, signal);
    assert.equal(first, join(dir, "Запись встречи.mp4"));
    assert.equal(second, join(dir, "Запись встречи (2).mp4"));
    assert.equal(statSync(first).ino, statSync(join(t.root, "TOKEN", "documents", "file_1.mp4")).ino, "no second copy on disk");
    assert.equal(readFileSync(second).length, 1024);
    const sneaky = await saveTelegramFile(token, "id", "../../evil.sh", dir, signal);
    assert.equal(sneaky, join(dir, "evil.sh"), "a name never leaves the folder");
  } finally {
    t.restore();
    rmSync(inbox, { recursive: true, force: true });
  }
});
test("bot api local: a file over 2000 MB is file_too_large", async () => {
  const t = local((root) => join(root, "TOKEN", "documents", "file_1.mp4"), 2001 * 1024 * 1024);
  try {
    await assert.rejects(downloadTelegramFile(token, "id", signal), /file_too_large/);
  } finally {
    t.restore();
  }
});
test("bot api local: a very long Cyrillic name is cut to fit the file system, its extension kept", async () => {
  const t = local((root) => join(root, "TOKEN", "documents", "file_1.mp4"), 1024);
  const inbox = mkdtempSync(join(tmpdir(), "inbox-"));
  try {
    const path = await saveTelegramFile(token, "id", "Очень длинное имя ".repeat(20) + ".mp4", inbox, signal);
    assert.ok(path.endsWith(".mp4"));
    assert.ok(Buffer.byteLength(path.split("/").at(-1)!) <= 204);
  } finally {
    t.restore();
    rmSync(inbox, { recursive: true, force: true });
  }
});
