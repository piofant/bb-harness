// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  MAX_QUOTE_CHARS,
  appendQuote,
  assistantRowThreadId,
  assistantThreadId,
  focusAllowsCapture,
  formatQuote,
  isEditable,
  isPrintableKey,
  selectionTarget,
} from "../lib/select-reply";

const key = (over: Partial<Parameters<typeof isPrintableKey>[0]> = {}) => ({
  key: "a",
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  ...over,
});

describe("isPrintableKey", () => {
  it("accepts letters, digits, punctuation and Cyrillic", () => {
    for (const k of ["a", "Z", "7", "?", "ж", "Ё"]) expect(isPrintableKey(key({ key: k }))).toBe(true);
  });
  it("rejects modifiers, named keys, space, dead keys and IME composition", () => {
    expect(isPrintableKey(key({ ctrlKey: true }))).toBe(false);
    expect(isPrintableKey(key({ metaKey: true }))).toBe(false);
    expect(isPrintableKey(key({ altKey: true }))).toBe(false);
    expect(isPrintableKey(key({ key: "Enter" }))).toBe(false);
    expect(isPrintableKey(key({ key: "ArrowDown" }))).toBe(false);
    expect(isPrintableKey(key({ key: " " }))).toBe(false);
    expect(isPrintableKey(key({ key: "Dead" }))).toBe(false);
    expect(isPrintableKey(key({ isComposing: true }))).toBe(false);
    expect(isPrintableKey(key({ keyCode: 229 }))).toBe(false);
    expect(isPrintableKey(key({ defaultPrevented: true }))).toBe(false);
  });
  it("lets AltGr characters through (Ctrl+Alt on Windows)", () => {
    const altGr = key({ key: "@", ctrlKey: true, altKey: true, getModifierState: (k) => k === "AltGraph" });
    expect(isPrintableKey(altGr)).toBe(true);
  });
});

describe("isEditable", () => {
  it("detects text fields and contenteditable", () => {
    document.body.innerHTML =
      '<input id="t"><input id="c" type="checkbox"><textarea id="a"></textarea><div contenteditable="true"><p id="e">x</p></div><button id="b"></button>';
    const el = (id: string) => document.getElementById(id);
    expect(isEditable(el("t"))).toBe(true);
    expect(isEditable(el("c"))).toBe(false);
    expect(isEditable(el("a"))).toBe(true);
    expect(isEditable(el("e"))).toBe(true);
    expect(isEditable(el("b"))).toBe(false);
    expect(isEditable(null)).toBe(false);
  });
});

describe("focusAllowsCapture", () => {
  it("allows body and the timeline, refuses fields, menus, dialogs and other UI", () => {
    document.body.innerHTML = `
      <div data-page-scroll-viewport><button id="inTimeline">copy</button></div>
      <div role="menu"><button id="menuItem">x</button></div>
      <div role="dialog"><button id="dialogBtn">ok</button></div>
      <nav><button id="sidebar">thread</button></nav>
      <textarea id="field"></textarea>`;
    const el = (id: string) => document.getElementById(id);
    expect(focusAllowsCapture(document.body)).toBe(true);
    expect(focusAllowsCapture(null)).toBe(true);
    expect(focusAllowsCapture(el("inTimeline"))).toBe(true);
    expect(focusAllowsCapture(el("menuItem"))).toBe(false);
    expect(focusAllowsCapture(el("dialogBtn"))).toBe(false);
    expect(focusAllowsCapture(el("sidebar"))).toBe(false);
    expect(focusAllowsCapture(el("field"))).toBe(false);
  });
});

const A = (thread: string, item: string) => `${thread}:assistant:kind:assistant|turn:t1|parent:root|item:${item}`;

function timeline() {
  document.body.innerHTML = `
    <div data-timeline-row-id="${A("thr_a", "i1")}"><div data-markdown-preview><p id="a1">Первый ответ агента про плагины.</p></div></div>
    <div data-timeline-row-id="thr_a:user-seed:805"><p id="u1">Вопрос пользователя</p></div>
    <div data-timeline-row-id="${A("thr_a", "i2")}"><div data-markdown-preview><p id="a2">Второй ответ.</p></div></div>
    <div data-timeline-row-id="${A("thr_a", "i3")}"><div data-markdown-preview><p id="a3">Третий ответ.</p></div></div>
    <div data-timeline-row-id="thr_a:da0-t1:work-summary:thr_a:command:da0-i14"><p id="tool">Ran 3 commands</p></div>
    <div data-timeline-row-id="${A("thr_b", "i9")}"><p id="b1">Чужой тред.</p></div>
    <p id="outside">Вне ленты</p>`;
}

