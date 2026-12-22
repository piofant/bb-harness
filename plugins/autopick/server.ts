import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import { classify } from "./classifier";
import { rpcContract, type decideInput, type spawnInput } from "./contract";
import { bindToRequest, type PickLabel, type TurnRequest } from "./labels";
import {
  DEFAULT_POLICY,
  choose,
  avoidsCodex,
  explicitApplies,
  explicitTarget,
  heuristicAssessment,
  supportsThreadProvider,
  type Assessment,
  type Decision,
  type PolicySettings,
} from "./policy";

const RECENT_KEY = "recent";
const RECENT_MAX = 100;
const OUTPUT_TIMEOUT_MS = 2_000;
const LABELS_PER_THREAD = 300;
const PENDING_TTL_MS = 10 * 60_000;
const labelsKey = (threadId: string) => `labels:${threadId}`;

type DecideInput = z.infer<typeof decideInput>;

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    sonnetBelow: { type: "number", label: "Sonnet, если сложность ниже", default: DEFAULT_POLICY.sonnetBelow },
    textSonnetBelow: { type: "number", label: "Текст для людей: Sonnet, если сложность ниже", default: DEFAULT_POLICY.textSonnetBelow },
    codexBelow: { type: "number", label: "Новый тред про код: Codex, если сложность ниже", default: DEFAULT_POLICY.codexBelow },
    opusModel: { type: "string", label: "Модель Opus", default: DEFAULT_POLICY.opusModel },
    sonnetModel: { type: "string", label: "Модель Sonnet", default: DEFAULT_POLICY.sonnetModel },
    codexModel: { type: "string", label: "Модель Codex", default: DEFAULT_POLICY.codexModel },
    codexReasoning: { type: "string", label: "Рассуждения Codex", default: DEFAULT_POLICY.codexReasoning },
    codexLightModel: { type: "string", label: "Лёгкая модель Codex", default: DEFAULT_POLICY.codexLightModel },
    codexLightReasoning: { type: "string", label: "Рассуждения лёгкого Codex", default: DEFAULT_POLICY.codexLightReasoning },
    classifierModel: { type: "string", label: "Модель оценки сложности", default: "haiku" },
    claudePath: { type: "string", label: "Путь к claude", default: "claude" },
  });

  async function remember(entry: Record<string, unknown>) {
    const list = ((await bb.storage.kv.get(RECENT_KEY)) as Record<string, unknown>[] | undefined) ?? [];
    list.unshift(entry);
    await bb.storage.kv.set(RECENT_KEY, list.slice(0, RECENT_MAX));
  }

  // Picks waiting for their message to be sent; only sent picks label the timeline.
  const pending = new Map<string, Omit<PickLabel, "sentAt">>();

  async function readLabels(threadId: string): Promise<PickLabel[]> {
    return ((await bb.storage.kv.get(labelsKey(threadId))) as PickLabel[] | undefined) ?? [];
  }

  async function turnRequests(threadId: string): Promise<TurnRequest[]> {
    const res = (await bb.sdk.threads.events.list({
      threadId,
      types: ["client/turn/requested"],
      order: "desc",
      limit: 20,
      signal: AbortSignal.timeout(OUTPUT_TIMEOUT_MS),
    } as never)) as unknown as { seq: number; createdAt: number; data?: Record<string, unknown> }[];
    return (Array.isArray(res) ? res : []).map((e) => {
      const execution = (e.data?.execution ?? {}) as Record<string, unknown>;
      return {
        seq: e.seq,
        createdAt: e.createdAt,
        initiator: typeof e.data?.initiator === "string" ? e.data.initiator : null,
        model: typeof execution.model === "string" ? execution.model : null,
        reasoningLevel: typeof execution.reasoningLevel === "string" ? execution.reasoningLevel : null,
      };
    });
  }

  // One write at a time per thread, so two confirms do not overwrite each other's label.
  const locks = new Map<string, Promise<unknown>>();
  function serialized<T>(key: string, job: () => Promise<T>): Promise<T> {
    const run = (locks.get(key) ?? Promise.resolve()).then(job, job);
    locks.set(key, run.catch(() => undefined));
    void run.finally(() => {
      if (locks.get(key) === run) locks.delete(key);
    }).catch(() => undefined);
    return run;
  }

  async function confirm({ id, threadId }: { id: string; threadId: string }): Promise<{ ok: boolean }> {
    const pick = pending.get(id);
    if (!pick) return { ok: false };
    pending.delete(id);
    const sentAt = Date.now();
    return serialized(threadId, async () => {
      const list = await readLabels(threadId);
      const used = new Set(list.flatMap((l) => (l.seq === undefined ? [] : [l.seq])));
      let request: TurnRequest | null = null;
      for (let attempt = 0; attempt < 3 && !request; attempt++) {
        if (attempt > 0) await new Promise((r) => setTimeout(r, 700));
        request = bindToRequest(pick.decidedAt, await turnRequests(threadId).catch(() => []), used);
      }
      // Record what the message actually ran on: bb may have reconciled the model or reasoning.
      const label: PickLabel = request
        ? {
            ...pick,
            sentAt,
            seq: request.seq,
            ...(request.model ? { model: request.model } : {}),
            ...(request.reasoningLevel && pick.providerId === "codex" ? { reasoningLevel: request.reasoningLevel } : {}),
          }
        : { ...pick, sentAt };
      if (!request) bb.log.warn(`autopick: no user message found for pick in ${threadId}; labelling by time`);
      list.push(label);
      await bb.storage.kv.set(labelsKey(threadId), list.slice(-LABELS_PER_THREAD));
      bb.realtime.publish("labels-changed", { threadId });
      return { ok: true };
    });
  }

  async function previousAgentMessage(threadId: string | null): Promise<string | null> {
    if (!threadId) return null;
    try {
      const { output } = await bb.sdk.threads.output({ threadId, signal: AbortSignal.timeout(OUTPUT_TIMEOUT_MS) });
      return output ?? null;
    } catch {
      return null;
    }
  }

  async function decide(input: DecideInput): Promise<Decision & { id: string }> {
    const started = Date.now();
    const s = await settings.get();
    const policy: PolicySettings = {
      sonnetBelow: s.sonnetBelow,
      textSonnetBelow: s.textSonnetBelow,
      codexBelow: s.codexBelow,
      opusModel: s.opusModel,
      sonnetModel: s.sonnetModel,
      codexModel: s.codexModel,
      codexReasoning: s.codexReasoning,
      codexLightModel: s.codexLightModel,
      codexLightReasoning: s.codexLightReasoning,
    };
    let decision: Decision;
    let classifierLog: Record<string, unknown> | null = null;

    if (input.scope === "thread" && !supportsThreadProvider(input.currentProvider)) {
      decision = { choice: null, difficulty: null, kind: null, reason: "автовыбор работает в тредах Claude и Codex", source: "skipped" };
    } else {
      const explicit = explicitTarget(input.text);
      if (explicitApplies(input.scope, input.currentProvider, explicit)) {
        const choice = choose({ scope: input.scope, currentProvider: input.currentProvider, explicit, assessment: null, policy });
        decision = { choice, difficulty: null, kind: null, reason: "модель названа в сообщении", source: "explicit" };
      } else {
        const result = await classify({
          claudePath: s.claudePath,
          model: s.classifierModel,
          text: input.text,
          previousAgentMessage: input.scope === "thread" ? await previousAgentMessage(input.threadId) : null,
        });
        classifierLog = { backend: "claude-p", model: s.classifierModel, ms: result.ms, costUsd: result.costUsd, error: result.error };
        if (result.error) bb.log.warn(`autopick classifier failed (${result.ms} ms): ${result.error}`);
        const source = result.assessment ? "classifier" : "heuristic";
        const assessment: Assessment = result.assessment ?? heuristicAssessment(input.text);
        const choice = choose({ scope: input.scope, currentProvider: input.currentProvider, explicit: null, assessment, policy, noCodex: avoidsCodex(input.text) });
        decision = { choice, difficulty: assessment.difficulty, kind: assessment.kind, reason: assessment.reason, source };
      }
    }

    const entry = {
      at: new Date().toISOString(),
      scope: input.scope,
      threadId: input.threadId,
      currentProvider: input.currentProvider,
      chars: input.text.length,
      source: decision.source,
      difficulty: decision.difficulty,
      kind: decision.kind,
      target: decision.choice ? `${decision.choice.providerId}/${decision.choice.model}` : null,
      totalMs: Date.now() - started,
      classifier: classifierLog,
    };
    bb.log.info(`autopick ${JSON.stringify(entry)}`);
    await remember(entry).catch((error) => bb.log.warn(`autopick recent: ${error}`));
    const id = randomUUID();
    const now = Date.now();
    for (const [key, value] of pending) if (now - value.decidedAt > PENDING_TTL_MS) pending.delete(key);
    if (decision.choice) {
      pending.set(id, {
        decidedAt: started,
        providerId: decision.choice.providerId,
        model: decision.choice.model,
        ...(decision.choice.reasoningLevel ? { reasoningLevel: decision.choice.reasoningLevel } : {}),
        difficulty: decision.difficulty,
        reason: decision.reason,
        source: decision.source,
      });
    }
    return { ...decision, id };
  }

  // New threads are created here, not by the composer: a thread created from the app composer
  // makes its pickers the project's remembered defaults, so one auto pick would silently become
  // the model of every later new thread in that project.
  async function spawn({ decisionId, ...request }: z.infer<typeof spawnInput>): Promise<{ threadId: string }> {
    const explicit = "explicit" as const;
    const thread = await bb.sdk.threads.spawn({
      ...request,
      executionInputSources: {
        providerId: explicit,
        model: explicit,
        ...(request.reasoningLevel ? { reasoningLevel: explicit } : {}),
        ...(request.permissionMode ? { permissionMode: explicit } : {}),
        ...(request.serviceTier ? { serviceTier: explicit } : {}),
      },
    } as never);
    bb.log.info(`autopick spawned ${thread.id} on ${request.providerId}/${request.model}`);
    if (decisionId) await confirm({ id: decisionId, threadId: thread.id }).catch(() => undefined);
    return { threadId: thread.id };
  }

  bb.rpc.register(rpcContract, { decide, spawn, confirm, labels: ({ threadId }) => readLabels(threadId) });

  bb.cli.register({
    name: "autopick",
    summary: "Автовыбор модели для сообщения: Opus, Sonnet или Codex по сложности",
    commands: [
      { name: "decide", summary: "Показать выбор без отправки", usage: "bb autopick decide [--thread <provider>] <текст>" },
      { name: "recent", summary: "Последние решения", usage: "bb autopick recent [--json]" },
    ],
    async run(argv) {
      const args = [...argv];
      const json = args.includes("--json");
      const rest = args.filter((a) => a !== "--json");
      const command = rest.shift();
      try {
        if (command === "recent") {
          const list = ((await bb.storage.kv.get(RECENT_KEY)) as Record<string, unknown>[] | undefined) ?? [];
          if (json) return { exitCode: 0, stdout: `${JSON.stringify(list, null, 1)}\n` };
          const lines = list.slice(0, 30).map((e) => `${e.at} ${e.scope} ${e.source} d=${e.difficulty ?? "-"} → ${e.target ?? "без смены"} · ${e.chars} симв.`);
          return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
        }
        if (command === "decide") {
          let scope: "new-thread" | "thread" = "new-thread";
          let currentProvider: string | null = null;
          const t = rest.indexOf("--thread");
          if (t >= 0) {
            scope = "thread";
            currentProvider = rest[t + 1] ?? null;
            rest.splice(t, 2);
          }
          const text = rest.join(" ").trim();
          if (!text) return { exitCode: 1, stderr: "Нужен текст сообщения\n" };
          const d = await decide({ text, scope, currentProvider, threadId: null });
          pending.delete(d.id ?? "");
          if (json) return { exitCode: 0, stdout: `${JSON.stringify(d)}\n` };
          const target = d.choice ? `${d.choice.label} (${d.choice.providerId}/${d.choice.model}${d.choice.reasoningLevel ? `, ${d.choice.reasoningLevel}` : ""})` : "без смены модели";
          return { exitCode: 0, stdout: `${target} · сложность ${d.difficulty ?? "—"} · ${d.kind ?? "—"} · ${d.source}: ${d.reason}\n` };
        }
        return { exitCode: 1, stderr: "Команды: decide, recent\n" };
      } catch (error) {
        return { exitCode: 1, stderr: `${error instanceof Error ? error.message : String(error)}\n` };
      }
    },
  });

  bb.log.info("autopick loaded");
}
