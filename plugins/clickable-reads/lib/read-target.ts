// Server-side helpers: find a row in a thread timeline, work out which file
// it read, and decide how the viewer shows that file.
import path from "node:path";
import { folderAfter, folderForRead } from "./shell-folder";

interface ReadIntentLike {
  type: string;
  path?: string | null;
  command?: string;
}

/** The subset of bb's TimelineRow the viewer reads. */
export interface TimelineRowLike {
  id: string;
  kind: string;
  workKind?: string;
  callId?: string;
  turnId?: string | null;
  sourceSeqStart?: number;
  sourceSeqEnd?: number;
  path?: string | null;
  command?: string;
  cwd?: string | null;
  approvalStatus?: string | null;
  status?: string;
  activityIntents?: readonly ReadIntentLike[];
  children?: readonly TimelineRowLike[] | null;
  childRows?: readonly TimelineRowLike[] | null;
}

/** Depth-first search through turn children and delegation child rows. */
export function findRowById(
  rows: readonly TimelineRowLike[],
  rowId: string,
): TimelineRowLike | null {
  const stack = [...rows].reverse();
  while (stack.length > 0) {
    const row = stack.pop()!;
    if (row.id === rowId) return row;
    const nested = [...(row.children ?? []), ...(row.childRows ?? [])];
    for (let index = nested.length - 1; index >= 0; index -= 1) {
      stack.push(nested[index]!);
    }
  }
  return null;
}

const COMMAND_MARKER = ":command:";

/**
 * The command rows the same agent ran before `rowId`, oldest first: rows at
 * the same nesting level (the main thread, or one subagent) that come
 * earlier in `rows`.
 */
export function earlierCommandRows(
  rows: readonly TimelineRowLike[],
  rowId: string,
): TimelineRowLike[] {
  const marker = rowId.lastIndexOf(COMMAND_MARKER);
  if (marker === -1) return [];
  const prefix = rowId.slice(0, marker + COMMAND_MARKER.length);
  const earlier: TimelineRowLike[] = [];
  const stack = [...rows].reverse();
  while (stack.length > 0) {
    const row = stack.pop()!;
    if (row.id === rowId) return earlier;
    if (
      row.workKind === "command" &&
      row.id.startsWith(prefix) &&
      !row.id.slice(prefix.length).includes(":")
    ) {
      earlier.push(row);
    }
    const nested = [...(row.children ?? []), ...(row.childRows ?? [])];
    for (let index = nested.length - 1; index >= 0; index -= 1) {
      stack.push(nested[index]!);
    }
  }
  return [];
}

/**
 * A finished subagent whose child rows bb left out of the page (deferred
 * content drops them) and that contains the wanted row.
 */
export function findCollapsedDelegation(
  rows: readonly TimelineRowLike[],
  rowId: string,
): TimelineRowLike | null {
  const stack = [...rows].reverse();
  while (stack.length > 0) {
    const row = stack.pop()!;
    if (
      row.workKind === "delegation" &&
      row.childRows == null &&
      rowId.startsWith(`${row.id}:child:`)
    ) {
      return row;
    }
    const nested = [...(row.children ?? []), ...(row.childRows ?? [])];
    for (let index = nested.length - 1; index >= 0; index -= 1) {
      stack.push(nested[index]!);
    }
  }
  return null;
}

/**
 * A file to open. `guessed` marks a folder the plugin worked out rather than
 * one bb or the command named; `alternatives` are further guesses, tried in
 * order when the file at `path` is not there.
 */
export type ReadTarget =
  | { kind: "path"; path: string; alternatives?: string[]; guessed?: true }
  | { kind: "error"; message: string }
  | { kind: "not-read" };

/** What the server knows about the thread around a row. */
export interface ReadContext {
  /** The home folder of the thread's machine, when known. */
  hostHome?: string | null;
  /** The thread's workspace folder, where its agent's shell starts. */
  workspaceDir?: string | null;
  /** The same agent's earlier command rows, oldest first. */
  earlierRows?: readonly TimelineRowLike[];
}

const MAX_CANDIDATES = 6;

// A read still "pending" has usually been read already: Antigravity (ACP)
// reports a read as finished only minutes later. Failed reads stay closed —
// for file tool reads bb records a declined permission the same way.
const OPENABLE_STATUSES = new Set(["completed", "pending", "interrupted"]);

function refusedRead(status: string | undefined): ReadTarget | null {
  if (status === undefined || OPENABLE_STATUSES.has(status)) return null;
  return { kind: "error", message: "Агент не прочитал этот файл, поэтому он не открывается." };
}

function commandReads(row: TimelineRowLike): { path: string; command: string | null }[] {
  const reads = new Map<string, string | null>();
  for (const intent of row.activityIntents ?? []) {
    const value = intent.type === "read" ? (intent.path?.trim() ?? "") : "";
    if (value.length > 0 && !reads.has(value)) reads.set(value, intent.command ?? null);
  }
  return [...reads].map(([value, command]) => ({ path: value, command }));
}

