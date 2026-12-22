// Pure helpers for "select text in an agent reply, then just type".
// Kept free of plugin-runtime imports so vitest can cover them directly.

/** Longest quote we put into the composer, in characters (code points). */
export const MAX_QUOTE_CHARS = 1500;

/**
 * Timeline row ids, as rendered by bb 0.50:
 *   agent reply   `thr_x:assistant:kind:assistant|turn:…|item:…`
 *   user message  `thr_x:user-seed:805`
 *   tool/thinking `thr_x:<turn>:work-summary:…`
 */
const ROW_SELECTOR = "[data-timeline-row-id]";

/** Focus inside these widgets owns the keyboard (typeahead, shortcuts). */
const KEYBOARD_OWNERS =
  "[role=menu],[role=menubar],[role=menuitem],[role=dialog],[role=alertdialog],[role=listbox],[role=combobox],[role=tree],[role=grid],[role=tablist]";

export interface KeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
  defaultPrevented?: boolean;
  keyCode?: number;
  getModifierState?: (key: string) => boolean;
}

/**
 * A key that types one visible character. Space is excluded on purpose: with
 * nothing focused it scrolls the page, and a comment rarely starts with it.
 * AltGr (reported as Ctrl+Alt on Windows) still types `@`, `€` and the like.
 */
export function isPrintableKey(event: KeyLike): boolean {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return false;
  if (event.metaKey) return false;
  const altGraph = event.getModifierState?.("AltGraph") === true;
  if ((event.ctrlKey || event.altKey) && !altGraph) return false;
  if (event.key === " " || event.key === "Dead") return false;
  return [...event.key].length === 1;
}

/** True when keystrokes already land in some text field. */
export function isEditable(element: Element | null): boolean {
  if (!element) return false;
  if (element instanceof HTMLElement && element.isContentEditable) return true;
  if (element.closest("[contenteditable=''],[contenteditable=true],[contenteditable=plaintext-only]")) return true;
  const tag = element.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const type = (element.getAttribute("type") ?? "text").toLowerCase();
    return !["button", "checkbox", "radio", "submit", "reset", "range", "color", "file", "image"].includes(type);
  }
  return false;
}

/**
 * Whether a keystroke may be taken over: focus must be on the page itself
 * (after selecting with the mouse it is `body`) or inside the timeline, and
 * never in a text field, menu, dialog or list that handles keys itself.
 */
export function focusAllowsCapture(active: Element | null, doc: Document = document): boolean {
  if (!active || active === doc.body || active === doc.documentElement) return true;
  if (isEditable(active) || active.closest(KEYBOARD_OWNERS)) return false;
  return active.closest(ROW_SELECTOR) !== null || active.closest("[data-page-scroll-viewport]") !== null;
}

/** `thr_x` for an agent-reply row id, else null. */
export function assistantRowThreadId(rowId: string | null): string | null {
  if (!rowId) return null;
  const [threadId, role] = rowId.split(":");
  if (!threadId || role !== "assistant" || !rowId.includes(":kind:assistant|")) return null;
  return threadId;
}

/** The thread id of the agent reply containing `node`, or null. */
export function assistantThreadId(node: Node | null): string | null {
  const element = !node ? null : node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  return assistantRowThreadId(element?.closest(ROW_SELECTOR)?.getAttribute("data-timeline-row-id") ?? null);
}

export interface SelectionTarget {
  threadId: string;
  text: string;
}

/** The part of `range` inside `row`, as text. */
function textWithin(range: Range, row: Element, doc: Document): string {
  const clip = doc.createRange();
  clip.selectNodeContents(row);
  if (range.compareBoundaryPoints(Range.START_TO_START, clip) > 0) clip.setStart(range.startContainer, range.startOffset);
  if (range.compareBoundaryPoints(Range.END_TO_END, clip) < 0) clip.setEnd(range.endContainer, range.endOffset);
  return clip.toString().trim();
}

/**
 * What the user highlighted, when every timeline row the selection actually
 * covers is an agent reply of one thread. A row the selection only touches at
 * its edge (triple-click ends at the start of the next block) is ignored; a
 * user message, tool row or other thread inside the selection, or a selection
 * outside the timeline, returns null so normal typing is untouched.
 */
export function selectionTarget(selection: Selection | null, doc: Document = document): SelectionTarget | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  const rows = Array.from(doc.querySelectorAll(ROW_SELECTOR)).filter(
    (row) => !row.parentElement?.closest(ROW_SELECTOR) && range.intersectsNode(row),
  );
  let threadId: string | null = null;
  const parts: string[] = [];
  for (const row of rows) {
    const text = textWithin(range, row, doc);
    if (text === "") continue;
    const rowThread = assistantRowThreadId(row.getAttribute("data-timeline-row-id"));
    if (rowThread === null || (threadId !== null && rowThread !== threadId)) return null;
    threadId = rowThread;
    parts.push(text);
  }
  if (threadId === null) return null;
  return { threadId, text: parts.join("\n\n") };
}

/** Markdown blockquote of the selection, clipped and with tidy blank lines. */
export function formatQuote(text: string, maxChars = MAX_QUOTE_CHARS): string {
  const normalized = text.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const chars = Array.from(normalized); // code points: never split an emoji
  const clipped = chars.length > maxChars ? `${chars.slice(0, maxChars).join("").trimEnd()}…` : normalized;
  return clipped
    .split("\n")
    .map((line) => (line.trim() === "" ? ">" : `> ${line.trimEnd()}`))
    .join("\n");
}

export interface DraftLike<M extends { to: number }> {
  text: string;
  mentions: readonly M[];
}

/**
 * The draft after appending the quote and the first typed character.
 * Trailing whitespace is dropped so the quote starts its own paragraph, but
 * never inside a mention: every existing mention keeps its exact range.
 */
export function appendQuote<M extends { to: number }>(
  current: DraftLike<M>,
  quote: string,
  firstChar: string,
): { text: string; mentions: M[] } {
  const trimmed = current.text.replace(/\s+$/u, "").length;
  const cut = Math.max(trimmed, ...current.mentions.map((mention) => mention.to));
  const base = current.text.slice(0, cut);
  const separator = base === "" ? "" : "\n\n";
  return { text: `${base}${separator}${quote}\n\n${firstChar}`, mentions: [...current.mentions] };
}
