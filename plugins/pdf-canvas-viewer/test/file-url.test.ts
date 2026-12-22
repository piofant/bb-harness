import { describe, expect, it } from "vitest";
import { fileName, fileUrl } from "../lib/file-url";

const base = { threadId: null, environmentId: null, projectId: null } as const;

describe("fileUrl", () => {
  it("uses the environment route for workspace files", () => {
    expect(fileUrl("docs/a b.pdf", { ...base, kind: "workspace", environmentId: "env_1" })).toBe(
      "/api/v1/environments/env_1/files/docs/a%20b.pdf",
    );
  });

  it("falls back to the project route, with or without a host", () => {
    expect(fileUrl("/x.pdf", { ...base, kind: "workspace", projectId: "proj_1" })).toBe(
      "/api/v1/projects/proj_1/files/x.pdf",
    );
    expect(
      fileUrl("x.pdf", { ...base, kind: "workspace", projectId: "proj_1", experimental_hostId: "host_9" }),
    ).toBe("/api/v1/projects/proj_1/hosts/host_9/files/x.pdf");
  });

  it("serves host files by absolute path through the thread", () => {
    expect(
      fileUrl("/home/user/docs/отчёт #1.pdf", { ...base, kind: "host", threadId: "thr_1" }),
    ).toBe(
      "/api/v1/threads/thr_1/host-files/home/user/docs/%D0%BE%D1%82%D1%87%D1%91%D1%82%20%231.pdf",
    );
  });

  it("serves thread-storage files", () => {
    expect(fileUrl("out/r.pdf", { ...base, kind: "thread-storage", threadId: "thr_2" })).toBe(
      "/api/v1/threads/thr_2/thread-storage/files/out/r.pdf",
    );
  });

  it("returns null when the source lacks context", () => {
    expect(fileUrl("a.pdf", { ...base, kind: "workspace" })).toBeNull();
    expect(fileUrl("a.pdf", { ...base, kind: "host" })).toBeNull();
    expect(fileUrl("a.pdf", { ...base, kind: "thread-storage" })).toBeNull();
  });

  it("encodes ids", () => {
    expect(fileUrl("a.pdf", { ...base, kind: "host", threadId: "t/../x" })).toBe(
      "/api/v1/threads/t%2F..%2Fx/host-files/a.pdf",
    );
  });
});

describe("fileUrl dot segments", () => {
  it("refuses paths that would climb to another API route", () => {
    expect(fileUrl("../../plugins/x/http/y", { ...base, kind: "thread-storage", threadId: "thr_2" })).toBeNull();
    expect(fileUrl("/home/user/./a.pdf", { ...base, kind: "host", threadId: "thr_1" })).toBeNull();
    expect(fileUrl("/home/user/a..b.pdf", { ...base, kind: "host", threadId: "thr_1" })).toBe(
      "/api/v1/threads/thr_1/host-files/home/user/a..b.pdf",
    );
  });
});

describe("fileName", () => {
  it("takes the last segment", () => {
    expect(fileName("/home/user/a/deck.pdf")).toBe("deck.pdf");
    expect(fileName("deck.pdf")).toBe("deck.pdf");
    expect(fileName("")).toBe("document.pdf");
  });
});
