/**
 * Record what each pi session costs.
 *
 * Each time the agent settles it appends the session's running totals (calls, tokens,
 * dollars, context size, models) to a JSON-lines file, <agent name>.jsonl: see meterFile
 * in ../lib/meter.mjs for where. The name is the herdr agent's, or session-<id> without
 * herdr.
 *
 * The model never sees it: no tool, no message, no prompt change. Nothing is limited by
 * it either; it only records. A problem here is written to stderr at most and never
 * disturbs the session.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { agentName } from "../lib/agent-name.mjs";
import { meterFile, recordMeter } from "../lib/meter.mjs";

export default function (pi: ExtensionAPI) {
  let name: string | undefined;
  let last: any;

  pi.on("session_start", async (_event: any, ctx: any) => {
    last = undefined;
    name = undefined;
    try {
      name = agentName() || `session-${ctx.sessionManager.getSessionId()}`;
    } catch (error: any) {
      process.stderr.write(`meter: could not name the session: ${error?.message ?? error}\n`);
    }
  });

  pi.on("agent_settled", async (_event: any, ctx: any) => {
    try {
      const session = ctx.sessionManager.getSessionId();
      name ??= agentName() || `session-${session}`;
      const record = recordMeter({
        file: meterFile(ctx.cwd, name),
        entries: ctx.sessionManager.getEntries(),
        session,
        agent: name,
        cwd: ctx.cwd,
        last,
      });
      if (record) last = record;
    } catch (error: any) {
      process.stderr.write(`meter: ${error?.message ?? error}\n`);
    }
  });
}
