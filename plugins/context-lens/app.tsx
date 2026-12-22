// bb-plugin-context-lens — «Контекст» tab in every thread's side panel:
// what fills this thread's model context. One RPC read; the server signals
// over realtime when a tracked thread's events advanced, and the tab refetches.
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  definePluginApp,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  type ExperimentalThreadTabProps,
} from "@get-bb/plugin-sdk/app";
// Type-only: keeps zod and the schemas out of the app bundle.
import type { ContextSummary, rpcContract } from "./contract";
import { THREAD_UPDATED } from "./lib/channel";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import {
  categoryLabel,
  formatClock,
  formatDuration,
  formatGrowth,
  formatTokens,
  plural,
  turnStatusLabel,
} from "./lib/format";

type Category = NonNullable<ContextSummary["snapshot"]>["categories"][number];
type Turn = ContextSummary["turns"][number];

const CALLS = ["вызов", "вызова", "вызовов"] as const;

function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="min-w-0">
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
        {aside ? <span className="min-w-0 truncate text-xs text-muted-foreground">{aside}</span> : null}
      </div>
      {children}
    </section>
  );
}

function Muted({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}

function Bar({ value, faint }: { value: number; faint?: boolean }) {
  const pct = Math.max(0, Math.min(1, value)) * 100;
  return (
    <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-muted" aria-hidden>
      <div
        className={cn("h-full rounded-full", faint ? "bg-foreground/25" : "bg-foreground/55")}
        style={{ width: pct > 0 ? `max(${pct}%, 2px)` : 0 }}
      />
    </div>
  );
}

function Header({ data }: { data: ContextSummary }) {
  const { usedTokens, windowTokens, percent, autoCompactAtTokens, estimated } = data.header;
  if (usedTokens === null) {
    return (
      <div>
        <div className="text-lg font-medium">—</div>
        <Muted>Модель ещё не сообщила размер контекста.</Muted>
      </div>
    );
  }
  const used = (estimated ? "≈" : "") + formatTokens(usedTokens);
  return (
    <div>
      <div className="text-lg font-medium tabular-nums">
        {used}
        {windowTokens ? ` из ${formatTokens(windowTokens)}` : ""}
        {percent !== null ? ` · ${percent}%` : ""}
      </div>
      {windowTokens ? <Bar value={usedTokens / windowTokens} /> : null}
      {autoCompactAtTokens ? (
        <p className="mt-1.5 text-xs text-muted-foreground tabular-nums">
          Автосжатие на {formatTokens(autoCompactAtTokens)}
        </p>
      ) : null}
    </div>
  );
}

function CategoryRow({ category, scale }: { category: Category; scale: number }) {
  const [open, setOpen] = useState(false);
  const expandable = category.entryCount > 0;
  const free = category.kind === "free";
  const label = categoryLabel(category.label);
  const head = (
    <>
      <div className="flex items-baseline justify-between gap-3">
        <span className="flex min-w-0 items-center gap-1">
          {expandable ? (
            <Icon
              name="ChevronRight"
              className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")}
            />
          ) : null}
          <span className={cn("truncate", category.kind !== "used" && "text-muted-foreground")}>{label}</span>
          {expandable ? (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">· {category.entryCount}</span>
          ) : null}
        </span>
        <span className="shrink-0 tabular-nums text-muted-foreground">{formatTokens(category.tokens)}</span>
      </div>
      {free ? null : <Bar value={scale > 0 ? category.tokens / scale : 0} faint={category.kind !== "used"} />}
    </>
  );
  return (
    <li className="min-w-0">
      {expandable ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="block w-full rounded-sm text-left outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          {head}
        </button>
      ) : (
        head
      )}
      {open ? (
        <ul className="mt-1.5 space-y-1 pl-[18px] text-xs">
          {category.entries.map((e, i) => (
            <li key={`${e.label}-${i}`} className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 truncate" title={e.label}>
                {e.label}
              </span>
              <span className="shrink-0 tabular-nums text-muted-foreground">{formatTokens(e.tokens)}</span>
            </li>
          ))}
          {category.entryCount > category.entries.length ? (
            <li className="flex items-baseline justify-between gap-3 text-muted-foreground">
              <span>ещё {category.entryCount - category.entries.length}</span>
              <span className="shrink-0 tabular-nums">{formatTokens(category.restTokens)}</span>
            </li>
          ) : null}
        </ul>
      ) : null}
    </li>
  );
}

