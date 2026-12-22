import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchPdfBytes, looksLikePdf, MAX_PDF_BYTES, PdfOpenError } from "../lib/fetch-pdf";

const encoder = new TextEncoder();

function respond(body: string | Uint8Array, init: ResponseInit & { headers?: Record<string, string> } = {}) {
  const bytes = typeof body === "string" ? encoder.encode(body) : body;
  return vi.fn(async () => new Response(bytes as BodyInit, init));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("looksLikePdf", () => {
  it("finds the header at the start or after leading junk", () => {
    expect(looksLikePdf(encoder.encode("%PDF-1.7\n..."))).toBe(true);
    expect(looksLikePdf(encoder.encode(`${" ".repeat(500)}%PDF-1.4`))).toBe(true);
  });
  it("rejects HTML, empty bodies and late headers", () => {
    expect(looksLikePdf(encoder.encode("<!doctype html><title>Login</title>"))).toBe(false);
    expect(looksLikePdf(new Uint8Array())).toBe(false);
    expect(looksLikePdf(encoder.encode(`${" ".repeat(2000)}%PDF-1.4`))).toBe(false);
  });
});

describe("fetchPdfBytes", () => {
  it("returns the bytes and reports progress", async () => {
    const fetchMock = respond("%PDF-1.7 body", { headers: { "content-type": "application/octet-stream", "content-length": "13" } });
    vi.stubGlobal("fetch", fetchMock);
    const progress: Array<[number, number | null]> = [];
    const bytes = await fetchPdfBytes("/api/v1/x.pdf", new AbortController().signal, (l, t) => progress.push([l, t]));
    expect(new TextDecoder().decode(bytes)).toBe("%PDF-1.7 body");
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/x.pdf", expect.objectContaining({ credentials: "same-origin" }));
    expect(progress.at(-1)).toEqual([13, 13]);
  });

  it("fails with the status on an HTTP error", async () => {
    vi.stubGlobal("fetch", respond("nope", { status: 404 }));
    await expect(fetchPdfBytes("/x", new AbortController().signal)).rejects.toThrow(
      new PdfOpenError("сервер ответил 404"),
    );
  });

  it("refuses a body that is not a PDF", async () => {
    vi.stubGlobal("fetch", respond("<html>sign in</html>", { headers: { "content-type": "application/pdf" } }));
    await expect(fetchPdfBytes("/x", new AbortController().signal)).rejects.toThrow("файл не похож на PDF");
  });

  it("passes the abort signal to fetch", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const pending = fetchPdfBytes("/x", controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("size limits and buffering", () => {
  it("refuses a file whose Content-Length is over the limit without reading it", async () => {
    const big = String(MAX_PDF_BYTES + 1);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("%PDF-1.7", { headers: { "content-length": big } })));
    await expect(fetchPdfBytes("/x", new AbortController().signal)).rejects.toThrow(/слишком большой/u);
  });

  it("stops a stream without a length once it passes the limit", async () => {
    let pulls = 0;
    const chunk = new Uint8Array(64 * 1024 * 1024);
    chunk.set(new TextEncoder().encode("%PDF-1.7"));
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(chunk);
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
    await expect(fetchPdfBytes("/x", new AbortController().signal)).rejects.toThrow(/слишком большой/u);
    expect(pulls).toBeLessThanOrEqual(4);
  });

  it("reassembles a chunked body of unknown length exactly", async () => {
    const parts = ["%PDF-1.7\n", "x".repeat(5 * 1024 * 1024), "%%EOF"];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
        controller.close();
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
    const bytes = await fetchPdfBytes("/x", new AbortController().signal);
    expect(bytes.length).toBe(parts.join("").length);
    expect(new TextDecoder().decode(bytes.subarray(bytes.length - 5))).toBe("%%EOF");
  });
});
