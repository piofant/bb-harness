// Loaded lazily (see ./pdfjs.ts): esbuild inlines this module into app.js
// behind a lazy initializer, so pdf.js and the worker source are evaluated
// only when the first PDF opens, not at bb start-up.
//
// The legacy build carries polyfills; Android WebView versions vary, and the
// modern build targets only the newest engines.
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
// The worker ships inside the bundle as text and starts from a Blob URL:
// no CDN, no extra route, and the same origin as the page.
import workerSource from "pdfjs-dist/legacy/build/pdf.worker.min.mjs" with { type: "text" };

if (pdfjs.GlobalWorkerOptions.workerSrc === "") {
  const blob = new Blob([workerSource], { type: "text/javascript" });
  pdfjs.GlobalWorkerOptions.workerSrc = URL.createObjectURL(blob);
}

export { pdfjs };
