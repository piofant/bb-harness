import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { CLOUD_BOT_API, sendTelegramDocument, setBotApi } from "../adapters";
import plugin from "../server";

const token = async () => "TOKEN";
const signal = new AbortController().signal;

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "tg-send-"));
  const path = join(root, "Отчёт с пробелами.txt");
  await writeFile(path, "hello");
  setBotApi(CLOUD_BOT_API);
  t.after(async () => {
    setBotApi(CLOUD_BOT_API);
    await rm(root, { recursive: true, force: true });
  });
  // Every request in this file is intercepted; no test can reach Telegram.
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ ok: true, result: { message_id: 42 } }),
  );
  return { root, path, fetch };
}

test("send-file: multipart has the owner, original filename, bytes and a plain caption", async (t) => {
  const { path, fetch } = await fixture(t);
  const result = await sendTelegramDocument(token, 123, path, "Hello <b>owner</b> with spaces", signal);
  assert.deepEqual(result, {
    sent: true, messageId: 42, name: "Отчёт с пробелами.txt", bytes: 5, botApi: CLOUD_BOT_API,
  });
  assert.equal(fetch.mock.callCount(), 1);
  const [url, init] = fetch.mock.calls[0].arguments;
  assert.equal(url, `${CLOUD_BOT_API}/botTOKEN/sendDocument`);
  assert.equal(init?.method, "POST");
  assert.ok(init?.signal instanceof AbortSignal);
  assert.ok(init?.body instanceof FormData);
  const form = init.body;
  assert.equal(form.get("chat_id"), "123");
  assert.equal(form.get("caption"), "Hello <b>owner</b> with spaces");
  assert.equal(form.has("parse_mode"), false);
  const document = form.get("document") as File;
  assert.equal(document.name, "Отчёт с пробелами.txt");
  assert.equal(await document.text(), "hello");
});

for (const [label, makePath, code] of [
  ["missing path", async () => "", "path_required"],
  ["relative path", async () => "relative.txt", "path_required"],
  ["missing file", async (root: string) => join(root, "missing.txt"), "file_not_found"],
  ["directory", async (root: string) => {
    const path = join(root, "directory");
    await mkdir(path);
    return path;
  }, "not_a_file"],
  ["empty file", async (root: string) => {
    const path = join(root, "empty.txt");
    await writeFile(path, "");
    return path;
  }, "file_empty"],
] as const) {
  test(`send-file: ${label} is refused before token lookup or fetch`, async (t) => {
    const { root, fetch } = await fixture(t);
    const source = t.mock.fn(token);
    await assert.rejects(sendTelegramDocument(source, 123, await makePath(root), undefined, signal), { message: code });
    assert.equal(source.mock.callCount(), 0);
    assert.equal(fetch.mock.callCount(), 0);
  });
}

for (const [base, limit] of [[CLOUD_BOT_API, 50], ["http://127.0.0.1:8081", 2000]] as const) {
  test(`send-file: over ${limit} MB is refused before fetch at ${base}`, async (t) => {
    const { path, fetch } = await fixture(t);
    setBotApi(base);
    await truncate(path, limit * 1024 * 1024 + 1);
    await assert.rejects(sendTelegramDocument(token, 123, path, undefined, signal), { message: "file_too_large" });
    assert.equal(fetch.mock.callCount(), 0);
  });
}

test("send-file: local server accepts over 50 MB and uses its URL and 600 s timeout", async (t) => {
  const { path, fetch } = await fixture(t);
  setBotApi("http://127.0.0.1:8081/");
  await truncate(path, 50 * 1024 * 1024 + 1);
  const timeout = t.mock.method(AbortSignal, "timeout");
  const result = await sendTelegramDocument(token, 123, path, undefined, signal);
  assert.equal(result.bytes, 50 * 1024 * 1024 + 1);
  assert.equal(result.botApi, "http://127.0.0.1:8081");
  assert.equal(fetch.mock.calls[0].arguments[0], "http://127.0.0.1:8081/botTOKEN/sendDocument");
  assert.equal(timeout.mock.calls[0].arguments[0], 600_000);
  assert.equal((fetch.mock.calls[0].arguments[1]?.body as FormData).has("caption"), false);
});

