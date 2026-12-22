// bb-plugin-quiet — the «Внимание» page: what waits on the user (questions,
// failures, finished work), then a folded shelf of running workers and one of
// recently settled ones. Worker threads themselves stay out of bb's thread
// list while they work (server.ts); this page is where they come back.
import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import {
  definePluginApp,
  useBbNavigate,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import type { QuietBoard, QuietRow, rpcContract } from "./server";
import { relTime } from "./lib/quiet";
import { cn } from "@/lib/utils";

const POLL_MS = 60_000;
const OFFLINE_POLL_MS = 15_000;
const DEBOUNCE_MS = 2_500;

type BoardState = { data: QuietBoard | null; error: string | null };
type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

/**
 * One board for the whole app: the page and the rail badge share a single
 * fetch, refreshed by the server's signal, thread changes and a slow poll.
 */
const store = (() => {
  let state: BoardState = { data: null, error: null };
  let rpc: Rpc | null = null;
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<(s: BoardState) => void>();
  const emit = () => listeners.forEach((l) => l(state));
  function refetch() {
    if (!rpc) return;
    const id = ++seq;
    rpc.call("board", null).then(
      (data) => {
        if (id !== seq) return;
        state = { data, error: null };
        emit();
      },
      (cause: unknown) => {
        if (id !== seq) return;
        state = { ...state, error: cause instanceof Error ? cause.message : String(cause) };
        emit();
      },
    );
  }
  function soon() {
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      refetch();
    }, DEBOUNCE_MS);
  }
  return {
    get: () => state,
    attach(next: Rpc, listener: (s: BoardState) => void) {
      rpc = next;
      listeners.add(listener);
      // Every mount reads fresh: the page may have been closed for a while.
      refetch();
      return () => {
        listeners.delete(listener);
      };
    },
    refetch,
    soon,
    listening: () => listeners.size > 0,
  };
})();

function useBoard() {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const connection = useRealtimeConnectionState();
  const [state, setState] = useState<BoardState>(store.get);
  useEffect(() => store.attach(rpc, setState), [rpc]);
  useRealtime("quiet-changed", store.soon);
  useEffect(() => sdk.subscribe({ event: "thread:changed", callback: store.soon }), [sdk]);
  useEffect(() => {
    const t = setInterval(store.refetch, connection === "connected" ? POLL_MS : OFFLINE_POLL_MS);
    return () => clearInterval(t);
  }, [connection]);
  return { ...state, refetch: store.refetch };
}

function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

const PILL: Record<QuietRow["state"], { text: string; className: string } | null> = {
  asks: { text: "спрашивает", className: "bg-amber-100 text-amber-800" },
  failed: { text: "ошибка", className: "bg-red-100 text-red-700" },
  done: { text: "готово", className: "bg-blue-100 text-blue-700" },
  working: null,
  settled: null,
};

function Row({
  row,
  now,
  onOpen,
  onSettle,
}: {
  row: QuietRow;
  now: number;
  onOpen: (id: string) => void;
  onSettle?: (id: string) => void;
}) {
  const pill = PILL[row.state];
  return (
    <li className="flex min-w-0 items-center gap-1 rounded-md hover:bg-accent/60">
      <button
        type="button"
        onClick={() => onOpen(row.id)}
        className="flex min-w-0 flex-1 items-center gap-2.5 px-1.5 py-2 text-left text-[15px] outline-none focus-visible:bg-accent/60"
        title={row.parentTitle ? `${row.parentTitle} → ${row.title}` : row.title}
      >
        {row.state === "working" ? (
          <span className="size-[7px] shrink-0 animate-pulse rounded-full bg-muted-foreground/60" aria-hidden />
        ) : null}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className={cn("truncate", row.state === "settled" ? "text-foreground/70" : "text-foreground")}>
            {row.title}
          </span>
          {row.parentTitle ? (
            <span className="truncate text-xs text-muted-foreground">из «{row.parentTitle}»</span>
          ) : null}
        </span>
        {pill ? (
          <span className={cn("shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium", pill.className)}>
            {pill.text}
          </span>
        ) : null}
        <span className="w-11 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
          {relTime(row.at, now)}
        </span>
      </button>
      {onSettle ? (
        <button
          type="button"
          onClick={() => onSettle(row.id)}
          className="mr-1 shrink-0 rounded px-1.5 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
          title="Разобрано: убрать из списка"
          aria-label="Разобрано"
        >
          ✓
        </button>
      ) : null}
    </li>
  );
}

