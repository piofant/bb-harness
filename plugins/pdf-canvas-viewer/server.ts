// bb-plugin-pdf-canvas-viewer — backend entry.
//
// Serves pdf.js's data files (wasm decoders, CMaps, standard fonts, the CMYK
// ICC profile) from the installed `pdfjs-dist`, so scanned PDFs (JPEG 2000,
// JBIG2, CCITT images), CJK text and CMYK colours render without a CDN.
// One exact-match route, `GET /asset?f=<dir>/<file>` — pdf.js appends the
// file name to the URL prefix it is given, which lands in the query string.
import { readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export const ASSET_ROUTE = "/asset";
export const ASSET_DIRS = ["wasm", "cmaps", "standard_fonts", "iccs"] as const;
const ASSET_PATTERN = /^(wasm|cmaps|standard_fonts|iccs)\/([A-Za-z0-9][A-Za-z0-9._-]*)$/u;

const CONTENT_TYPES: Record<string, string> = {
  ".wasm": "application/wasm",
  ".js": "text/javascript; charset=utf-8",
  ".icc": "application/vnd.iccprofile",
};

/** Directory of the `pdfjs-dist` package this plugin bundles. */
export function pdfjsDistRoot(): string {
  const require = createRequire(import.meta.url);
  return path.dirname(require.resolve("pdfjs-dist/package.json"));
}

/** Resolves `f` to a file inside one of the allowed pdfjs-dist folders, or null. */
export async function resolveAsset(root: string, requested: string | undefined): Promise<string | null> {
  if (requested === undefined) return null;
  const match = ASSET_PATTERN.exec(requested);
  if (match === null) return null;
  const directory = path.join(root, match[1]!);
  try {
    const file = await realpath(path.join(directory, match[2]!));
    const base = await realpath(directory);
    return file.startsWith(base + path.sep) ? file : null;
  } catch {
    return null;
  }
}

export default function plugin(bb: BbPluginApi): void {
  let root: string | null = null;
  try {
    root = pdfjsDistRoot();
  } catch (error) {
    // The viewer still opens ordinary PDFs; only scans and CJK text degrade.
    bb.log.warn(`pdfjs-dist not found; /asset will answer 404: ${String(error)}`);
  }
  bb.http.route("GET", ASSET_ROUTE, async (context) => {
    const file = root === null ? null : await resolveAsset(root, context.req.query("f"));
    if (file === null) return new Response("Not found", { status: 404 });
    let body: Buffer;
    try {
      body = await readFile(file);
    } catch {
      return new Response("Not found", { status: 404 });
    }
    return new Response(body as unknown as BodyInit, {
      headers: {
        "content-type": CONTENT_TYPES[path.extname(file)] ?? "application/octet-stream",
        // The URL carries the pdfjs-dist version, so a new version is a new URL.
        "cache-control": "private, max-age=604800",
        "x-content-type-options": "nosniff",
      },
    });
  });
}
