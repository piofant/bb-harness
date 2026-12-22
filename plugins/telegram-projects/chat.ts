import { AsyncLocalStorage } from "node:async_hooks";
import { translate, type Language } from "./locale";
import { codeFence, markdownHtml } from "./events";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  lstatSync,
} from "node:fs";
import { join } from "node:path";
import {
  type Store,
  type Topic,
  type Telegram,
  TelegramFailure,
  TELEGRAM_FILE_LIMIT,
  BB_ATTACHMENT_LIMIT,
} from "./model";

type PendingInteraction = Awaited<
  ReturnType<BbPluginApi["sdk"]["threads"]["interactions"]["get"]>
>;
type CreateThreadEnvironmentArgs = Parameters<
  BbPluginApi["sdk"]["threads"]["spawn"]
>[0]["environment"];
export const inputSchema = z.object({
  updateId: z.number().int().nonnegative(),
  ownerId: z.number().int(),
  chatId: z.number().int(),
  topicId: z.number().int().nonnegative(),
  messageId: z.number().int(),
  text: z.string().max(16000).optional(),
  callback: z.string().max(64).optional(),
  replyTo: z.number().int().optional(),
  voice: z
    .object({
      fileId: z.string().max(512),
      mime: z.string().max(80),
      size: z.number().nonnegative(),
      duration: z.number().nonnegative(),
    })
    .optional(),
  /** Photos and files: they reach the BB chat as attachments. */
  files: z
    .array(
      z.object({
        kind: z.enum(["photo", "document", "audio", "video", "video_note"]),
        fileId: z.string().max(512),
        name: z.string().max(255),
        mime: z.string().max(255),
        size: z.number().nonnegative(),
      }),
    )
    .max(10)
    .optional(),
  /** Telegram's media group: the files of one album. */
  group: z.string().max(64).optional(),
  /** A forwarded message: who wrote it first and when (unix seconds). */
  forward: z
    .object({ from: z.string().max(200), date: z.number().nonnegative() })
    .optional(),
});
export type ChatInput = z.infer<typeof inputSchema>;
export type TelegramFile = NonNullable<ChatInput["files"]>[number];
type PromptPart = NonNullable<
  Parameters<BbPluginApi["sdk"]["threads"]["send"]>[0]["input"]
>[number];
/** Attachments for BB, and the files too big for them that were saved on the server instead. */
type Attached = PromptPart[] & { saved?: { name: string; size: number; path: string }[] };
/** How long an album must stay unchanged before it goes as one message. */
const ALBUM_SETTLE_MS = 1500;
/** A batch of messages goes to BB once none came for this long… */
const BATCH_QUIET_MS = 2500;
/** …but never later than this after its first message… */
const BATCH_MAX_MS = 20_000;
/** …and with at most this many Telegram messages. */
const BATCH_MAX = 50;
/** A batch's words at most (with room for headers): beyond that the rest goes as the next batch. */
const BATCH_MAX_CHARS = 60_000;
/** The batch's acknowledgement changes its count at most this often. */
const BATCH_EDIT_MS = 1000;
/** All downloads of one message end by then: while they run, the topic's replies wait. */
const FILES_DEADLINE_MS = 180_000;
/** Pauses before the second and third try of a download or an upload that failed in passing. */
const RETRY_MS = [2_000, 5_000];
/** BB refuses HEIC/HEIF images; as a plain file an iPhone photo still reaches the agent. */
const HEIF = /^image\/hei[cf](-sequence)?$/;
/** What stays of a handled message: never its words or files. */
const redact = (input: ChatInput): ChatInput => ({
  ...input,
  text: undefined,
  voice: undefined,
  files: undefined,
});
const megabytes = (n: number) => (n / 1048576).toFixed(1);
type Binding = {
  topicId: number;
  projectId: string;
  threadId: string | null;
  revision: string;
  ready: boolean;
  cursor: number;
  folderId?: string;
  hostId?: string;
  providerId?: string;
  model?: string;
  profileId?: string;
  profileTarget?: { hostId: string; environmentId: string | null; cwd: string };
  activity?: string;
  status?: string;
  progressId?: number;
  progressText?: string;
  lastProgress?: number;
  typedAt?: number;
  /** Pinned chat: threads it was pinned to before, newest first. */
  before?: string[];
};
type PinEvent = { at: number; kind: string; threadId: string };
type Action = {
  topicId: number;
  revision: string;
  kind: string;
  arg?: string;
  extra?: string;
  expires: number;
  used?: boolean;
};
type Inbox = {
  input: ChatInput;
  state: "pending" | "claimed" | "done";
  at: number;
  /** The batch it went in: the first message's update id. */
  batch?: number;
};
/** The one acknowledgement of a batch: the count it shows and its Telegram message. */
type BatchNote = { n: number; at: number; msg?: number; closed?: boolean; chatId?: number };
/** The batch being handled: its acknowledgement is edited once it is sent or refused. */
type BatchRun = { first: number; count: number; done: boolean; tooBig?: string[] };
type Outbox = {
  revision?: string;
  topicId: number;
  /** The BB thread this message speaks for: a reply to it goes back to that thread. */
  threadId?: string;
  /** An extra user's private chat; without it the message goes to the owner. */
  chatId?: number;
  text: string;
  keys?: Key[][];
  rich?: boolean;
  /** Agent Markdown: without Rich Messages it goes out as Telegram HTML. */
  md?: boolean;
  editId?: number;
  sentId?: number;
  retryAt: number;
  at: number;
  error?: string;
};
type Key = { text: string; callback_data?: string; url?: string };
const folderSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  hostId: z.string(),
  parentId: z.string().nullable(),
  name: z.string(),
  path: z.string(),
});
const foldersSchema = z.object({
  folders: z.array(folderSchema),
  roots: z.array(folderSchema),
});
const fresh = () => randomBytes(10).toString("hex");
const label = (s: string, n = 55) =>
  s.replace(/[\u0000-\u001f]/g, " ").slice(0, n);
export const splitText = (text: string, limit = 3500) => {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length) {
    let n = rest.length > limit ? rest.lastIndexOf("\n", limit) : rest.length;
    if (n < limit / 2) n = Math.min(limit, rest.length);
    if (n < rest.length && /[\uD800-\uDBFF]/.test(rest[n - 1])) n--;
    chunks.push(rest.slice(0, n));
    rest = rest.slice(n).replace(/^\n/, "");
  }
  return chunks;
};
/** Whether a part of a split reply starts inside a code block that an earlier part opened. */
const fenced = (chunks: string[], index: number) =>
  chunks
    .slice(0, index)
    .join("\n")
    .split("\n")
    .filter((line) => codeFence.test(line)).length %
    2 ===
  1;
/** BB reports a thread that no longer exists as 404 / thread_not_found, as BB's own Workflows plugin checks. */
const missing = (e: unknown) =>
  typeof e === "object" &&
  e !== null &&
  ((e as { status?: unknown }).status === 404 ||
    (e as { code?: unknown }).code === "thread_not_found");
/** The thread is archived, deleted, hidden or gone — not a passing failure. */
const closed = (e: unknown) =>
  missing(e) || (e instanceof Error && e.message === "thread_not_available");
const states: Record<string, string> = {
  idle: "готов к сообщению",
  active: "выполняется",
  starting: "запускается",
  pending: "ожидает запуска",
  stopping: "останавливается",
  error: "ошибка",
};

