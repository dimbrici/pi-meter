/**
 * Record what each pi session costs.
 *
 * Each time the agent settles it appends the session's running totals (calls, tokens,
 * dollars, context size, models) to a JSON-lines file, <agent name>.jsonl: see meterFile
 * in ../lib/meter.mjs for where. The name is pi's session name (`pi --name`, `/name`),
 * or session-<id> for a session without one.
 *
 * The model never sees it: no tool, no message, no prompt change. Nothing is limited by
 * it either; it only records. A problem here is written to stderr at most and never
 * disturbs the session.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { meterFile, recordMeter } from "../lib/meter.mjs";

export default function (pi: ExtensionAPI) {
	// The last record written, so that a turn with nothing new writes nothing.
	let last: any;

	pi.on("session_start", async () => {
		last = undefined;
	});

	pi.on("agent_settled", async (_event: any, ctx: any) => {
		try {
			const session = ctx.sessionManager.getSessionId();
			// Read every time: a session can be named or renamed part way.
			const name = ctx.sessionManager.getSessionName() || `session-${session}`;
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