test("send-file: caption is cut to 1024 characters and cloud timeout is 120 s", async (t) => {
  const { path, fetch } = await fixture(t);
  const timeout = t.mock.method(AbortSignal, "timeout");
  await sendTelegramDocument(token, 123, path, "я".repeat(1025), signal);
  const form = fetch.mock.calls[0].arguments[1]?.body as FormData;
  assert.equal(form.get("caption"), "я".repeat(1024));
  assert.equal(timeout.mock.calls[0].arguments[0], 120_000);
});

test("send-file: follows a symlink to a regular file, keeping the symlink's filename", async (t) => {
  const { root, path, fetch } = await fixture(t);
  const link = join(root, "alias.txt");
  await symlink(path, link);
  const result = await sendTelegramDocument(token, 123, link, undefined, signal);
  assert.equal(result.name, "alias.txt");
  assert.equal((fetch.mock.calls[0].arguments[1]?.body as FormData).get("document") instanceof Blob, true);
});

test("send-file: missing token or owner is bot_not_paired without fetch", async (t) => {
  const { path, fetch } = await fixture(t);
  await assert.rejects(sendTelegramDocument(async () => "", 123, path, undefined, signal), { message: "bot_not_paired" });
  await assert.rejects(sendTelegramDocument(token, 0, path, undefined, signal), { message: "bot_not_paired" });
  await assert.rejects(sendTelegramDocument(async () => { throw Error("TOKEN"); }, 123, path, undefined, signal), { message: "bot_not_paired" });
  assert.equal(fetch.mock.callCount(), 0);
});

test("send-file: Telegram error descriptions redact every token occurrence", async (t) => {
  const { path, fetch } = await fixture(t);
  fetch.mock.mockImplementation(async () => Response.json({
    ok: false, description: "Bad Request: TOKEN at /botTOKEN/sendDocument",
  }, { status: 400 }));
  await assert.rejects(sendTelegramDocument(token, 123, path, undefined, signal), {
    message: "send_failed: Bad Request: … at /bot…/sendDocument",
  });
});

test("send-file: network errors never expose a URL containing the token", async (t) => {
  const { path, fetch } = await fixture(t);
  fetch.mock.mockImplementation(async () => { throw Error(`${CLOUD_BOT_API}/botTOKEN/sendDocument`); });
  await assert.rejects(sendTelegramDocument(token, 123, path, undefined, signal), { message: "send_failed: request_failed" });
});

async function cliHost(t: TestContext) {
  const host = createFakePluginHost({ pluginId: "telegram-projects", settings: { botToken: "TOKEN" } });
  await plugin(host.bb);
  t.after(() => host.harness.lifecycle.dispose());
  return host;
}

test("send-file CLI: JSON success and caption argv are preserved, including --json as caption", async (t) => {
  const { path, fetch } = await fixture(t);
  const { bb, harness } = await cliHost(t);
  bb.storage.database().prepare("INSERT INTO state VALUES (?,?)").run("owner:id", "123");
  for (const caption of ["Caption with spaces <b>plain</b>", "--json"]) {
    const result = await harness.behavior.runCli(["send-file", path, "--caption", caption]);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), {
      sent: true, messageId: 42, name: "Отчёт с пробелами.txt", bytes: 5, botApi: CLOUD_BOT_API,
    });
    const form = fetch.mock.calls.at(-1)!.arguments[1]?.body as FormData;
    assert.equal(form.get("caption"), caption);
    assert.equal(form.get("chat_id"), "123");
  }
});

test("send-file CLI: short errors go to stderr with exitCode 1 and no stdout", async (t) => {
  const { path, fetch } = await fixture(t);
  const { bb, harness } = await cliHost(t);
  for (const [argv, code] of [
    [["send-file"], "path_required"],
    [["send-file", "relative.txt"], "path_required"],
    [["send-file", path + ".missing"], "file_not_found"],
    [["send-file", path], "bot_not_paired"],
  ] as const) {
    const result = await harness.behavior.runCli([...argv]);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stderr, code);
    assert.equal(result.stdout, "");
  }
  assert.equal(fetch.mock.callCount(), 0);
  bb.storage.database().prepare("INSERT INTO state VALUES (?,?)").run("owner:id", "123");
  fetch.mock.mockImplementation(async () => Response.json({ ok: false, description: "Bad Request TOKEN" }));
  const result = await harness.behavior.runCli(["send-file", path]);
  assert.equal(result.exitCode, 1);
  assert.equal(result.stderr, "send_failed: Bad Request …");
  assert.equal(result.stdout, "");
});