const HOME_PREFIX = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/;

/** The home folder a path sits in: /Users/<name>, /home/<name> or /root. */
export function homeFromPath(folder: string | null): string | null {
  if (folder === null) return null;
  return (
    /^\/Users\/[^/]+(?=\/|$)/.exec(folder)?.[0] ??
    /^\/home\/[^/]+(?=\/|$)/.exec(folder)?.[0] ??
    /^\/root(?=\/|$)/.exec(folder)?.[0] ??
    null
  );
}

/** A recorded folder, or null when bb left it empty or relative. */
function absoluteFolder(value: string | null | undefined): string | null {
  const folder = value?.trim() ?? "";
  return folder.startsWith("/") ? folder : null;
}

export function readTargetForRow(row: TimelineRowLike, context: ReadContext = {}): ReadTarget {
  if (row.kind !== "work") return { kind: "not-read" };
  if (row.workKind === "file-read") return fileReadTarget(row.path ?? null, row.status);
  if (row.workKind === "command") {
    if (row.approvalStatus === "denied" || row.approvalStatus === "waiting_for_approval") {
      return { kind: "error", message: "Это чтение не было разрешено, файл не открываю." };
    }
    const reads = commandReads(row);
    if (reads.length === 0) return { kind: "not-read" };
    if (reads.length > 1) {
      return {
        kind: "error",
        message: `Команда прочитала несколько файлов: ${reads.map((read) => read.path).join(", ")}.`,
      };
    }
    // A command's file is opened whatever its status: a failed pipeline
    // (`sed … | grep`) has still read it, and the user's refusal shows above.
    return commandReadTarget(row, reads[0]!.path, reads[0]!.command, context);
  }
  return { kind: "not-read" };
}

/** Target of a file tool read (bb's `file-read` row or `fileRead` item). */
export function fileReadTarget(
  filePath: string | null,
  status: string | undefined,
): ReadTarget {
  if (!filePath) {
    return { kind: "error", message: "bb не записал путь к этому файлу." };
  }
  return refusedRead(status) ?? literalReadPath(filePath);
}

/** A path the agent passed to a file tool verbatim; tools take absolute paths. */
function literalReadPath(value: string): ReadTarget {
  if (/^[A-Za-z]:[\\/]/.test(value)) return { kind: "path", path: value };
  if (value.startsWith("/")) {
    return { kind: "path", path: path.posix.normalize(value) };
  }
  return { kind: "error", message: `bb записал относительный путь «${value}».` };
}

function isInside(folder: string, parent: string): boolean {
  return folder === parent || folder.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
}

/**
 * Where the shell of an agent that records no folder (Claude Code) may have
 * been, most likely first. In the main thread Claude Code keeps the folder
 * of a command that succeeded while it stays inside the workspace, and
 * returns to the workspace otherwise; a subagent starts in the workspace
 * every time. The other folders the agent went to are fallbacks.
 */
function startFolders(
  rowId: string,
  context: ReadContext,
  workspace: string | null,
  home: string | null,
): string[] {
  const keepsFolder = !rowId.includes(":child:");
  let current = workspace;
  const visited: string[] = [];
  for (const row of context.earlierRows ?? []) {
    // A denied or still unapproved command never ran.
    if (row.workKind !== "command" || row.approvalStatus != null) continue;
    const after = folderAfter(row.command ?? "", home);
    if (after === null || after === "") continue;
    const base = absoluteFolder(row.cwd) ?? current;
    const folder = after.startsWith("/") ? after : base === null ? null : path.posix.resolve(base, after);
    if (folder === null) continue;
    visited.unshift(folder);
    if (keepsFolder && row.status === "completed") {
      current = workspace === null || isInside(folder, workspace) ? folder : workspace;
    }
  }
  return [...new Set([current, workspace, ...visited].filter((folder): folder is string => folder !== null))];
}

/**
 * A path a shell command read. ~ and $HOME use the host's known home, else
 * the home folder the command's folder sits in; a relative path is resolved
 * against the folder the command's own `cd` steps lead to, else the folder
 * bb recorded, else the folders the agent's shell may have been in.
 */
