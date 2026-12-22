import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  ThreadTitle,
  experimental_ThreadActionsContextMenu as ThreadActionsContextMenu,
  experimental_ProviderIcon as ProviderIcon,
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  experimental_useProviders as useProviders,
  experimental_useSidebarThreads as useSidebarThreads,
  useBbNavigate,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import { groupInbox } from "@/lib/inbox";
import { mobileStyles, rememberPosition } from "@/lib/mobile";
import { cn } from "@/lib/utils";
import { CHANGE_EVENT, FRESH_MS, freshThreads } from "@/lib/slim";

type Thread = ReturnType<typeof useSidebarThreads>["threads"][number];

const CONTENT = '[data-sidebar="content"]';
const HOST_ATTR = "data-inbox-host";
const FIRST = 5;
const FOCUS_KEY = "list-limits:inbox-focus";
function useInboxHost(): HTMLElement | null {
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => {
    let current: HTMLElement | null = null;
    const ensure = () => {
      const content = document.querySelector<HTMLElement>(CONTENT);
      if (content === null) {
        if (current !== null) {
          current.remove();
          current = null;
          setHost(null);
        }
        return;
      }
      if (current !== null && current.parentElement === content && content.firstElementChild === current) return;
      if (current === null) {
        current = document.createElement("div");
        current.setAttribute(HOST_ATTR, "");
        current.setAttribute("data-bb-plugin", "list-limits");
      }
      content.prepend(current);
      setHost(current);
    };
    ensure();
    const observer = new MutationObserver(ensure);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      current?.remove();
      setHost(null);
    };
  }, []);
  return host;
}

function readFocus(): boolean {
  try {
    return localStorage.getItem(FOCUS_KEY) !== "off";
  } catch {
    return true;
  }
}

