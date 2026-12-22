import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin, { ASSET_ROUTE, pdfjsDistRoot, resolveAsset } from "../server";

let host: ReturnType<typeof createFakePluginHost>;

beforeAll(async () => {
  host = createFakePluginHost({ pluginId: "pdf-canvas-viewer" });
  await plugin(host.bb);
});

afterAll(async () => {
  await host.harness.lifecycle.dispose();
});

async function get(query: string) {
  return host.harness.behavior.fetchHttp("GET", `${ASSET_ROUTE}?${query}`);
}

describe("GET /asset", () => {
  it("serves pdf.js wasm decoders with the wasm content type", async () => {
    const response = await get("v=6.5.438&f=wasm/openjpeg.wasm");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/wasm");
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(Array.from(bytes.subarray(0, 4))).toEqual([0x00, 0x61, 0x73, 0x6d]); // "\0asm"
  });

  it("serves CMaps, standard fonts and the ICC profile", async () => {
    for (const f of ["cmaps/UniJIS-UCS2-H.bcmap", "standard_fonts/LiberationSans-Regular.ttf", "iccs/CGATS001Compat-v2-micro.icc"]) {
      expect((await get(`f=${f}`)).status, f).toBe(200);
    }
  });

  it("refuses anything outside the allowed folders", async () => {
    for (const f of ["", "package.json", "build/pdf.mjs", "wasm/../package.json", "wasm/..", "wasm/.hidden", "wasm/nope.wasm", "wasm%2F..%2Fpackage.json"]) {
      expect((await get(`f=${f}`)).status, f).toBe(404);
    }
    expect((await get("x=1")).status).toBe(404);
  });
});

describe("resolveAsset", () => {
  it("returns null for traversal attempts", async () => {
    const root = pdfjsDistRoot();
    expect(await resolveAsset(root, "wasm/../../etc/passwd")).toBeNull();
    expect(await resolveAsset(root, undefined)).toBeNull();
    expect(await resolveAsset(root, "wasm/openjpeg.wasm")).toMatch(/pdfjs-dist\/wasm\/openjpeg\.wasm$/u);
  });
});
