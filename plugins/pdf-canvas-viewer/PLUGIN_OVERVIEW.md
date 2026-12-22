Open PDF files in bb's side panel on any device, including the Android app.

## What you get

- PDFs open in a panel tab with pages drawn on canvas by pdf.js, fit to the
  panel width, with a "page N of M" counter and a download button.
- Works where the browser has no built-in PDF viewer (Android WebView,
  Chrome on Android, headless Chromium), where bb's built-in PDF preview
  stays on "Rendering PDF…".
- Phone-friendly: only pages near the screen are drawn, the pixel ratio is
  capped at 2, and far pages are released.

## How it works

The plugin reads the file through bb's existing file routes, the same ones
the built-in preview uses. pdf.js and its worker ship inside the plugin
bundle, and pdf.js loads only when the first PDF opens. Decoders for scanned
pages (JPEG 2000, JBIG2, CCITT), CJK character maps and standard fonts are
served by the plugin's own server route; nothing is fetched from a CDN.

To use it instead of the built-in preview, disable `pdf-preview`, or pin
"PDF (canvas)" for `.pdf` under Settings → File openers.
