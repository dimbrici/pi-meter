// Turns pi session events into OpenTelemetry step spans, kept away from the doing.
//
// A trace shows where a session spends its time and money: the whole session, each agent
// run, each turn, each model call and each tool call, with start and end times. Spans are
// OTLP JSON span objects named and attributed after the GenAI semantic conventions (see
// SCHEMA_URL in otlp.mjs), with pi's own extras under `pi_meter.*`; the README has the
// table. A span is written when it ENDS, so a crash loses only what was still open;
// shutdown() writes those too, marked `pi_meter.closed_at_shutdown` (the session span
// ends there anyway, so it is not marked). A session joins a trace through the spans folder's
// trace-context file or, without one, a TRACEPARENT (see meter.ts).
//
// Node built-ins only, no pi import, and no file work or clock of its own: the caller
// passes in `write`, `now` and `newId`. Calls in a surprising order are ignored, never
// thrown.

import { homedir } from "node:os";
import { join } from "node:path";

import { attributes, formatTraceparent, nanos, parseTraceparent } from "./otlp.mjs";

const INTERNAL = 1;
const CLIENT = 3;
const ERROR = 2;

/** pi's agent dir: `PI_CODING_AGENT_DIR` when set, else `~/.pi/agent` (the same default meterFile uses). */
export function agentDir(env = process.env, home = homedir()) {
	return env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent");
}

/**
 * Where span files go, or null when spans are off. Spans are opt-in: `PI_METER_SPANS_DIR`
 * turns them on, and so does creating a `meter-spans` folder in the pi agent dir (usually
 * an isolated eval one), which then covers every session that uses that config.
 */
export function spansDir(env, agentDir, exists) {
	if (env?.PI_METER_SPANS_DIR) return env.PI_METER_SPANS_DIR;
	const folder = join(agentDir, "meter-spans");
	return exists(folder) ? folder : null;
}

/** The file in the spans folder that holds the trial's trace context (one folder is one trial). */
export const TRIAL_CONTEXT = "trace-context";

/**
 * The traceparent in `<dir>/trace-context`, or null when the file is missing, unreadable or
 * not a valid traceparent. `readFile(path)` returns the text. Never throws.
 */
export function readTrialContext(dir, readFile) {
	try {
		const value = String(readFile(join(dir, TRIAL_CONTEXT))).trim();
		return parseTraceparent(value) ? value : null;
	} catch {
		return null;
	}
}

/**
 * Writes `value` and a newline to `<dir>/trace-context` with `createExclusive(path, text)`,
 * which must fail when the file exists. True when written, false on any error. Never throws.
 */
export function claimTrialContext(dir, value, createExclusive) {
	try {
		createExclusive(join(dir, TRIAL_CONTEXT), `${value}\n`);
		return true;
	} catch {
		return false;
	}
}

/**
 * Where a starting session hangs, for the trial whose spans go to `dir`. One folder is one
 * trial, and `<dir>/trace-context` names the trial's trace and the span to hang under.
 *
 * The session first tries to claim the folder: it picks its own trace id (an inherited
 * TRACEPARENT's, else a new one) and session span id, and creates the file naming them,
 * with `createExclusive`, which must fail when the file exists. Claiming before reading
 * means two sessions starting together can never both start a trace: exactly one create
 * succeeds and the other reads the winner's file. A session that loses joins the file;
 * when the folder is unusable it falls back to the inherited TRACEPARENT, then to a trace
 * of its own. A valid `given` traceparent (from a pi-meter.json settings file) is the trial
 * itself: the session hangs under it and claims nothing. `traceId` in the result is the trace
 * the session ends up in. Pass the result to createTracer. Never throws.
 */
export function joinTrial({ dir, given, inherited, newId, createExclusive, readFile }) {
	const trial = parseTraceparent(given);
	if (trial) return { traceparent: given, traceId: trial.traceId, sessionSpanId: newId(8) };
	const parent = parseTraceparent(inherited);
	const traceId = parent?.traceId ?? newId(16);
	const sessionSpanId = newId(8);
	const own = parent ? inherited : undefined;
	if (claimTrialContext(dir, formatTraceparent(traceId, sessionSpanId), createExclusive)) {
		return { traceparent: own, traceId, sessionSpanId };
	}
	const joined = readTrialContext(dir, readFile) ?? own;
	return { traceparent: joined, traceId: parseTraceparent(joined)?.traceId ?? traceId, sessionSpanId };
}

/**
 * `write` receives each finished span as an OTLP span object. `traceparent` is the
 * process's TRACEPARENT, when it has one.
 */
