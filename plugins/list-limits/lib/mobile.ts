const BACKDROP = "[data-sidebar-mobile-backdrop]";
const ROW = "[data-sidebar-thread-id], [data-inbox-thread]";

export const mobileStyles = `
@media (hover: none), (pointer: coarse) {
  [data-sidebar="content"] [data-sidebar-rename-row]:has(a[data-sidebar-thread-id]),
  [data-inbox-thread] { min-height: 48px; }
  [data-inbox-thread] > a { min-height: 48px; }
  [data-inbox-thread] > button { width: 44px; height: 44px; opacity: 1; }
  [data-list-limits-more], [data-inbox-host] button[data-more] { min-height: 44px; }
  [data-sidebar="content"] [data-sidebar-rename-row] .bb-thread-title,
  [data-inbox-thread] [data-title] {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    overflow: hidden;
    overflow-wrap: anywhere;
    white-space: normal;
    line-height: 18px;
  }
  [data-sidebar-rename-row] .bb-thread-title *, [data-inbox-thread] [data-title] * {
    white-space: normal;
  }
}`;

function rowId(el: HTMLElement) {
  return el.dataset.sidebarThreadId ?? el.dataset.inboxThread;
}

// The selected inbox row can disappear when opening marks it read.
// Remember neighboring rows as well as the absolute scroll offset.
export function rememberPosition(content: HTMLElement) {
  const backdrop = document.querySelector(BACKDROP);
  if (!backdrop) return;
  let saved: { top: number; anchors: { id: string | undefined; offset: number }[] } | undefined;
  let frame = 0;
  const rows = () => Array.from(content.querySelectorAll<HTMLElement>(ROW));
  const capture = (event: MouseEvent) => {
    if (!(event.target instanceof Element) || !event.target.closest("a") || event.button || event.metaKey || event.ctrlKey || event.shiftKey) return;
    if (!event.target.closest(ROW)) return;
    const rect = content.getBoundingClientRect();
    const anchors = rows().filter(row => {
      const box = row.getBoundingClientRect();
      return box.height && box.top >= rect.top && box.top < rect.bottom;
    }).map(row => ({ id: rowId(row), offset: row.getBoundingClientRect().top - rect.top }));
    saved = { top: content.scrollTop, anchors };
  };
  const observer = new MutationObserver(() => {
    if (!saved || backdrop.getAttribute("data-state") !== "open") return;
    const { top, anchors } = saved;
    saved = undefined;
    content.scrollTop = top;
    frame = requestAnimationFrame(() => {
      if (top === 0) return;
      const visible = rows().filter(row => row.getClientRects().length);
      for (const anchor of anchors) {
        const row = visible.find(item => rowId(item) === anchor.id);
        if (!row) continue;
        content.scrollTop += row.getBoundingClientRect().top - content.getBoundingClientRect().top - anchor.offset;
        break;
      }
    });
  });
  content.addEventListener("click", capture, true);
  observer.observe(backdrop, { attributes: true, attributeFilter: ["data-state"] });
  return () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
    content.removeEventListener("click", capture, true);
  };
}
