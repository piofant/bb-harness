import { execFile } from "node:child_process";
import * as fs from "node:fs";
import { link, copyFile, mkdir, readFile, realpath, stat, unlink } from "node:fs/promises";
import { basename, isAbsolute, join, normalize } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  LOCAL_FILE_LIMIT,
  TELEGRAM_FILE_LIMIT,
  TelegramFailure,
  type Task,
  type TaskStatus,
  type Telegram,
} from "./model";
const exec = promisify(execFile);
export const CLOUD_BOT_API = "https://api.telegram.org";
/**
 * Where the bot talks to Telegram: the cloud Bot API or a local telegram-bot-api server (--local), whose
 * getFile answers with a path on its disk under `filesDir`. Set from the plugin settings.
 */
const botApi = { url: CLOUD_BOT_API, filesDir: "/var/lib/telegram-bot-api" };
export function setBotApi(url: string, filesDir?: string) {
  const clean = (url || CLOUD_BOT_API).trim().replace(/\/+$/, "");
  // The token travels in every URL: only the cloud or a server on this machine may receive it.
  botApi.url =
    /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/.test(clean) || clean === CLOUD_BOT_API
      ? clean
      : CLOUD_BOT_API;
  if (filesDir?.trim()) botApi.filesDir = normalize(filesDir.trim()).replace(/\/+$/, "");
}
export const botApiUrl = () => botApi.url;
export const botApiLocal = () => botApi.url !== CLOUD_BOT_API;
/** The biggest file the bot can take: 20 MB from the cloud, 2000 MB from a local server. */
export const botFileLimit = () => (botApiLocal() ? LOCAL_FILE_LIMIT : TELEGRAM_FILE_LIMIT);
export type TokenSource = () => Promise<string>;
/** Sends a local file to the paired owner without exposing the bot token to the caller. */
export async function sendTelegramDocument(
  token: TokenSource,
  chatId: number,
  path: string,
  caption: string | undefined,
  signal: AbortSignal,
) {
  if (!path || !isAbsolute(path)) throw Error("path_required");
  const file = await stat(path).catch(() => {
    throw Error("file_not_found");
  });
  if (!file.isFile()) throw Error("not_a_file");
  if (file.size === 0) throw Error("file_empty");
  const local = botApiLocal();
  const base = botApiUrl();
  if (file.size > (local ? LOCAL_FILE_LIMIT : 50 * 1024 * 1024))
    throw Error("file_too_large");
  const secret = await token().catch(() => "");
  if (!secret || !chatId) throw Error("bot_not_paired");
  const name = basename(path);
  let document: Blob;
  try {
    document = typeof fs.openAsBlob === "function"
      ? await fs.openAsBlob(path)
      : new Blob([await readFile(path)]);
  } catch {
    throw Error("send_failed: file_read_failed");
  }
  const form = new FormData();
  form.set("chat_id", String(chatId));
  form.set("document", document, name);
  if (caption !== undefined) form.set("caption", caption.slice(0, 1024));
  let response: Response;
  let data: { ok?: boolean; result?: { message_id?: number }; description?: string };
  try {
    response = await fetch(`${base}/bot${secret}/sendDocument`, {
      method: "POST",
      body: form,
      signal: AbortSignal.any([signal, AbortSignal.timeout(local ? 600_000 : 120_000)]),
    });
    data = await response.json();
  } catch {
    // Fetch errors can include the request URL, which contains the token.
    throw Error("send_failed: request_failed");
  }
  if (!response.ok || !data?.ok || !Number.isSafeInteger(data.result?.message_id))
    throw Error("send_failed: " + String(data?.description ?? response.status).replaceAll(secret, "…"));
  return { sent: true, messageId: data.result!.message_id!, name, bytes: file.size, botApi: base };
}
export function telegram(
  token: TokenSource,
  signal: AbortSignal,
  timeoutMs = 15_000,
  /** The paired owner's private chat; every chat method targets it. */
  owner: () => number | undefined = () => undefined,
): Telegram {
  return async <T>(
    method: string,
    body: Record<string, unknown>,
  ): Promise<T> => {
    const secret = await token();
    let r: Response;
    try {
      r = await fetch(`${botApi.url}/bot${secret}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...Object.fromEntries(Object.entries(body).filter(([key]) => key !== "strangerChatId")),
          ...(typeof body.strangerChatId === "number" ? { chat_id: body.strangerChatId } : method === "getMe" ||
          method === "getUpdates" ||
          method === "setMyCommands" ||
          method === "setMyDescription" ||
          method === "setMyShortDescription"
            ? {}
            : { chat_id: owner() }),
        }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      });
    } catch {
      throw new TelegramFailure("telegram_network", 30, true);
    }
    let data: any;
    try {
      data = await r.json();
    } catch {
      throw new TelegramFailure("telegram_invalid_response", 30, true);
    }
    if (!data.ok) {
      const d = String(data.description ?? "");
      if (
        d.includes("TOPIC_NOT_MODIFIED") ||
        d.includes("message is not modified")
      )
        return true as T;
      const code =
        d.includes("TOPIC_ID_INVALID") || d.includes("message thread not found")
          ? "topic_missing"
          : d.includes("file is too big")
            ? "file_too_large"
            : `telegram_${data.error_code ?? r.status}`;
      throw new TelegramFailure(
        code,
        Number(data.parameters?.retry_after) || 30,
        r.status >= 500,
      );
    }
    return data.result as T;
  };
}
// Env Catalog prints the stored value; the trailing newline is not part of it.
export async function readEnvToken(
  binary: string,
  baseUrl: string,
  name: string,
  signal: AbortSignal,
): Promise<string> {
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, BB_SERVER_URL: baseUrl };
    const r = await exec(binary, ["env-catalog", "get", name, "--raw"], {
      env,
      timeout: 15_000,
      signal,
    });
    return r.stdout.trim();
  } catch {
    return "";
  }
}
// The first bot seen is remembered; a token of another bot is refused afterwards,
// because topics and bindings belong to the bot that created them.
export async function checkBot(tg: Telegram, expected?: number) {
  const me = await tg("getMe", {});
  if (expected && me.id !== expected) throw new Error("unexpected_bot_identity");
  return {
    id: Number(me.id),
    username: String(me.username),
    topics: me.has_topics_enabled === true,
  };
}
export type LaneRpc = (method: string, input: unknown) => Promise<unknown>;
const runsPageSchema = z.object({
  runs: z.array(
    z
      .object({
        id: z.string(),
        state: z.string(),
        updated_at: z.number(),
        pmThread: z.object({ id: z.string() }).passthrough().nullable().optional(),
        attempts: z.array(
          z
            .object({
              id: z.string(),
              state: z.string(),
              attempt_no: z.number(),
              task_id: z.string(),
              reason: z.string().nullable(),
            })
            .passthrough(),
        ),
      })
      .passthrough(),
  ),
});
const runCardSchema = z
  .object({ tasks: z.array(z.object({ id: z.string(), title: z.string() }).passthrough()) })
  .passthrough()
  .nullable();
// An attempt that is still working or being retried counts as in progress; only "queued" is waiting.
export function statusOf(attemptState: string): TaskStatus {
  if (attemptState === "accepted") return "done";
  if (attemptState === "canceled") return "canceled";
  if (attemptState === "blocked") return "blocked";
  return attemptState === "queued" ? "todo" : "in_progress";
}
/**
 * Reads a project's Lane Pilot tasks over the plugin RPC: `list_runs` for the newest and every open run
 * (task = its latest attempt), `get_run_card` for task titles, which never change and are cached.
 */
export function lanePilotReader(rpc: LaneRpc, pageSize = 10, now = () => Date.now()) {
  const titles = new Map<string, string>();
  return async function read(projectId: string): Promise<Task[]> {
    const { runs } = runsPageSchema.parse(
      await rpc("list_runs", { projectId, offset: 0, limit: pageSize, pinOpen: true }),
    );
    const tasks: Task[] = [];
    for (const run of runs) {
      const latest = new Map<string, (typeof run.attempts)[number]>();
      for (const a of run.attempts) {
        const seen = latest.get(a.task_id);
        if (!seen || a.attempt_no >= seen.attempt_no) latest.set(a.task_id, a);
      }
      // A finished run cannot gain titles it did not need an hour ago.
      const live = !["closed", "accepted"].includes(run.state) || run.updated_at > now() - 3_600_000;
      if (live && [...latest.keys()].some((id) => !titles.has(run.id + ":" + id)))
        try {
          const card = runCardSchema.parse(await rpc("get_run_card", { runId: run.id }));
          for (const t of card?.tasks ?? []) titles.set(run.id + ":" + t.id, t.title);
        } catch {
          // Without a card the task id is the title.
        }
      for (const [id, a] of latest)
        tasks.push({
          id,
          runId: run.id,
          title: titles.get(run.id + ":" + id) ?? id,
          status: statusOf(a.state),
          attemptId: a.id,
          reason: a.state === "blocked" ? (a.reason ?? "").slice(0, 300) || null : null,
          runUpdatedAt: run.updated_at,
          pmThreadId: run.pmThread?.id ?? null,
        });
    }
    if (titles.size > 5000) titles.clear();
    return tasks;
  };
}

const phaseListSchema = z.array(
  z
    .object({
      id: z.string(),
      title: z.string(),
      stage: z.string(),
      state: z.string(),
      pmThreadId: z.string().nullable().optional(),
      record: z
        .object({
          questions: z.array(z.object({ id: z.string(), text: z.string(), blocking: z.boolean().optional(), answer: z.string().optional() }).passthrough()).optional(),
        })
        .passthrough()
        .optional(),
      next: z.object({ text: z.string(), waitsForPm: z.boolean().optional(), key: z.string().optional() }).passthrough().optional(),
    })
    .passthrough(),
);
/** A phase as the bridge keeps it: its stage and state, its open questions, and the turn that waits for the owner's word. */
export type PhaseSnap = { id: string; title: string; stage: string; state: string; pmThreadId: string | null; next: string; word: string | null; questions: Array<{ id: string; text: string }> };
/** Reads a project's Lane Pilot phases over the plugin RPC (`phase_list`). */
export function lanePhaseReader(rpc: LaneRpc) {
  return async function read(projectId: string): Promise<PhaseSnap[]> {
    const phases = phaseListSchema.parse(await rpc("phase_list", { projectId }));
    return phases.map((phase) => ({
      id: phase.id, title: phase.title, stage: phase.stage, state: phase.state, pmThreadId: phase.pmThreadId ?? null, next: phase.next?.text ?? "",
      // The turn that waits for the owner's word: the driver's instruction key ends with :word:<turn>[:<wave>].
      word: phase.next?.key?.match(/:word:([a-z]+(?::\d+)?)$/)?.[1] ?? null,
      questions: (phase.record?.questions ?? []).filter((q) => !q.answer).map((q) => ({ id: q.id, text: q.text })),
    }));
  };
}

/** Asks Telegram for a file: a local server first downloads it whole, so a big file takes its time. */
async function telegramFile(token: TokenSource, fileId: string, signal: AbortSignal, limit: number, timeoutMs: number) {
  // Only a local server takes long on getFile (it downloads the file first); the cloud answers at once.
  const file = await telegram(token, signal, botApiLocal() ? timeoutMs : 15_000)("getFile", {
    file_id: fileId,
  }).catch((e) => {
    throw Error(
      e instanceof TelegramFailure && e.code === "file_too_large"
        ? "file_too_large"
        : "file_download_failed",
    );
  });
  if (typeof file.file_path !== "string") throw Error("file_invalid");
  if (Number(file.file_size) > limit) throw Error("file_too_large");
  // A local server (--local) names the file on its disk: only a path inside its folder is taken.
  if (isAbsolute(file.file_path)) {
    const root = botApi.filesDir + "/";
    const path = normalize(file.file_path);
    if (path !== file.file_path || !path.startsWith(root)) throw Error("file_invalid");
    let real: string;
    try {
      real = await realpath(path);
    } catch {
      throw Error("file_download_failed");
    }
    if (!real.startsWith((await realpath(botApi.filesDir).catch(() => botApi.filesDir)) + "/"))
      throw Error("file_invalid");
    const info = await stat(real).catch(() => undefined);
    if (!info?.isFile()) throw Error("file_download_failed");
    if (info.size > limit) throw Error("file_too_large");
    return { local: real, size: info.size };
  }
  if (!/^[a-zA-Z0-9_/.\-]+$/.test(file.file_path) || file.file_path.includes(".."))
    throw Error("file_invalid");
  return { remote: file.file_path as string };
}
/**
 * Downloads a file the owner sent the bot, up to `limit` bytes. Errors: file_too_large (over the limit, or
 * Telegram refuses it as too big), file_invalid (an unexpected file path), file_download_failed.
 */
export async function downloadTelegramFile(
  token: TokenSource,
  fileId: string,
  signal: AbortSignal,
  limit = botFileLimit(),
  timeoutMs = 120_000,
): Promise<Uint8Array<ArrayBuffer>> {
  const file = await telegramFile(token, fileId, signal, limit, timeoutMs);
  if (file.local) {
    try {
      return await readFile(file.local, { signal });
    } catch {
      throw Error("file_download_failed");
    }
  }
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const response = await fetch(
    `${botApi.url}/file/bot${await token()}/${file.remote}`,
    { signal: deadline },
  ).catch(() => {
    throw Error("file_download_failed");
  });
  if (!response.ok || !response.body) throw Error("file_download_failed");
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body.cancel().catch(() => {});
    throw Error("file_too_large");
  }
  const reader = response.body.getReader();
  let length = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > limit) {
        await reader.cancel().catch(() => {});
        throw Error("file_too_large");
      }
      chunks.push(value);
    }
  } catch (e) {
    if (e instanceof Error && e.message === "file_too_large") throw e;
    throw Error("file_download_failed");
  }
  return Buffer.concat(chunks);
}
/**
 * Saves a file too big for BB's attachments into `dir` and returns its path. From a local server it is a
 * hard link (no second copy on the disk; it outlives the server's cache cleanup), else a copy.
 */
export async function saveTelegramFile(
  token: TokenSource,
  fileId: string,
  name: string,
  dir: string,
  signal: AbortSignal,
  timeoutMs = 600_000,
): Promise<string> {
  const file = await telegramFile(token, fileId, signal, botFileLimit(), timeoutMs);
  await mkdir(dir, { recursive: true, mode: 0o755 }).catch(() => {
    throw Error("file_save_failed");
  });
  let safe = basename(name).replace(/^\.+/, "") || "file";
  let dot = safe.lastIndexOf(".");
  let [stem, ext] = dot > 0 ? [safe.slice(0, dot), safe.slice(dot)] : [safe, ""];
  // File systems take 255 bytes a name: a long Cyrillic name is cut, never refused.
  if (ext.length > 20) [stem, ext] = [safe, ""];
  while (Buffer.byteLength(stem + ext) > 200) stem = stem.slice(0, -1);
  safe = stem + ext;
  dot = 0;
  for (let n = 1; n < 100; n++) {
    const target = join(dir, n === 1 ? safe : `${stem} (${n})${ext}`);
    try {
      if (file.local)
        await link(file.local, target).catch(async (e) => {
          if (e?.code === "EEXIST") throw e;
          // Another disk: a copy under a temporary name, so a failed copy leaves nothing behind.
          const temp = join(dir, `.partial-${process.pid}-${Date.now()}`);
          try {
            await copyFile(file.local!, temp);
            await link(temp, target);
          } finally {
            await unlink(temp).catch(() => {});
          }
        });
      else {
        const bytes = await downloadTelegramFile(token, fileId, signal, botFileLimit(), timeoutMs);
        const { writeFile } = await import("node:fs/promises");
        await writeFile(target, bytes, { flag: "wx" });
      }
      return target;
    } catch (e) {
      if ((e as { code?: string })?.code === "EEXIST") continue;
      if (e instanceof Error && /^file_/.test(e.message)) throw e;
      throw Error("file_save_failed");
    }
  }
  throw Error("file_save_failed");
}

export async function transcribeTelegramVoice(
  token: TokenSource,
  sdk: import("@get-bb/plugin-sdk").BbPluginApi["sdk"],
  voice: { fileId: string; mime: string; size: number; duration: number },
  signal: AbortSignal,
): Promise<string> {
  if (voice.size > 15_000_000 || voice.duration > 600)
    throw Error("voice_too_large");
  const bytes = await downloadTelegramFile(
    token,
    voice.fileId,
    signal,
    15_000_000,
    30_000,
  );
  const result = await sdk.system.transcribeVoice({
    file: new Blob([bytes], { type: voice.mime }),
    signal,
  });
  const text = (result as { text?: string }).text;
  if (!text?.trim() || text.length > 16000)
    throw Error("voice_transcription_empty");
  return text;
}
