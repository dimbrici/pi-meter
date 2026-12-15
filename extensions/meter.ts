/**
 * Record what each pi session costs.
 *
 * Each time the agent settles it appends the session's running totals (calls, tokens,
 * dollars, context size, models) to a JSON-lines file, <agent name>.jsonl: see meterFile
 * in ../lib/meter.mjs for where. The name is pi's session name (`pi --name`, `/name`),
 * or session-<id> for a session without one.
 *
 * Opt-in step spans (see ../lib/spans.mjs): with PI_METER_SPANS_DIR set, or a meter-spans
 * folder in the pi agent dir, it also appends one span per finished step (session, agent
 * run, turn, model call, tool call) to <dir>/<pid>-<session id>.spans.jsonl. Off by
 * default: nothing extra is registered and no extra file is written.
 *
 * The model never sees it: no tool, no message, no prompt change. Nothing is limited by
 * it either; it only records. A problem here is written to stderr at most and never
 * disturbs the session.
 */

import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { meterFile, recordMeter } from "../lib/meter.mjs";
import { agentDir, createTracer, spansDir } from "../lib/spans.mjs";

export default function (pi: ExtensionAPI) {
	// The last record written, so that a turn with nothing new writes nothing.
	let last: any;

	// Spans are decided once, when pi loads the extension. The variable is set for the
	// process so helpers and subprocesses write into the same folder.
	const dir = spansDir(process.env, agentDir(), existsSync);
	if (dir) process.env.PI_METER_SPANS_DIR = dir;
	let tracer: any = null;

	/** Run a tracer call; on any error stop spans for this session and carry on. */
	const guard = (fn: (t: any) => void) => {
		if (!tracer) return;
		try {
			fn(tracer);
		} catch {
			tracer = null;
		}
	};

	pi.on("session_start", async (_event: any, ctx: any) => {
		last = undefined;
		if (!dir) return;
		try {
			const session = ctx.sessionManager.getSessionId();
			mkdirSync(dir, { recursive: true });
			const file = join(dir, `${process.pid}-${session}.spans.jsonl`);
			tracer = createTracer({
				write: (line: string) => appendFileSync(file, `${line}\n`),
				now: Date.now,
				newId: (bytes: number) => randomBytes(bytes).toString("hex"),
			});
			// The session span is written once, so it carries the name the session has now; a later
			// rename shows in the records, which read the name every time.
			const name = ctx.sessionManager.getSessionName?.() || `session-${session}`;
			tracer.sessionStart({ sessionId: session, name, cwd: ctx.cwd });
		} catch (error: any) {
			tracer = null;
			process.stderr.write(`meter: spans are off for this session: ${error?.message ?? error}\n`);
		}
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
	if (dir) {
		pi.on("agent_start", async () => guard((t) => t.agentStart()));
		pi.on("agent_end", async () => guard((t) => t.agentEnd()));
		pi.on("turn_start", async (event: any) => guard((t) => t.turnStart({ turnIndex: event?.turnIndex })));
		pi.on("turn_end", async () => guard((t) => t.turnEnd()));
		pi.on("before_provider_request", async () => guard((t) => t.providerRequest()));
		pi.on("message_end", async (event: any) => {
			if (event?.message?.role === "assistant") guard((t) => t.assistantEnd(event.message));
		});
		pi.on("tool_execution_start", async (event: any) => guard((t) => t.toolStart(event ?? {})));
		pi.on("tool_execution_end", async (event: any) => guard((t) => t.toolEnd(event ?? {})));
		pi.on("session_shutdown", async () => {
			guard((t) => t.shutdown());
			tracer = null;
		});
	}
}
