// Loads the files a spec references with Load(path) and Snippet(path), and
// the images Image(path) shows, so the model points at files instead of
// retyping them. Only the thread's own workspace, its thread storage and the
// host's /tmp (where agents and their tools write screenshots and reports)
// are readable, plus (fork addition) bb project folders and the folders set in
// BB_GENUI_READ_ROOTS / BB_GENUI_REPO_PARENTS, with secret-looking files
// closed: a spec is model output and must not reach arbitrary files on the
// host. Gallery specs (gallery/*.ui in this plugin) read from gallery/ only.
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { parseDataFile, type LoadedData } from "./core";
import { THREAD_STORAGE_PREFIX } from "./core/file-target";

export const MAX_DATA_BYTES = 2 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** One way to read a requested file: the root BB confines the read to, and the path in it. */
interface Attempt {
  root: Root;
  target: string;
}

/**
 * The host's /tmp, where agents and their tools write screenshots and
 * reports. BB refuses a root that is a symlink, and macOS's /tmp is one (to
 * /private/tmp), so a /tmp path is read through /private/tmp first and as
 * written second (Linux, where /private/tmp doesn't exist).
 */
function tempAttempts(target: string, hostId: string): Attempt[] {
  if (contains("/private/tmp", target)) return [{ root: { path: "/private/tmp", hostId }, target }];
  if (!contains("/tmp", target)) return [];
  return [
    { root: { path: "/private/tmp", hostId }, target: path.join("/private", target) },
    { root: { path: "/tmp", hostId }, target },
  ];
}

/** Image types Image(path) may show, by extension; the MIME type is ours, not the file's claim. */
const IMAGE_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
};

/** Audio types a Transcript may play, by extension; the MIME type is ours, not the file's claim. */
const AUDIO_TYPES: Readonly<Record<string, string>> = {
  wav: "audio/wav",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
  webm: "audio/webm",
  caf: "audio/x-caf",
};

/** A recording is bigger than a picture: about 13 minutes of 16 kHz mono WAV. */
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

/** Files a Scene loads (models, environments, textures), by extension; the MIME type is ours. */
const ASSET_TYPES: Readonly<Record<string, string>> = {
  glb: "model/gltf-binary",
  gltf: "model/gltf+json",
  hdr: "image/vnd.radiance",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

/** A model with its textures, or an HDR environment, is bigger than a picture. */
export const MAX_ASSET_BYTES = 10 * 1024 * 1024;

export type LoadedImage = { readonly ok: true; readonly dataUrl: string } | { readonly ok: false; readonly error: string };

interface Root {
  path: string;
  hostId: string;
}

type FileContent = { ok: true; content: string; encoding: "utf8" | "base64" } | { ok: false; error: string };

/** Reads one requested path within its allowed roots; failures are values, never throws. */
type FileReader = (requested: string, maxBytes: number) => Promise<FileContent>;

/**
 * Fork addition: places beyond the thread's own workspace that an absolute
 * path may read from. Agents often cite files of sibling repositories or of a
 * shared folder of notes, while a thread's workspace is another checkout;
 * those used to fail with "only files in this thread's workspace…".
 * Allowed: every local folder of a bb project, the folders listed in
 * BB_GENUI_READ_ROOTS, and any git repository directly under a folder listed
 * in BB_GENUI_REPO_PARENTS. Both lists are empty by default and use the
 * platform path delimiter (":" on Linux and macOS); a leading "~" means the
 * home folder. Files that look like secrets stay closed everywhere in them.
 */
export const READ_ROOTS_ENV = "BB_GENUI_READ_ROOTS";
export const REPO_PARENTS_ENV = "BB_GENUI_REPO_PARENTS";

/** Absolute folders from a path list in `env[name]`; relative entries are ignored. */
function pathList(env: NodeJS.ProcessEnv, name: string): string[] {
  const home = env.HOME ?? homedir();
  return (env[name] ?? "")
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => (entry === "~" ? home : entry.startsWith("~/") ? path.join(home, entry.slice(2)) : entry))
    .filter((entry) => path.isAbsolute(entry))
    .map((entry) => path.resolve(entry));
}