export function createTracer({ write, now, newId, traceparent, traceId, sessionSpanId }) {
	const inherited = parseTraceparent(traceparent);
	const trace = inherited?.traceId ?? traceId ?? newId(16);
	let session = null; // each open span: { id, parent, name, kind, start, attrs, error }
	let agent = null;
	let turn = null;
	let llmStart = null; // time of the first provider request not yet answered
	let compactionStarted = null;
	let sessionId;
	let agentName;
	const tools = new Map();
	let done = false;

	const open = (parent, name, kind, attrs, start = now(), error = false) => ({
		id: newId(8),
		parent,
		name,
		kind,
		start,
		attrs,
		error,
	});
	const close = (span, end, extra) => {
		const out = {
			traceId: trace,
			spanId: span.id,
			...(span.parent ? { parentSpanId: span.parent } : {}),
			name: span.name,
			kind: span.kind,
			startTimeUnixNano: nanos(span.start),
			endTimeUnixNano: nanos(end),
			attributes: attributes({ ...span.attrs, ...extra }),
		};
		if (span.error) out.status = { code: ERROR };
		write(out);
	};
	const live = () => !done && session !== null;
	const box = () => (turn ?? agent ?? session)?.id ?? null;
	// pi's usage.input excludes cached tokens; the GenAI input_tokens includes them.
	const inputTokens = (usage) =>
		usage.input === undefined && usage.cacheRead === undefined && usage.cacheWrite === undefined
			? undefined
			: (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
	const chat = (message, parent, start, error) => {
		const usage = message.usage ?? {};
		return open(
			parent,
			message.model ? `chat ${message.model}` : "chat",
			CLIENT,
			{
				"gen_ai.operation.name": "chat",
				"gen_ai.provider.name": message.provider,
				"gen_ai.request.model": message.model,
				"gen_ai.response.model": message.model,
				"gen_ai.conversation.id": sessionId,
				"gen_ai.usage.input_tokens": inputTokens(usage),
				"gen_ai.usage.output_tokens": usage.output,
				"gen_ai.usage.cache_read.input_tokens": usage.cacheRead,
				"gen_ai.usage.cache_write.input_tokens": usage.cacheWrite,
				"gen_ai.response.finish_reasons": message.stopReason ? [message.stopReason] : undefined,
				"pi_meter.cost_usd": usage.cost?.total,
				"pi_meter.step": "llm",
				"error.type": error ? "provider_error" : undefined,
			},
			start,
			error,
		);
	};

	return {
		sessionStart({ sessionId: id, name, cwd } = {}) {
			if (done || session) return;
			sessionId = id;
			agentName = name || "session";
			session = open(inherited?.spanId ?? null, `invoke_agent ${agentName}`, INTERNAL, {
				"gen_ai.operation.name": "invoke_agent",
				"gen_ai.agent.name": agentName,
				"gen_ai.conversation.id": id,
				"pi_meter.step": "session",
				"pi_meter.cwd": cwd,
			});
			if (sessionSpanId) session.id = sessionSpanId;
		},
		agentStart() {
			if (!live() || agent) return;
			agent = open(session.id, "agent run", INTERNAL, { "pi_meter.step": "agent" });
		},
		agentEnd() {
			if (!agent) return;
			close(agent, now());
			agent = null;
		},
		turnStart({ turnIndex } = {}) {
			if (!live() || turn) return;
			turn = open((agent ?? session).id, `turn ${turnIndex}`, INTERNAL, {
				"pi_meter.step": "turn",
				"pi_meter.turn_index": turnIndex,
			});
		},
		turnEnd() {
			if (!turn) return;
			close(turn, now());
			turn = null;
		},
		providerRequest() {
			if (live() && llmStart === null) llmStart = now();
		},
		assistantEnd(message) {
			if (!live() || !message) return;
			const end = now();
			const error = message.stopReason === "error" || Boolean(message.errorMessage);
			const span = chat(message, box(), llmStart ?? turn?.start ?? end, error);
			llmStart = null;
			close(span, end);
		},
		// Summarizing old context is a model call pi makes without a message_end, and without the
		// provider request hook, so it is timed from the start of the compaction.
		compactionStart() {
			compactionStarted = now();
		},
		compaction({ provider, model, usage } = {}) {
			const start = compactionStarted;
			compactionStarted = null;
			// No usage: an extension wrote the summary and reported no call.
			if (!live() || !usage) return;
			const end = now();
			const span = chat({ provider, model, usage }, box(), start ?? end, false);
			span.attrs["pi_meter.compaction"] = true;
			close(span, end);
		},
		toolStart({ toolCallId, toolName, parentToolCallId } = {}) {
			if (!live() || toolCallId === undefined || tools.has(toolCallId)) return;
			const parent = tools.get(parentToolCallId)?.id ?? box();
			tools.set(
				toolCallId,
				open(parent, `execute_tool ${toolName ?? "tool"}`, INTERNAL, {
					"gen_ai.operation.name": "execute_tool",
					"gen_ai.tool.name": toolName,
					"gen_ai.tool.call.id": toolCallId,
					"gen_ai.agent.name": agentName,
					"gen_ai.conversation.id": sessionId,
					"pi_meter.parent_tool_call_id": parentToolCallId,
					"pi_meter.step": "tool",
				}),
			);
		},
		toolEnd({ toolCallId, isError } = {}) {
			const span = tools.get(toolCallId);
			if (!span) return;
			tools.delete(toolCallId);
			if (isError) {
				span.error = true;
				close(span, now(), { "error.type": "tool_error" });
			} else close(span, now());
		},
		shutdown() {
			if (done) return;
			const end = now();
			const mark = { "pi_meter.closed_at_shutdown": true };
			for (const span of tools.values()) close(span, end, mark);
			tools.clear();
			if (llmStart !== null) {
				close(chat({}, box(), llmStart, false), end, mark);
				llmStart = null;
			}
			for (const span of [turn, agent]) if (span) close(span, end, mark);
			// Every session ends here, so its end is normal and carries no mark.
			if (session) close(session, end, {});
			done = true;
		},
	};
}
