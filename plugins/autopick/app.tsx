import { useEffect, useState } from "react";
import {
  definePluginApp,
  useBbNavigate,
  useComposer,
  useRealtime,
  useRpc,
  type ExperimentalMessageMetadataProps,
  type BbNavigate,
  type ComposerDraftSnapshot,
  type PluginComposerApi,
  type PluginRpcClient,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "./contract";
import { chipText, labelForMessage, prettyModel, type PickLabel } from "./labels";

type Rpc = PluginRpcClient<typeof rpcContract>;

// Menu rows and keyboard commands get no hooks, so the first mounted component
// shares its RPC client with them.
let sharedRpc: Rpc | null = null;
let busy = false;

function RpcBridge() {
  const rpc = useRpc<typeof rpcContract>();
  // Always mounted with the composer: drop a thread's cached labels even when its chips are off screen.
  useRealtime("labels-changed", (payload) => {
    const threadId = (payload as { threadId?: string } | null)?.threadId;
    if (threadId) labelCache.delete(threadId);
  });
  useEffect(() => {
    sharedRpc = rpc;
  }, [rpc]);
  return null;
}

const MAX_TEXT = 8_000;

/** Head and tail of a long draft: the classifier reads ~6k characters anyway. */
function clipText(text: string): string {
  const t = text.trim();
  if (t.length <= MAX_TEXT) return t;
  const half = MAX_TEXT / 2;
  return `${t.slice(0, half)}\n…\n${t.slice(-half)}`;
}

/** The composer draft as `threads.spawn` input: one text part with its mentions, then attachments. */
export function draftToInput(draft: ComposerDraftSnapshot): Record<string, unknown>[] {
  const mentions = draft.mentions.map((m) => {
    const { from, to, ...resource } = m as typeof m & Record<string, unknown>;
    return { start: from, end: to, resource };
  });
  const parts: Record<string, unknown>[] = [{ type: "text", text: draft.text, mentions }];
  for (const file of draft.attachments) parts.push({ ...file });
  return parts;
}

/** The composers where auto-send can change the pickers and submit. */
export function canAutoSend(composer: PluginComposerApi): boolean {
  const kind = composer.scope.kind;
  return (kind === "new-thread" || kind === "thread") && composer.selection !== null && !composer.isEmpty && !composer.isSubmittingBlocked;
}

export async function autoSend(composer: PluginComposerApi, rpc: Rpc | null, navigate: BbNavigate | null): Promise<void> {
  if (!rpc) {
    toast.error("Автовыбор ещё загружается, попробуй через секунду");
    return;
  }
  if (busy) {
    toast.message("Автовыбор уже подбирает модель для другого сообщения");
    return;
  }
  if (composer.isEmpty) {
    toast.error("Пустое сообщение");
    return;
  }
  if (composer.isSubmittingBlocked) {
    toast.error(composer.submittingBlockedReason ?? "Сейчас отправить нельзя");
    return;
  }
  const scope = composer.scope;
  const before = composer.selection;
  // Nothing to classify (only attachments), no pickers, or the agent is mid-turn
  // (Enter would steer the running turn on its current model): send as usual.
  if (scope.kind !== "new-thread" && scope.kind !== "thread") return;
  if (!composer.text.trim() || before === null || composer.isRunning) {
    if (composer.isRunning) toast.message("Агент сейчас работает — отправляю без смены модели");
    await composer.submit();
    return;
  }

  busy = true;
  composer.setInputLock(true);
  const pending = toast.loading("Подбираю модель…");
  let switched = false;
  try {
    const decision = await rpc.call("decide", {
      text: clipText(composer.text),
      scope: scope.kind,
      currentProvider: before.providerId ?? null,
      threadId: scope.kind === "thread" ? scope.threadId : null,
    });
    let note = "";
    const where = decision.choice ? `Выбрана ${prettyModel(decision.choice.model)}` : "Модель без изменений";
    const score = decision.difficulty !== null ? ` · ${decision.difficulty}/100` : "";
    const show = decision.source === "heuristic" ? toast.warning : toast.success;

    // New thread: create it ourselves so the pick does not become the project's remembered default.
    if (scope.kind === "new-thread" && decision.choice && before.projectId && before.environment) {
      const sameProvider = before.providerId === decision.choice.providerId;
      const reasoningLevel = decision.choice.reasoningLevel ?? (sameProvider ? before.reasoningLevel : undefined);
      const { threadId } = await rpc.call("spawn", {
        projectId: before.projectId,
        environment: before.environment as Record<string, unknown>,
        providerId: decision.choice.providerId,
        model: decision.choice.model,
        ...(reasoningLevel ? { reasoningLevel } : {}),
        ...(before.permissionMode ? { permissionMode: before.permissionMode } : {}),
        ...(sameProvider && before.serviceTier ? { serviceTier: before.serviceTier } : {}),
        input: draftToInput(composer.draft),
        decisionId: decision.id,
      });
      composer.setInputLock(false);
      composer.replace({ text: "", mentions: [], attachments: [] });
      show(`${where}${score}`, { id: pending, description: decision.reason });
      navigate?.toThread(threadId);
      return;
    }

    if (decision.choice) {
      const settled = await composer.setSelection({
        providerId: decision.choice.providerId,
        model: decision.choice.model,
        // A provider switch can reset the permission picker; keep what the user had.
        ...(before.permissionMode ? { permissionMode: before.permissionMode } : {}),
        ...(decision.choice.reasoningLevel ? { reasoningLevel: decision.choice.reasoningLevel } : {}),
      });
      switched = true;
      if (settled.model !== decision.choice.model) note = ` · ${decision.choice.model} недоступна, ушло на ${settled.model ?? "модель по умолчанию"}`;
      else if (decision.choice.reasoningLevel && settled.reasoningLevel !== decision.choice.reasoningLevel) note = ` · рассуждения: ${settled.reasoningLevel}`;
    }
    composer.setInputLock(false);
    try {
      await composer.submit();
    } catch (error) {
      // bb already showed its own error toast and restored the draft.
      toast.dismiss(pending);
      return;
    }
    show(`${where}${score}${note}`, { id: pending, description: decision.reason });
    if (decision.choice && scope.kind === "thread") {
      void rpc.call("confirm", { id: decision.id, threadId: scope.threadId }).catch(() => undefined);
    }
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "Автовыбор не сработал", { id: pending });
  } finally {
    composer.setInputLock(false);
    busy = false;
    // Auto is per message: put the pickers back to what the user had chosen by hand.
    if (switched) {
      void composer
        .setSelection({
          ...(before.providerId ? { providerId: before.providerId } : {}),
          ...(before.model ? { model: before.model } : {}),
          ...(before.reasoningLevel ? { reasoningLevel: before.reasoningLevel } : {}),
          ...(before.permissionMode ? { permissionMode: before.permissionMode } : {}),
        })
        .catch(() => undefined);
    }
  }
}

