/** A PDF may carry up to 1024 bytes of junk before its `%PDF-` header. */
const HEADER_WINDOW = 1024;
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"
/** Above this the panel offers the download instead: a phone tab would not survive it. */
export const MAX_PDF_BYTES = 150 * 1024 * 1024;
const INITIAL_CAPACITY = 4 * 1024 * 1024;

/** An error whose message is already worded for the user (Russian, lower case). */
export class PdfOpenError extends Error {
  override name = "PdfOpenError";
}

export function tooLargeError(bytes: number): PdfOpenError {
  const megabytes = Math.round(bytes / (1024 * 1024));
  return new PdfOpenError(`файл слишком большой для просмотра (${megabytes} МБ) — скачайте его`);
}

/** True when `%PDF-` appears in the first kilobyte. */
export function looksLikePdf(bytes: Uint8Array): boolean {
  const end = Math.min(bytes.length, HEADER_WINDOW) - PDF_MAGIC.length;
  outer: for (let start = 0; start <= end; start += 1) {
    for (let offset = 0; offset < PDF_MAGIC.length; offset += 1) {
      if (bytes[start + offset] !== PDF_MAGIC[offset]) continue outer;
    }
    return true;
  }
  return false;
}

export type FetchProgress = (loaded: number, total: number | null) => void;

async function readBody(response: Response, onProgress?: FetchProgress): Promise<Uint8Array> {
  const lengthHeader = Number(response.headers.get("content-length"));
  // Compressed responses report the encoded length; progress then only clamps.
  const total = Number.isFinite(lengthHeader) && lengthHeader > 0 ? lengthHeader : null;
  if (total !== null && total > MAX_PDF_BYTES) {
    void response.body?.cancel();
    throw tooLargeError(total);
  }
  const reader = response.body?.getReader();
  if (reader === undefined) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > MAX_PDF_BYTES) throw tooLargeError(bytes.length);
    onProgress?.(bytes.length, total);
    return bytes;
  }
  // One buffer sized from Content-Length, grown only when the length is
  // unknown or encoded — not a list of chunks plus a joined copy.
  let buffer = new Uint8Array(total ?? INITIAL_CAPACITY);
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (loaded + value.length > MAX_PDF_BYTES) {
      void reader.cancel();
      throw tooLargeError(loaded + value.length);
    }
    if (loaded + value.length > buffer.length) {
      const grown = new Uint8Array(Math.min(MAX_PDF_BYTES, Math.max(buffer.length * 2, loaded + value.length)));
      grown.set(buffer.subarray(0, loaded));
      buffer = grown;
    }
    buffer.set(value, loaded);
    loaded += value.length;
    onProgress?.(loaded, total);
  }
  return loaded === buffer.length ? buffer : buffer.slice(0, loaded);
}

/**
 * Downloads the file the same way bb's built-in PDF preview does (same-origin
 * fetch with the session's credentials) and checks that it really is a PDF.
 * The content type is not trusted on its own: some routes answer
 * `application/octet-stream`, and an HTML error page must not reach pdf.js.
 */
export async function fetchPdfBytes(
  url: string,
  signal: AbortSignal,
  onProgress?: FetchProgress,
): Promise<Uint8Array> {
  const response = await fetch(url, { credentials: "same-origin", signal });
  if (!response.ok) {
    throw new PdfOpenError(`сервер ответил ${response.status}`);
  }
  const bytes = await readBody(response, onProgress);
  if (!looksLikePdf(bytes)) {
    throw new PdfOpenError("файл не похож на PDF");
  }
  return bytes;
}
