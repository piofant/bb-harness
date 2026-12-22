// bb-plugin-palette — a page that looks like the Cmd+K "Threads" palette:
// search field, "Active" and "Archived" groups, rows of title + project · time,
// "Show more". Client-only: reads bb's live sidebar thread cache.
import { useEffect, useMemo, useState } from "react";
import {
  definePluginApp,
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  experimental_useSidebarThreads as useSidebarThreads,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import { cn } from "@/lib/utils";

const FIRST = 6;
const STEP = 20;
const OLD_DAYS = 2;
const DAY_MS = 86_400_000;

function relTime(at: number, now: number): string {
  const s = Math.max(0, Math.floor((now - at) / 1000));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return d < 30 ? `${d}d ago` : `${Math.floor(d / 30)}mo ago`;
}

function FolderIcon() {
  return (
    <svg viewBox="0 0 24 24" className="size-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg viewBox="0 0 24 24" className="size-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}

function Chevron() {
  return (
    <svg viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

type Row = {
  id: string;
  title: string;
  project: string;
  at: number;
  busy: boolean;
  thread: ReturnType<typeof useSidebarThreads>["threads"][number];
};

function ThreadRow({ row, now, onOpen, archived }: { row: Row; now: number; onOpen: (id: string) => void; archived?: boolean }) {
  const t = row.thread;
  return (
    <li>
      <button
        type="button"
        onClick={() => onOpen(row.id)}
        data-sidebar-thread-id={row.id}
        className="flex w-full min-w-0 flex-col gap-px rounded-md px-2 py-1.5 text-left outline-none transition-colors hover:bg-accent/60 focus-visible:bg-accent/60"
      >
        <span className={cn("truncate text-[13px] leading-snug", archived ? "text-foreground/70" : "text-foreground")}>{row.title}</span>
        <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          <FolderIcon />
          <span className="truncate">{row.project}</span>
          <span aria-hidden>·</span>
          <span className="shrink-0 whitespace-nowrap">{relTime(row.at, now)}</span>
          {archived ? null : (
            <span className="ml-1 flex shrink-0 items-center">
              <ThreadStatusGlyph indicator={t.indicator} size="compact" />
            </span>
          )}
        </span>
      </button>
    </li>
  );
}

function Group({
  title,
  rows,
  now,
  onOpen,
  archived,
  loading,
  hasMore,
  onMore,
  oldCount = 0,
  showOld = false,
  onToggleOld,
  oldDays = OLD_DAYS,
}: {
  title: string;
  rows: Row[];
  now: number;
  onOpen: (id: string) => void;
  archived?: boolean;
  loading?: boolean;
  hasMore?: boolean;
  onMore: () => void;
  oldCount?: number;
  showOld?: boolean;
  onToggleOld?: () => void;
  oldDays?: number;
}) {
  return (
    <section className="mt-1 first:mt-0">
      <h3 className="px-2 pb-0.5 pt-2 text-xs text-muted-foreground">{title}</h3>
      {rows.length === 0 && !loading ? <p className="px-2 py-1.5 text-xs text-muted-foreground/70">Nothing here</p> : null}
      <ul>
        {rows.map((r) => (
          <ThreadRow key={r.id} row={r} now={now} onOpen={onOpen} archived={archived} />
        ))}
      </ul>
      {loading ? <p className="px-2 py-1.5 text-xs text-muted-foreground/70">Loading…</p> : null}
      {oldCount > 0 && onToggleOld ? (
        <button type="button" onClick={onToggleOld} className="flex items-center gap-1 rounded-md px-2 py-1.5 text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:text-foreground">
          {showOld ? "Hide older" : `Older than ${oldDays} days · ${oldCount}`} <Chevron />
        </button>
      ) : null}
      {hasMore ? (
        <button type="button" onClick={onMore} className="flex items-center gap-1 rounded-md px-2 py-1.5 text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:text-foreground">
          Show more <Chevron />
        </button>
      ) : null}
    </section>
  );
}

function PalettePage() {
  const { status, threads, projects, experimental_archived: archivedState } = useSidebarThreadsWithArchive();
  const navigate = useBbNavigate();
  const [query, setQuery] = useState("");
  const [activeLimit, setActiveLimit] = useState(FIRST);
  const [archivedLimit, setArchivedLimit] = useState(FIRST);
  const [showOld, setShowOld] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  const projectName = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);
  const q = query.trim().toLowerCase();

  const { active, archived } = useMemo(() => {
    const toRow = (t: (typeof threads)[number]): Row => ({
      id: t.id,
      title: t.displayTitle,
      project: (t.projectId ? projectName.get(t.projectId) : null) ?? t.environment?.name ?? "—",
      at: t.isArchived ? (t.archivedAt ?? t.updatedAt) : Math.max(t.latestAttentionAt, t.updatedAt),
      busy: t.indicator === "runtime" || t.indicator === "working-draft",
      thread: t,
    });
    const match = (r: Row) => q === "" || r.title.toLowerCase().includes(q) || r.project.toLowerCase().includes(q);
    const visible = threads.filter((t) => !t.isHidden && t.parentThreadId === null);
    const a: Row[] = [];
    const b: Row[] = [];
    for (const t of visible) {
      const r = toRow(t);
      if (!match(r)) continue;
      (t.isArchived ? b : a).push(r);
    }
    a.sort((x, y) => Number(y.busy) - Number(x.busy) || y.at - x.at);
    b.sort((x, y) => y.at - x.at);
    return { active: a, archived: b };
  }, [threads, projectName, q]);

  // Searching shows every match; otherwise the first page + «Show more».
  const cutoff = now - OLD_DAYS * DAY_MS;
  const isOld = (r: Row) => !r.busy && r.at < cutoff;
  const freshActive = q ? active : active.filter((r) => !isOld(r));
  const oldActive = q ? [] : active.filter(isOld);
  const activeCapped = q ? active : freshActive.slice(0, activeLimit);
  const activeShown = showOld ? [...activeCapped, ...oldActive] : activeCapped;
  const archivedShown = q ? archived : archived.slice(0, archivedLimit);
  const archivedHasMore = !q && (archived.length > archivedLimit || (archivedState?.hasNextPage ?? false));

  const showMoreArchived = () => {
    setArchivedLimit((n) => n + STEP);
    if (archivedState && archived.length <= archivedLimit + STEP && archivedState.hasNextPage && !archivedState.isFetchingNextPage) {
      void archivedState.fetchNextPage();
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="mx-auto flex min-h-0 w-full max-w-[560px] flex-1 flex-col px-2 pt-3">
        <div className="flex shrink-0 items-center gap-2 border-b border-border pb-2">
          <span className="flex shrink-0 items-center gap-1.5 rounded-md bg-accent/70 px-2 py-1 text-[13px] text-foreground">
            <SearchIcon />
            Threads
          </span>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search title, project, or message…"
            aria-label="Search threads"
            className="min-w-0 flex-1 bg-transparent px-1 text-[13px] text-foreground outline-none placeholder:text-muted-foreground"
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1">
          {status === "error" ? <p role="alert" className="px-2 py-1.5 text-xs text-destructive">Could not load threads</p> : null}
          <Group
            title="Active"
            rows={activeShown}
            now={now}
            onOpen={(id) => navigate.toThread(id)}
            loading={status === "loading"}
            hasMore={!q && freshActive.length > activeLimit}
            onMore={() => setActiveLimit((n) => n + STEP)}
            oldCount={oldActive.length}
            showOld={showOld}
            onToggleOld={() => setShowOld((v) => !v)}
            oldDays={OLD_DAYS}
          />
          <Group
            title="Archived"
            rows={archivedShown}
            now={now}
            onOpen={(id) => navigate.toThread(id)}
            archived
            loading={archivedState?.status === "loading"}
            hasMore={archivedHasMore}
            onMore={showMoreArchived}
          />
        </div>
      </div>
    </div>
  );
}

function useSidebarThreadsWithArchive() {
  return useSidebarThreads({ experimental_lifecycles: ["active", "archived"] });
}

function MinimalSidebar() {
  return <nav className="flex h-full flex-col justify-end px-4 py-3" />;
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "palette",
    title: "Палитра",
    icon: "Search",
    path: "palette",
    component: PalettePage,
    experimental_sidebar: MinimalSidebar,
  });
});