/** Extra folders an absolute path may read from (BB_GENUI_READ_ROOTS). */
export function extraReadRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  return pathList(env, READ_ROOTS_ENV);
}

/** Where repositories live: a git checkout directly under one of these is readable (BB_GENUI_REPO_PARENTS). */
export function repoParents(env: NodeJS.ProcessEnv = process.env): string[] {
  return pathList(env, REPO_PARENTS_ENV);
}

const SECRET_NAME =
  /^\.env(\..*)?$|\.(pem|key|p12|pfx|jks|kdbx|ppk)$|^id_(rsa|dsa|ecdsa|ed25519)|^\.(netrc|git-credentials|npmrc|pypirc|pgpass)$|(^|[._-])(api[._-]?keys?|keys?|secrets?|credentials?|tokens?|passwords?|passwd)([._-]|$)/i;
const SECRET_DIR = /(^|\/)(\.ssh|\.gnupg|\.aws|\.kube|\.docker|secrets?|\.secrets?)(\/|$)|\/\.bb\/(secrets|.*secret.*)(\/|$)|\/\.config\/(gcloud|gh|rclone)(\/|$)|\/\.claude\/\.credentials/i;

/** Whether a path names something that is likely a secret: .env files, keys and certificates, credentials, tokens, ssh or cloud config. */
export function isSecretPath(target: string): boolean {
  return SECRET_NAME.test(path.basename(target)) || SECRET_DIR.test(target);
}

const PROJECT_ROOTS_TTL_MS = 60_000;
const projectRoots = new WeakMap<BbPluginApi, { at: number; roots: Root[] }>();

/** The local folders of bb's projects, with the host each lives on; briefly cached; empty when the SDK can't list them. */
async function projectFolders(bb: BbPluginApi): Promise<Root[]> {
  const now = Date.now();
  const cached = projectRoots.get(bb);
  if (cached !== undefined && now - cached.at < PROJECT_ROOTS_TTL_MS) return cached.roots;
  const roots: Root[] = [];
  try {
    const projects = (await bb.sdk.projects?.list?.()) ?? [];
    for (const project of projects) {
      for (const source of project.sources ?? []) {
        if (source.type === "local_path" && path.isAbsolute(source.path)) roots.push({ path: source.path, hostId: source.hostId });
      }
    }
  } catch {
    // No project list: the configured roots and repository parents still apply.
  }
  projectRoots.set(bb, { at: now, roots });
  return roots;
}

/** The extra root `target` falls in, or null. Does not look at secrets. */
async function extraRoot(bb: BbPluginApi, target: string, hostId: string): Promise<Root | null> {
  const fixed = extraReadRoots().find((root) => contains(root, target));
  if (fixed !== undefined) return { path: fixed, hostId };
  for (const parent of repoParents()) {
    if (!contains(parent, target)) continue;
    const name = path.relative(parent, target).split(path.sep)[0];
    if (!name) continue;
    const repo = path.join(parent, name);
    const isRepo = await stat(path.join(repo, ".git")).then(() => true, () => false);
    if (isRepo) return { path: repo, hostId };
  }
  return (await projectFolders(bb)).find((root) => contains(root.path, target)) ?? null;
}