function useFocusDim(active: boolean, host: HTMLElement | null) {
  useEffect(() => {
    if (!active || host === null) return;
    if (!window.matchMedia("(hover: hover)").matches) return;
    const content = host.parentElement;
    if (content === null) return;
    const dimmed = new Map<HTMLElement, { opacity: string; filter: string; transition: string }>();
    const timers = new Map<HTMLElement, number>();
    const dim = (el: HTMLElement) => {
      el.style.transition = "opacity .3s ease, filter .3s ease";
      el.style.opacity = "0.35";
      el.style.filter = "blur(2px)";
    };
    const clear = (el: HTMLElement) => {
      el.style.transition = "opacity .06s linear, filter .06s linear";
      el.style.opacity = "1";
      el.style.filter = "none";
    };
    const onEnter = (event: Event) => {
      const el = event.currentTarget as HTMLElement;
      timers.set(el, window.setTimeout(() => clear(el), 40));
    };
    const onLeave = (event: Event) => {
      const el = event.currentTarget as HTMLElement;
      window.clearTimeout(timers.get(el));
      dim(el);
    };
    const targets = (): HTMLElement[] => {
      const out: HTMLElement[] = [];
      const walk = (el: Element, depth: number) => {
        if (!(el instanceof HTMLElement) || el === host) return;
        if (depth < 4 && getComputedStyle(el).display === "contents") {
          for (const c of Array.from(el.children)) walk(c, depth + 1);
          return;
        }
        out.push(el);
      };
      for (const c of Array.from(content.children)) walk(c, 0);
      return out;
    };
    const sync = () => {
      for (const child of targets()) {
        if (dimmed.has(child)) continue;
        dimmed.set(child, { opacity: child.style.opacity, filter: child.style.filter, transition: child.style.transition });
        dim(child);
        child.addEventListener("mouseenter", onEnter);
        child.addEventListener("mouseleave", onLeave);
      }
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(content, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      for (const t of timers.values()) window.clearTimeout(t);
      for (const [el, prev] of dimmed) {
        el.removeEventListener("mouseenter", onEnter);
        el.removeEventListener("mouseleave", onLeave);
        el.style.opacity = prev.opacity;
        el.style.filter = prev.filter;
        el.style.transition = prev.transition;
      }
    };
  }, [active, host]);
}

function InboxRow({ thread, onOpen, onDismiss }: { thread: Thread; onOpen: (id: string) => void; onDismiss: (id: string) => void }) {
  const { providers } = useProviders();
  const provider = providers.find((p) => p.id === thread.providerId) ?? { id: thread.providerId };
  const env = thread.environment;
  const target = { ...thread, environment: env?.id ? { id: env.id, path: env.path } : null };
  return (
    <ThreadActionsContextMenu thread={target}>
      <div data-inbox-thread={thread.id} className="group flex min-w-0 items-center rounded-md pl-2 hover:bg-sidebar-accent">
        <a
          href={thread.href}
          draggable={false}
          onClick={(e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
            e.preventDefault();
            onOpen(thread.id);
          }}
          style={{ height: "var(--bb-sidebar-row-height, 28px)" }}
          className="flex min-w-0 flex-1 items-center gap-2 pr-1 text-sm text-sidebar-foreground outline-none"
        >
          <span className="flex size-5 shrink-0 items-center justify-center">
            <ProviderIcon providerKind="agent" provider={provider} className="size-3.5" aria-hidden="true" />
          </span>
          <span data-title="" className="min-w-0 flex-1 truncate font-normal [&_*]:!font-normal">
            <ThreadTitle threadId={thread.id} />
          </span>
          <span className="flex shrink-0 items-center">
            <ThreadStatusGlyph indicator={thread.indicator} size="compact" />
          </span>
        </a>
        <button
          type="button"
          aria-label="Отметить прочитанным"
          title="Отметить прочитанным"
          onClick={() => onDismiss(thread.id)}
          className="mr-1 flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 outline-none hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
        >
          <svg viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M20 6 9 17l-5-5" />
          </svg>
        </button>
      </div>
    </ThreadActionsContextMenu>
  );
}

export function InboxOverlay() {
  const host = useInboxHost();
  const { threads } = useSidebarThreads();
  const navigate = useBbNavigate();
  const openThread = (id: string) => {
    navigate.toThread(id);
    // The overlay doesn't receive the native thread list's onNavigate callback.
    document.querySelector<HTMLElement>('[data-sidebar-mobile-backdrop][data-state="open"]')?.click();
  };
  const sdk = useSdk();
  const [all, setAll] = useState(false);
  const [focus, setFocus] = useState(readFocus);
  const toggleFocus = () => {
    const next = !focus;
    setFocus(next);
    try {
      localStorage.setItem(FOCUS_KEY, next ? "on" : "off");
    } catch {
      return;
    }
  };

  const groups = useMemo(() => groupInbox(threads), [threads]);
  const count = groups.reduce((total, group) => total + group.rows.length, 0);
  useEffect(() => {
    if (host?.parentElement) return rememberPosition(host.parentElement);
  }, [host]);

  useFocusDim(focus && count > 0, host);

  // Share which threads are fresh with the list content script (it has no thread data).
  useEffect(() => {
    const since = Date.now() - FRESH_MS;
    const ids = new Set(threads.filter((t) => Math.max(t.updatedAt, t.latestAttentionAt) >= since).map((t) => t.id));
    const prev = freshThreads.ids;
    if (prev.size === ids.size && [...ids].every((id) => prev.has(id))) return;
    freshThreads.ids = ids;
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }, [threads]);

  if (host === null) return null;
  let remaining = FIRST;
  return createPortal(
    <>
      <style>{mobileStyles}</style>
      {count > 0 && <section className="mb-1 px-1.5" aria-label="Инбокс">
        <div className="flex items-center justify-between px-3 py-1 text-xs text-muted-foreground">
          <span>
            Инбокс <span className="tabular-nums text-muted-foreground/60">{count}</span>
          </span>
          <span className="flex items-center gap-2">
            <button
              type="button"
              aria-pressed={focus}
              title={focus ? "Не размывать остальной список" : "Размывать остальной список, пока инбокс не пуст"}
              onClick={toggleFocus}
              className={cn("rounded-md px-1 outline-none hover:text-foreground [@media(hover:none)]:hidden", focus && "text-foreground")}
            >
              Фокус
            </button>
          </span>
        </div>
        {groups.map(({ label, rows }, index) => {
          // Reserve a preview row for every lower-priority group.
          const limit = remaining - (groups.length - index - 1);
          const shown = all ? rows : rows.slice(0, limit);
          remaining -= shown.length;
          return (
            <div key={label} className="space-y-0.5">
              {groups.length > 1 && (
                <h3 className={cn("px-3 py-1 text-xs font-medium", {
                  "text-amber-500": label === "Ждут ответа",
                  "text-red-500": label === "Ошибки",
                  "text-muted-foreground": label === "Готово",
                })}>
                  {label} · {rows.length}
                </h3>
              )}
              {shown.map((thread) => (
                <InboxRow key={thread.id} thread={thread} onOpen={openThread}
                  onDismiss={(id) => void sdk.threads.markRead({ threadId: id })} />
              ))}
            </div>
          );
        })}
        {count > FIRST ? (
          <button data-more="" type="button" onClick={() => setAll((v) => !v)} className="w-full rounded-md py-1.5 pl-3 text-left text-xs text-muted-foreground outline-none hover:text-foreground">
            {all ? "Свернуть" : `Показать ещё ${count - FIRST}`}
          </button>
        ) : null}
        <div className="mx-3 mt-1 border-b border-border" />
      </section>}
    </>,
    host,
  );
}
