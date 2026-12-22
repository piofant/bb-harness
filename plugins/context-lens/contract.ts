// RPC contract shared by server.ts (handlers) and app.tsx (live query).
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const n = z.number();
const nn = z.number().nullable();

const categorySchema = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.string(),
  tokens: n,
  entryCount: n,
  entries: z.array(z.object({ label: z.string(), tokens: n })),
  restTokens: n,
});

export const summarySchema = z.object({
  /** false when one pass hit its page cap: the rest of the history comes on the next call. */
  complete: z.boolean(),
  lastSeq: n,
  events: n,
  header: z.object({
    usedTokens: nn,
    windowTokens: nn,
    percent: nn,
    autoCompactAtTokens: nn,
    estimated: z.boolean(),
  }),
  snapshot: z
    .object({
      capturedAt: z.string().nullable(),
      model: z.string().nullable(),
      usedTokens: nn,
      contextWindowTokens: nn,
      autoCompactAtTokens: nn,
      categories: z.array(categorySchema),
      stale: z.boolean(),
    })
    .nullable(),
  turns: z.array(
    z.object({
      turnId: z.string(),
      prompt: z.string().nullable(),
      startedAt: nn,
      durationMs: nn,
      running: z.boolean(),
      status: z.string().nullable(),
      growth: nn,
      growthApprox: z.boolean(),
      compacted: z.boolean(),
      compactedFrom: nn,
      compactedTo: nn,
      calls: n,
    }),
  ),
  turnsTotal: n,
  tools: z.object({
    totalCalls: n,
    subagentCalls: n,
    totalTokens: n,
    groups: z.array(z.object({ tool: z.string(), count: n, tokens: n })),
    moreGroups: n,
    top: z.array(z.object({ tool: z.string(), title: z.string(), tokens: n, measured: z.boolean() })),
  }),
  skills: z.object({
    loaded: z.array(z.object({ name: z.string(), count: n })),
    loadedTotal: n,
    listedCount: nn,
    listedTokens: nn,
  }),
});

export type ContextSummary = z.infer<typeof summarySchema>;

export const rpcContract = defineRpcContract({
  "context.analyze": {
    input: z.object({ threadId: z.string().max(200).regex(/^thr_[a-z0-9]+$/) }).strict(),
    output: summarySchema,
  },
});