function contains(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function threadRoots(bb: BbPluginApi, threadId: string): Promise<{ workspace: Root | null; storage: Root | null }> {
  const [thread, storage] = await Promise.all([
    bb.sdk.threads.get({ threadId, include: "environment" }),
    bb.sdk.threads.storageLocation({ threadId }).catch(() => null),
  ]);
  const environment = "environment" in thread ? thread.environment : null;
  return {
    workspace:
      typeof environment?.path === "string" && typeof environment.hostId === "string"
        ? { path: environment.path, hostId: environment.hostId }
        : null,
    storage: storage === null ? null : { path: storage.storageRootPath, hostId: storage.hostId },
  };
}

/** Reads one file of the thread's workspace, thread storage or /tmp; failures are values, never throws. */
async function readThreadFile(bb: BbPluginApi, threadId: string, requested: string, maxBytes: number): Promise<FileContent> {
  let roots: { workspace: Root | null; storage: Root | null };
  try {
    roots = await threadRoots(bb, threadId);
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
  // "$BB_THREAD_STORAGE/…" is the thread storage the agent writes artifacts
  // to; other relative paths are workspace paths; absolute paths must sit
  // inside one of the two or in /tmp on the environment's host.
  const inside = (root: Root | null, target: string): Attempt[] =>
    root !== null && contains(root.path, target) ? [{ root, target }] : [];
  let attempts: Attempt[];
  if (requested.startsWith(THREAD_STORAGE_PREFIX)) {
    const root = roots.storage;
    attempts = root === null ? [] : inside(root, path.resolve(root.path, requested.slice(THREAD_STORAGE_PREFIX.length)));
  } else if (path.isAbsolute(requested)) {
    const target = path.resolve(requested);
    const hostId = roots.workspace?.hostId ?? roots.storage?.hostId;
    attempts = [...inside(roots.storage, target), ...inside(roots.workspace, target)].slice(0, 1);
    if (attempts.length === 0 && hostId !== undefined) {
      const extra = await extraRoot(bb, target, hostId);
      if (extra !== null) {
        if (isSecretPath(target)) {
          return { ok: false, error: `${path.basename(target)} looks like a secret (.env, keys, tokens, credentials), so it is not shown` };
        }
        attempts = [{ root: extra, target }];
      }
    }
    if (attempts.length === 0 && hostId !== undefined) attempts = tempAttempts(target, hostId);
  } else {
    const root = roots.workspace;
    attempts = root === null ? [] : inside(root, path.resolve(root.path, requested));
    if (root !== null && attempts.length > 0) {
      // A path written from the agent's shell cwd is not the workspace's: say where it was looked for.
      const result = await readInRoot(bb, attempts[0]!, maxBytes);
      if (!result.ok && result.error === "file not found") {
        // Agents write paths from their shell's cwd, often an artifact folder below the workspace: take the one file that ends with the path.
        const found = await findBelow(bb, root, requested);
        if (found.length === 1 && !isSecretPath(found[0]!)) return readInRoot(bb, { root, target: found[0]! }, maxBytes);
        const hint = found.length > 1 ? `; it matches ${found.slice(0, 3).join(", ")}${found.length > 3 ? " and more" : ""}` : "";
        return { ok: false, error: `file not found: ${attempts[0]!.target} (a relative path is read from the thread workspace ${root.path}; use the absolute path${hint})` };
      }
      return result;
    }
  }
  if (attempts.length === 0) {
    const extra = [...extraReadRoots(), ...repoParents().map((parent) => `git repositories under ${parent}`)];
    return {
      ok: false,
      error: `only files in this thread's workspace, its thread storage, /tmp${extra.length > 0 ? `, ${extra.join(", ")}` : ""} or the folders of bb projects can be loaded`,
    };
  }
  let first: FileContent | undefined;
  for (const attempt of attempts) {
    const file = await readInRoot(bb, attempt, maxBytes);
    if (file.ok) return file;
    first ??= file;
  }
  return first!;
}

/** Files below the workspace whose path ends with the requested relative path; empty when the listing fails. */
async function findBelow(bb: BbPluginApi, root: Root, requested: string): Promise<string[]> {
  const wanted = path.posix.normalize(requested.replace(/\\/g, "/")).replace(/^\.\//, "");
  if (wanted === "" || wanted.startsWith("../")) return [];
  try {
    const listing = await bb.sdk.files.list({ path: root.path, hostId: root.hostId, query: wanted, limit: 200 });
    const matches = listing.files
      .map((file) => path.resolve(root.path, file.path))
      .filter((file) => contains(root.path, file) && file.endsWith(`/${wanted}`));
    return [...new Set(matches)];
  } catch {
    return [];
  }
}

async function readInRoot(bb: BbPluginApi, { root, target }: Attempt, maxBytes: number): Promise<FileContent> {
  try {
    const result = await bb.sdk.files.read({ path: target, rootPath: root.path, hostId: root.hostId });
    if (!("content" in result)) return { ok: false, error: "the file could not be read" };
    if (result.sizeBytes > maxBytes) {
      return { ok: false, error: `${result.sizeBytes} bytes is over the ${maxBytes}-byte limit` };
    }
    return { ok: true, content: result.content, encoding: result.contentEncoding };
  } catch (cause) {
    const status = typeof cause === "object" && cause !== null && "status" in cause ? cause.status : null;
    return { ok: false, error: status === 404 ? "file not found" : cause instanceof Error ? cause.message : String(cause) };
  }
}

async function loadWith(read: FileReader, requested: string, raw: boolean): Promise<LoadedData> {
  const file = await read(requested, MAX_DATA_BYTES);
  if (!file.ok) return file;
  if (file.encoding !== "utf8") return { ok: false, error: "not a text file" };
  if (!raw) return parseDataFile(requested, file.content);
  return { ok: true, value: file.content.startsWith("\uFEFF") ? file.content.slice(1) : file.content };
}

/**
 * Reads an image or audio file as a data URL. Only `types` (by extension) are
 * read, typed by us rather than by the file's claim, up to `maxBytes`.
 */
async function loadMediaWith(
  read: FileReader,
  requested: string,
  types: Readonly<Record<string, string>>,
  maxBytes: number,
  noun: string,
): Promise<LoadedImage> {
  const extension = /\.([^./\\]+)$/.exec(requested)?.[1].toLowerCase();
  if (extension === undefined || !Object.hasOwn(types, extension)) {
    return { ok: false, error: `only ${Object.keys(types).join(", ")} ${noun} can be shown` };
  }
  const file = await read(requested, maxBytes);
  if (!file.ok) return file;
  // Binary files arrive base64-encoded; text formats such as SVG may arrive as UTF-8.
  const base64 = file.encoding === "base64" ? file.content : Buffer.from(file.content, "utf8").toString("base64");
  return { ok: true, dataUrl: `data:${types[extension]};base64,${base64}` };
}

/**
 * Reads one Load(path) target for a thread, parsed by extension, or with
 * `raw` (Snippet) as its text unparsed. Failures are values, never throws.
 */
export function loadThreadFile(
  bb: BbPluginApi,
  threadId: string,
  requested: string,
  { raw = false }: { raw?: boolean } = {},
): Promise<LoadedData> {
  return loadWith((target, maxBytes) => readThreadFile(bb, threadId, target, maxBytes), requested, raw);
}

/** Reads one Image(path) file for a thread as a data URL. Failures are values, never throws. */
export function loadThreadImage(bb: BbPluginApi, threadId: string, requested: string): Promise<LoadedImage> {
  const read: FileReader = (target, maxBytes) => readThreadFile(bb, threadId, target, maxBytes);
  return loadMediaWith(read, requested, IMAGE_TYPES, MAX_IMAGE_BYTES, "images");
}

/** Reads one audio file for a thread (a Transcript's recording) as a data URL. Failures are values. */
export function loadThreadAudio(bb: BbPluginApi, threadId: string, requested: string): Promise<LoadedImage> {
  const read: FileReader = (target, maxBytes) => readThreadFile(bb, threadId, target, maxBytes);
  return loadMediaWith(read, requested, AUDIO_TYPES, MAX_AUDIO_BYTES, "recordings");
}

/** Reads one file a Scene names (a model, environment or texture) for a thread as a data URL. Failures are values. */
export function loadThreadAsset(bb: BbPluginApi, threadId: string, requested: string): Promise<LoadedImage> {
  const read: FileReader = (target, maxBytes) => readThreadFile(bb, threadId, target, maxBytes);
  return loadMediaWith(read, requested, ASSET_TYPES, MAX_ASSET_BYTES, "files");
}

/** A path in this plugin's package: the bundle runs from dist/, tests from the root. */
export function packagePath(...parts: string[]): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(path.basename(here) === "dist" ? path.dirname(here) : here, ...parts);
}

function galleryDir(): string {
  return packagePath("gallery");
}

let sketchFont: Promise<string> | null = null;

/** Excalifont (Latin) as a data URL, for Excalidraw-style diagrams; read once. */
export function sketchFontDataUrl(): Promise<string> {
  sketchFont ??= readFile(packagePath("assets", "fonts", "Excalifont-Regular-latin.woff2")).then(
    (bytes) => `data:font/woff2;base64,${bytes.toString("base64")}`,
  );
  return sketchFont;
}

const GALLERY_SPEC = /^[A-Za-z0-9][A-Za-z0-9._-]*\.ui$/;

/** The gallery's example specs, by file name. */
export async function listGallery(): Promise<string[]> {
  const entries = await readdir(galleryDir(), { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile() && GALLERY_SPEC.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

export async function readGallerySpec(name: string): Promise<string> {
  if (!GALLERY_SPEC.test(name)) throw new Error(`not a gallery spec: ${name}`);
  return readFile(path.join(galleryDir(), name), "utf8");
}

/** Gallery specs Load and show files relative to gallery/, and nothing outside it. */
async function readGalleryFile(requested: string, maxBytes: number): Promise<FileContent> {
  const root = galleryDir();
  const target = path.resolve(root, requested);
  if (path.isAbsolute(requested) || !contains(root, target)) {
    return { ok: false, error: "gallery specs can only load files in gallery/" };
  }
  try {
    const { size } = await stat(target);
    if (size > maxBytes) return { ok: false, error: `${size} bytes is over the ${maxBytes}-byte limit` };
    const extension = /\.([^./\\]+)$/.exec(requested)?.[1].toLowerCase() ?? "";
    // Text formats (svg, an embedded .gltf) stay UTF-8; everything else is bytes, which UTF-8 would mangle.
    const binary =
      (Object.hasOwn(IMAGE_TYPES, extension) && extension !== "svg") ||
      Object.hasOwn(AUDIO_TYPES, extension) ||
      (Object.hasOwn(ASSET_TYPES, extension) && extension !== "gltf");
    const content = await readFile(target);
    return binary
      ? { ok: true, content: content.toString("base64"), encoding: "base64" }
      : { ok: true, content: content.toString("utf8"), encoding: "utf8" };
  } catch (cause) {
    const code = typeof cause === "object" && cause !== null && "code" in cause ? cause.code : null;
    return { ok: false, error: code === "ENOENT" ? "file not found" : cause instanceof Error ? cause.message : String(cause) };
  }
}

export function loadGalleryFile(requested: string, { raw = false }: { raw?: boolean } = {}): Promise<LoadedData> {
  return loadWith(readGalleryFile, requested, raw);
}

export function loadGalleryImage(requested: string): Promise<LoadedImage> {
  return loadMediaWith(readGalleryFile, requested, IMAGE_TYPES, MAX_IMAGE_BYTES, "images");
}

export function loadGalleryAudio(requested: string): Promise<LoadedImage> {
  return loadMediaWith(readGalleryFile, requested, AUDIO_TYPES, MAX_AUDIO_BYTES, "recordings");
}

export function loadGalleryAsset(requested: string): Promise<LoadedImage> {
  return loadMediaWith(readGalleryFile, requested, ASSET_TYPES, MAX_ASSET_BYTES, "files");
}
