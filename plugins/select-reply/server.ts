// Ответ по выделению works in the frontend; the server only receives
// diagnostics (why a keystroke was skipped) and writes them to the bb log.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { rpcContract } from "./contract";

export { rpcContract };

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("loaded");
  bb.rpc.register(rpcContract, {
    "diag.report": ({ event, detail }) => {
      bb.log.info(`diag ${event} ${JSON.stringify(detail)}`);
      return { ok: true };
    },
  });
}
