// Display helpers for the «Контекст» panel (pure, unit-tested).

function decimal(value: number): string {
  return value.toFixed(1).replace(/\.0$/, "").replace(".", ",");
}

/** 850 · 5,6K · 148K · 1M · 1,2M; negative values get a real minus sign. */
export function formatTokens(n: number): string {
  const sign = n < 0 ? "−" : "";
  const a = Math.abs(n);
  if (a < 1000) return sign + String(Math.round(a));
  if (a < 9_950) return sign + decimal(a / 1000) + "K";
  if (a < 999_500) return sign + String(Math.round(a / 1000)) + "K";
  const m = a / 1_000_000;
  return sign + (m < 9.95 ? decimal(m) : String(Math.round(m))) + "M";
}

/** +12K / −5K / 0 */
export function formatGrowth(n: number): string {
  if (n === 0) return "0";
  return (n > 0 ? "+" : "") + formatTokens(n);
}

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} с`;
  const min = Math.round(s / 60);
  if (min < 60) return `${min} мин`;
  const h = Math.floor(min / 60);
  const rest = min % 60;
  return rest ? `${h} ч ${rest} мин` : `${h} ч`;
}

/** HH:MM in the viewer's timezone, or null for a missing/invalid timestamp. */
export function formatClock(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
}

/** Russian plural: plural(5, ["вызов", "вызова", "вызовов"]) → "вызовов". */
export function plural(n: number, forms: readonly [string, string, string]): string {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return forms[2];
  if (b === 1) return forms[0];
  if (b >= 2 && b <= 4) return forms[1];
  return forms[2];
}

/** Turn end status in Russian; a normal completion (or an unknown status) shows nothing. */
export function turnStatusLabel(status: string | null): string | null {
  if (status === "interrupted") return "прерван";
  if (status === "failed") return "ошибка";
  return null;
}

const CATEGORY_RU: Record<string, string> = {
  "system prompt": "Системный промпт",
  "system tools": "Системные инструменты",
  "mcp tools": "MCP-инструменты",
  "custom agents": "Агенты",
  "memory files": "Файлы памяти",
  skills: "Скиллы",
  messages: "Сообщения",
  "autocompact buffer": "Буфер автосжатия",
  "free space": "Свободно",
};

export function categoryLabel(label: string): string {
  const deferred = /^(.*?)\s*\(deferred\)\s*$/i.exec(label);
  const base = (deferred ? deferred[1]! : label).trim();
  const ru = CATEGORY_RU[base.toLowerCase()] ?? base;
  return deferred ? `${ru} (отложено)` : ru;
}