function select(fromId: string, toId: string, endAtStartOfTo = false) {
  const from = document.getElementById(fromId)!.firstChild!;
  const to = document.getElementById(toId)!.firstChild!;
  const range = document.createRange();
  range.setStart(from, 0);
  range.setEnd(to, endAtStartOfTo ? 0 : (to.textContent ?? "").length);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  return selection;
}

describe("selectionTarget", () => {
  it("returns the thread and text for a selection inside one agent reply", () => {
    timeline();
    expect(selectionTarget(select("a1", "a1"))).toEqual({
      threadId: "thr_a",
      text: "Первый ответ агента про плагины.",
    });
  });
  it("joins adjacent agent replies of the same thread", () => {
    timeline();
    expect(selectionTarget(select("a2", "a3"))).toEqual({ threadId: "thr_a", text: "Второй ответ.\n\nТретий ответ." });
  });
  it("refuses a selection that runs through a user message or a tool row", () => {
    timeline();
    expect(selectionTarget(select("a1", "a2"))).toBeNull();
    expect(selectionTarget(select("a3", "tool"))).toBeNull();
  });
  it("ignores a row the selection only touches at its start (triple-click)", () => {
    timeline();
    expect(selectionTarget(select("a1", "u1", true))).toEqual({
      threadId: "thr_a",
      text: "Первый ответ агента про плагины.",
    });
  });
  it("ignores user messages, other threads, text outside the timeline and empty selections", () => {
    timeline();
    expect(selectionTarget(select("u1", "u1"))).toBeNull();
    expect(selectionTarget(select("tool", "b1"))).toBeNull();
    expect(selectionTarget(select("outside", "outside"))).toBeNull();
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    expect(selectionTarget(selection)).toBeNull();
    expect(selectionTarget(null)).toBeNull();
  });
  it("reads the thread id only from agent-reply rows", () => {
    timeline();
    expect(assistantThreadId(document.getElementById("a1"))).toBe("thr_a");
    expect(assistantThreadId(document.getElementById("u1"))).toBeNull();
    expect(assistantThreadId(document.getElementById("tool"))).toBeNull();
    expect(assistantThreadId(null)).toBeNull();
    expect(assistantRowThreadId("thr_a:assistant:kind:tool|turn:t1")).toBeNull();
  });
});

describe("formatQuote", () => {
  it("prefixes every line and keeps paragraph breaks inside one quote", () => {
    expect(formatQuote("строка 1\n\n\n\nстрока 2  \r\nстрока 3")).toBe(
      "> строка 1\n>\n> строка 2\n> строка 3",
    );
  });
  it("clips long selections with an ellipsis", () => {
    const quote = formatQuote("x".repeat(MAX_QUOTE_CHARS + 50));
    expect(quote.endsWith("…")).toBe(true);
    expect(quote.length).toBe(2 + MAX_QUOTE_CHARS + 1);
  });
  it("never splits an emoji when clipping", () => {
    const quote = formatQuote("😀".repeat(5), 3);
    expect(quote).toBe("> 😀😀😀…");
  });
});

describe("appendQuote", () => {
  it("starts an empty draft with the quote and the typed character", () => {
    expect(appendQuote({ text: "", mentions: [] }, "> q", "Н")).toEqual({
      text: "> q\n\nН",
      mentions: [],
    });
  });
  it("keeps existing text and its mentions, adding a paragraph break", () => {
    const mention = { from: 0, to: 4, label: "file" };
    expect(appendQuote({ text: "file про это  \n", mentions: [mention] }, "> q", "и")).toEqual({
      text: "file про это\n\n> q\n\nи",
      mentions: [mention],
    });
  });
  it("never trims inside a mention range", () => {
    const pill = { from: 3, to: 5, label: "x" };
    expect(appendQuote({ text: "abc  ", mentions: [pill] }, "> q", "z")).toEqual({
      text: "abc  \n\n> q\n\nz",
      mentions: [pill],
    });
  });
});