function Shelf({
  title,
  count,
  folded,
  action,
  children,
}: {
  title: string;
  count: number;
  folded?: boolean;
  action?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(!folded);
  return (
    <section className="mt-6 first:mt-0">
      <div className="mb-1 flex items-center gap-2 px-1.5">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
          aria-expanded={open}
        >
          <span className={cn("inline-block transition-transform", open ? "rotate-90" : "")} aria-hidden>
            ›
          </span>
          {title}
          <span className="tabular-nums">{count}</span>
        </button>
        <span className="flex-1" />
        {action}
      </div>
      {open ? children : null}
    </section>
  );
}

function AttentionPage() {
  const { data, error, refetch } = useBoard();
  const now = useNow();
  const navigate = useBbNavigate();
  const rpc = useRpc<typeof rpcContract>();
  const open = useCallback((id: string) => navigate.toThread(id), [navigate]);
  const settle = useCallback(
    (ids: string[]) => {
      if (ids.length === 0) return;
      rpc.call("settle", { ids }).then(refetch, refetch);
    },
    [rpc, refetch],
  );

  const inbox = data ? [...data.asks, ...data.failed, ...data.done] : [];
  // Questions first, then by return time (T3: a thread jumps up when it comes back).
  inbox.sort((a, b) => (a.state === "asks" ? 0 : 1) - (b.state === "asks" ? 0 : 1) || b.at - a.at);
  const settleable = inbox.filter((r) => r.state !== "asks").map((r) => r.id);

  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-[640px] px-3 pb-10 pt-5 md:px-4">
        {error === null ? null : (
          <p role="alert" className="mb-3 px-1.5 text-sm text-destructive">
            {error}
          </p>
        )}
        {data === null ? null : (
          <>
            <Shelf
              title="Ждут тебя"
              count={inbox.length}
              action={
                settleable.length > 1 ? (
                  <button
                    type="button"
                    onClick={() => settle(settleable)}
                    className="text-xs text-muted-foreground hover:text-foreground"
                  >
                    Разобрать всё
                  </button>
                ) : null
              }
            >
              {inbox.length === 0 ? (
                <p className="px-1.5 py-2 text-sm text-muted-foreground">Ничего не ждёт.</p>
              ) : (
                <ul>
                  {inbox.map((row) => (
                    <Row
                      key={row.id}
                      row={row}
                      now={now}
                      onOpen={open}
                      onSettle={row.state === "asks" ? undefined : (id) => settle([id])}
                    />
                  ))}
                </ul>
              )}
            </Shelf>
            <Shelf title="Работают" count={data.working.length} folded>
              <ul>
                {data.working.map((row) => (
                  <Row key={row.id} row={row} now={now} onOpen={open} />
                ))}
              </ul>
            </Shelf>
            {data.settled.length > 0 ? (
              <Shelf title="Разобрано" count={data.settled.length} folded>
                <ul>
                  {data.settled.map((row) => (
                    <Row key={row.id} row={row} now={now} onOpen={open} />
                  ))}
                </ul>
              </Shelf>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

function useAttentionBadge() {
  const { data } = useBoard();
  if (!data) return null;
  const count = data.asks.length + data.failed.length + data.done.length;
  return count > 0 ? { count, label: `${count} ждут тебя` } : null;
}

function Hint() {
  return (
    <nav className="flex h-full flex-col justify-end px-4 py-3">
      <p className="text-xs text-muted-foreground/70">
        Рабочие треды скрыты, пока работают, и появляются здесь, когда спрашивают, падают или заканчивают.
      </p>
    </nav>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "attention",
    title: "Внимание",
    icon: "Bell",
    path: "attention",
    component: AttentionPage,
    experimental_sidebar: Hint,
    experimental_useBadge: useAttentionBadge,
  });
});
