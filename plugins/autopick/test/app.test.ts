import { beforeEach, describe, expect, it, vi } from "vitest";

const toasts: string[] = [];
vi.mock("sonner", () => {
  const record = (kind: string) => (msg: string) => {
    toasts.push(`${kind}:${msg}`);
    return kind;
  };
  return {
    toast: Object.assign(record("plain"), {
      loading: record("loading"),
      success: record("success"),
      warning: record("warning"),
      error: record("error"),
      message: record("message"),
      dismiss: () => undefined,
    }),
  };
});
vi.mock("@get-bb/plugin-sdk/app", () => ({
  definePluginApp: (setup: unknown) => ({ __bbPluginApp: true, setup }),
  useComposer: () => null,
  useRpc: () => null,
}));

const { autoSend, canAutoSend, draftToInput } = await import("../app");

type Sel = { providerId?: string; model?: string; reasoningLevel?: string; permissionMode?: string };

function fakeComposer(over: Partial<Record<string, unknown>> = {}) {
  const calls: string[] = [];
  let selection: Sel = { providerId: "claude-code", model: "claude-opus-5-5", permissionMode: "full" };
  const composer = {
    scope: { kind: "thread", threadId: "thr_1", projectId: "p", environmentId: null },
    isEmpty: false,
    isSubmittingBlocked: false,
    submittingBlockedReason: null,
    isRunning: false,
    text: "подними таймаут",
    get selection() {
      return selection;
    },
    setInputLock: (v: boolean) => calls.push(`lock:${v}`),
    setSelection: async (s: Sel) => {
      calls.push(`select:${s.model}`);
      selection = { ...selection, ...s };
      return selection;
    },
    submit: async () => {
      calls.push(`submit:${selection.model}`);
    },
    ...over,
  };
  return { composer: composer as never, calls };
}

const rpcReturning = (choice: Record<string, unknown> | null, source = "classifier") => ({
  call: vi.fn(async (method: string, _input?: unknown) =>
    method === "spawn"
      ? { threadId: "thr_new" }
      : method === "confirm"
        ? { ok: true }
        : { id: "dec_1", choice, difficulty: 10, kind: "code", reason: "r", source },
  ),
});

beforeEach(() => {
  toasts.length = 0;
});

describe("autoSend", () => {
  it("switches, submits on the chosen model, then restores the manual pick (review M2)", async () => {
    const { composer, calls } = fakeComposer();
    const rpc = rpcReturning({ providerId: "claude-code", model: "claude-sonnet-5-5", label: "Sonnet" });
    await autoSend(composer, rpc as never, null);
    expect(calls).toEqual(["lock:true", "select:claude-sonnet-5-5", "lock:false", "submit:claude-sonnet-5-5", "lock:false", "select:claude-opus-5-5"]);
    expect(toasts.some((t) => t.startsWith("success:Выбрана Sonnet 5.5"))).toBe(true);
    // the sent message gets its timeline chip
    expect(rpc.call).toHaveBeenCalledWith("confirm", { id: "dec_1", threadId: "thr_1" });
  });

  it("agent mid-turn: plain submit, no classification (review L1)", async () => {
    const { composer, calls } = fakeComposer({ isRunning: true });
    const rpc = rpcReturning(null);
    await autoSend(composer, rpc as never, null);
    expect(rpc.call).not.toHaveBeenCalled();
    expect(calls).toEqual(["submit:claude-opus-5-5"]);
  });

  it("attachments only: plain submit (review M3)", async () => {
    const { composer, calls } = fakeComposer({ text: "  " });
    const rpc = rpcReturning(null);
    await autoSend(composer, rpc as never, null);
    expect(rpc.call).not.toHaveBeenCalled();
    expect(calls).toEqual(["submit:claude-opus-5-5"]);
  });

  it("submit failure: no chip is confirmed", async () => {
    const { composer } = fakeComposer({ submit: async () => Promise.reject(new Error("bb said no")) });
    const rpc = rpcReturning({ providerId: "claude-code", model: "claude-sonnet-5-5", label: "Sonnet" });
    await autoSend(composer, rpc as never, null);
    expect(rpc.call.mock.calls.some((c) => c[0] === "confirm")).toBe(false);
  });

  it("classifier error: nothing is sent, input unlocked", async () => {
    const { composer, calls } = fakeComposer();
    await autoSend(composer, { call: vi.fn(async () => Promise.reject(new Error("boom"))) } as never, null);
    expect(calls).toEqual(["lock:true", "lock:false"]);
    expect(toasts).toContain("error:boom");
  });

  it("heuristic decision shows a warning, not a success", async () => {
    const { composer } = fakeComposer();
    await autoSend(composer, rpcReturning({ providerId: "claude-code", model: "claude-opus-5-5", label: "Opus" }, "heuristic") as never, null);
    expect(toasts.some((t) => t.startsWith("warning:Выбрана Opus 5.5"))).toBe(true);
  });

  it("no RPC yet: tells the user and sends nothing", async () => {
    const { composer, calls } = fakeComposer();
    await autoSend(composer, null, null);
    expect(calls).toEqual([]);
  });
});

