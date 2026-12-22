import { describe, expect, it } from "vitest";
import { assetPrefix } from "../lib/asset-url";

describe("assetPrefix", () => {
  it("builds an absolute prefix that pdf.js can append a file name to", () => {
    const prefix = assetPrefix("pdf-canvas-viewer", "wasm", "6.5.438", "https://bb.example/projects/p/threads/t");
    expect(prefix).toBe("https://bb.example/api/v1/plugins/pdf-canvas-viewer/http/asset?v=6.5.438&f=wasm/");
    const url = new URL(`${prefix}openjpeg.wasm`);
    expect(url.pathname).toBe("/api/v1/plugins/pdf-canvas-viewer/http/asset");
    expect(url.searchParams.get("f")).toBe("wasm/openjpeg.wasm");
  });
});
