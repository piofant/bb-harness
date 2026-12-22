import test from "node:test";
import assert from "node:assert/strict";
import { downloadTelegramFile } from "../adapters";

const token = async () => "TOKEN";
const signal = new AbortController().signal;
/** Replaces fetch for one test: getFile answers with `file`, the file URL with `body`. */
function telegramWith(
  file: () => Response,
  body: () => Response | Promise<Response> = () => new Response(new Uint8Array([1, 2, 3])),
) {
  const real = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    urls.push(String(url));
    return String(url).endsWith("/getFile") ? file() : body();
  }) as typeof fetch;
  return { urls, restore: () => (globalThis.fetch = real) };
}
const found = (result: Record<string, unknown>) => () => Response.json({ ok: true, result });
test("download: getFile, then the file from Telegram's file URL", async () => {
  const t = telegramWith(found({ file_path: "documents/file_1.pdf", file_size: 3 }));
  try {
    const bytes = await downloadTelegramFile(token, "id", signal);
    assert.deepEqual([...bytes], [1, 2, 3]);
    assert.equal(t.urls[1], "https://api.telegram.org/file/botTOKEN/documents/file_1.pdf");
  } finally {
    t.restore();
  }
});
test("download: a file over the limit, or refused by Telegram as too big, is file_too_large", async () => {
  const cases: Array<[() => Response, (() => Response) | undefined]> = [
    [() => Response.json({ ok: false, error_code: 400, description: "Bad Request: file is too big" }, { status: 400 }), undefined],
    [found({ file_path: "music/file_2.mp3", file_size: 99 }), undefined],
    [found({ file_path: "music/file_2.mp3" }), () => new Response(new Uint8Array(10), { headers: { "content-length": "10" } })],
    [found({ file_path: "music/file_2.mp3" }), () => new Response(new Uint8Array(10))],
  ];
  for (const [file, body] of cases) {
    const t = telegramWith(file, body);
    try {
      await assert.rejects(downloadTelegramFile(token, "id", signal, 5), /file_too_large/);
    } finally {
      t.restore();
    }
  }
});
test("download: a strange file path is file_invalid; a failed request is file_download_failed", async () => {
  let t = telegramWith(found({ file_path: "documents/../../secret" }));
  try {
    await assert.rejects(downloadTelegramFile(token, "id", signal), /file_invalid/);
  } finally {
    t.restore();
  }
  t = telegramWith(found({ file_path: "documents/file_1.pdf" }), () => new Response("gone", { status: 404 }));
  try {
    await assert.rejects(downloadTelegramFile(token, "id", signal), /file_download_failed/);
  } finally {
    t.restore();
  }
  t = telegramWith(() => Response.json({ ok: false, error_code: 400, description: "Bad Request: wrong file_id" }, { status: 400 }));
  try {
    await assert.rejects(downloadTelegramFile(token, "id", signal), /file_download_failed/);
  } finally {
    t.restore();
  }
});