describe("canAutoSend (review M1)", () => {
  it("false in the sent-message editor (no pickers)", () => {
    const { composer } = fakeComposer();
    Object.defineProperty(composer, "selection", { get: () => null });
    expect(canAutoSend(composer)).toBe(false);
  });
  it("false for queued-message scope and empty drafts", () => {
    expect(canAutoSend(fakeComposer({ scope: { kind: "queued-message" } }).composer)).toBe(false);
    expect(canAutoSend(fakeComposer({ isEmpty: true }).composer)).toBe(false);
  });
  it("true for a normal thread composer", () => expect(canAutoSend(fakeComposer().composer)).toBe(true));
});

describe("new thread (does not touch remembered defaults)", () => {
  it("spawns with the picked model and the user's project, environment and permission; clears the draft; opens the thread", async () => {
    const replaced: unknown[] = [];
    const opened: string[] = [];
    const { composer, calls } = fakeComposer({
      scope: { kind: "new-thread", projectId: "proj_x" },
      draft: { text: "привет @x", mentions: [{ from: 7, to: 9, label: "x", kind: "thread", threadId: "thr_x" }], attachments: [] },
      replace: (v: unknown) => replaced.push(v),
    });
    Object.defineProperty(composer, "selection", {
      get: () => ({ projectId: "proj_x", environment: { type: "project-default" }, providerId: "acp-claude-alt", model: "default", reasoningLevel: "medium", permissionMode: "full" }),
    });
    const rpc = rpcReturning({ providerId: "codex", model: "gpt-6.1-sol", reasoningLevel: "high", label: "Codex" });
    await autoSend(composer, rpc as never, { toThread: (id: string) => opened.push(id) } as never);
    const spawnCall = rpc.call.mock.calls.find((c) => c[0] === "spawn");
    expect(spawnCall?.[1]).toEqual({
      projectId: "proj_x",
      environment: { type: "project-default" },
      providerId: "codex",
      model: "gpt-6.1-sol",
      reasoningLevel: "high",
      permissionMode: "full",
      input: [{ type: "text", text: "привет @x", mentions: [{ start: 7, end: 9, resource: { label: "x", kind: "thread", threadId: "thr_x" } }] }],
      decisionId: "dec_1",
    });
    expect(calls.filter((c) => c.startsWith("select") || c.startsWith("submit"))).toEqual([]);
    expect(replaced).toEqual([{ text: "", mentions: [], attachments: [] }]);
    expect(opened).toEqual(["thr_new"]);
  });
  it("spawn failure keeps the draft and shows the error", async () => {
    const replaced: unknown[] = [];
    const { composer } = fakeComposer({ scope: { kind: "new-thread", projectId: "p" }, draft: { text: "t", mentions: [], attachments: [] }, replace: (v: unknown) => replaced.push(v) });
    Object.defineProperty(composer, "selection", { get: () => ({ projectId: "p", environment: { type: "project-default" }, providerId: "claude-code", model: "m" }) });
    const rpc = { call: vi.fn(async (method: string) => (method === "spawn" ? Promise.reject(new Error("spawn failed")) : { id: "d", choice: { providerId: "claude-code", model: "claude-sonnet-5-5", label: "Sonnet" }, difficulty: 5, kind: "other", reason: "", source: "classifier" })) };
    await autoSend(composer, rpc as never, null);
    expect(replaced).toEqual([]);
    expect(toasts).toContain("error:spawn failed");
  });
});

describe("draftToInput", () => {
  it("maps attachments after the text part", () => {
    const input = draftToInput({ text: "см.", mentions: [], attachments: [{ type: "localImage", path: "/a.png", name: "a.png", sourceProjectId: "p" }] } as never);
    expect(input).toEqual([
      { type: "text", text: "см.", mentions: [] },
      { type: "localImage", path: "/a.png", name: "a.png", sourceProjectId: "p" },
    ]);
  });
});
