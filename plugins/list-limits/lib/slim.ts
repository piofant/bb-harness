export interface Limits {
  group: number;
  children: number;
}

export const DEFAULT_LIMITS: Limits = { group: 4, children: 2 };
export const STORAGE_KEY = "list-limits:v1";
export const CHANGE_EVENT = "list-limits:changed";

const ITEM = "[data-sidebar-windowed-item]";
const THREAD = "[data-sidebar-thread-id]";
const SELECTED = "[data-sidebar-thread-selected]";
const SECTION = "[data-sidebar-section-id]";
const MORE_ATTR = "data-list-limits-more";
const HIDDEN_ATTR = "data-list-limits-hidden";

function clamp(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(50, Math.max(1, Math.round(value))) : fallback;
}

export function readLimits(storage: Pick<Storage, "getItem">): Limits {
  try {
    const raw = storage.getItem(STORAGE_KEY);
    const parsed: unknown = raw === null ? null : JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return DEFAULT_LIMITS;
    const record = parsed as Record<string, unknown>;
    return { group: clamp(record.group, DEFAULT_LIMITS.group), children: clamp(record.children, DEFAULT_LIMITS.children) };
  } catch {
    return DEFAULT_LIMITS;
  }
}

export function writeLimits(storage: Pick<Storage, "setItem">, limits: Limits): void {
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(limits));
  } catch {
    return;
  }
}

/** Indexes to hide: everything past `limit` except `keep`. One hidden row is not worth a button. */
export function hiddenIndexes(total: number, limit: number, keep: ReadonlySet<number>, expanded: boolean): Set<number> {
  const hidden = new Set<number>();
  if (expanded) return hidden;
  for (let i = limit; i < total; i++) if (!keep.has(i)) hidden.add(i);
  return hidden.size < 2 ? new Set<number>() : hidden;
}

/** Thread ids active in the last two days; filled by the inbox overlay, which can read thread data. */
export const FRESH_MS = 2 * 24 * 60 * 60 * 1000;
export const freshThreads: { ids: ReadonlySet<string> } = { ids: new Set() };

/** A section shows `base` threads, one more when at least base + 1 of them are fresh. */
export function groupLimit(base: number, freshCount: number): number {
  return Math.max(base, Math.min(base + 1, freshCount));
}

/**
 * bb nests a section's thread list inside the section's own windowed item, so
 * "inside another item" alone does not mean "children of a thread". It does
 * only when the enclosing item sits inside the section, not around it.
 */
function isChildGroup(parent: Element): boolean {
  const owner = parent.closest(ITEM);
  if (owner === null) return false;
  const section = parent.closest(SECTION);
  return !(section !== null && owner.contains(section));
}

function groupKey(parent: Element, nested: boolean): string {
  if (nested) {
    const owner = parent.closest(ITEM)?.querySelector(THREAD)?.getAttribute("data-sidebar-thread-id");
    return `children:${owner ?? "?"}`;
  }
  const scope = parent.closest(SECTION)?.getAttribute("data-sidebar-section-id") ?? parent.closest("[data-sidebar-project-id]")?.getAttribute("data-sidebar-project-id");
  return `group:${scope ?? "root"}`;
}

function makeButton(doc: Document, label: string, nested: boolean, onClick: () => void): HTMLButtonElement {
  const button = doc.createElement("button");
  button.type = "button";
  button.setAttribute(MORE_ATTR, "");
  button.textContent = label;
  button.style.cssText = `display:block;width:100%;text-align:left;font-size:12px;opacity:.6;background:none;border:0;cursor:pointer;color:inherit;padding:4px 12px 4px ${nested ? 36 : 12}px`;
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    onClick();
  });
  return button;
}