// One fetch per thread, shared by every message chip in it; refreshed when a pick is confirmed.
const labelCache = new Map<string, Promise<PickLabel[]>>();

function useThreadLabels(threadId: string): PickLabel[] {
  const rpc = useRpc<typeof rpcContract>();
  const [labels, setLabels] = useState<PickLabel[]>([]);
  const [revision, setRevision] = useState(0);
  useRealtime("labels-changed", (payload) => {
    if ((payload as { threadId?: string } | null)?.threadId !== threadId) return;
    labelCache.delete(threadId);
    setRevision((n) => n + 1);
  });
  useEffect(() => {
    let cancelled = false;
    let request = labelCache.get(threadId);
    if (!request) {
      request = rpc.call("labels", { threadId }).catch(() => {
        labelCache.delete(threadId);
        return [] as PickLabel[];
      });
      labelCache.set(threadId, request);
    }
    void request.then((list) => {
      if (!cancelled) setLabels(list);
    });
    return () => {
      cancelled = true;
    };
  }, [rpc, threadId, revision]);
  return labels;
}

/** Above a user message sent with «Авто»: which model the pick chose. Stays in the timeline. */
export function PickChip({ message }: ExperimentalMessageMetadataProps) {
  if (message.role !== "user" || message.initiator !== "user") return null;
  return <UserPickChip message={message} />;
}

function UserPickChip({ message }: ExperimentalMessageMetadataProps) {
  const labels = useThreadLabels(message.threadId);
  const label = labelForMessage(labels, message.createdAt, message.messageSeq);
  if (!label) return null;
  const tip = [label.reason, label.source === "heuristic" ? "оценка по словам — классификатор был недоступен" : ""].filter(Boolean).join(" · ");
  return (
    <span
      data-autopick-seq={message.messageSeq}
      title={tip || undefined}
      className="inline-flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-[11px] leading-4 text-muted-foreground"
    >
      <span aria-hidden="true">✦</span>
      <span>Авто: {chipText(label)}</span>
    </span>
  );
}

function AutoButton() {
  const composer = useComposer();
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [running, setRunning] = useState(false);
  if (composer.scope.kind !== "new-thread" && composer.scope.kind !== "thread") return null;
  const disabled = running || !canAutoSend(composer);
  return (
    <button
      type="button"
      title="Отправить с автовыбором модели (Alt+Enter)"
      aria-label="Отправить с автовыбором модели"
      disabled={disabled}
      onClick={async () => {
        setRunning(true);
        try {
          await autoSend(composer, rpc, navigate);
        } finally {
          setRunning(false);
        }
      }}
      className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
    >
      {running ? "…" : "Авто"}
    </button>
  );
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "autopick",
    scopes: ["new-thread", "thread"],
    banners: [{ id: "autopick-rpc", chrome: "bare", component: RpcBridge }],
    actions: [{ id: "autopick-send", component: AutoButton }],
    sendMenu: [
      {
        id: "autopick-send-menu",
        label: "Отправить с автовыбором модели",
        icon: "Workflow",
        description: "Opus, Sonnet или Codex — по сложности сообщения",
        run: ({ composer, navigate }) => autoSend(composer, sharedRpc, navigate),
      },
    ],
  });
  app.slots.experimental_messageMetadata({ id: "autopick-chip", placement: "above", component: PickChip });
  app.composer.experimental_registerCommand({
    id: "autopick-send-command",
    title: "Отправить с автовыбором модели",
    scopes: ["new-thread", "thread"],
    defaultShortcut: { key: "Enter", alt: true },
    // Not in the sent-message editor: it reports scope "thread" but has no pickers and cannot submit.
    isAvailable: ({ composer }) => canAutoSend(composer),
    run: ({ composer, navigate }) => autoSend(composer, sharedRpc, navigate),
  });
});
