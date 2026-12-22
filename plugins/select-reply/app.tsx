// Ответ по выделению: select text in an agent reply and just start typing.
// The quote and the typed character go into that thread's composer, which
// takes focus, so the rest of the comment lands there too. No clicks.
//
// bb 0.50 already offers "Add to chat" in the selection menu; this plugin only
// removes the click. It is app-wide (experimental_appOverlay) because the
// keystroke happens outside any composer.
import { useEffect, useRef } from "react";
import { definePluginApp, useComposers, useRpc } from "@get-bb/plugin-sdk/app";
import type { PluginComposerApi } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./contract";
import {
  appendQuote,
  focusAllowsCapture,
  formatQuote,
  isEditable,
  isPrintableKey,
  selectionTarget,
} from "./lib/select-reply";

function threadComposer(
  composers: readonly PluginComposerApi[],
  threadId: string,
): PluginComposerApi | null {
  return (
    composers.find(
      (composer) => composer.scope.kind === "thread" && composer.scope.threadId === threadId,
    ) ?? null
  );
}

type Detail = Record<string, string | number | boolean | null>;

/** Shape of an element for diagnostics: tag, role and where it sits. Never text. */
function describeElement(element: Element | null): string {
  if (!element) return "null";
  const role = element.getAttribute("role");
  const where = element.closest("[data-timeline-row-id]")
    ? "row"
    : element.closest("[data-page-scroll-viewport]")
      ? "viewport"
      : element.closest("[data-app-composer-role]")
        ? "composer"
        : "other";
  const marks = Array.from(element.attributes)
    .map((attribute) => attribute.name)
    .filter((name) => name.startsWith("data-") || name === "tabindex" || name === "contenteditable")
    .slice(0, 5)
    .join(",");
  return `${element.tagName}${role ? `[${role}]` : ""}@${where}{${marks}}`.slice(0, 200);
}

/** Kinds of timeline rows the selection touches, e.g. "assistant:thr_x,user:thr_x". Never text. */
function describeRows(selection: Selection | null): string {
  if (!selection || selection.rangeCount === 0) return "";
  const range = selection.getRangeAt(0);
  return Array.from(document.querySelectorAll("[data-timeline-row-id]"))
    .filter((row) => !row.parentElement?.closest("[data-timeline-row-id]") && range.intersectsNode(row))
    .slice(0, 6)
    .map((row) => {
      const id = row.getAttribute("data-timeline-row-id") ?? "";
      const [thread, role] = id.split(":");
      const kind =
        role === "assistant"
          ? id.includes(":kind:assistant|")
            ? "assistant"
            : "assistant-other"
          : id.includes(":user-seed:")
            ? "user"
            : id.includes(":work-summary:")
              ? "work"
              : "other";
      return `${kind}:${thread}`;
    })
    .join(",")
    .slice(0, 300);
}

function SelectReplyOverlay() {
  const composers = useComposers();
  const latest = useRef(composers);
  latest.current = composers;
  const rpc = useRpc<typeof rpcContract>();
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;

  useEffect(() => {
    let debugOn = false;
    try {
      debugOn = localStorage.getItem("select-reply:debug") === "1";
    } catch {
      debugOn = false;
    }
    const client = /Electron/i.test(navigator.userAgent) ? "desktop" : "web";
    let lastReport = 0;
    // Temporary diagnostics: why a keystroke over a selection was skipped.
    const report = (event: string, detail: Detail) => {
      if (debugOn) console.info("[select-reply]", event, detail);
      const now = Date.now();
      if (event !== "mounted" && now - lastReport < 400) return;
      lastReport = now;
      rpcRef.current.call("diag.report", { event, detail: { client, ...detail } }).catch(() => undefined);
    };
    report("mounted", {
      platform: navigator.platform.slice(0, 40),
      composers: latest.current.map((c) => c.scope.kind).join(",").slice(0, 200),
    });

    const onKeyDown = (event: KeyboardEvent) => {
      const selection = window.getSelection();
      const hasSelection = !!selection && !selection.isCollapsed;
      const path = event.composedPath();
      const origin = path[0] instanceof Element ? path[0] : null;
      // Reported only while some text is selected; the key itself is never sent.
      const skip = (reason: string, extra: Detail = {}) => {
        if (!hasSelection) return;
        report("skip", {
          reason,
          keyKind: [...event.key].length === 1 ? "char" : event.key.slice(0, 20),
          meta: event.metaKey,
          ctrl: event.ctrlKey,
          alt: event.altKey,
          composing: event.isComposing,
          keyCode: event.keyCode,
          prevented: event.defaultPrevented,
          active: describeElement(document.activeElement),
          origin: describeElement(origin),
          rows: describeRows(selection),
          ...extra,
        });
      };
      if (!isPrintableKey(event)) return skip("not-printable");
      if (origin && isEditable(origin)) return skip("editable-origin");
      if (!focusAllowsCapture(document.activeElement)) return skip("focus");
      const target = selectionTarget(selection);
      if (debugOn) console.info("[select-reply] key", event.key, document.activeElement?.tagName, target?.threadId ?? null);
      if (target === null) return skip("no-target");
      const composer = threadComposer(latest.current, target.threadId);
      if (composer === null) {
        return skip("no-composer", {
          composers: latest.current
            .map((c) => (c.scope.kind === "thread" ? `thread:${c.scope.threadId}` : c.scope.kind))
            .join(",")
            .slice(0, 200),
          target: target.threadId,
        });
      }
      event.preventDefault();
      event.stopPropagation();
      const quote = formatQuote(target.text);
      try {
        composer.replace((current) => appendQuote(current, quote, event.key));
        selection?.removeAllRanges();
        composer.focus();
        report("ok", { target: target.threadId });
      } catch (error) {
        report("error", { message: String(error instanceof Error ? error.message : error).slice(0, 200) });
        console.warn("[select-reply] could not write to the composer", error);
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, []);

  return null;
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({ id: "select-reply", component: SelectReplyOverlay });
});
