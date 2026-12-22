// bb-plugin-pdf-canvas-viewer — frontend entry.
//
// Opens .pdf files in the side panel with pdf.js drawing pages on <canvas>.
// bb's built-in "pdf-preview" puts the PDF into an <iframe> and relies on the
// browser's own PDF viewer, which Android WebView / Chrome on Android (and
// headless Chromium) do not have, so the tab hangs on "Rendering PDF…".
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { PdfCanvasViewer } from "./components/pdf-canvas-viewer";

export default definePluginApp((app) => {
  app.slots.fileOpener({
    id: "pdf",
    title: "PDF (canvas)",
    extensions: ["pdf"],
    component: PdfCanvasViewer,
  });
});