function commandReadTarget(
  row: TimelineRowLike,
  raw: string,
  intentCommand: string | null,
  context: ReadContext,
): ReadTarget {
  const cwd = absoluteFolder(row.cwd);
  const workspace = absoluteFolder(context.workspaceDir);
  const hostHome = context.hostHome ?? null;
  const value = raw.trim();
  if (/^(?:~|\/|[A-Za-z]:[\\/])/.test(value) || /[$`]/.test(value)) {
    return resolveReadPath(value, cwd ?? workspace, hostHome);
  }
  const home = hostHome ?? homeFromPath(cwd ?? workspace);
  const folder = folderForRead(intentCommand ?? row.command ?? "", value, home);
  if (folder === null) {
    return {
      kind: "error",
      message: `Путь «${value}» относительный, а команда перешла в папку, которую не определить (cd с переменной или cd -).`,
    };
  }
  if (folder.startsWith("/")) return { kind: "path", path: path.posix.resolve(folder, value) };
  if (cwd !== null) return { kind: "path", path: path.posix.resolve(cwd, folder, value) };
  const bases = startFolders(row.id, context, workspace, home);
  if (bases.length === 0) return resolveReadPath(value, null, hostHome);
  const candidates = [...new Set(bases.map((base) => path.posix.resolve(base, folder, value)))].slice(0, MAX_CANDIDATES);
  return candidates.length > 1
    ? { kind: "path", path: candidates[0]!, alternatives: candidates.slice(1), guessed: true }
    : { kind: "path", path: candidates[0]!, guessed: true };
}

/**
 * A path parsed out of a shell command, resolved against the command's
 * folder. ~ and $HOME use the host's known home, else the home folder the
 * command's folder sits in.
 */
export function resolveReadPath(
  raw: string,
  cwd: string | null,
  hostHome: string | null = null,
): ReadTarget {
  const value = raw.trim();
  const homePrefix = HOME_PREFIX.exec(value);
  if (homePrefix !== null) {
    const home = hostHome ?? homeFromPath(cwd);
    if (home === null) {
      return {
        kind: "error",
        message: `Путь «${value}» начинается с домашней папки, а её на машине треда определить не удалось.`,
      };
    }
    return { kind: "path", path: path.posix.join(home, value.slice(homePrefix[0].length)) };
  }
  if (value.startsWith("~")) {
    return {
      kind: "error",
      message: `Путь «${value}» ведёт в домашнюю папку другого пользователя, её не определить.`,
    };
  }
  if (/[$`]/.test(value)) {
    return {
      kind: "error",
      message: `Путь «${value}» зависит от переменной окружения, её значение неизвестно.`,
    };
  }
  if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith("/")) {
    return literalReadPath(value);
  }
  if (cwd !== null && cwd.startsWith("/")) {
    return { kind: "path", path: path.posix.resolve(cwd, value) };
  }
  return {
    kind: "error",
    message: `Путь «${value}» относительный, а папка, где выполнялась команда, неизвестна.`,
  };
}

const IMAGE_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  avif: "image/avif",
};
const DISPLAYABLE_IMAGE_MIME = new Set(Object.values(IMAGE_MIME_BY_EXTENSION));

export type FileView =
  | { kind: "image"; mimeType: string }
  | { kind: "text" }
  | { kind: "other"; mimeType: string | null };

export function fileViewFor(
  filePath: string,
  mimeType: string | undefined,
  contentEncoding: "base64" | "utf8",
): FileView {
  const extension = path.posix.extname(filePath).slice(1).toLowerCase();
  const imageMime = IMAGE_MIME_BY_EXTENSION[extension];
  if (imageMime !== undefined) return { kind: "image", mimeType: imageMime };
  if (mimeType !== undefined && DISPLAYABLE_IMAGE_MIME.has(mimeType)) {
    return { kind: "image", mimeType };
  }
  if (contentEncoding === "utf8") return { kind: "text" };
  return { kind: "other", mimeType: mimeType ?? null };
}

/** bb refused the file for its size; bb's own panel may still show it. */
export function isSizeLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /exceeds the \d+ MB limit/i.test(message);
}

/** bb could not find the file (as opposed to refusing or failing to read it). */
export function isMissingFileError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /ENOENT|path does not exist|no such file/i.test(message);
}

/** The guessed path is not the file: nothing there, a folder, or a file on the way. */
export function isNotThereError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return isMissingFileError(error) || /EISDIR|is a directory|ENOTDIR|not a directory/i.test(message);
}

/** A short, human message for a failed host file read (bb's own error texts). */
export function describeReadError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // File errors first: their messages quote the path, which may contain any word.
  const limit = /exceeds the (\d+) MB limit/i.exec(message);
  if (limit !== null) {
    return `Файл больше ${limit[1]} МБ — bb не отдаёт такие для просмотра.`;
  }
  if (isMissingFileError(error)) {
    return "Файла уже нет: его удалили или переместили.";
  }
  if (/is a directory|EISDIR/i.test(message)) return "Это папка, а не файл.";
  if (/EACCES|EPERM|permission denied/i.test(message)) {
    return "Нет прав на чтение этого файла.";
  }
  if (/^host not found/i.test(message)) {
    return "Машины, на которой работал тред, больше нет в bb.";
  }
  if (/\bhost\b.*\b(offline|suspended|not connected|disconnected|unreachable)\b/i.test(message)) {
    return "Машина, на которой работал агент, сейчас не в сети.";
  }
  return `Не удалось прочитать файл: ${message}`;
}
