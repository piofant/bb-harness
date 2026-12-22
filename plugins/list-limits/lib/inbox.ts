interface Attention {
  isHidden: boolean;
  isArchived: boolean;
  isUnread: boolean;
  hasPendingInteraction: boolean;
  indicator: string;
  latestAttentionAt: number;
}

export function groupInbox<T extends Attention>(threads: readonly T[]) {
  const groups = ["Ждут ответа", "Ошибки", "Готово"].map(label => ({ label, rows: [] as T[] }));
  for (const thread of threads) {
    if (thread.isHidden || thread.isArchived) continue;
    if (thread.hasPendingInteraction || thread.indicator === "waiting-for-input") {
      groups[0].rows.push(thread);
    } else if (thread.indicator === "unread-error" || (thread.isUnread && thread.indicator === "queued-failed")) {
      groups[1].rows.push(thread);
    } else if (thread.isUnread || thread.indicator === "unread-success") {
      groups[2].rows.push(thread);
    }
  }
  for (const group of groups) group.rows.sort((a, b) => b.latestAttentionAt - a.latestAttentionAt);
  return groups.filter(group => group.rows.length > 0);
}
