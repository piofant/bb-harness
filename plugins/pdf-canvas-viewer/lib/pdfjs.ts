import type * as Pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";

export type PdfjsModule = typeof Pdfjs;

let loading: Promise<PdfjsModule> | null = null;

/**
 * pdf.js with its worker configured; evaluated on first use only. The module
 * is inlined into app.js, so loading cannot fail on the network; an
 * evaluation error is cached by the bundler and needs a page reload.
 */
export function loadPdfjs(): Promise<PdfjsModule> {
  loading ??= import("./pdfjs-runtime").then((module) => module.pdfjs);
  return loading;
}
