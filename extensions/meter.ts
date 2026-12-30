/**
 * Record what each pi session costs.
 *
 * When a turn ends, the agent settles, a compaction ends, the session tree changes, or the
 * session shuts down it appends the session's running totals (calls, tokens, dollars, context
 * size, models) to a JSON-lines file, <agent name>.jsonl, when there is something new: see
 * meterFile in ../lib/meter.mjs for where. A session in a linked git worktree records into
 * the matching folder in the main checkout, so its record stays when the worktree is removed.
 * The name is pi's session name (`pi --name`, `/name`), or session-<id> for a session without
 * one.
 *
 * Opt-in step spans (see ../lib/spans.mjs): with PI_METER_SPANS_DIR set, or a meter-spans
 * folder in the pi agent dir, it also records one OpenTelemetry span per finished step
 * (session, agent run, turn, model call, tool call); a compaction's summary call is a model
 * call too. They go to the OTLP endpoint named by
 * OTEL_EXPORTER_OTLP_ENDPOINT (or OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, with
 * OTEL_EXPORTER_OTLP_HEADERS), sent when the agent run ends and at shutdown. Until they are
 * accepted, and without an endpoint for good, they are in <dir>/<pid>-<session id>.otlp.jsonl,
 * one ExportTraceServiceRequest per line, written when the step ends; that file is also the send
 * queue (../lib/flush.mjs). Off by default: no span is recorded and no span file is written.
 *
 * One folder is one trial, and its trace-context file holds the trial's trace context, so
 * every session in the folder joins one trace and no other program needs to know about
 * pi-meter. The file wins. Without one, the first session writes one naming its own session
 * span, so later sessions become children of that session. A TRACEPARENT in the environment
 * is used only while the folder has no trace-context (the claimed file then carries its trace
 * id). An eval runner can write the file first, with its own root span (openTrial in
 * ../lib/trial.mjs), and send saved files later with `pi-meter flush` (../bin/pi-meter.mjs).
 * A session claims the folder before reading it, so two sessions starting together still
 * end up in one trace.
 *
 * Every request also carries the labels in OTEL_RESOURCE_ATTRIBUTES and what the whole run
 * used so far, over all its sessions (../lib/totals.mjs): cost and tokens from the session
 * entries, less what each session started with, and model calls, tool errors and waiting
 * seconds from the finished spans.
 *
 * A runner can also write a pi-meter.json settings file (../lib/config.mjs) for sessions that
 * do not inherit its environment, such as workers in terminal panes or inside a container.
 * Its values win over the environment, and a TRACEPARENT in it is the trial: every session
 * hangs under it and the folder is not claimed.
 *
 * The model never sees it: no tool, no message, no prompt change. Nothing is limited by
 * it either; it only records. A problem here is written to stderr at most and never
 * disturbs the session.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { configPaths, readConfig } from "../lib/config.mjs";
import type { Sink } from "../lib/export.mjs";
import { createSink } from "../lib/export.mjs";
import { SPAN_FILE_SUFFIX } from "../lib/flush.mjs";
import type { Meter, MeterEntry, MeterMessage, MeterRecord } from "../lib/meter.mjs";
import { meterFile, meterOf, recordMeter } from "../lib/meter.mjs";
import { headersFrom, resourceFrom, tracesUrl } from "../lib/otlp.mjs";
import type { ProxyHandle } from "../lib/proxy.mjs";
import { COMMANDCODE_PROVIDER, proxyEnabled, readProxyLog, restoreParentProxyBase, startProxy } from "../lib/proxy.mjs";
import type { Tracer } from "../lib/spans.mjs";
import { agentDir, createTracer, joinTrial, spansDir } from "../lib/spans.mjs";
import type { SessionTotals } from "../lib/totals.mjs";
import { sessionTotals } from "../lib/totals.mjs";
import { createComplete } from "../lib/trial.mjs";

export default function (pi: ExtensionAPI) {
	const errorDetail = (error: unknown): unknown => {
		if (error !== null && (typeof error === "object" || typeof error === "function") && "message" in error) {
			return error.message ?? error;
		}
		return error;
	};

	// The last record written, so that a turn with nothing new writes nothing.
	let last: Meter | MeterRecord | undefined;
	const proxyOn = proxyEnabled(process.env);
	if (!proxyOn) restoreParentProxyBase(process.env);
	let proxy: ProxyHandle | null = null;
	let proxyReady: Promise<void> | undefined;
	let proxyLogFile = process.env.PI_METER_PROXY_LOG || meterFile(process.cwd(), "proxy");
	const proxyNoticed = new Set<string>();
	let proxyFailure = "";
	if (proxyOn) {
		proxyReady = startProxy({ env: process.env, logFile: proxyLogFile })
			.then((handle) => {
				proxy = handle;
			})
			.catch((error: unknown) => {
				proxyFailure = error instanceof Error ? error.message : String(error);
			});
	}

	// Spans are decided once, when pi loads the extension. A pi-meter.json settings file wins
	// over the environment (see ../lib/config.mjs). The variable is set for the process so
	// helpers and subprocesses write into the same folder.
	const config = readConfig(configPaths(process.env, agentDir(), homedir()), (path: string) =>
		readFileSync(path, "utf8"),
	);
	const env = { ...process.env, ...config };
	const dir = spansDir(env, agentDir(), existsSync);
	if (dir) process.env.PI_METER_SPANS_DIR = dir;
	let tracer: Tracer | null = null;
	let sink: Sink | null = null;
	let own: SessionTotals | null = null;

	/** Run a tracer call; on any error stop spans for this session and carry on. */
	const guard = (fn: (t: Tracer) => void) => {
		if (!tracer) return;
		try {
			fn(tracer);
		} catch {
			tracer = null;
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		let base = meterOf([]);
		try {
			// A resumed session starts with what it already has; only new work records a line.
			base = meterOf(ctx?.sessionManager?.getEntries?.() ?? []);
			last = base;
		} catch {
			last = undefined;
		}
		own = null;
		if (proxyReady) await proxyReady;
		try {
			const session = ctx?.sessionManager?.getSessionId?.();
			if (proxyOn && !process.env.PI_METER_PROXY_LOG && typeof ctx?.cwd === "string") {
				proxyLogFile = meterFile(ctx.cwd, "proxy");
			}
			if (proxy) {
				proxy.setLogFile(proxyLogFile);
				if (session !== undefined && session !== null) proxy.setSessionId(session);
				proxy.setModelRegistry(ctx?.modelRegistry ?? null);
			}
			if (proxyOn) {
				const key = session ?? "unknown";
				if (!proxyNoticed.has(key) && !modelPointsAtProxy(ctx?.model, proxy)) {
					proxyNoticed.add(key);
					try {
						ctx?.ui?.notify?.(
							proxyFailure
								? `pi-meter: the metering proxy did not start (${proxyFailure}); background calls are not metered.`
								: "pi-meter: selected model does not use the proxy; pi-meter must be listed before pi-commandcode-provider in extension load order so background calls are metered.",
							"warning",
						);
					} catch {}
				}
			}
		} catch {}
		if (!dir) return;
		try {
			const session = ctx.sessionManager.getSessionId();
			mkdirSync(dir, { recursive: true });
			// One file per process and session, so parallel workers never share one. It holds what was
			// not delivered: everything without an endpoint.
			const file = join(dir, `${process.pid}-${session}${SPAN_FILE_SUFFIX}`);
			// A TRACEPARENT from the settings file is the trial: hang under it. Otherwise claim the
			// trial folder or join the session that did (see joinTrial); the folder's trace-context
			// wins over an inherited TRACEPARENT.
			const newId = (bytes: number) => randomBytes(bytes).toString("hex");
			const trial = joinTrial({
				dir,
				given: config.TRACEPARENT,
				inherited: process.env.TRACEPARENT,
				newId,
				createExclusive: createComplete,
				readFile: (p: string) => readFileSync(p, "utf8"),
			});
			const totals = sessionTotals({
				dir,
				id: `${process.pid}-${session}-${trial.sessionSpanId}`,
				traceId: trial.traceId,
				base,
			});
			own = totals;
			const exportSink = createSink({
				file,
				url: tracesUrl(env),
				headers: headersFrom(env),
				resource: resourceFrom(env),
				fetch: (url: string, init: RequestInit) => globalThis.fetch(url, init),
				onError: (message: string) => process.stderr.write(`meter: span export failed, kept in ${file}: ${message}\n`),
			});
			sink = exportSink;
			const created = createTracer({
				write: (span) => {
					totals.add(span);
					exportSink.add(span);
				},
				now: Date.now,
				newId,
				...trial,
			});
			tracer = created;
			// The session span is written once, so it carries the name the session has now; a later
			// rename shows in the records, which read the name every time.
			const name = ctx.sessionManager.getSessionName?.() || `session-${session}`;
			created.sessionStart({ sessionId: session, name, cwd: ctx.cwd });
		} catch (error) {
			tracer = null;
			process.stderr.write(`meter: spans are off for this session: ${errorDetail(error)}\n`);
		}
	});

	/** Entries plus an ending message pi has not stored yet, unless the entries already hold it. */
	const withEnding = (entries: readonly MeterEntry[], message?: MeterMessage): readonly MeterEntry[] =>
		message !== undefined &&
		message !== null &&
		!entries.some((entry) => entry?.type === "message" && entry.message === message)
			? [...entries, { type: "message", message }]
			: entries;

	/**
	 * Bring the run totals up to date from the session's entries. pi emits message_end before
	 * storing the message, so count that ending message too unless the entries already hold it.
	 */
	const updateTotals = (ctx: ExtensionContext, message?: MeterMessage) => {
		try {
			const listed = ctx?.sessionManager?.getEntries?.() ?? [];
			const entries: readonly MeterEntry[] = Array.isArray(listed) ? listed : [];
			if (!own) return;
			own.setMeter(meterOf(withEnding(entries, message)));
		} catch {}
	};

	/** Append the session's record when its totals changed; never disturb the session. */
	const recordSession = (ctx: ExtensionContext, message?: MeterMessage) => {
		if (!ctx) return;
		try {
			const session = ctx.sessionManager.getSessionId();
			// Read every time: a session can be named or renamed part way.
			const name = ctx.sessionManager.getSessionName() || `session-${session}`;
			const listed = ctx.sessionManager.getEntries();
			const entries: readonly MeterEntry[] = Array.isArray(listed) ? listed : [];
			const proxyCalls = proxyOn ? readProxyLog(proxyLogFile).filter((call) => call.sessionId === session) : [];
			const record = recordMeter({
				file: meterFile(ctx.cwd, name),
				entries: withEnding(entries, message),
				session,
				agent: name,
				cwd: ctx.cwd,
				last,
				proxyCalls,
			});
			if (record) last = record;
		} catch (error) {
			process.stderr.write(`meter: ${errorDetail(error)}\n`);
		}
	};

	pi.on("agent_settled", async (_event, ctx) => {
		updateTotals(ctx);
		recordSession(ctx);
	});
	pi.on("session_tree", async (_event, ctx) => {
		updateTotals(ctx);
		recordSession(ctx);
	});
	pi.on("turn_end", async (_event, ctx) => {
		updateTotals(ctx);
		recordSession(ctx);
		guard((t) => t.turnEnd());
	});
	pi.on("session_compact", async (event, ctx) => {
		updateTotals(ctx);
		recordSession(ctx);
		guard((t) =>
			t.compaction({
				provider: ctx?.model?.provider,
				model: ctx?.model?.id,
				usage: event?.compactionEntry?.usage,
			}),
		);
	});
	pi.on("message_end", async (event, ctx) => {
		const message = event?.message;
		updateTotals(ctx, message);
		recordSession(ctx, message);
		if (message?.role === "assistant") guard((t) => t.assistantEnd(message));
	});
	pi.on("session_shutdown", async (_event, ctx) => {
		if (proxyReady) await proxyReady;
		let closing: Promise<void> | null = null;
		try {
			closing = proxy?.close() ?? null;
		} catch {}
		await Promise.resolve(closing);
		// Closing cuts off in-flight calls and logs them; read those lines before the final record.
		updateTotals(ctx);
		recordSession(ctx);
		guard((t) => t.shutdown());
		tracer = null;
		own = null;
		// pi awaits this handler on exit and on SIGTERM/SIGHUP; the sink's timeout bounds it.
		await sink?.flush();
	});
	if (dir) {
		pi.on("agent_start", async () => guard((t) => t.agentStart()));
		pi.on("agent_end", async () => {
			guard((t) => t.agentEnd());
			// Not awaited: the run is over, and the sink bounds and reports its own failures.
			void sink?.flush();
		});
		pi.on("turn_start", async (event) => guard((t) => t.turnStart({ turnIndex: event?.turnIndex })));
		pi.on("before_provider_request", async () => guard((t) => t.providerRequest()));
		// Returns nothing: a value here would cancel or replace pi's compaction.
		pi.on("session_before_compact", async () => guard((t) => t.compactionStart()));
		pi.on("tool_execution_start", async (event) => guard((t) => t.toolStart(event ?? {})));
		pi.on("tool_execution_end", async (event) => guard((t) => t.toolEnd(event ?? {})));
	}
	return proxyReady;
}

interface ProxyModel {
	provider: string;
	baseUrl: string;
}

function isProxyModel(model: unknown): model is ProxyModel {
	return (
		typeof model === "object" &&
		model !== null &&
		"provider" in model &&
		typeof model.provider === "string" &&
		"baseUrl" in model &&
		typeof model.baseUrl === "string"
	);
}

function modelPointsAtProxy(model: unknown, proxy: ProxyHandle | null): boolean {
	if (!model || typeof model !== "object" || !proxy?.proxyBase) return false;
	if (!isProxyModel(model) || model.provider !== COMMANDCODE_PROVIDER) return false;
	try {
		const modelUrl = new URL(model.baseUrl);
		const proxyUrl = new URL(proxy.proxyBase);
		if (modelUrl.origin !== proxyUrl.origin) return false;
		const basePath = proxyUrl.pathname.replace(/\/+$/, "");
		if (!basePath) return true;
		return modelUrl.pathname === basePath || modelUrl.pathname.startsWith(`${basePath}/`);
	} catch {
		return false;
	}
}