export class ChatBridge {
  private tr = (s: string) => translate(this.d.language?.() ?? "ru", s);
  private navigation = new AsyncLocalStorage<{
    topicId: number;
    messageId: number;
  }>();
  /** The chat a message came from while it is handled: its answers go back there. */
  private origin = new AsyncLocalStorage<number>();
  private nextObserve = 0;
  private lanes = new Set<number>();
  private disposed = false;
  private lastError: string | null = null;
  /** Extra tries of downloads and uploads since start: proof that passing failures happen and are covered. */
  private fileRetries = 0;
  /** Extra tries of a batch's send to BB since start. */
  private sendRetries = 0;
  private work = new Set<Promise<void>>();
  private observed = false;
  private flushing = false;
  /** The batch a dispatched message stands for, while it is handled. */
  private batchRun = new AsyncLocalStorage<BatchRun>();
  /** Wakes the loop when a waiting batch falls due. */
  private batchTimer: ReturnType<typeof setTimeout> | undefined;
  private lastBatch: {
    at: number;
    size: number;
    elements: number;
    forwards: number;
    waitMs: number;
    result: string;
  } | null = null;
  constructor(
    private d: {
      store: Store;
      sdk: BbPluginApi["sdk"];
      tg: Telegram;
      /** The paired Telegram user; input from anyone else is refused. */
      owner: () => number | undefined;
      /** The owner's other accounts: the same conversation, answered in their own chat. */
      extra?: () => readonly number[];
      /** Optional companion spool; the plugin's own receiver writes to storage directly. */
      spool?: string;
      baseUrl: string;
      signal: AbortSignal;
      wake?: () => void;
      language?: () => Language;
      rich: () => boolean;
      /** A new chat starts only after the owner's whole «да» to its first message. */
      confirmNewChat?: () => boolean;
      transcribe?: (v: NonNullable<ChatInput["voice"]>) => Promise<string>;
      /** Downloads a photo or file the owner sent; it throws file_too_large for a file Telegram will not hand over. */
      fetchFile?: (f: TelegramFile, signal: AbortSignal) => Promise<Uint8Array>;
      /** The biggest file the bot can take (default 20 MB, the cloud Bot API's limit). */
      fileLimit?: () => number;
      /** Saves a file too big for BB's attachments on the server and returns its path. */
      saveFile?: (f: TelegramFile, signal: AbortSignal) => Promise<string>;
      /** The downloads of one message end by then (default three minutes). */
      filesDeadlineMs?: number;
      /** Pauses between tries of a download or an upload (default 2 s, then 5 s). */
      retryMs?: number[];
      /** One chat without topics: only topic 0 has a binding. */
      single?: () => boolean;
      /** One chat pinned to one BB thread: replies to other chats' cards go there once and never move it. */
      pinned?: () => boolean;
      /** Batching of messages sent in a row (defaults 2.5 s of quiet, 20 s at most). */
      batchQuietMs?: number;
      batchMaxMs?: number;
      /** Time zone of the forwarded messages' times (default Europe/Moscow). */
      timeZone?: string;
      /** One line per batch: its size, wait and outcome; never the words. */
      log?: (line: string) => void;
    },
  ) {}
  private get s() {
    return this.d.store;
  }
  private get fileLimit() {
    return this.d.fileLimit?.() ?? TELEGRAM_FILE_LIMIT;
  }
  /** «20» or «2000»: the limit as the bot's texts name it. */
  private limitWords(text: string) {
    return text.replace(/\b20 (МБ|MB)/, Math.round(this.fileLimit / 1048576) + " $1");
  }
  private get pinned() {
    return Boolean(this.d.single?.() && this.d.pinned?.());
  }
  forget(topicId: number) {
    this.s.del("chat:binding:" + topicId);
  }
  bindings() {
    return this.s
      .list<Binding>("chat:binding:")
      .map((x) => x.value)
      .filter((b) => !this.d.single?.() || b.topicId === 0);
  }
  /** A Telegram message that speaks for a BB thread; replying to it continues that thread. */
  remember(messageId: number, threadId: string, projectId: string) {
    this.s.put("chat:msgthread:" + messageId, {
      threadId,
      projectId,
      at: Date.now(),
    });
  }
  private save(b: Binding) {
    this.s.put("chat:binding:" + b.topicId, b);
  }
  private binding(topicId: number): Binding | undefined {
    if (this.d.single?.() && topicId !== 0) return;
    const old = this.s.get<Binding>("chat:binding:" + topicId);
    if (old) return old;
    const topic = this.s
      .list<Topic>("topic:")
      .find(
        (x) =>
          x.value.threadId === topicId &&
          x.value.key.startsWith("proj_") &&
          !x.value.missingSince,
      )?.value;
    if (!topic) return;
    const b: Binding = {
      topicId,
      projectId: topic.key,
      threadId: null,
      revision: fresh(),
      ready: true,
      cursor: 0,
    };
    this.save(b);
    return b;
  }
  private button(
    b: Binding,
    kind: string,
    text: string,
    arg?: string,
    extra?: string,
  ): Key {
    const id = fresh();
    this.s.put("chat:button:" + id, {
      topicId: b.topicId,
      revision: b.revision,
      kind,
      arg,
      extra,
      expires: Date.now() + 86400_000,
    } satisfies Action);
    return { text, callback_data: "bb:" + id };
  }
  /** One tap on an agent report connects that thread to the report's topic. */
  connectButton(topicId: number, threadId: string): Key | undefined {
    const b = this.binding(topicId);
    // A pinned chat is not moved by report cards; a reply to the card reaches its thread once.
    if (!b || b.threadId === threadId || this.pinned) return;
    // Not a menu kind: the report stays, the chat menu arrives as a new message.
    return this.button(
      b,
      "connectReport",
      this.tr("🔌 Подключить здесь"),
      threadId,
    );
  }
  private nav(b: Binding): Key[][] {
    return [
      [
        this.button(b, "new", this.tr("✚ Новый чат")),
        this.button(b, "sessions", this.tr("💬 Чаты")),
      ],
      [
        this.button(b, "menu", this.tr("📍 Текущий")),
        this.button(b, "history", this.tr("📖 Последний ответ")),
      ],
      [
        this.button(b, "folders", this.tr("📁 Раздел")),
        this.button(b, "providers", this.tr("🤖 Агент / модель")),
      ],
      ...(b.threadId
        ? [
            [
              this.button(b, "stopConfirm", this.tr("⏹ Остановить")),
              this.button(b, "disconnect", this.tr("Отключиться")),
            ],
          ]
        : []),
      ...(b.threadId
        ? []
        : [
            [
              this.button(b, "hosts", this.tr("🖥 Сервер")),
              this.button(b, "profiles", this.tr("🎭 Профиль")),
            ],
          ]),
      [this.button(b, "projects", this.tr("📂 Все проекты"))],
    ];
  }
  private enqueue(
    topicId: number,
    text: string,
    keys?: Key[][],
    id = fresh(),
    rich = false,
    editId?: number,
    threadId?: string,
    md = false,
  ) {
    const context = this.navigation.getStore();
    if (
      !editId &&
      keys &&
      context?.topicId === topicId &&
      !/^(event|end|question|progress):/.test(id)
    )
      editId = context.messageId;
    const key = "chat:out:" + id;
    if (this.s.get(key)) return;
    // The status card stays with the owner (it is edited in place); answers and questions go to whoever spoke last.
    const chatId = /^progress:/.test(id)
      ? undefined
      : this.extraChat(
          this.origin.getStore() ??
            (/^(event|end|question):/.test(id)
              ? this.s.get<number>("chat:reply-chat:" + topicId)
              : undefined),
        );
    this.s.put(key, {
      topicId,
      ...(chatId ? { chatId } : {}),
      text,
      keys,
      rich,
      ...(md ? { md } : {}),
      editId,
      threadId,
      revision: /^(event|end|question|progress):/.test(id)
        ? id.split(":")[1]
        : undefined,
      retryAt: 0,
      at: Date.now(),
    } satisfies Outbox);
    this.d.wake?.();
  }
  /** The chat if it is an extra user's, else undefined (the owner's chat is the default). */
  private extraChat(chatId: number | undefined) {
    return chatId !== undefined &&
      chatId !== this.d.owner() &&
      this.d.single?.() &&
      this.d.extra?.().includes(chatId)
      ? chatId
      : undefined;
  }
  /** An extra chat's message as a negative id: never equal to a message id of the owner's chat. */
  private alias(chatId: number, messageId: number) {
    const key = "chat:alias:" + chatId + ":" + messageId;
    const old = this.s.get<{ ref: number }>(key);
    if (old) return old.ref;
    const ref = (this.s.get<number>("chat:alias-next") ?? -1);
    this.s.put("chat:alias-next", ref - 1);
    this.s.put(key, { ref, at: Date.now() });
    return ref;
  }
  private link(threadId: string): Key {
    return {
      text: this.tr("Открыть чат в BB"),
      url:
        this.d.baseUrl +
        "/projects/" +
        encodeURIComponent(
          this.bindings().find((b) => b.threadId === threadId)?.projectId ??
            this.s.get<string>("chat:thread-project:" + threadId) ??
            "",
        ) +
        "/threads/" +
        encodeURIComponent(threadId),
    };
  }
  // Every update enters durable storage before the companion's spool file is removed.
  accept(raw: unknown) {
    const input = inputSchema.parse(raw);
    const owner = this.d.owner();
    if (
      !owner ||
      input.ownerId !== owner ||
      (input.chatId !== owner && !this.extraChat(input.chatId))
    )
      throw Error("foreign_identity");
    const k = "chat:in:" + input.updateId;
    if (!this.s.get(k))
      this.s.put(k, {
        input,
        state: "pending",
        at: Date.now(),
      } satisfies Inbox);
  }
  /** The receiver's door: a message the schema refuses is false, so its update is answered once and passed, never re-fetched forever. */
  take(raw: unknown) {
    try {
      this.accept(raw);
      return true;
    } catch (e) {
      if (e instanceof z.ZodError) return false;
      throw e;
    }
  }
  ingestFiles() {
    if (!this.d.spool) return;
    mkdirSync(this.d.spool, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(this.d.spool)
      .filter((n) => /^\d+\.json$/.test(n))
      .sort((a, b) => Number(a.split(".")[0]) - Number(b.split(".")[0]))
      .slice(0, 100)) {
      const path = join(this.d.spool, name);
      try {
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 40000)
          continue;
        this.accept(JSON.parse(readFileSync(path, "utf8")));
        unlinkSync(path);
      } catch {
        /* malformed files are retained for local inspection, without logging their text */
      }
    }
  }
  recover() {
    const albums = new Set<string>();
    const batches = new Set<number>();
    for (const { key, value: r } of this.s.list<Inbox>("chat:in:"))
      if (r.state === "claimed") {
        // An album or a batch was one message: one notice for it.
        if (r.batch !== undefined) {
          if (batches.has(r.batch)) {
            this.s.put(key, { ...r, input: redact(r.input), state: "done" });
            continue;
          }
          batches.add(r.batch);
          // Its acknowledgement no longer promises a send: it points to the notice below.
          const note = this.s.get<BatchNote>("chat:batch:" + r.batch);
          if (note && !note.closed) {
            this.s.put("chat:batch:" + r.batch, { ...note, closed: true, at: Date.now() });
            this.note(r.input.topicId, r.input.chatId, r.batch, this.batchText("cut", note.n), undefined, "end");
          }
        }
        if (!r.input.group || !albums.has(r.input.group))
          this.enqueue(
            r.input.topicId,
            this.tr(
              "⚠️ BB был перезапущен во время обработки сообщения. Исход действия не подтверждён. Открой /chats и проверь чат перед повторной отправкой.",
            ),
            undefined,
            "recovery:" + r.input.updateId,
          );
        if (r.input.group) albums.add(r.input.group);
        this.s.put(key, {
          ...r,
          input: redact(r.input),
          state: "done",
        });
      }
  }
  async tick() {
    if (this.disposed || this.d.signal.aborted) return;
    this.ingestFiles();
    const inbox = this.s
      .list<Inbox>("chat:in:")
      .sort((a, b) => a.value.input.updateId - b.value.input.updateId);
    // Each topic's waiting messages, in order: only the oldest ones can go next.
    const topics = new Map<number, { key: string; value: Inbox }[]>();
    for (const x of inbox)
      if (x.value.state === "pending") {
        const list = topics.get(x.value.input.topicId);
        if (list) list.push(x);
        else topics.set(x.value.input.topicId, [x]);
      }
    const now = Date.now();
    const quiet = this.d.batchQuietMs ?? BATCH_QUIET_MS;
    const longest = this.d.batchMaxMs ?? BATCH_MAX_MS;
    let due = Infinity;
    for (const [topicId, items] of topics) {
      const head = items[0];
      if (this.batchable(head.value)) {
        // Messages sent in a row (forwards, words, files, voice notes) gather into one batch: it goes once
        // none came for a moment, after 20 s at most, at 50 messages, or at once when a command comes after it.
        let run: typeof items = [];
        let chars = 0;
        let full = false;
        for (const x of items) {
          if (
            !this.batchable(x.value) ||
            x.value.input.chatId !== head.value.input.chatId
          )
            break;
          // A batch BB could refuse for its size is cut: the rest goes as the next one.
          chars += (x.value.input.text?.length ?? 0) + 300;
          if (run.length && chars > BATCH_MAX_CHARS && x.value.input.group !== run.at(-1)!.value.input.group) {
            full = true;
            break;
          }
          run.push(x);
        }
        const behind = !full && run.length < items.length;
        if (run.length >= BATCH_MAX) {
          let cut = BATCH_MAX;
          // An album is never split between two batches.
          while (
            cut < run.length &&
            run[cut].value.input.group &&
            run[cut].value.input.group === run[cut - 1].value.input.group
          )
            cut++;
          run = run.slice(0, cut);
          full = true;
        }
        const first = Math.min(...run.map((x) => x.value.at));
        const last = Math.max(...run.map((x) => x.value.at));
        const edit = this.announce(topicId, run);
        if (edit) due = Math.min(due, edit);
        if (!behind && !full && now - last < quiet && now - first < longest) {
          due = Math.min(due, last + quiet, first + longest);
          continue;
        }
        // An album still arriving at the end of the batch is never split: it settles first.
        const tail = run.at(-1)!.value.input.group;
        const tailAt = Math.max(
          ...run.filter((x) => tail && x.value.input.group === tail).map((x) => x.value.at),
        );
        if (tail && now - tailAt < ALBUM_SETTLE_MS) {
          due = Math.min(due, tailAt + ALBUM_SETTLE_MS);
          continue;
        }
        if (this.lanes.has(topicId) || this.lanes.size >= 4) continue;
        this.dispatch(run, first);
        continue;
      }
      if (this.lanes.has(topicId) || this.lanes.size >= 4) continue;
      // Telegram sends an album as one update per file; BB gets it as one message once no file came for a moment.
      const album = head.value.input.group
        ? items.filter((x) => x.value.input.group === head.value.input.group)
        : [head];
      if (
        head.value.input.group &&
        now - Math.max(...album.map((x) => x.value.at)) < ALBUM_SETTLE_MS
      ) {
        due = Math.min(due, Math.max(...album.map((x) => x.value.at)) + ALBUM_SETTLE_MS);
        continue;
      }
      this.dispatch(album);
    }
    clearTimeout(this.batchTimer);
    this.batchTimer =
      due < Infinity
        ? setTimeout(() => this.d.wake?.(), Math.max(0, due - Date.now()) + 50)
        : undefined;
    this.batchTimer?.unref?.();
    if (!this.observed && Date.now() >= this.nextObserve) {
      this.nextObserve = Date.now() + 2000;
      this.observed = true;
      const p = this.observe()
        .catch(() => {})
        .finally(() => {
          this.observed = false;
          this.work.delete(p);
        });
      this.work.add(p);
    }
    if (!this.flushing) {
      this.flushing = true;
      const p = this.flush().finally(() => {
        this.flushing = false;
        this.work.delete(p);
        if (
          this.s
            .list<Outbox>("chat:out:")
            .some(({ value: o }) => !o.sentId && o.retryAt <= Date.now())
        )
          this.d.wake?.();
      });
      this.work.add(p);
    }
    for (const { key, value } of this.s.list<{ at?: number; expires?: number }>(
      "chat:",
    ))
      if (
        (((key.startsWith("chat:in:") && (value as Inbox).state === "done") ||
          (key.startsWith("chat:out:") && (value as Outbox).sentId)) &&
          value.at &&
          value.at < Date.now() - 7 * 86400_000) ||
        (key.startsWith("chat:batch:") &&
          value.at &&
          value.at < Date.now() - 7 * 86400_000) ||
        ((key.startsWith("chat:msgthread:") ||
          key.startsWith("chat:touched:") ||
          key.startsWith("chat:alias:")) &&
          value.at &&
          value.at < Date.now() - 30 * 86400_000)
      )
        this.s.del(key);
      else if (
        key.startsWith("chat:button:") &&
        value.expires &&
        value.expires < Date.now()
      )
        this.s.del(key);
  }
  /**
   * Whether a message may wait in a batch: words, forwards, files and voice notes do; a button, a command,
   * an answer to a question card and a reply that leads to another chat go at once.
   */
  private batchable(r: Inbox) {
    const i = r.input;
    if (i.callback) return false;
    if (!i.forward && !i.files?.length && !i.voice && (i.text?.trim() ?? "").startsWith("/"))
      return false;
    if (i.replyTo === undefined) return true;
    // An extra user's reply is mapped through aliases when handled: it is never batched.
    if (i.chatId !== this.d.owner()) return false;
    if (this.s.get("chat:question:" + i.topicId + ":" + i.replyTo)) return false;
    const to = this.d.single?.()
      ? this.s.get<{ threadId: string }>("chat:msgthread:" + i.replyTo)
      : undefined;
    return !to || to.threadId === this.binding(i.topicId)?.threadId;
  }
  /** The parts of a batch: an album is one part, every other message is its own. */
  private parts(run: { key: string; value: Inbox }[]) {
    const parts: Inbox[][] = [];
    for (const x of run) {
      const prev = parts.at(-1);
      if (prev && x.value.input.group && prev[0].input.group === x.value.input.group)
        prev.push(x.value);
      else parts.push([x.value]);
    }
    return parts;
  }
  /** «7 сообщений» / «7 messages». */
  private messages(n: number) {
    if (this.d.language?.() === "en") return n + (n === 1 ? " message" : " messages");
    const d = n % 10;
    const h = n % 100;
    return (
      n +
      (d === 1 && h !== 11
        ? " сообщение"
        : d >= 2 && d <= 4 && (h < 12 || h > 14)
          ? " сообщения"
          : " сообщений")
    );
  }
  private batchText(kind: "wait" | "sent" | "failed" | "answered" | "cut", n: number) {
    const en = this.d.language?.() === "en";
    if (kind === "answered")
      return n === 1
        ? en
          ? "📨 Received — the bot's answer is below."
          : "📨 Принято — ответ бота ниже."
        : en
          ? "📨 Received " + this.messages(n) + " — the bot's answer is below."
          : "📨 Принято " + this.messages(n) + " — ответ бота ниже.";
    if (kind === "cut")
      return en
        ? "⚠️ BB restarted while sending these messages — check the chat before sending them again."
        : "⚠️ BB перезапустился во время отправки этих сообщений — проверь чат перед повтором.";
    if (kind === "wait")
      return n === 1
        ? en
          ? "📨 Received…"
          : "📨 Принято…"
        : en
          ? "📨 Received " + this.messages(n) + " — will send them as one."
          : "📨 Принято " + this.messages(n) + " — отправлю одним пакетом.";
    if (kind === "sent")
      return n === 1
        ? this.tr("📨 Сообщение принято BB. Ответ придёт сюда.\n/stop — остановить, /menu — текущий чат.")
        : en
          ? "📨 " + this.messages(n) + " reached BB as one message. The answer comes here."
          : "📨 " +
            this.messages(n) +
            (n % 10 === 1 && n % 100 !== 11 ? " принято" : " приняты") +
            " BB одним сообщением. Ответ придёт сюда.";
    return n === 1
      ? en
        ? "📨 The message was not sent — see below."
        : "📨 Сообщение не отправлено — причина ниже."
      : en
        ? "📨 " + this.messages(n) + " were not sent — see below."
        : "📨 " +
          this.messages(n) +
          (n % 10 === 1 && n % 100 !== 11 ? " не отправлено" : " не отправлены") +
          " — причина ниже.";
  }
  /**
   * One acknowledgement per batch: the first message gets it at once, later ones edit its count.
   * An edit not yet sent gives way to a newer one, so Telegram sees one message and few edits.
   */
  private note(topicId: number, chatId: number, first: number, text: string, keys?: Key[][], step = "") {
    const id = "batch:" + first + ":" + (step || fresh());
    // A chat taken off the list since its first acknowledgement hears nothing more, as its message is dropped.
    if (chatId !== this.d.owner() && !this.extraChat(chatId)) return;
    for (const { key, value } of this.s.list<Outbox>("chat:out:batch:" + first + ":"))
      if (!value.sentId) this.s.put(key, { ...value, sentId: -1, text: "", keys: undefined });
    this.origin.run(chatId, () => this.enqueue(topicId, text, keys, id));
  }
  /** The batch acknowledgement's message, only in the chat it was sent to: ids belong to their chat. */
  private batchMsg(batch: string, chatId: number | undefined) {
    const note = this.s.get<BatchNote>("chat:batch:" + batch);
    const owner = this.d.owner();
    const noteChat = note?.chatId === undefined || note.chatId === owner ? undefined : note.chatId;
    return noteChat === chatId ? note?.msg : undefined;
  }
  /** Shows the batch's count; returns when the count may change next, if an edit had to wait. */
  private announce(topicId: number, run: { key: string; value: Inbox }[]) {
    const head = run[0].value.input;
    const key = "chat:batch:" + head.updateId;
    const n = this.parts(run).length;
    const old = this.s.get<BatchNote>(key);
    if (old && (old.n === n || old.closed)) return;
    // Telegram limits edits: the count changes at most once a second, the receipt is never held.
    if (old && Date.now() - old.at < BATCH_EDIT_MS) return old.at + BATCH_EDIT_MS;
    this.s.put(key, { ...old, n, at: Date.now(), chatId: head.chatId } satisfies BatchNote);
    this.note(topicId, head.chatId, head.updateId, this.batchText("wait", n), undefined, "n" + n);
  }
  /** Sends one message, an album, or a batch, as one message to BB. */
  private dispatch(run: { key: string; value: Inbox }[], batchedSince?: number) {
    const head = run[0].value;
    const topicId = head.input.topicId;
    this.lanes.add(topicId);
    const batch = batchedSince !== undefined ? head.input.updateId : undefined;
    for (const x of run) {
      x.value.state = "claimed";
      if (batch !== undefined) x.value.batch = batch;
      this.s.put(x.key, x.value);
    }
    const parts = this.parts(run);
    const ctx: BatchRun | undefined =
      batch !== undefined ? { first: batch, count: parts.length, done: false } : undefined;
    const started = Date.now();
    const work = async () => {
      // A lone message without a forward goes as before; a batch or a forward is put together first.
      const input =
        batch !== undefined && (parts.length > 1 || head.input.forward)
          ? await this.compose(parts, ctx)
          : parts.length === 1 && run.length > 1
            ? this.album(parts[0])
            : head.input;
      return ctx ? this.batchRun.run(ctx, () => this.handle(input)) : this.handle(input);
    };
    let result = "sent";
    const p = work()
      .catch((e) => {
        this.lastError = e instanceof Error ? e.name : "operation_failed";
        result = "error:" + this.lastError;
        this.origin.run(head.input.chatId, () =>
          this.enqueue(
            topicId,
            this.tr(
              "⚠️ Не удалось подтвердить действие. Проверь /status и /chats перед повтором; подробности доступны в BB.",
            ),
            undefined,
            "error:" + head.input.updateId,
          ),
        );
      })
      .finally(() => {
        if (ctx) {
          if (!ctx.done) {
            // Not sent to the agent: a failure says so; a draft, a menu or a refusal answers below it.
            const failed = result !== "sent";
            if (!failed) result = "answered";
            this.note(topicId, head.input.chatId, ctx.first, this.batchText(failed ? "failed" : "answered", ctx.count), undefined, "end");
          }
          const k = "chat:batch:" + ctx.first;
          const kept = this.s.get<BatchNote>(k);
          this.s.put(k, { n: ctx.count, ...kept, at: Date.now(), closed: true } satisfies BatchNote);
          this.lastBatch = {
            at: Date.now(),
            size: run.length,
            elements: parts.length,
            forwards: parts.filter((x) => x[0].input.forward).length,
            waitMs: started - (batchedSince ?? started),
            result,
          };
          this.d.log?.(
            "Telegram Projects: batch of " +
              run.length +
              " messages (" +
              parts.length +
              " parts, " +
              this.lastBatch.forwards +
              " forwards) after " +
              this.lastBatch.waitMs +
              " ms, took " +
              (Date.now() - started) +
              " ms: " +
              result,
          );
        }
        for (const x of run)
          this.s.put(x.key, {
            input: redact(x.value.input),
            state: "done",
            at: Date.now(),
          });
        this.lanes.delete(topicId);
        this.work.delete(p);
        this.d.wake?.();
      });
    this.work.add(p);
  }
  /** An album's files and words as one message. */
  private album(items: Inbox[]): ChatInput {
    return {
      ...items[0].input,
      text:
        items
          .map((x) => x.input.text?.trim())
          .filter(Boolean)
          .join("\n\n") || undefined,
      files: items.flatMap((x) => x.input.files ?? []),
      replyTo: items.find((x) => x.input.replyTo)?.input.replyTo,
    };
  }
  /** «↪ от Анны, 07.12 14:03». */
  private forwardHead(f: NonNullable<ChatInput["forward"]>) {
    let when = "";
    if (f.date) {
      const parts = Object.fromEntries(
        new Intl.DateTimeFormat("ru-RU", {
          timeZone: this.d.timeZone ?? "Europe/Moscow",
          day: "2-digit",
          month: "2-digit",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        })
          .formatToParts(new Date(f.date * 1000))
          .map((x) => [x.type, x.value]),
      );
      const thisYear =
        new Intl.DateTimeFormat("ru-RU", { timeZone: this.d.timeZone ?? "Europe/Moscow", year: "numeric" }).format(
          new Date(),
        ) === parts.year;
      when =
        ", " +
        parts.day +
        "." +
        parts.month +
        (thisYear ? "" : "." + parts.year) +
        " " +
        parts.hour +
        ":" +
        parts.minute;
    }
    return (this.d.language?.() === "en" ? "↪ from " : "↪ от ") + f.from + when;
  }
  /**
   * A batch as one message, in order: a forward under a line with its author and time, the owner's own
   * words as they are, a voice note as its words; above them a line on what was forwarded. Files go with it.
   */
  /** «Файл X не принят: больше 20 МБ — пришли ссылкой». */
  private tooBigLine(name: string) {
    return this.limitWords(
      this.d.language?.() === "en"
        ? "⚠️ File «" + name + "» not taken: over 20 MB — send a link."
        : "⚠️ Файл «" + name + "» не принят: больше 20 МБ — пришли ссылкой.",
    );
  }
  private async compose(parts: Inbox[][], ctx?: BatchRun): Promise<ChatInput> {
    const en = this.d.language?.() === "en";
    const pieces: string[] = [];
    const files: TelegramFile[] = [];
    const from: string[] = [];
    let forwards = 0;
    for (const items of parts) {
      const input = items.length > 1 ? this.album(items) : items[0].input;
      let text = input.text?.trim() ?? "";
      if (input.voice) {
        try {
          if (!this.d.transcribe) throw Error("transcription_unavailable");
          text = (await this.d.transcribe(input.voice)).trim();
        } catch {
          this.lastError = "batch_voice_failed";
          text = en ? "🎙 (a voice note that could not be transcribed)" : "🎙 (голосовое, не удалось распознать)";
        }
      }
      if (input.files?.length) {
        // A file Telegram will not hand over (over 20 MB) leaves the batch alone: the rest still goes,
        // and its place in the text says what to do.
        const big = input.files.filter((f) => f.size > this.fileLimit);
        const kept = input.files.filter((f) => f.size <= this.fileLimit);
        files.push(...kept);
        if (!text && kept.length) text = "📎 " + kept.map((f) => f.name).join(", ");
        if (big.length) {
          if (ctx) (ctx.tooBig ??= []).push(...big.map((f) => f.name));
          text = [text, ...big.map((f) => this.tooBigLine(f.name))].filter(Boolean).join("\n");
        }
      }
      if (!text) text = en ? "(no text)" : "(без текста)";
      if (input.forward) {
        forwards++;
        if (!from.includes(input.forward.from)) from.push(input.forward.from);
        // Quoted, so a forwarded paragraph never passes for the owner's own words.
        pieces.push(
          this.forwardHead(input.forward) +
            "\n" +
            text
              .split("\n")
              .map((line) => "> " + line)
              .join("\n"),
        );
      } else pieces.push(text);
    }
    if (forwards) {
      const names =
        from.length > 3
          ? from.slice(0, 3).join(", ") + (en ? " and " : " и ещё ") + (from.length - 3)
          : from.join(", ");
      pieces.unshift(
        en
          ? "Forwarded " + this.messages(forwards) + " from a conversation with " + names
          : "Переслано " + this.messages(forwards) + " из переписки с " + names,
      );
    }
    const head = parts[0][0].input;
    return {
      ...head,
      text: pieces.join("\n\n"),
      files: files.length ? files : undefined,
      voice: undefined,
      replyTo: undefined,
      group: undefined,
      forward: undefined,
    };
  }
  async dispose() {
    this.disposed = true;
    // Waiting batches stay in storage as pending messages: the next start sends them.
    clearTimeout(this.batchTimer);
    await Promise.allSettled([...this.work]);
  }
  async projects(topicId: number) {
    const projects = (
      await this.d.sdk.projects.list({ signal: this.d.signal })
    ).filter((p) => p.kind === "standard");
    const b = this.binding(topicId) ?? {
      topicId,
      projectId: "",
      threadId: null,
      revision: "lobby",
      ready: false,
      cursor: 0,
    };
    this.enqueue(
      topicId,
      this.tr(
        this.d.single?.()
          ? "📂 Выбери проект для нового чата.\n\nПотом просто пиши сюда. Ответ (reply) на сообщение агента уходит в его чат; /chats — переключиться, /new — новый чат."
          : "📂 Выбери проект. Новая тема будет привязана к нему.\n\nВнутри проекта: «Новый чат» или «Чаты» → подключиться → написать сообщение.\n/tasks — задачи; /menu — управление чатом.",
      ),
      projects
        .slice(0, 50)
        .map((p) => [this.button(b, "project", label(p.name), p.id)]),
    );
  }
  async menu(b: Binding) {
    const project = await this.d.sdk.projects.get({ projectId: b.projectId });
    let text = `📂 ${project.name}\n`;
    if (b.threadId) {
      const t = await this.validThread(b, b.threadId).catch((e) => {
        if (this.pinned && closed(e)) return null;
        throw e;
      });
      if (!t) {
        // Only controls that work without the closed chat.
        this.enqueue(
          b.topicId,
          text +
            this.tr(
              "💬 Закреплённый чат закрыт в BB (архив или удалён). Просто напиши — сообщение вернёт его или начнёт новый.",
            ),
          [
            [
              this.button(b, "new", this.tr("✚ Новый чат")),
              this.button(b, "sessions", this.tr("💬 Чаты")),
            ],
            [this.button(b, "projects", this.tr("📂 Все проекты"))],
          ],
        );
        return;
      }
      const options = await this.d.sdk.threads.defaultExecutionOptions({
        threadId: t.id,
      });
      text +=
        "💬 " +
        String(t.title ?? t.titleFallback ?? t.id) +
        "\n" +
        String(this.tr(states[t.status] ?? t.status) ?? t.status) +
        "\n🤖 " +
        String(t.providerId) +
        "" +
        String(options ? " · " + options.model : "") +
        "\n📁 " +
        String(
          (t.environmentId
            ? (
                await this.d.sdk.environments.get({
                  environmentId: t.environmentId,
                })
              ).path
            : null) ?? this.tr("окружение BB"),
        ) +
        this.tr(
          "\n\nСообщение здесь продолжит этот чат. Другие чаты проекта не пересылаются.",
        );
    } else if (b.ready) {
      const providers = await this.d.sdk.providers.list(await this.routing(b));
      const provider =
        providers.find((p) => p.id === b.providerId)?.displayName ??
        b.providerId ??
        this.tr("По умолчанию BB");
      const hostId = await this.selectedHost(b);
      let hostName = hostId ?? this.tr("По умолчанию BB");
      if (hostId) {
        try {
          hostName = (await this.d.sdk.hosts.get({ hostId })).name;
        } catch {}
      }
      let model = b.model ?? this.tr("По умолчанию BB");
      if (b.providerId && b.model) {
        try {
          const c = await this.d.sdk.providers.models({
            providerId: b.providerId!,
            ...(await this.routing(b)),
          });
          model =
            c.models.find((m) => m.model === b.model)?.displayName ?? model;
        } catch {}
      }
      let folder = this.tr("Корень проекта");
      if (b.folderId) {
        const f = await this.folders();
        folder =
          f.folders.find((f) => f.id === b.folderId)?.name ??
          this.tr("выбран в меню");
      }
      text +=
        "\n" +
        this.tr("✚ Новый чат") +
        "\n\n" +
        this.tr("🖥 Сервер: ") +
        hostName +
        "\n" +
        this.tr("🤖 Провайдер: ") +
        provider +
        "\n" +
        this.tr("🧠 Модель: ") +
        model +
        "\n" +
        this.tr("🎭 Профиль: ") +
        (b.profileId ?? this.tr("По умолчанию BB")) +
        "\n" +
        this.tr("📁 Раздел: ") +
        folder +
        "\n\n" +
        this.tr("Напиши первое сообщение, чтобы начать.");
    } else text += this.tr("Чат отключён. Выбери «Новый чат» или «Чаты».");
    const keys = this.nav(b);
    if (b.threadId) keys.unshift([this.link(b.threadId)]);
    this.enqueue(b.topicId, text, keys);
  }
  /**
   * Pinned chat: pins the bot chat to a BB thread without a tap in Telegram (CLI `chat-pin`). The owner sees
   * the usual «Пишу в чат» notice and chat-status records the pin. The thread already pinned stays as it is.
   */
  async pin(threadId: string) {
    if (!this.pinned) throw Error("pinned_chat_required");
    if (this.lanes.has(0)) throw Error("chat_busy");
    this.lanes.add(0);
    try {
      const t = await this.d.sdk.threads
        .get({ threadId, signal: this.d.signal })
        .catch((e) => {
          throw missing(e) ? Error("thread_not_found") : e;
        });
      const b = this.binding(0);
      if (b?.threadId !== t.id) {
        await this.switchTo(b, { threadId: t.id, projectId: t.projectId });
        this.pinEvent("pinned_cli", t.id);
      }
      this.s.put("chat:touched:" + t.id, { at: Date.now() });
      return { threadId: t.id, projectId: t.projectId };
    } finally {
      this.lanes.delete(0);
      this.d.wake?.();
    }
  }
  /** Moves the chat's binding to another thread, as «connect» does, without a menu. */
  private async switchTo(
    b: Binding | undefined,
    to: { threadId: string; projectId: string },
  ): Promise<Binding> {
    const draft: Binding = {
      ...(b ?? {
        topicId: 0,
        threadId: null,
        revision: "",
        ready: false,
        cursor: 0,
      }),
      projectId: to.projectId,
      // A server and a section chosen for one project mean nothing for another.
      hostId: b?.projectId === to.projectId ? b.hostId : undefined,
      folderId: b?.projectId === to.projectId ? b.folderId : undefined,
    };
    const t = await this.validThread(draft, to.threadId);
    const defaults = await this.d.sdk.threads.defaultExecutionOptions({
      threadId: t.id,
    });
    const latest = await this.d.sdk.threads.events.list({
      threadId: t.id,
      order: "desc",
      limit: "1",
      signal: this.d.signal,
    });
    const next: Binding = {
      ...draft,
      ...(this.pinned && b ? this.retire(b) : {}),
      profileId: undefined,
      profileTarget: undefined,
      providerId: t.providerId,
      model: defaults?.model,
      threadId: t.id,
      ready: false,
      revision: fresh(),
      cursor: latest[0]?.seq ?? 0,
      status: undefined,
      progressId: undefined,
    };
    this.keepAnswers(b?.revision);
    this.s.del("chat:draft:" + next.topicId);
    this.save(next);
    this.enqueue(
      next.topicId,
      this.tr("↪️ Пишу в чат «") +
        label(t.title ?? t.titleFallback ?? t.id, 75) +
        "»",
    );
    return next;
  }
  private async validThread(b: Binding, id: string) {
    const t = await this.d.sdk.threads.get({
      threadId: id,
      signal: this.d.signal,
    });
    if (
      t.projectId !== b.projectId ||
      t.deletedAt ||
      t.archivedAt ||
      t.visibility === "hidden"
    )
      throw Error("thread_not_available");
    this.s.put("chat:thread-project:" + id, b.projectId);
    return t;
  }
  /**
   * The pinned chat before a message. A live thread stays; an archived one comes back while its environment
   * exists. A deleted, hidden, moved or torn-down thread, or one BB refuses to unarchive, gives way to a new
   * chat in the same project, started by this message. A passing read failure changes nothing: it goes up as
   * an error. Undefined: the project itself is gone and the owner picks another.
   */
  private async home(b: Binding): Promise<Binding | undefined> {
    const gone = (e: unknown) => {
      if (missing(e)) return null;
      throw e;
    };
    const t = await this.d.sdk.threads
      .get({ threadId: b.threadId!, signal: this.d.signal })
      .catch(gone);
    let reason = "missing";
    if (t && t.projectId === b.projectId && !t.deletedAt && t.visibility !== "hidden") {
      const archived = Boolean(t.archivedAt);
      const env = t.environmentId
        ? await this.d.sdk.environments
            .get({ environmentId: t.environmentId })
            .catch((e) => {
              if (missing(e)) return null;
              // A live chat takes the message without the environment's word.
              if (!archived) return undefined;
              throw e;
            })
        : undefined;
      // A worktree is torn down a few minutes after the archive; a checkout stays. An "error" environment
      // is not gone: BB retries its setup with the next message.
      if (
        env === null ||
        env?.status === "destroyed" ||
        (archived && env?.lifecycle?.phase === "teardown")
      )
        reason = "environment_gone";
      else if (!archived) return b;
      else if (
        await this.d.sdk.threads.unarchive({ threadId: t.id }).then(
          () => true,
          (e) => {
            // BB's refusal (409: an archived lifecycle owner; 404: gone) is final; anything else may pass.
            const status = (e as { status?: unknown } | null)?.status;
            if ([400, 404, 409, 422].includes(status as number)) return false;
            throw e;
          },
        )
      ) {
        this.pinEvent("unarchived", t.id);
        this.enqueue(
          b.topicId,
          this.tr("♻️ Вернул из архива закреплённый чат «") +
            label(t.title ?? t.titleFallback ?? t.id, 75) +
            "»",
        );
        return b;
      } else reason = "unarchive_refused";
    } else if (t)
      reason = t.deletedAt ? "deleted" : t.visibility === "hidden" ? "hidden" : "moved";
    const project = await this.d.sdk.projects
      .get({ projectId: b.projectId })
      .catch(gone);
    this.keepAnswers(b.revision);
    this.pinEvent(project ? "replaced:" + reason : "project_gone", b.threadId!);
    if (!project) {
      this.forget(b.topicId);
      return;
    }
    const next: Binding = {
      ...b,
      ...this.retire(b),
      threadId: null,
      ready: true,
      revision: fresh(),
      cursor: 0,
      status: undefined,
      progressId: undefined,
    };
    this.save(next);
    this.enqueue(
      b.topicId,
      this.d.confirmNewChat?.()
        ? this.tr("Закреплённый чат закрыт в BB.")
        : this.tr(
            "Закреплённый чат закрыт в BB — начинаю новый с этим сообщением.",
          ),
    );
    return next;
  }
  /** A pinned chat remembers its earlier threads: a reply to their messages, once they close, comes back here. */
  private retire(b: Binding): Pick<Binding, "before"> {
    return b.threadId
      ? { before: [b.threadId, ...(b.before ?? []).filter((x) => x !== b.threadId)].slice(0, 5) }
      : {};
  }
  /** Why the pinned chat came back or changed, newest first, for chat-status. */
  private pinEvent(kind: string, threadId: string) {
    const log = this.s.get<PinEvent[]>("chat:pin-events") ?? [];
    this.s.put(
      "chat:pin-events",
      [{ at: Date.now(), kind, threadId }, ...log].slice(0, 10),
    );
  }
  /** Answers of the previous chat already queued still go out; only its controls go stale. */
  private keepAnswers(revision: string | undefined) {
    if (revision)
      for (const { key, value: o } of this.s.list<Outbox>("chat:out:"))
        if (
          !o.sentId &&
          o.revision === revision &&
          /^chat:out:(event|end):/.test(key)
        )
          this.s.put(key, { ...o, revision: undefined });
  }
  private async sessions(b: Binding, offset = 0) {
    const list = await this.d.sdk.threads.list({
      projectId: b.projectId,
      includeHidden: false,
      limit: 9,
      offset,
      signal: this.d.signal,
    });
    const keys = list
      .slice(0, 8)
      .map((t) => [
        this.button(
          b,
          "inspect",
          label(
            (t.id === b.threadId ? "✓ " : "") +
              (t.title ?? t.titleFallback ?? t.id),
          ),
          t.id,
        ),
      ]);
    const pages: Key[] = [];
    if (offset > 0)
      pages.push(
        this.button(
          b,
          "sessions",
          this.tr("← Назад"),
          String(Math.max(0, offset - 8)),
        ),
      );
    if (list.length > 8)
      pages.push(
        this.button(b, "sessions", this.tr("Далее →"), String(offset + 8)),
      );
    if (pages.length) keys.push(pages);
    keys.push([
      this.button(b, "new", this.tr("✚ Новый чат")),
      this.button(b, "menu", this.tr("В меню")),
    ]);
    this.enqueue(
      b.topicId,
      this.tr(
        "💬 Чаты проекта\nВыбери чат, чтобы посмотреть его состояние и подключиться.\nСтраница ",
      ) +
        (offset / 8 + 1),
      keys,
    );
  }
  private async folders() {
    return this.d.sdk.plugins.callRpc({
      pluginId: "project-folders",
      method: "list",
      input: null,
      outputSchema: foldersSchema,
    });
  }
  private async chooseFolder(b: Binding) {
    if (b.threadId) {
      this.enqueue(
        b.topicId,
        this.tr(
          "Раздел существующего чата сохраняется. Нажми «Новый чат», затем выбери раздел.",
        ),
        this.nav(b),
      );
      return;
    }
    const f = await this.folders();
    this.enqueue(
      b.topicId,
      this.tr(
        "📁 Где создать новый чат?\nИнструкции и файлы будут взяты из выбранного каталога.",
      ),
      [
        [this.button(b, "folder", this.tr("Корень проекта"), "")],
        ...f.folders
          .filter(
            (f) =>
              f.projectId === b.projectId &&
              (!b.hostId || f.hostId === b.hostId),
          )
          .slice(0, 40)
          .map((f) => [this.button(b, "folder", label(f.name, 60), f.id)]),
        [this.button(b, "menu", this.tr("В меню"))],
      ],
    );
  }
  private async selectedHost(b: Binding): Promise<string | undefined> {
    if (b.hostId) return b.hostId;
    if (b.folderId) {
      const f = (await this.folders()).folders.find(
        (f) => f.id === b.folderId && f.projectId === b.projectId,
      );
      if (f) return f.hostId;
    }
    const p = await this.d.sdk.projects.get({ projectId: b.projectId });
    return (p.sources?.find((s) => s.isDefault) ?? p.sources?.[0])?.hostId;
  }
  private async routing(
    b: Binding,
  ): Promise<{ hostId: string } | { hostId?: never }> {
    const hostId = await this.selectedHost(b);
    return hostId ? { hostId } : {};
  }
  private async chooseHost(b: Binding) {
    if (b.threadId) {
      this.enqueue(
        b.topicId,
        this.tr(
          "Сервер существующего чата сохраняется. Для другой машины создай новый чат.",
        ),
        this.nav(b),
      );
      return;
    }
    const hosts = await this.d.sdk.hosts.list();
    const project = await this.d.sdk.projects.get({ projectId: b.projectId });
    const choices = hosts
      .filter((h) => h.status === "connected")
      .map((h) =>
        this.button(
          b,
          "host",
          label(
            h.name +
              (project.sources.some((s) => s.hostId === h.id)
                ? ""
                : " · " + this.tr("нет папки проекта")),
            50,
          ),
          h.id,
        ),
      );
    const rows: Key[][] = [];
    for (let i = 0; i < choices.length; i += 2)
      rows.push(choices.slice(i, i + 2));
    rows.push([this.button(b, "menu", this.tr("В меню"))]);
    this.enqueue(
      b.topicId,
      this.tr(
        "🖥 Где запустить новый чат? Модели и профили будут взяты с выбранной машины.",
      ),
      rows,
    );
  }
  private async environment(b: Binding): Promise<CreateThreadEnvironmentArgs> {
    if (!b.folderId) {
      if (!b.hostId) return { type: "project-default" };
      const host = await this.d.sdk.hosts.get({ hostId: b.hostId });
      if (host.status !== "connected") throw Error("host_offline");
      const p = await this.d.sdk.projects.get({ projectId: b.projectId });
      const source = p.sources.find((s) => s.hostId === b.hostId);
      if (!source) throw Error("project_source_missing");
      return {
        type: "host",
        hostId: b.hostId,
        workspace: { type: "unmanaged", path: source.path },
      };
    }
    const fs = await this.folders();
    const f = fs.folders.find(
      (x) => x.id === b.folderId && x.projectId === b.projectId,
    );
    if (!f || (b.hostId && b.hostId !== f.hostId))
      throw Error("section_missing");
    return {
      type: "host",
      hostId: f.hostId,
      workspace: { type: "unmanaged", path: f.path },
    };
  }
  private async providers(b: Binding) {
    if (b.threadId) {
      this.enqueue(
        b.topicId,
        this.tr(
          "Модель текущего чата можно выбрать ниже. Другой агент выбирается для нового чата.",
        ),
        [
          [this.button(b, "models", this.tr("Модель текущего чата"))],
          [this.button(b, "newAgent", this.tr("Другой агент → новый чат"))],
          [this.button(b, "menu", this.tr("В меню"))],
        ],
      );
      return;
    }
    const providers = await this.d.sdk.providers.list(await this.routing(b));
    const choices = [
      this.button(b, "provider", this.tr("По умолчанию BB"), ""),
      ...providers
        .filter((p) => p.available)
        .map((p) => this.button(b, "provider", label(p.displayName), p.id)),
    ];
    const rows: Key[][] = [];
    for (let i = 0; i < choices.length; i += 2)
      rows.push(choices.slice(i, i + 2));
    this.enqueue(
      b.topicId,
      this.tr("🤖 Агент для нового чата. Его модели берутся из настроек BB."),
      [...rows, [this.button(b, "menu", this.tr("В меню"))]],
    );
  }
  private async profileTarget(b: Binding) {
    if (b.folderId) {
      const folders = await this.folders();
      const f = folders.folders.find(
        (f) => f.id === b.folderId && f.projectId === b.projectId,
      );
      if (!f) throw Error("section_missing");
      const envs = await this.d.sdk.environments.list({
        projectId: b.projectId,
        hostId: f.hostId,
        path: f.path,
      });
      const env = envs.find(
        (e) =>
          e.path === f.path &&
          e.projectId === b.projectId &&
          e.hostId === f.hostId,
      );
      if (!env) throw Error("profile_environment_missing");
      return { hostId: f.hostId, environmentId: env.id, cwd: f.path };
    }
    const project = await this.d.sdk.projects.get({ projectId: b.projectId });
    const source = b.hostId
      ? project.sources.find((s) => s.hostId === b.hostId)
      : (project.sources.find((s) => s.isDefault) ?? project.sources[0]);
    if (!source) throw Error("profile_host_missing");
    return { hostId: source.hostId, environmentId: null, cwd: source.path };
  }
  private async profiles(b: Binding, offset = 0) {
    if (
      b.threadId ||
      !["codex", "claude-code", "acp-opencode"].includes(b.providerId ?? "")
    )
      return this.menu(b);
    const installed = await this.d.sdk.plugins.list();
    if (
      !installed.plugins.some(
        (p) => p.id === "cli-agents" && p.status === "running",
      )
    ) {
      b.profileId = undefined;
      b.profileTarget = undefined;
      this.save(b);
      return this.menu(b);
    }
    try {
      const target = await this.profileTarget(b);
      const catalog = await this.d.sdk.plugins.callRpc({
        pluginId: "cli-agents",
        method: "catalog",
        input: { ...target, projectId: b.projectId, providerId: b.providerId! },
        outputSchema: z.object({
          supported: z.boolean(),
          agents: z.array(
            z.object({ id: z.string(), description: z.string() }),
          ),
          warnings: z.array(z.string()),
        }),
      });
      if (!catalog.supported || !catalog.agents.length) {
        b.profileId = undefined;
        b.profileTarget = undefined;
        this.save(b);
        this.enqueue(
          b.topicId,
          this.tr(
            "На выбранном сервере для этого провайдера профили не найдены. Будет использован агент по умолчанию.",
          ),
          [
            [
              this.button(b, "hosts", this.tr("🖥 Сервер")),
              this.button(b, "menu", this.tr("В меню")),
            ],
          ],
        );
        return;
      }
      const pageSize = 8;
      const totalPages = Math.ceil(catalog.agents.length / pageSize);
      offset =
        Math.max(
          0,
          Math.min(
            totalPages - 1,
            Math.floor((Number.isFinite(offset) ? offset : 0) / pageSize),
          ),
        ) * pageSize;
      const choices = catalog.agents
        .slice(offset, offset + pageSize)
        .map((a) => this.button(b, "profile", label(a.id, 45), a.id));
      const keys: Key[][] = [];
      for (let i = 0; i < choices.length; i += 2)
        keys.push(choices.slice(i, i + 2));
      keys.push([this.button(b, "profile", this.tr("По умолчанию BB"), "")]);
      const pages: Key[] = [];
      if (offset > 0)
        pages.push(
          this.button(b, "profiles", this.tr("← Назад"), String(offset - 8)),
        );
      if (catalog.agents.length > offset + 8)
        pages.push(
          this.button(b, "profiles", this.tr("Далее →"), String(offset + 8)),
        );
      if (pages.length) keys.push(pages);
      keys.push([this.button(b, "menu", this.tr("В меню"))]);
      this.enqueue(
        b.topicId,
        this.tr(
          "🎭 Выбери профиль агента для нового чата. Модель уже выбрана.",
        ) +
          "\n\n" +
          this.tr("Страница ") +
          (offset / pageSize + 1) +
          " / " +
          totalPages,
        keys,
      );
    } catch {
      this.enqueue(
        b.topicId,
        this.tr(
          "Не удалось загрузить профили CLI Agents для выбранного раздела. Повтори выбор или используй настройки по умолчанию.",
        ),
        [
          [this.button(b, "profiles", this.tr("Повторить"))],
          [this.button(b, "profile", this.tr("По умолчанию BB"), "")],
        ],
      );
    }
  }
  private async models(b: Binding, offset = 0) {
    const t = b.threadId ? await this.validThread(b, b.threadId) : undefined;
    const providerId = t?.providerId ?? b.providerId;
    if (!providerId) {
      await this.providers(b);
      return;
    }
    const catalog = await this.d.sdk.providers.models(
      t?.environmentId
        ? { providerId, environmentId: t.environmentId }
        : { providerId, ...(await this.routing(b)) },
    );
    if (catalog.modelLoadError) throw Error("models_unavailable");
    const choices = catalog.models
      .slice(offset, offset + 8)
      .map((m) =>
        this.button(b, "model", label(m.displayName), m.model, providerId),
      );
    const keys: Key[][] = [];
    for (let i = 0; i < choices.length; i += 2)
      keys.push(choices.slice(i, i + 2));
    const pages: Key[] = [];
    if (offset > 0)
      pages.push(
        this.button(b, "models", this.tr("← Назад"), String(offset - 8)),
      );
    if (catalog.models.length > offset + 8)
      pages.push(
        this.button(b, "models", this.tr("Далее →"), String(offset + 8)),
      );
    if (pages.length) keys.push(pages);
    keys.push([this.button(b, "menu", this.tr("В меню"))]);
    this.enqueue(
      b.topicId,
      this.tr("Модель ") +
        providerId +
        "\n" +
        (t
          ? this.tr("Применится к текущему чату, когда он свободен.")
          : this.tr("Применится к новому чату.")),
      keys,
    );
  }
  async handle(input: ChatInput) {
    if (input.chatId !== this.d.owner()) {
      // Taken off the list (or out of one-chat) while queued: dropped, never run in the owner's name.
      if (!this.extraChat(input.chatId)) return;
      input = {
        ...input,
        replyTo: input.replyTo
          ? this.s.get<{ ref: number }>("chat:alias:" + input.chatId + ":" + input.replyTo)?.ref
          : undefined,
      };
    }
    // The agent's answers go to whoever spoke last: the owner or an extra user.
    this.s.put("chat:reply-chat:" + input.topicId, input.chatId);
    return this.origin.run(input.chatId, () => this.handleOne(input));
  }
  private async handleOne(input: ChatInput) {
    const a = input.callback?.startsWith("bb:")
      ? this.s.get<Action>("chat:button:" + input.callback.slice(3))
      : undefined;
    const menus = [
      "project",
      "projects",
      "menu",
      "sessions",
      "inspect",
      "connect",
      "new",
      "disconnect",
      "folders",
      "folder",
      "newAgent",
      "providers",
      "provider",
      "models",
      "model",
      "hosts",
      "host",
      "profiles",
      "profile",
      "stopConfirm",
    ];
    if (a && menus.includes(a.kind))
      return this.navigation.run(
        { topicId: input.topicId, messageId: input.messageId },
        () => this.handleInput(input),
      );
    return this.handleInput(input);
  }
  private async handleInput(input: ChatInput) {
    let b = this.binding(input.topicId);
    if (input.callback) {
      const id = input.callback.replace(/^bb:/, "");
      const a = this.s.get<Action>("chat:button:" + id);
      if (
        !a ||
        a.used ||
        a.expires < Date.now() ||
        a.topicId !== input.topicId ||
        a.revision !== (b?.revision ?? "lobby")
      ) {
        this.enqueue(input.topicId, this.tr("Кнопка устарела. Открой /menu."));
        return;
      }
      this.s.put("chat:button:" + id, { ...a, used: true });
      if (a.kind === "project") {
        await this.d.sdk.projects.get({ projectId: a.arg! });
        const fixed = this.s
          .list<Topic>("topic:")
          .find((x) => x.value.threadId === input.topicId)?.value;
        if (fixed && fixed.key !== a.arg) {
          const t = this.s.get<Topic>("topic:" + a.arg);
          if (!t?.threadId || t.missingSince)
            throw Error("project_topic_missing");
          await this.menu(this.binding(t.threadId)!);
          this.enqueue(
            input.topicId,
            this.tr("Меню отправлено в тему «") +
              t.name +
              this.tr(
                "». Для отдельного разговора создай тему Telegram и выбери в ней /project.",
              ),
          );
          return;
        }
        if (b && b.projectId === a.arg) {
          await this.menu(b);
          return;
        }
        const bound: Binding = {
          topicId: input.topicId,
          projectId: a.arg!,
          threadId: null,
          ready: true,
          revision: fresh(),
          cursor: 0,
        };
        this.save(bound);
        await this.menu(bound);
        return;
      }
      if (!b) {
        await this.projects(input.topicId);
        return;
      }
      await this.action(b, a);
      return;
    }
    let text = input.text?.trim() ?? "";
    let files = input.files ?? [];
    // A file's caption is words for the agent, never a bot command.
    // A batch is words for the agent too: a transcript or a forward that starts with «/» is no command.
    const words = files.length || this.batchRun.getStore() ? "" : text;
    const [raw, ...args] = words.split(/\s+/);
    const cmd = raw?.split("@")[0].toLowerCase();
    if (["/start", "/help", "/menu", "/status"].includes(cmd)) {
      if (b) await this.menu(b);
      else await this.projects(input.topicId);
      return;
    }
    if (cmd === "/projects" || cmd === "/project") {
      await this.projects(input.topicId);
      return;
    }
    // An answer to a question is text: a file in reply to its card is refused before any chat moves.
    if (
      files.length &&
      input.replyTo &&
      this.s.get("chat:question:" + input.topicId + ":" + input.replyTo)
    ) {
      this.enqueue(
        input.topicId,
        this.tr("На вопрос агента отвечай текстом — файл не отправлен."),
      );
      return;
    }
    // One chat: a reply to an agent's message continues that agent's thread.
    // A pinned chat stays put: the reply reaches that thread once.
    let once: { threadId: string; projectId: string } | undefined;
    if (
      this.d.single?.() &&
      input.replyTo &&
      (!words.startsWith("/") || ["/say", "/stop", "/history"].includes(cmd))
    ) {
      const q = this.s.get<{ threadId: string }>(
        "chat:question:" + input.topicId + ":" + input.replyTo,
      );
      const to =
        this.s.get<{ threadId: string; projectId: string }>(
          "chat:msgthread:" + input.replyTo,
        ) ??
        (q
          ? {
              threadId: q.threadId,
              projectId:
                this.s.get<string>("chat:thread-project:" + q.threadId) ?? "",
            }
          : undefined);
      if (to?.projectId && b?.threadId !== to.threadId) {
        try {
          if (this.pinned && b) {
            await this.validThread({ ...b, projectId: to.projectId }, to.threadId);
            once = to;
          } else b = await this.switchTo(b, to);
        } catch (e) {
          // The pinned chat's own conversation goes on here: a reply to a closed earlier pinned chat
          // reaches the pinned one. Another agent's closed chat is refused, so its words never steer this one.
          if (
            !(
              this.pinned &&
              b &&
              closed(e) &&
              !q &&
              b.before?.includes(to.threadId) &&
              !["/stop", "/history"].includes(cmd)
            )
          ) {
            this.enqueue(
              input.topicId,
              this.tr(
                "⚠️ Этот чат BB недоступен: он в архиве, удалён или скрыт. Сообщение не отправлено.",
              ),
            );
            return;
          }
          this.enqueue(
            input.topicId,
            b.threadId
              ? this.tr("Тот чат закрыт в BB — пишу в закреплённый.")
              : this.tr(
                  "Тот чат закрыт в BB — сообщение пойдёт в новый закреплённый чат.",
                ),
          );
        }
      }
    }
    if (!b) {
      if (this.d.single?.()) {
        await this.projects(input.topicId);
        return;
      }
      this.enqueue(
        input.topicId,
        this.tr(
          "Сначала привяжи эту тему командой /project. В теме SMS сообщения не отправляются агенту.",
        ),
      );
      return;
    }
    // Commands in a reply to another chat's card act on that chat, never on the pinned one.
    if (once && cmd === "/history") {
      await this.action(
        { ...b, projectId: once.projectId },
        {
          kind: "peek",
          arg: once.threadId,
          topicId: b.topicId,
          revision: b.revision,
          expires: Date.now() + 1000,
        },
      );
      return;
    }
    if (once && cmd === "/stop") {
      this.enqueue(
        b.topicId,
        this.tr(
          "Остановить запуск в чате, на чью карточку ты ответил? Закреплённый чат не меняется.",
        ),
        [
          [this.button(b, "stopOnce", this.tr("Да, остановить"), once.threadId)],
          [this.link(once.threadId)],
        ],
      );
      return;
    }
    const commands: Record<string, string> = {
      "/chats": "sessions",
      "/sessions": "sessions",
      "/new": "new",
      "/reset": "new",
      "/disconnect": "disconnect",
      "/stop": "stopConfirm",
      "/history": "history",
      "/section": "folders",
      "/agent": "providers",
      "/model": "providers",
      "/server": "hosts",
      "/servers": "hosts",
      "/profile": "profiles",
    };
    if (commands[cmd]) {
      await this.action(b, {
        kind: commands[cmd],
        topicId: b.topicId,
        revision: b.revision,
        expires: Date.now() + 1000,
      });
      return;
    }
    if (cmd === "/use" && args[0]) {
      await this.action(b, {
        kind: "inspect",
        arg: args[0],
        topicId: b.topicId,
        revision: b.revision,
        expires: Date.now() + 1000,
      });
      return;
    }
    if (cmd === "/say") text = args.join(" ");
    else if (words.startsWith("/")) {
      this.enqueue(
        input.topicId,
        this.tr(
          "Неизвестная команда. /menu — управление, /say /команда — отправить команду как текст агенту.",
        ),
      );
      return;
    }
    if (input.voice) {
      if (!this.d.transcribe) {
        this.enqueue(
          input.topicId,
          this.tr("Транскрибация сейчас недоступна. Отправь текст."),
        );
        return;
      }
      try {
        text = await this.d.transcribe(input.voice);
      } catch {
        this.enqueue(
          input.topicId,
          this.tr(
            "Не удалось распознать голос. Отправь текст или проверь транскрибацию в настройках BB. Ограничение: 10 минут и 15 МБ.",
          ),
        );
        return;
      }
      this.enqueue(
        input.topicId,
        this.tr("🎙 Распознано:\n") + text.slice(0, 3000),
      );
    }
    if (files.length) {
      if (!this.d.fetchFile) {
        this.enqueue(
          input.topicId,
          this.tr("Приём файлов сейчас недоступен. Отправь текст."),
        );
        return;
      }
      // All or nothing: a message never reaches the agent without a file it speaks about.
      const big = files.filter((f) => f.size > this.fileLimit);
      if (big.length) {
        this.tooBig(input.topicId, big);
        return;
      }
      if (!text)
        text = this.tr("📎 Из Telegram: ") + files.map((f) => f.name).join(", ");
    }
    if (!text) {
      this.enqueue(
        input.topicId,
        this.tr("Отправь текст, голосовое, фото или файл."),
      );
      return;
    }
    const asked = input.replyTo
      ? this.s.get<{
          threadId: string;
          interactionId: string;
          revision: string;
        }>("chat:question:" + input.topicId + ":" + input.replyTo)
      : undefined;
    if (once) {
      const target: Binding = { ...b, ...once };
      if (asked) {
        await this.answerText(target, asked, text);
        return;
      }
      const pending = await this.d.sdk.threads.interactions.list({
        threadId: once.threadId,
        signal: this.d.signal,
      });
      if (pending.some((i) => i.status === "pending")) {
        this.enqueue(
          input.topicId,
          this.tr("В том чате ждёт вопрос — ответь на него в BB."),
          [[this.link(once.threadId)]],
        );
        return;
      }
      await this.validThread(target, once.threadId);
      const attached = await this.attachments(input.topicId, once.projectId, files);
      if (!attached) return;
      text += this.savedNote(attached);
      await this.d.sdk.threads.send({
        threadId: once.threadId,
        mode: "auto",
        input: [{ type: "text", text, mentions: [] }, ...attached],
      });
      this.s.put("chat:touched:" + once.threadId, { at: Date.now() });
      const batch = this.batchRun.getStore();
      if (batch) {
        batch.done = true;
        this.note(
          input.topicId,
          input.chatId,
          batch.first,
          this.batchText("sent", batch.count) +
            (batch.tooBig ?? []).map((name) => "\n" + this.tooBigLine(name)).join(""),
          [[this.link(once.threadId)]],
          "end",
        );
        return;
      }
      this.enqueue(
        input.topicId,
        this.tr(
          "📨 Отправлено в чат, на чью карточку ты ответил. Закреплённый чат не меняется.",
        ),
        [[this.link(once.threadId)]],
        "accepted:" + input.updateId,
      );
      return;
    }
    // An answer to a question stays an answer: it never revives a closed chat or starts a new one.
    if (b.threadId && asked) {
      await this.answerText(b, asked, text);
      return;
    }
    if (this.pinned && b.threadId) {
      const pinned = await this.home(b);
      if (!pinned) {
        await this.projects(input.topicId);
        return;
      }
      b = pinned;
    }
    if (b.threadId) {
      const pending = await this.d.sdk.threads.interactions.list({
        threadId: b.threadId,
        signal: this.d.signal,
      });
      if (pending.some((i) => i.status === "pending")) {
        this.enqueue(
          input.topicId,
          this.tr(
            "В чате есть вопрос. Ответь через кнопку или ответом на его карточку. Если форма сложная — открой BB.",
          ),
          [[this.link(b.threadId)]],
        );
        return;
      }
      await this.validThread(b, b.threadId);
      const attached = await this.attachments(input.topicId, b.projectId, files);
      if (!attached) return;
      text += this.savedNote(attached);
      const send = () =>
        this.d.sdk.threads.send({
          threadId: b!.threadId!,
          mode: "auto",
          input: [{ type: "text", text, mentions: [] }, ...attached],
        });
      // A batch is many messages at once: a BB server busy for a moment does not lose them. A refusal
      // and BB's own request timeout (the message most likely arrived) are final.
      if (this.batchRun.getStore())
        await this.again(
          AbortSignal.any([this.d.signal, AbortSignal.timeout(60_000)]),
          (e) => {
            // Only a sure «not received»: a reset or a 502/504 may come after BB took it, and a second
            // copy of fifteen forwards is worse than one notice.
            const status = (e as { status?: unknown } | null)?.status;
            if (status === 503 || status === 429) return true;
            const code = (e as { code?: unknown; cause?: { code?: unknown } } | null);
            return [code?.code, code?.cause?.code].some((c) => c === "ECONNREFUSED");
          },
          send,
          () => this.sendRetries++,
        );
      else await send();
      this.s.put("chat:touched:" + b.threadId, { at: Date.now() });
    } else {
      // A pinned chat goes straight on: the message starts the new chat without a menu.
      if (!b.ready && !this.pinned) {
        await this.menu(b);
        return;
      }
      // A draft waits for «yes» (setting confirmNewChat): the first message of a new chat is kept and shown back; only a whole
      // «да» starts the chat with it, anything else replaces the draft.
      if (this.d.confirmNewChat?.()) {
        const draftKey = "chat:draft:" + input.topicId;
        const kept = this.s.get<string | { text: string; files: TelegramFile[] }>(draftKey);
        // A draft with files keeps them; a text draft stays a plain string.
        const draft = typeof kept === "string" ? { text: kept, files: [] } : kept;
        if (!(draft && !files.length && /^(да|ок|ok|yes|go|давай)[.!]?$/i.test(text.trim()))) {
          this.s.put(draftKey, files.length ? { text, files } : text);
          this.enqueue(input.topicId, this.tr("Начать новый чат BB с этим сообщением? Ответь «да»."));
          return;
        }
        this.s.del(draftKey);
        text = draft.text;
        files = draft.files;
      }
      const environment = await this.environment(b);
      // Files go up before a profile is selected: a failed download leaves no selection behind.
      const attached = await this.attachments(input.topicId, b.projectId, files);
      if (!attached) return;
      text += this.savedNote(attached);
      let prompt = text;
      if (b.profileId) {
        const target = await this.profileTarget(b);
        if (JSON.stringify(target) !== JSON.stringify(b.profileTarget))
          throw Error("profile_target_changed");
        const selection = await this.d.sdk.plugins.callRpc({
          pluginId: "cli-agents",
          method: "select",
          input: {
            ...target,
            projectId: b.projectId,
            providerId: b.providerId!,
            agentId: b.profileId,
          },
          outputSchema: z.object({
            token: z.string().uuid(),
            label: z.string(),
          }),
        });
        prompt = "[cli-agents-selection:" + selection.token + "]\n" + text;
      }
      const t = await this.d.sdk.threads.spawn({
        projectId: b.projectId,
        environment,
        ...(attached.length
          ? { input: [{ type: "text" as const, text: prompt, mentions: [] }, ...attached] }
          : { prompt }),
        title: label(text, 85),
        visibility: "visible",
        ...(b.providerId ? { providerId: b.providerId } : {}),
        ...(b.model ? { model: b.model } : {}),
      });
      b = { ...b, threadId: t.id, cursor: 0, ready: false };
      this.save(b);
      this.s.put("chat:thread-project:" + t.id, b.projectId);
      this.s.put("chat:touched:" + t.id, { at: Date.now() });
    }
    const batch = this.batchRun.getStore();
    if (batch) {
      // The batch's own acknowledgement becomes the receipt: no new message.
      batch.done = true;
      this.note(
        input.topicId,
        input.chatId,
        batch.first,
        this.batchText("sent", batch.count) +
          (batch.tooBig ?? []).map((name) => "\n" + this.tooBigLine(name)).join(""),
        [[this.link(b.threadId!)]],
        "end",
      );
      return;
    }
    this.enqueue(
      input.topicId,
      this.tr(
        "📨 Сообщение принято BB. Ответ придёт сюда.\n/stop — остановить, /menu — текущий чат.",
      ),
      [[this.link(b.threadId!)]],
      "accepted:" + input.updateId,
    );
  }
  /**
   * Each file goes up to the project's BB attachments, as the composer's own do, one at a time;
   * BB hands it to the agent on disk. A file Telegram does not hand over cancels the message.
   */
  /** Words for the agent about files saved on the server instead of attached: their paths. */
  private savedNote(attached: Attached) {
    return (attached.saved ?? [])
      .map(
        (x) =>
          "\n\n" +
          this.tr("📎 Файл больше лимита вложений BB (35 МБ) — сохранён на сервере: ") +
          x.path +
          " (" +
          megabytes(x.size) +
          " " +
          this.tr("МБ") +
          ")",
      )
      .join("");
  }
  private async attachments(
    topicId: number,
    projectId: string,
    files: TelegramFile[],
  ): Promise<Attached | undefined> {
    const parts: Attached = [];
    const deadline = AbortSignal.any([
      this.d.signal,
      AbortSignal.timeout(this.d.filesDeadlineMs ?? FILES_DEADLINE_MS),
    ]);
    for (const f of files) {
      // Over BB's attachment limit: the file is kept on the server and the agent gets its path.
      if (f.size > BB_ATTACHMENT_LIMIT && this.d.saveFile) {
        const saveFile = this.d.saveFile;
        // A big download takes minutes: the owner hears it started.
        if (f.size > 200 * 1048576)
          this.enqueue(
            topicId,
            this.tr("⏬ Скачиваю большой файл «") + f.name + "» (" + megabytes(f.size) + " " + this.tr("МБ") + this.tr(") — это может занять несколько минут."),
          );
        try {
          const path = await this.again(
            deadline,
            (e) => e instanceof Error && e.message === "file_download_failed",
            () => saveFile(f, deadline),
          );
          (parts.saved ??= []).push({ name: f.name, size: f.size, path });
          continue;
        } catch (e) {
          const timedOut = deadline.aborted && !this.d.signal.aborted;
          this.lastError = timedOut
            ? "file_download_timeout"
            : e instanceof Error && /^file_[a-z_]+$/.test(e.message)
              ? e.message
              : "file_save_failed";
          if (this.lastError === "file_too_large") this.tooBig(topicId, [f]);
          else if (timedOut)
            this.enqueue(
              topicId,
              this.tr("⚠️ Файл «") + f.name + this.tr("» не успел скачаться — сообщение не отправлено. Пришли его ещё раз или ссылкой."),
            );
          else
            this.enqueue(
              topicId,
              this.tr("⚠️ Не удалось скачать файл из Telegram: ") +
                f.name +
                this.tr("\nСообщение не отправлено — пришли его ещё раз."),
            );
          return;
        }
      }
      const fetchFile = this.d.fetchFile;
      if (!fetchFile) throw Error("files_unavailable");
      let bytes: Uint8Array;
      try {
        // Telegram's network drops now and then; a file it refuses stays refused.
        bytes = await this.again(
          deadline,
          (e) => e instanceof Error && e.message === "file_download_failed",
          () => fetchFile(f, deadline),
        );
      } catch (e) {
        const timedOut = deadline.aborted && !this.d.signal.aborted;
        // Only the download's fixed codes reach the status.
        this.lastError = timedOut
          ? "file_download_timeout"
          : e instanceof Error && /^file_[a-z_]+$/.test(e.message)
            ? e.message
            : "file_download_failed";
        if (this.lastError === "file_too_large") this.tooBig(topicId, [f]);
        else if (timedOut)
          this.enqueue(
            topicId,
            this.tr(
              "⚠️ Файлы обрабатывались дольше трёх минут — сообщение не отправлено. Пришли меньше файлов за раз или ссылку.",
            ),
          );
        else
          this.enqueue(
            topicId,
            this.tr("⚠️ Не удалось скачать файл из Telegram: ") +
              f.name +
              this.tr("\nСообщение не отправлено — пришли его ещё раз."),
          );
        return;
      }
      let up: Awaited<ReturnType<BbPluginApi["sdk"]["projects"]["attachments"]["upload"]>>;
      try {
        // A BB server busy for a moment answers no request at all; a refusal (4xx) is final, and so is
        // BB's own 75-second request timeout: that upload most likely arrived, another try only holds the chat.
        up = await this.again(
          deadline,
          (e) => {
            if ((e as { name?: unknown } | null)?.name === "BbRequestTimeoutError") return false;
            const status = (e as { status?: unknown } | null)?.status;
            return typeof status !== "number" || status >= 500 || status === 429;
          },
          () =>
            this.d.sdk.projects.attachments.upload({
              projectId,
              clientFile: bytes,
              filename: f.name,
              mimeType: HEIF.test(f.mime) ? "application/octet-stream" : f.mime,
            }),
        );
      } catch {
        this.lastError = "attachment_upload_failed";
        this.enqueue(
          topicId,
          this.tr("⚠️ BB не принял файл «") +
            f.name +
            this.tr("». Сообщение не отправлено."),
        );
        return;
      }
      parts.push(
        up.type === "localImage"
          ? { type: "localImage", path: up.path }
          : {
              type: "localFile",
              path: up.path,
              name: f.name,
              mimeType: up.mimeType ?? f.mime,
              sizeBytes: up.sizeBytes,
            },
      );
    }
    return parts;
  }
  /** Up to two more tries, a few seconds apart, for a passing failure while the message's deadline lasts. */
  private async again<T>(
    deadline: AbortSignal,
    passing: (e: unknown) => boolean,
    act: () => Promise<T>,
    counted: () => void = () => this.fileRetries++,
  ): Promise<T> {
    const waits = this.d.retryMs ?? RETRY_MS;
    for (let attempt = 0; ; attempt++) {
      try {
        return await act();
      } catch (e) {
        if (attempt >= waits.length || deadline.aborted || !passing(e)) throw e;
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            deadline.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, waits[attempt]);
          deadline.addEventListener("abort", done, { once: true });
        });
        // The deadline that cut the pause short also ends the tries.
        if (deadline.aborted) throw e;
        counted();
      }
    }
  }
  private tooBig(topicId: number, files: TelegramFile[]) {
    this.enqueue(
      topicId,
      this.limitWords(
        files.length > 1
          ? this.tr("📎 Telegram отдаёт боту файлы только до 20 МБ, а эти больше:")
          : this.tr("📎 Telegram отдаёт боту файлы только до 20 МБ, а этот больше:"),
      ) +
        files
          .map(
            (f) =>
              "\n• " +
              f.name +
              (f.size ? " — " + megabytes(f.size) + " " + this.tr("МБ") : ""),
          )
          .join("") +
        this.tr(
          "\nСообщение не отправлено. Пришли файл ссылкой (например, на Google Диск) или загрузи его в чат BB.",
        ),
    );
  }
  private async action(b: Binding, a: Action) {
    switch (a.kind) {
      case "hosts":
        return this.chooseHost(b);
      case "host": {
        if (b.threadId) throw Error("new_thread_required");
        const host = await this.d.sdk.hosts.get({ hostId: a.arg! });
        if (host.status !== "connected") throw Error("host_offline");
        const project = await this.d.sdk.projects.get({
          projectId: b.projectId,
        });
        if (!project.sources.some((s) => s.hostId === a.arg)) {
          this.enqueue(
            b.topicId,
            this.tr(
              "Для этой машины ещё не настроена папка проекта в BB. Добавь источник проекта и повтори выбор сервера.",
            ),
            [[this.button(b, "hosts", this.tr("🖥 Сервер"))]],
          );
          return;
        }
        b = {
          ...b,
          hostId: a.arg,
          folderId: undefined,
          providerId: undefined,
          model: undefined,
          profileId: undefined,
          profileTarget: undefined,
          revision: fresh(),
        };
        this.save(b);
        return this.providers(b);
      }
      case "projects":
        return this.projects(b.topicId);
      case "menu":
        return this.menu(b);
      case "sessions":
        return this.sessions(b, Number(a.arg) || 0);
      case "inspect": {
        const t = await this.validThread(b, a.arg!);
        this.enqueue(
          b.topicId,
          "💬 " +
            String(t.title ?? t.titleFallback ?? t.id) +
            "\n" +
            String(this.tr(states[t.status] ?? t.status)) +
            "\n🤖 " +
            String(t.providerId) +
            "\n📁 " +
            String(
              (t.environmentId
                ? (
                    await this.d.sdk.environments.get({
                      environmentId: t.environmentId,
                    })
                  ).path
                : null) ?? "BB",
            ) +
            this.tr(
              "\n\nПодключение будет пересылать новые ответы и вопросы этого чата в текущую тему.",
            ),
          [
            [this.button(b, "connect", this.tr("Подключиться"), t.id)],
            [this.button(b, "peek", this.tr("Последний ответ"), t.id)],
            [this.link(t.id)],
            [this.button(b, "sessions", this.tr("← Чаты"))],
          ],
        );
        return;
      }
      case "connectReport":
      case "connect": {
        // A pinned chat changes only from /chats: a report card's button sent before the pin no longer moves it.
        if (this.pinned && a.kind === "connectReport") {
          this.enqueue(
            b.topicId,
            this.tr(
              "Закреплённый чат не меняется. Ответь на карточку — сообщение уйдёт в её чат один раз; сменить закреплённый чат — /chats.",
            ),
          );
          return;
        }
        if (this.d.single?.()) {
          // Cards of every project share one chat: connecting may change the project too.
          const t = await this.d.sdk.threads.get({
            threadId: a.arg!,
            signal: this.d.signal,
          });
          b = await this.switchTo(b, { threadId: t.id, projectId: t.projectId });
          this.s.put("chat:touched:" + t.id, { at: Date.now() });
          return this.menu(b);
        }
        const selected = await this.validThread(b, a.arg!);
        const defaults = await this.d.sdk.threads.defaultExecutionOptions({
          threadId: selected.id,
        });
        if (
          this.bindings().some(
            (x) => x.topicId !== b.topicId && x.threadId === a.arg,
          )
        ) {
          this.enqueue(
            b.topicId,
            this.tr(
              "Этот чат уже подключён к другой теме. Сначала отключи его там.",
            ),
          );
          return;
        }
        const latest = await this.d.sdk.threads.events.list({
          threadId: a.arg!,
          order: "desc",
          limit: "1",
          signal: this.d.signal,
        });
        b = {
          ...b,
          profileId: undefined,
          profileTarget: undefined,
          providerId: selected.providerId,
          model: defaults?.model,
          threadId: a.arg!,
          ready: false,
          revision: fresh(),
          cursor: latest[0]?.seq ?? 0,
          status: undefined,
          progressId: undefined,
        };
        this.save(b);
        return this.menu(b);
      }
      case "new":
      case "disconnect":
        b = {
          ...b,
          ...(this.pinned ? this.retire(b) : {}),
          threadId: null,
          ready: a.kind === "new",
          revision: fresh(),
          cursor: 0,
          status: undefined,
          progressId: undefined,
        };
        this.save(b);
        return this.menu(b);
      case "folders":
        return this.chooseFolder(b);
      case "folder":
        if (b.threadId) throw Error("new_thread_required");
        if (a.arg) {
          const f = await this.folders();
          if (
            !f.folders.some(
              (x) => x.id === a.arg && x.projectId === b.projectId,
            )
          )
            throw Error("section_missing");
        }
        b.profileId = undefined;
        b.profileTarget = undefined;
        if (a.arg) {
          const f = (await this.folders()).folders.find(
            (f) => f.id === a.arg && f.projectId === b.projectId,
          );
          if (!f) throw Error("section_missing");
          if (b.hostId && b.hostId !== f.hostId) throw Error("host_changed");
          b.hostId = f.hostId;
        }
        b.folderId = a.arg || undefined;
        this.save(b);
        return this.menu(b);
      case "newAgent":
        b = {
          ...b,
          threadId: null,
          ready: true,
          revision: fresh(),
          cursor: 0,
          status: undefined,
        };
        this.save(b);
        return this.providers(b);
      case "providers":
        return this.providers(b);
      case "provider":
        if (b.threadId) throw Error("new_thread_required");
        if (
          a.arg &&
          !(await this.d.sdk.providers.list(await this.routing(b))).some(
            (p) => p.id === a.arg,
          )
        )
          throw Error("provider_missing");
        b.profileId = undefined;
        b.profileTarget = undefined;
        b.providerId = a.arg || undefined;
        b.model = undefined;
        this.save(b);
        return a.arg ? this.models(b) : this.menu(b);
      case "profiles":
        return this.profiles(b, Number(a.arg) || 0);
      case "profile": {
        if (b.threadId) throw Error("new_thread_required");
        if (a.arg) {
          const target = await this.profileTarget(b);
          await this.d.sdk.plugins.callRpc({
            pluginId: "cli-agents",
            method: "select",
            input: {
              ...target,
              projectId: b.projectId,
              providerId: b.providerId!,
              agentId: a.arg,
            },
            outputSchema: z.object({ token: z.string(), label: z.string() }),
          });
          b.profileId = a.arg;
          b.profileTarget = target;
        } else {
          b.profileId = undefined;
          b.profileTarget = undefined;
        }
        this.save(b);
        return this.menu(b);
      }
      case "models":
        return this.models(b, Number(a.arg) || 0);
      case "model": {
        const t = b.threadId
          ? await this.validThread(b, b.threadId)
          : undefined;
        if (t && t.status !== "idle" && t.status !== "error") {
          this.enqueue(
            b.topicId,
            this.tr(
              "Смена модели доступна после завершения или остановки текущего запуска.",
            ),
          );
          return;
        }
        const providerId = t?.providerId ?? b.providerId;
        if (providerId !== a.extra) throw Error("provider_changed");
        const c = await this.d.sdk.providers.models(
          t?.environmentId
            ? { providerId, environmentId: t.environmentId }
            : { providerId, ...(await this.routing(b)) },
        );
        if (!c.models.some((m) => m.model === a.arg))
          throw Error("model_missing");
        if (t)
          await this.d.sdk.threads.update({ threadId: t.id, model: a.arg! });
        b.model = a.arg;
        b.providerId = providerId;
        this.save(b);
        if (!t) return this.profiles(b);
        return this.menu(b);
      }
      case "history":
      case "peek": {
        const id = a.arg ?? b.threadId;
        if (!id) {
          await this.menu(b);
          return;
        }
        await this.validThread(b, id);
        const result = await this.d.sdk.threads.output({
          threadId: id,
          signal: this.d.signal,
        });
        this.enqueue(
          b.topicId,
          this.tr("📖 Последний ответ\n\n") +
            (result.output ?? this.tr("В этом чате ещё нет ответа.")),
          [[this.link(id)]],
          fresh(),
          this.d.rich(),
          undefined,
          undefined,
          true,
        );
        return;
      }
      case "stopConfirm":
        if (b.threadId)
          this.enqueue(
            b.topicId,
            this.tr("Остановить текущий запуск? Чат и история сохранятся."),
            [
              [this.button(b, "stop", this.tr("Да, остановить"), b.threadId)],
              [this.button(b, "menu", this.tr("Назад"))],
            ],
          );
        else await this.menu(b);
        return;
      case "stopOnce": {
        // Pinned chat: stops the chat whose card was answered; the pinned chat stays.
        const t = await this.d.sdk.threads.get({
          threadId: a.arg!,
          signal: this.d.signal,
        });
        await this.validThread({ ...b, projectId: t.projectId }, t.id);
        await this.d.sdk.threads.stop({ threadId: t.id });
        this.enqueue(b.topicId, this.tr("Команда остановки отправлена BB."));
        return;
      }
      case "stop":
        if (a.arg !== b.threadId) throw Error("binding_changed");
        await this.validThread(b, b.threadId!);
        await this.d.sdk.threads.stop({ threadId: b.threadId! });
        this.enqueue(
          b.topicId,
          this.tr("Команда остановки отправлена BB."),
          this.nav(b),
        );
        return;
      case "resolve":
        return this.resolve(b, a);
    }
  }
  private async resolve(b: Binding, a: Action) {
    if (!b.threadId) throw Error("not_bound");
    this.s.put("chat:touched:" + b.threadId, { at: Date.now() });
    const interaction = await this.d.sdk.threads.interactions.get({
      threadId: b.threadId,
      interactionId: a.arg!,
    });
    if (interaction.status !== "pending") {
      this.enqueue(b.topicId, this.tr("Этот вопрос уже закрыт в BB."));
      return;
    }
    const payload = interaction.payload;
    if (
      payload.kind === "approval" &&
      (a.extra === "allow_once" || a.extra === "deny") &&
      payload.availableDecisions.includes(a.extra)
    )
      await this.d.sdk.threads.interactions.resolve({
        threadId: b.threadId,
        interactionId: interaction.id,
        resolution:
          a.extra === "deny"
            ? { decision: "deny" }
            : {
                decision: "allow_once",
                grantedPermissions:
                  payload.subject.kind === "permission_grant"
                    ? payload.subject.permissions
                    : null,
              },
      });
    else if (
      payload.kind === "user_question" &&
      payload.questions.length === 1
    ) {
      const q = payload.questions[0];
      const option = q.options?.find((o) => o.value === a.extra);
      if (!option || q.multiSelect) throw Error("unsupported_question");
      await this.d.sdk.threads.interactions.resolve({
        threadId: b.threadId,
        interactionId: interaction.id,
        resolution: {
          kind: "user_answer",
          answers: { [q.id]: { selected: [option.value] } },
        },
      });
    } else throw Error("unsupported_question");
    this.enqueue(b.topicId, this.tr("Ответ передан BB."));
  }
  private async answerText(
    b: Binding,
    q: { threadId: string; interactionId: string; revision: string },
    text: string,
  ) {
    // One chat switches threads often: the question's own thread is enough.
    if (
      q.threadId !== b.threadId ||
      (q.revision !== b.revision && !this.d.single?.())
    ) {
      this.enqueue(
        b.topicId,
        this.tr("Вопрос относится к прежнему подключению. Открой /menu."),
      );
      return;
    }
    const i = await this.d.sdk.threads.interactions.get({
      threadId: q.threadId,
      interactionId: q.interactionId,
    });
    if (i.status !== "pending") {
      this.enqueue(b.topicId, this.tr("Этот вопрос уже закрыт."));
      return;
    }
    if (
      i.payload.kind !== "user_question" ||
      i.payload.questions.length !== 1 ||
      !i.payload.questions[0].allowFreeText
    ) {
      this.enqueue(
        b.topicId,
        this.tr("Для этого вопроса выбери кнопку или открой BB."),
      );
      return;
    }
    const question = i.payload.questions[0];
    await this.d.sdk.threads.interactions.resolve({
      threadId: q.threadId,
      interactionId: q.interactionId,
      resolution: {
        kind: "user_answer",
        answers: { [question.id]: { selected: [], freeText: text } },
      },
    });
    this.s.put("chat:touched:" + q.threadId, { at: Date.now() });
    this.enqueue(b.topicId, this.tr("Ответ передан BB."));
  }
  private question(b: Binding, i: PendingInteraction) {
    const id = "question:" + b.revision + ":" + i.id;
    if (this.s.get("chat:out:" + id)) return;
    let text = this.tr("❓ BB ждёт ответа\n");
    const keys: Key[][] = [];
    if (i.payload.kind === "approval") {
      const p = i.payload;
      text +=
        this.tr("Требуется разрешение\n") +
        (p.reason ?? "") +
        "\n" +
        JSON.stringify(p.subject, null, 2).slice(0, 2400);
      for (const decision of ["allow_once", "deny"] as const)
        if (p.availableDecisions.includes(decision))
          keys.push([
            this.button(
              b,
              "resolve",
              decision === "allow_once"
                ? this.tr("Разрешить один раз")
                : this.tr("Отказать"),
              i.id,
              decision,
            ),
          ]);
    } else if (i.payload.kind === "user_question") {
      text += i.payload.questions
        .map((q) => q.prompt)
        .join("\n\n")
        .slice(0, 2400);
      if (i.payload.questions.length === 1) {
        const q = i.payload.questions[0];
        if (!q.multiSelect)
          for (const o of q.options ?? [])
            keys.push([
              this.button(b, "resolve", label(o.label), i.id, o.value),
            ]);
        if (q.allowFreeText)
          text += this.tr(
            "\n\nМожно ответить текстом через «Ответить» на это сообщение.",
          );
      } else text += this.tr("\n\nНесколько вопросов: открой форму в BB.");
    } else text += this.tr("Эта форма открывается в BB.");
    keys.push([this.link(b.threadId!)]);
    this.enqueue(b.topicId, text, keys, id);
    this.s.put("chat:question-out:" + id, {
      threadId: b.threadId,
      interactionId: i.id,
      revision: b.revision,
    });
  }
  /**
   * Conversation Fallback (claude-codex-fallback) moves a chat to a new thread when a
   * provider runs out of limits, and back once they reset. Follow it: the old thread
   * stops answering, so without this its replies never reach Telegram.
   */
  private async followContinuation(b: Binding): Promise<Binding> {
    if (!b.threadId) return b;
    const chat = await this.d.sdk.plugins
      .callRpc({
        pluginId: "claude-codex-fallback",
        method: "get",
        input: { threadId: b.threadId },
        outputSchema: z.unknown(),
      })
      .catch(() => null);
    const active = z
      .object({ activeThreadId: z.string().min(1) })
      .safeParse(chat).data?.activeThreadId;
    if (!active || active === b.threadId) return b;
    const current = this.binding(b.topicId);
    if (current?.revision !== b.revision || current.threadId !== b.threadId)
      return b;
    const t = await this.d.sdk.threads
      .get({ threadId: active, signal: this.d.signal })
      .catch(() => null);
    if (!t || t.deletedAt || t.archivedAt) return b;
    this.keepAnswers(b.revision);
    const next: Binding = {
      ...b,
      ...(this.pinned ? this.retire(b) : {}),
      providerId: t.providerId,
      model: undefined,
      threadId: active,
      revision: fresh(),
      cursor: 0,
      status: undefined,
      progressId: undefined,
    };
    this.save(next);
    this.d.log?.(
      JSON.stringify({ event: "chat.follow-continuation", from: b.threadId, to: active }),
    );
    return next;
  }
  async observe() {
    for (const found of this.bindings()) {
      if (!found.threadId || this.lanes.has(found.topicId)) continue;
      let b = found as Binding & { threadId: string };
      try {
        b = (await this.followContinuation(found)) as Binding & { threadId: string };
        const t = await this.validThread(b, b.threadId);
        const events = await this.d.sdk.threads.events.list({
          threadId: b.threadId,
          afterSeq: String(b.cursor),
          types: [
            "item/started",
            "item/completed",
            "turn/completed",
            "turn/started",
          ],
          limit: "100",
          signal: this.d.signal,
        });
        const current = this.binding(b.topicId);
        if (current?.revision !== b.revision || current.threadId !== b.threadId)
          continue;
        for (const event of events) {
          if (event.type === "item/started") {
            const item = event.data.item;
            if (
              [
                "commandExecution",
                "mcpToolCall",
                "toolCall",
                "fileChange",
                "webSearch",
              ].includes(item.type)
            ) {
              const presentation =
                "presentation" in item ? item.presentation : undefined;
              b.activity = label(
                presentation?.title ?? presentation?.label.pending ?? item.type,
                100,
              );
            }
          }
          if (event.type === "turn/completed") {
            b.activity = undefined;
            if (
              event.data.status !== "completed" &&
              event.scope.kind === "turn"
            )
              this.s.del(
                "chat:candidate:" + b.revision + ":" + event.scope.turnId,
              );
          }
          if (
            event.type === "item/completed" &&
            event.data.item.type === "agentMessage" &&
            !event.data.item.parentToolCallId &&
            event.scope.kind === "turn"
          ) {
            this.s.put(
              "chat:candidate:" + b.revision + ":" + event.scope.turnId,
              event.data.item.text,
            );
          }
          if (
            event.type === "turn/completed" &&
            event.data.status === "completed" &&
            event.scope.kind === "turn"
          ) {
            const k = "chat:candidate:" + b.revision + ":" + event.scope.turnId;
            const text = this.s.get<string>(k);
            if (text?.trim())
              this.enqueue(
                b.topicId,
                text,
                [[this.link(b.threadId)]],
                "event:" + b.revision + ":" + event.seq,
                this.d.rich(),
                undefined,
                b.threadId,
                true,
              );
            this.s.del(k);
          }
          if (
            event.type === "turn/completed" &&
            event.data.status !== "completed"
          )
            this.enqueue(
              b.topicId,
              event.data.status === "failed"
                ? this.tr("⚠️ Запуск завершился ошибкой. Подробности в BB.")
                : this.tr("⏹ Запуск остановлен."),
              [[this.link(b.threadId)]],
              "end:" + b.revision + ":" + event.seq,
              false,
              undefined,
              b.threadId,
            );
          b.cursor = event.seq;
        }
        const pending = await this.d.sdk.threads.interactions.list({
          threadId: b.threadId,
          signal: this.d.signal,
        });
        for (const i of pending.filter((i) => i.status === "pending"))
          this.question(b, i);
        // The «typing» sign while the chat works, renewed every few seconds (Telegram shows it for five).
        if (t.status === "active" && Date.now() - (b.typedAt ?? 0) > 4500) {
          b.typedAt = Date.now();
          void this.d.tg("sendChatAction", { message_thread_id: b.topicId || undefined, action: "typing" }).catch(() => {});
          const extra = this.extraChat(this.s.get<number>("chat:reply-chat:" + b.topicId));
          if (extra)
            void this.d.tg("sendChatAction", { strangerChatId: extra, action: "typing" }).catch(() => {});
        }
        const status = pending.some((i) => i.status === "pending")
          ? this.tr("нужен ответ")
          : (this.tr(states[t.status] ?? t.status) ?? t.status) +
            (t.status === "active" && b.activity ? " · " + b.activity : "");
        if (
          status !== b.status &&
          (t.status !== "active" || Date.now() - (b.lastProgress ?? 0) > 5000)
        ) {
          b.lastProgress = Date.now();
          this.enqueue(
            b.topicId,
            "📍 " +
              label(t.title ?? t.titleFallback ?? this.tr("Чат BB"), 75) +
              "\n" +
              status,
            [
              [
                this.button(b, "menu", this.tr("Управление")),
                this.link(b.threadId),
              ],
            ],
            "progress:" + b.revision + ":" + fresh(),
            false,
            this.s.get<number>("chat:progress:" + b.topicId + ":" + b.revision),
            b.threadId,
          );
          b.status = status;
        }
        // Binding writes may never overwrite a user's concurrent menu action.
        if (
          !this.lanes.has(b.topicId) &&
          this.binding(b.topicId)?.revision === b.revision
        )
          this.save(b);
      } catch {
        this.lastError = "bound_thread_unavailable";
      }
    }
  }
  async flush() {
    let count = 0;
    for (const { key, value: listed } of this.s
      .list<Outbox>("chat:out:")
      .sort((a, b) => a.value.at - b.value.at)) {
      if (this.disposed || this.d.signal.aborted || count >= 8) break;
      if (listed.sentId || listed.retryAt > Date.now()) continue;
      // Read again: a chat switch during an earlier send may have kept this answer for delivery.
      const o = this.s.get<Outbox>(key);
      if (!o || o.sentId) continue;
      if (
        (this.d.single?.() && o.topicId !== 0) ||
        (o.revision && this.binding(o.topicId)?.revision !== o.revision)
      ) {
        this.s.put(key, { ...o, sentId: -1, text: "", keys: undefined });
        continue;
      }
      count++;
      try {
        const chunks = splitText(o.text); // Durable per-part receipts prevent already-confirmed parts from replaying.
        // A last part with nothing to show (a closing fence, a lone quote mark) joins the part before it.
        if (o.md && chunks.length > 1 && !/[^\s`~>*_-]/.test(chunks.at(-1)!))
          chunks.splice(-2, 2, chunks.at(-2)! + "\n" + chunks.at(-1)!);
        let last = 0;
        for (let index = 0; index < chunks.length; index++) {
          const partKey = "chat:receipt:" + key + ":" + index;
          const old = this.s.get<number>(partKey);
          if (old) {
            last = old;
            continue;
          }
          const payload = {
            // An extra user's chat; the adapter sends everything else to the owner.
            ...(o.chatId ? { strangerChatId: o.chatId } : {}),
            message_thread_id: o.topicId || undefined,
            disable_notification: !key.startsWith("chat:out:question:"),
            link_preview_options: { is_disabled: true },
            ...(index === chunks.length - 1 && o.keys
              ? { reply_markup: { inline_keyboard: o.keys } }
              : {}),
          };
          // A batch's acknowledgement is one message: every later word on it edits the first.
          const batch = /^chat:out:batch:(\d+):/.exec(key)?.[1];
          const editId =
            o.editId ??
            (key.startsWith("chat:out:progress:") && o.revision
              ? this.s.get<number>(
                  "chat:progress:" + o.topicId + ":" + o.revision,
                )
              : batch
                ? this.batchMsg(batch, o.chatId)
                : undefined);
          let result: any;
          let edited = Boolean(editId);
          // Agent Markdown without Rich Messages: Telegram HTML; a part Telegram cannot parse goes as plain text.
          const html = o.md && !o.rich;
          try {
            result = await this.d.tg(
              editId
                ? "editMessageText"
                : o.rich
                  ? "sendRichMessage"
                  : "sendMessage",
              {
                ...payload,
                ...(editId ? { message_id: editId } : {}),
                ...(o.rich
                  ? { rich_message: { markdown: chunks[index] } }
                  : html
                    ? {
                        text: markdownHtml(chunks[index], fenced(chunks, index)),
                        parse_mode: "HTML",
                      }
                    : { text: chunks[index] }),
              },
            );
          } catch (e) {
            if (
              (o.rich || html || editId) &&
              e instanceof TelegramFailure &&
              e.code === "telegram_400"
            ) {
              edited = false;
              result = await this.d.tg("sendMessage", {
                ...payload,
                text: chunks[index],
              });
            } else throw e;
          }
          last = edited ? editId! : result.message_id;
          this.s.put(partKey, last);
          // Message ids are per chat: an extra chat's message is remembered under its alias.
          if (o.threadId && this.d.single?.()) {
            const project = this.s.get<string>(
              "chat:thread-project:" + o.threadId,
            );
            if (project)
              this.remember(o.chatId ? this.alias(o.chatId, last) : last, o.threadId, project);
          }
        }
        this.s.put(key, { ...o, sentId: last, text: "", keys: undefined });
        const batch = /^chat:out:batch:(\d+):/.exec(key)?.[1];
        if (batch) {
          const note = this.s.get<BatchNote>("chat:batch:" + batch);
          if (note && note.msg !== last) this.s.put("chat:batch:" + batch, { ...note, msg: last });
        }
        if (key.startsWith("chat:out:progress:") && o.revision)
          this.s.put("chat:progress:" + o.topicId + ":" + o.revision, last);
        const question = this.s.get(
          "chat:question-out:" + key.slice("chat:out:".length),
        );
        if (question)
          this.s.put(
            "chat:question:" + o.topicId + ":" + (o.chatId ? this.alias(o.chatId, last) : last),
            question,
          );
      } catch (e) {
        this.s.put(key, {
          ...o,
          error: e instanceof TelegramFailure ? e.code : "delivery_failed",
          retryAt:
            Date.now() +
            (e instanceof TelegramFailure ? e.retryAfter : 30) * 1000,
        });
        break;
      }
    }
  }
  status() {
    return {
      lastError: this.lastError,
      fileRetries: this.fileRetries,
      /** The last batch of messages: how many, how long it waited, how it ended. */
      lastBatch: this.lastBatch,
      sendRetries: this.sendRetries,
      pinEvents: this.s.get<PinEvent[]>("chat:pin-events") ?? [],
      deliveryErrors: this.s
        .list<Outbox>("chat:out:")
        .filter((x) => !x.value.sentId && x.value.error)
        .map((x) => ({ topicId: x.value.topicId, error: x.value.error })),
      bindings: this.bindings().map((b) => ({
        topicId: b.topicId,
        projectId: b.projectId,
        threadId: b.threadId,
        ready: b.ready,
      })),
      pending: this.s
        .list<Inbox>("chat:in:")
        .filter((x) => x.value.state !== "done").length,
      outgoing: this.s
        .list<Outbox>("chat:out:")
        .filter((x) => !x.key.includes(":part:") && !x.value.sentId).length,
    };
  }
}
