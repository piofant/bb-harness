// bb-plugin-list-limits — an overlay on bb's own thread list. A content script
// hides rows past a limit in every group (root threads in a section, children
// under a parent) and adds a «Показать ещё» button; nothing else changes.
import { useState } from "react";
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { InboxOverlay } from "./inbox";
import { CHANGE_EVENT, STORAGE_KEY, applyLimits, autoLoadMore, readLimits, removeLimits, restoreLoadMore, writeLimits, type Limits } from "@/lib/slim";

function Stepper({ label, value, onChange }: { label: string; value: number; onChange: (n: number) => void }) {
  return (
    <div className="flex items-center justify-between gap-3 py-1 text-sm">
      <span>{label}</span>
      <span className="flex items-center gap-2">
        <button type="button" aria-label={`${label}: меньше`} onClick={() => onChange(Math.max(1, value - 1))} className="size-7 rounded-md border border-border">−</button>
        <span className="w-6 text-center tabular-nums">{value}</span>
        <button type="button" aria-label={`${label}: больше`} onClick={() => onChange(Math.min(50, value + 1))} className="size-7 rounded-md border border-border">+</button>
      </span>
    </div>
  );
}

function LimitsSettings() {
  const [limits, setLimits] = useState<Limits>(() => readLimits(localStorage));
  const update = (next: Limits) => {
    setLimits(next);
    writeLimits(localStorage, next);
    window.dispatchEvent(new Event(CHANGE_EVENT));
  };
  return (
    <div className="max-w-sm">
      <Stepper label="Тредов в разделе" value={limits.group} onChange={(n) => update({ ...limits, group: n })} />
      <Stepper label="Дочерних у треда" value={limits.children} onChange={(n) => update({ ...limits, children: n })} />
    </div>
  );
}

export default definePluginApp((app) => {
  app.contentScripts.register({
    id: "list-limits",
    mount({ signal }) {
      const expanded = new Set<string>();
      let frame = 0;
      let busy = false;
      const observer = new MutationObserver(() => schedule());
      const watch = () =>
        observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-sidebar-thread-selected"] });
      const run = () => {
        frame = 0;
        if (signal.aborted || busy) return;
        busy = true;
        observer.disconnect();
        try {
          autoLoadMore(document, schedule);
          applyLimits(document, readLimits(localStorage), expanded, schedule);
        } finally {
          busy = false;
          watch();
        }
      };
      function schedule() {
        if (frame === 0 && !signal.aborted) frame = requestAnimationFrame(run);
      }
      const onChange = () => schedule();
      const onStorage = (e: StorageEvent) => {
        if (e.key === STORAGE_KEY) schedule();
      };
      window.addEventListener(CHANGE_EVENT, onChange);
      window.addEventListener("storage", onStorage);
      watch();
      schedule();
      const dispose = () => {
        observer.disconnect();
        if (frame !== 0) cancelAnimationFrame(frame);
        window.removeEventListener(CHANGE_EVENT, onChange);
        window.removeEventListener("storage", onStorage);
        removeLimits(document);
        restoreLoadMore(document);
      };
      signal.addEventListener("abort", dispose, { once: true });
      return dispose;
    },
  });
  app.slots.experimental_appOverlay({ id: "inbox", component: InboxOverlay });
  app.slots.settingsSection({
    id: "limits",
    title: "Лимиты списка",
    description: "Сколько строк видно в каждом разделе и у каждого родителя, остальные под «Показать ещё».",
    component: LimitsSettings,
  });
});
