import { test } from "node:test";
import assert from "node:assert/strict";
import { cloudQuotaWindows, withoutAcpLogin } from "../quota.ts";

const weeklyReset = "2026-12-03T15:25:50Z";
const fiveHourReset = "2026-11-26T20:25:50Z";
const summary = {
  groups: [
    {
      displayName: "Gemini Models",
      buckets: [
        { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.748784, resetTime: weeklyReset },
        { bucketId: "gemini-5h", window: "5h", remainingFraction: 0, resetTime: fiveHourReset },
      ],
    },
    {
      displayName: "Claude and GPT models",
      buckets: [
        { bucketId: "3p-5h", window: "5h", remainingFraction: 1 },
      ],
    },
  ],
};

test("cloudQuotaWindows: uses the Gemini weekly and five-hour buckets from Google", () => {
  assert.deepEqual(cloudQuotaWindows(summary), [
    { id: "gemini-weekly", kind: "custom", label: "7d", usedPercent: 25, resetsAt: weeklyReset, model: "gemini" },
    { id: "gemini-5h", kind: "custom", label: "5h", usedPercent: 100, resetsAt: fiveHourReset, model: "gemini" },
  ]);
});

test("cloudQuotaWindows: a reset time without a fraction means the quota is exhausted", () => {
  const exhausted = {
    groups: [{ buckets: [{ bucketId: "gemini-5h", window: "5h", resetTime: fiveHourReset }] }],
  };
  assert.equal(cloudQuotaWindows(exhausted)[0]?.usedPercent, 100);
});

test("cloudQuotaWindows: explicit unused quota may have no reset, but missing Gemini data gives no windows", () => {
  const unused = {
    groups: [{ buckets: [{ bucketId: "gemini-weekly", window: "weekly", remainingFraction: 1 }] }],
  };
  assert.deepEqual(cloudQuotaWindows(unused), [
    { id: "gemini-weekly", kind: "custom", label: "7d", usedPercent: 0, resetsAt: null, model: "gemini" },
  ]);
  assert.deepEqual(cloudQuotaWindows({ groups: [summary.groups[1]] }), []);
  assert.deepEqual(cloudQuotaWindows({ groups: {} }), []);
  assert.deepEqual(cloudQuotaWindows(null), []);
});

const notInstalled = { ok: false, error: "not_installed", accountEmail: null, planLabel: null, windows: [] };

test("withoutAcpLogin: a host with the ACP server but no login is signed out, not uninstalled", () => {
  assert.deepEqual(withoutAcpLogin(notInstalled, true), { ...notInstalled, error: "unauthenticated" });
});

test("withoutAcpLogin: keeps not_installed without the ACP server and other errors as they are", () => {
  assert.deepEqual(withoutAcpLogin(notInstalled, false), notInstalled);
  const notRunning = { ...notInstalled, error: "Antigravity language server is not running.", accountEmail: "a@b.c" };
  assert.deepEqual(withoutAcpLogin(notRunning, true), notRunning);
});
