// Diagnostics channel: the overlay reports why it skipped a keystroke so a
// failure in a client without devtools at hand (e.g. bb desktop) shows
// up in the server log. Reason codes and element shapes only, never the key.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const value = z.union([z.string().max(300), z.number(), z.boolean(), z.null()]);

export const rpcContract = defineRpcContract({
  "diag.report": {
    input: z
      .object({
        event: z.string().max(40),
        detail: z.record(z.string().max(40), value).refine((d) => Object.keys(d).length <= 20),
      })
      .strict(),
    output: z.object({ ok: z.boolean() }),
  },
});
