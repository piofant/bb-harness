/**
 * Absolute URL prefix for one pdfjs-dist data folder served by this plugin's
 * `GET /asset` route (see server.ts). pdf.js appends the file name, which
 * lands in the `f` query parameter. Absolute, because the worker resolves
 * relative URLs against its blob: URL, which has no path to resolve against.
 */
export function assetPrefix(
  pluginId: string,
  directory: "wasm" | "cmaps" | "standard_fonts" | "iccs",
  version: string,
  base: string,
): string {
  const query = `v=${encodeURIComponent(version)}&f=${directory}/`;
  return new URL(`/api/v1/plugins/${encodeURIComponent(pluginId)}/http/asset?${query}`, base).href;
}