export function applyLimits(doc: Document, limits: Limits, expanded: Set<string>, rerun: () => void): void {
  for (const old of Array.from(doc.querySelectorAll(`[${MORE_ATTR}]`))) old.remove();
  for (const el of Array.from(doc.querySelectorAll<HTMLElement>(`[${HIDDEN_ATTR}]`))) {
    el.removeAttribute(HIDDEN_ATTR);
    el.style.removeProperty("display");
  }
  const groups = new Map<Element, HTMLElement[]>();
  for (const item of Array.from(doc.querySelectorAll<HTMLElement>(ITEM))) {
    const parent = item.parentElement;
    if (parent === null) continue;
    const list = groups.get(parent);
    if (list) list.push(item);
    else groups.set(parent, [item]);
  }
  for (const [parent, items] of groups) {
    const nested = isChildGroup(parent);
    const key = groupKey(parent, nested);
    const isExpanded = expanded.has(key);
    const fresh = nested
      ? 0
      : items.filter((item) => freshThreads.ids.has(item.querySelector(THREAD)?.getAttribute("data-sidebar-thread-id") ?? "")).length;
    const limit = nested ? limits.children : groupLimit(limits.group, fresh);
    const keep = new Set<number>();
    items.forEach((item, index) => {
      if (item.querySelector(SELECTED) !== null) keep.add(index);
    });
    const hidden = hiddenIndexes(items.length, limit, keep, isExpanded);
    for (const index of hidden) {
      const el = items[index];
      if (el === undefined) continue;
      el.setAttribute(HIDDEN_ATTR, "");
      el.style.display = "none";
    }
    const last = items[items.length - 1];
    if (last === undefined) continue;
    const toggle = () => {
      if (expanded.has(key)) expanded.delete(key);
      else expanded.add(key);
      rerun();
    };
    if (hidden.size > 0) last.after(makeButton(doc, `Показать ещё ${hidden.size}`, nested, toggle));
    else if (isExpanded && items.length > limit) last.after(makeButton(doc, "Свернуть", nested, toggle));
  }
}

export function removeLimits(doc: Document): void {
  for (const old of Array.from(doc.querySelectorAll(`[${MORE_ATTR}]`))) old.remove();
  for (const el of Array.from(doc.querySelectorAll<HTMLElement>(`[${HIDDEN_ATTR}]`))) {
    el.removeAttribute(HIDDEN_ATTR);
    el.style.removeProperty("display");
  }
}

// bb pages the thread list and puts a «Load more threads» button at the bottom.
// We hide it and press it ourselves until every page is loaded. If a page fails
// («Retry loading») the button is shown again so the user can retry by hand.
const LOAD_MORE_SELECTOR = 'button[aria-label="Load more threads"]';
const LOAD_HIDDEN_ATTR = "data-list-limits-autoload";

export type LoadMoreAction = "click" | "wait" | "show";

export function loadMoreAction(text: string, disabled: boolean): LoadMoreAction {
  if (/retry/i.test(text)) return "show";
  if (disabled) return "wait";
  return "click";
}

let lastLoadClick = 0;

export function autoLoadMore(doc: Document, retry: () => void, now = Date.now()): void {
  for (const button of Array.from(doc.querySelectorAll<HTMLButtonElement>(LOAD_MORE_SELECTOR))) {
    const action = loadMoreAction(button.textContent ?? "", button.disabled);
    if (action === "show") {
      button.removeAttribute(LOAD_HIDDEN_ATTR);
      button.style.removeProperty("display");
      continue;
    }
    button.setAttribute(LOAD_HIDDEN_ATTR, "");
    button.style.display = "none";
    // React may not have disabled the button yet; one press per second is plenty.
    if (action !== "click") continue;
    const wait = 1000 - (now - lastLoadClick);
    if (wait > 0) {
      setTimeout(retry, wait + 50);
      continue;
    }
    lastLoadClick = now;
    button.click();
  }
}

export function restoreLoadMore(doc: Document): void {
  for (const button of Array.from(doc.querySelectorAll<HTMLElement>(`[${LOAD_HIDDEN_ATTR}]`))) {
    button.removeAttribute(LOAD_HIDDEN_ATTR);
    button.style.removeProperty("display");
  }
}
