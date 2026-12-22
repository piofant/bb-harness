import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const decideInput = z
  .object({
    text: z.string().min(1).max(200_000),
    scope: z.enum(["new-thread", "thread"]),
    currentProvider: z.string().nullable(),
    threadId: z.string().nullable(),
  })
  .strict();

const choice = z.object({
  providerId: z.string(),
  model: z.string(),
  reasoningLevel: z.string().optional(),
  label: z.string(),
});

export const decision = z.object({
  /** Pass back to `confirm` (or `spawn`) once the message is sent, to label it in the timeline. */
  id: z.string(),
  choice: choice.nullable(),
  difficulty: z.number().nullable(),
  kind: z.enum(["code", "text", "other"]).nullable(),
  reason: z.string(),
  source: z.enum(["explicit", "classifier", "heuristic", "skipped"]),
});

// The new-thread request the app builds from the draft and pickers. bb validates it again in spawn.
export const spawnInput = z
  .object({
    projectId: z.string().min(1),
    environment: z.record(z.string(), z.unknown()),
    providerId: z.string().min(1),
    model: z.string().min(1),
    reasoningLevel: z.string().min(1).optional(),
    permissionMode: z.enum(["accept-edits", "auto", "full"]).optional(),
    serviceTier: z.string().min(1).optional(),
    input: z.array(z.record(z.string(), z.unknown())).min(1),
    decisionId: z.string().optional(),
  })
  .strict();

const pickLabel = z.object({
  decidedAt: z.number(),
  sentAt: z.number(),
  providerId: z.string(),
  model: z.string(),
  reasoningLevel: z.string().optional(),
  difficulty: z.number().nullable(),
  reason: z.string(),
  source: z.string(),
});

export const rpcContract = defineRpcContract({
  decide: { input: decideInput, output: decision },
  spawn: { input: spawnInput, output: z.object({ threadId: z.string() }) },
  confirm: { input: z.object({ id: z.string(), threadId: z.string() }).strict(), output: z.object({ ok: z.boolean() }) },
  labels: { input: z.object({ threadId: z.string() }).strict(), output: z.array(pickLabel) },
});
