import { expect, it } from "vitest";
import { groupInbox } from "../lib/inbox";

const base = { isHidden: false, isArchived: false, isUnread: false, hasPendingInteraction: false, indicator: "none", latestAttentionAt: 0 };

it("prioritizes requests over errors, keeps each thread once, and sorts by recency", () => {
  const done = { ...base, indicator: "unread-success", latestAttentionAt: 10 };
  const failed = { ...base, indicator: "unread-error" };
  const request = { ...failed, hasPendingInteraction: true };
  const waiting = { ...base, indicator: "waiting-for-input", latestAttentionAt: 1 };
  expect(groupInbox([done, failed, request, waiting])).toEqual([
    { label: "Ждут ответа", rows: [waiting, request] },
    { label: "Ошибки", rows: [failed] },
    { label: "Готово", rows: [done] },
  ]);
});

it("omits empty groups and ignores archived, hidden and read threads", () => {
  const unread = { ...base, isUnread: true };
  expect(groupInbox([base, unread, { ...unread, isHidden: true }, { ...unread, isArchived: true }]))
    .toEqual([{ label: "Готово", rows: [unread] }]);
});