const KIND_ORDER: Record<string, number> = { used: 0, deferred: 1, reserved: 2, free: 3 };

function Composition({ data }: { data: ContextSummary }) {
  const snap = data.snapshot;
  if (!snap) {
    return (
      <Section title="Из чего состоит">
        <Muted>Разбивки нет: этот агент её не присылает или ещё не прислал.</Muted>
      </Section>
    );
  }
  const clock = formatClock(snap.capturedAt);
  const aside = [
    clock ? `снимок ${clock}` : "снимок",
    snap.usedTokens !== null ? formatTokens(snap.usedTokens) : null,
    snap.stale ? "до сжатия" : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const categories = [...snap.categories].sort(
    (a, b) => (KIND_ORDER[a.kind] ?? 2) - (KIND_ORDER[b.kind] ?? 2) || b.tokens - a.tokens,
  );
  const scale = Math.max(0, ...categories.filter((c) => c.kind !== "free").map((c) => c.tokens));
  return (
    <Section title="Из чего состоит" aside={aside}>
      <ul className="space-y-2.5 text-sm">
        {categories.map((c) => (
          <CategoryRow key={c.id} category={c} scale={scale} />
        ))}
      </ul>
    </Section>
  );
}

function turnRight(t: Turn): string {
  if (t.compacted) return "сжат";
  if (t.growth === null) return "—";
  return (t.growthApprox ? "≈" : "") + formatGrowth(t.growth);
}

function turnMeta(t: Turn): string {
  const parts: string[] = [];
  if (t.compacted) {
    const from = t.compactedFrom !== null ? formatTokens(t.compactedFrom) : null;
    const to = t.compactedTo !== null ? formatTokens(t.compactedTo) : null;
    parts.push(from || to ? `контекст сжат: ${from ?? "?"} → ${to ?? "?"}` : "контекст сжат");
  }
  if (t.running) parts.push("идёт");
  else if (t.durationMs !== null) parts.push(formatDuration(t.durationMs));
  const status = turnStatusLabel(t.status);
  if (status) parts.push(status);
  if (t.calls > 0) parts.push(`${t.calls} ${plural(t.calls, CALLS)}`);
  return parts.join(" · ");
}

function Turns({ data }: { data: ContextSummary }) {
  const aside = data.turnsTotal > data.turns.length ? `последние ${data.turns.length} из ${data.turnsTotal}` : undefined;
  return (
    <Section title="По ходам" aside={aside}>
      {data.turns.length === 0 ? (
        <Muted>Ходов пока нет.</Muted>
      ) : (
        <ul className="divide-y divide-border text-sm">
          {data.turns.map((t) => (
            <li key={t.turnId} className="flex items-start gap-3 py-2 first:pt-0">
              <div className="min-w-0 flex-1">
                <div className={cn("line-clamp-2 break-words", t.prompt === null && "text-muted-foreground")}>
                  {t.prompt ?? "без текста"}
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground">{turnMeta(t)}</div>
              </div>
              <div className="shrink-0 tabular-nums">{turnRight(t)}</div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function approx(tokens: number): string {
  return tokens > 0 ? `≈${formatTokens(tokens)}` : "—";
}

function HeavyCalls({ data }: { data: ContextSummary }) {
  const { groups, top, moreGroups, totalCalls } = data.tools;
  return (
    <Section title="Тяжёлые вызовы" aside={totalCalls > 0 ? `${totalCalls} ${plural(totalCalls, CALLS)}` : undefined}>
      {groups.length === 0 ? (
        <Muted>Вызовов не было.</Muted>
      ) : (
        <>
          <ul className="space-y-1 text-sm">
            {groups.map((g) => (
              <li key={g.tool} className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 truncate">
                  {g.tool} <span className="text-muted-foreground tabular-nums">×{g.count}</span>
                </span>
                <span className="shrink-0 tabular-nums text-muted-foreground">{approx(g.tokens)}</span>
              </li>
            ))}
            {moreGroups > 0 ? <li className="text-xs text-muted-foreground">ещё {moreGroups}</li> : null}
          </ul>
          {top.length > 0 ? (
            <>
              <h4 className="mb-1.5 mt-4 text-xs font-medium text-muted-foreground">Самые тяжёлые</h4>
              <ul className="space-y-1.5 text-sm">
                {top.map((c, i) => (
                  <li key={`${c.tool}-${i}`} className="flex items-baseline justify-between gap-3">
                    <span className="min-w-0 flex-1 truncate" title={c.title}>
                      <span className="text-muted-foreground">{c.tool}</span> {c.title}
                    </span>
                    <span className="shrink-0 tabular-nums">{approx(c.tokens)}</span>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
          <p className="mt-3 text-xs text-muted-foreground">
            За всю историю треда. ≈ — оценка: прирост контекста между замерами, а где замеров нет — длина текста / 4.
          </p>
        </>
      )}
      {data.tools.subagentCalls > 0 ? (
        <p className="mt-1.5 text-xs text-muted-foreground">
          Ещё {data.tools.subagentCalls} {plural(data.tools.subagentCalls, CALLS)} внутри субагентов — в контекст треда
          они не попадают.
        </p>
      ) : null}
    </Section>
  );
}

function Skills({ data }: { data: ContextSummary }) {
  const { loaded, loadedTotal, listedCount, listedTokens } = data.skills;
  const listed =
    listedCount !== null
      ? ` из ${listedCount} в списке${listedTokens !== null ? ` (${formatTokens(listedTokens)})` : ""}`
      : "";
  return (
    <Section title="Скиллы в этом треде">
      <p className="text-sm">
        Загружено {loadedTotal}
        {listed}
      </p>
      {loaded.length > 0 ? (
        <ul className="mt-1.5 space-y-1 text-sm">
          {loaded.map((s) => (
            <li key={s.name} className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 truncate">{s.name}</span>
              {s.count > 1 ? <span className="shrink-0 tabular-nums text-muted-foreground">×{s.count}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </Section>
  );
}

function useAnalysis(threadId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<ContextSummary | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);

  const refetch = useCallback(() => {
    const id = ++latest.current;
    rpc.call("context.analyze", { threadId }).then(
      (next) => {
        if (id !== latest.current) return;
        setData(next);
        setError(null);
      },
      (cause: unknown) => {
        if (id === latest.current) setError(cause instanceof Error ? cause.message : String(cause));
      },
    );
  }, [rpc, threadId]);

  useEffect(() => {
    setData(undefined);
    setError(null);
    refetch();
  }, [refetch]);

  // A long history is read in parts: ask for the next part right away.
  const partial = data?.complete === false;
  const lastSeq = data?.lastSeq;
  useEffect(() => {
    if (!partial) return;
    const timer = setTimeout(refetch, 500);
    return () => clearTimeout(timer);
  }, [partial, lastSeq, refetch]);

  useRealtime(THREAD_UPDATED, (payload) => {
    if (typeof payload === "object" && payload !== null && (payload as { threadId?: unknown }).threadId === threadId) {
      refetch();
    }
  });

  // Signals are not replayed: reconcile once after a reconnect.
  const connection = useRealtimeConnectionState();
  const wasConnected = useRef(connection === "connected");
  useEffect(() => {
    if (connection === "connected" && !wasConnected.current) refetch();
    wasConnected.current = connection === "connected";
  }, [connection, refetch]);

  return { data, error, refetch };
}

function ContextTab({ threadId }: ExperimentalThreadTabProps) {
  const query = useAnalysis(threadId);
  const data = query.data;
  return (
    <div className="h-full min-h-0 overflow-y-auto overflow-x-hidden">
      <div className="box-border w-full min-w-0 space-y-6 px-4 py-4">
        {data === undefined ? (
          query.error ? (
            <div role="alert" className="space-y-2">
              <p className="text-sm text-destructive">Не получилось посчитать: {query.error}</p>
              <button
                type="button"
                onClick={query.refetch}
                className="rounded-md border border-border px-2.5 py-1 text-sm hover:bg-accent"
              >
                Повторить
              </button>
            </div>
          ) : (
            <Muted>Считаю…</Muted>
          )
        ) : (
          <>
            {data.complete ? null : <Muted>Показана часть истории, дочитываю…</Muted>}
            <Header data={data} />
            <Composition data={data} />
            <Turns data={data} />
            <HeavyCalls data={data} />
            <Skills data={data} />
          </>
        )}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_tab({
    context: { kind: "thread" },
    availability: "fixed",
    id: "context",
    title: "Контекст",
    icon: "Layers",
    layout: "flush",
    component: ContextTab,
  });
});
