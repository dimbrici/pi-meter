/**
 * Record what each pi session costs.
 *
 * Each time the agent settles it appends the session's running totals (calls, tokens,
 * dollars, context size, models) to a JSON-lines file, <agent name>.jsonl: see meterFile
 * in ../lib/meter.mjs for where. The name is pi's session name (`pi --name`, `/name`),
 * or session-<id> for a session without one.
 *
 * Opt-in step spans (see ../lib/spans.mjs): with PI_METER_SPANS_DIR set, or a meter-spans
 * folder in the pi agent dir, it also records one OpenTelemetry span per finished step
 * (session, agent run, turn, model call, tool call). They go to the OTLP endpoint named by
 * OTEL_EXPORTER_OTLP_ENDPOINT (or OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, with
 * OTEL_EXPORTER_OTLP_HEADERS), sent when the agent run ends and at shutdown; without an
 * endpoint, or when a send fails, they are appended to <dir>/<pid>-<session id>.otlp.jsonl,
 * one ExportTraceServiceRequest per line. A TRACEPARENT in the environment makes the
 * session join that trace. Off by default: nothing extra is registered and no file is written.
 *
 * For other extensions, with spans on: globalThis[Symbol.for("pi-meter.traceparent")] is a
 * function (toolCallId) => traceparent string | null. It names the open tool call's span
 * (the session span for an unknown call), and is null after shutdown, so a dispatch tool can
 * hand a worker the id of the call that started it, as the worker's TRACEPARENT.
 *
 * The model never sees it: no tool, no message, no prompt change. Nothing is limited by
 * it either; it only records. A problem here is written to stderr at most and never
 * disturbs the session.
 */

import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { createSink } from "../lib/export.mjs";
import { meterFile, recordMeter } from "../lib/meter.mjs";
import { headersFrom, serviceName, tracesUrl } from "../lib/otlp.mjs";
import { agentDir, createTracer, spansDir } from "../lib/spans.mjs";

export default function (pi: ExtensionAPI) {
	// The last record written, so that a turn with nothing new writes nothing.
	let last: any;

	// Spans are decided once, when pi loads the extension. The variable is set for the
	// process so helpers and subprocesses write into the same folder.
	const dir = spansDir(process.env, agentDir(), existsSync);
	if (dir) process.env.PI_METER_SPANS_DIR = dir;
	let tracer: any = null;
	let sink: any = null;
	if (dir) {
		(globalThis as any)[Symbol.for("pi-meter.traceparent")] = (toolCallId: string) =>
			tracer?.traceparentFor(toolCallId) ?? null;
	}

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
			// One file per process and session, so parallel workers never share one. It is the output
			// without an endpoint and the fallback with one.
			const file = join(dir, `${process.pid}-${session}.otlp.jsonl`);
			sink = createSink({
				url: tracesUrl(process.env),
				headers: headersFrom(process.env),
				serviceName: serviceName(process.env),
				appendLine: (line: string) => appendFileSync(file, `${line}\n`),
				fetch: (url: string, init: any) => globalThis.fetch(url, init),
				onError: (message: string) => process.stderr.write(`meter: span export failed, kept in ${file}: ${message}\n`),
			});
			tracer = createTracer({
				write: (span: unknown) => sink.add(span),
				now: Date.now,
				newId: (bytes: number) => randomBytes(bytes).toString("hex"),
				traceparent: process.env.TRACEPARENT,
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
		pi.on("agent_end", async () => {
			guard((t) => t.agentEnd());
			// Not awaited: the run is over, and the sink bounds and reports its own failures.
			void sink?.flush();
		});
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
			// pi awaits this handler on exit and on SIGTERM/SIGHUP; the sink's timeout bounds it.
			await sink?.flush();
		});
	}
}
