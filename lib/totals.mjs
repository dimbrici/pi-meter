// What a whole run used, over all its sessions.
//
// A run is every session in one trace: an orchestrator and its workers, for example. No
// session sees the others, but they share the spans folder. So each session keeps its own
// totals there, in <pid>-<session id>-<span id>.totals.json, rewritten as its work changes,
// and whoever sends spans adds up the files of its trace. Cost and tokens are counted from
// the session's entries (../lib/meter.mjs), less what it already had when it started, so a
// resumed session never counts old work twice. Model calls, tool errors and waiting seconds
// come from the finished spans. A session that is killed still counts, up to its last
// finished call.
//
// Node built-ins only. Never throws: totals are extra, the spans matter more.

import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SUFFIX = ".totals.json";
/** A shell command running longer than this counts as waiting: a sleep, a poll, a long test. */
const LONG_COMMAND_S = 15;
const TOKEN_KEYS = ["input_tokens", "output_tokens", "cache_read_tokens"];

const attributeOf = (span, key) => {
	const value = span.attributes?.find((attribute) => attribute.key === key)?.value;
	return value && Object.values(value)[0];
};
const seconds = (span) => Number(BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)) / 1e9;
const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
const number = (value) => (isNumber(value) ? value : 0);
const roundCost = (value) => Math.round(value * 1e6) / 1e6;

/**
 * One session's totals, saved in `dir` under `id`.
 * `add(span)` takes each finished OTLP span; `setMeter(meter)` sets cost and tokens from a
 * meter (../lib/meter.mjs), less `base` (the meter of the entries already there at
 * session_start), and never lowers a figure already saved.
 */
export function sessionTotals({ dir, id, traceId, base }) {
	const used = {
		trace_id: traceId,
		cost_usd: 0,
		input_tokens: 0,
		output_tokens: 0,
		cache_read_tokens: 0,
		model_calls: 0,
		tool_errors: 0,
		waiting_s: 0,
	};
	const start = {
		cost: number(base?.cost),
		input: number(base?.input),
		output: number(base?.output),
		cacheRead: number(base?.cacheRead),
		cacheWrite: number(base?.cacheWrite),
	};
	const path = join(dir, `${id}${SUFFIX}`);
	const save = () => {
		try {
			// Written aside and renamed, so no other session reads half a file.
			writeFileSync(`${path}.tmp`, JSON.stringify(used));
			renameSync(`${path}.tmp`, path);
		} catch {}
	};
	save();
	return {
		add(span) {
			const step = attributeOf(span, "pi_meter.step");
			if (step === "llm") {
				used.model_calls++;
			} else if (step === "tool") {
				if (attributeOf(span, "error.type")) used.tool_errors++;
				if (attributeOf(span, "gen_ai.tool.name") === "bash" && seconds(span) > LONG_COMMAND_S) {
					used.waiting_s += seconds(span);
				}
			} else return;
			save();
		},
		setMeter(meter) {
			const now = {
				cost: number(meter?.cost),
				input: number(meter?.input),
				output: number(meter?.output),
				cacheRead: number(meter?.cacheRead),
				cacheWrite: number(meter?.cacheWrite),
			};
			const inputTokens = (m) => m.input + m.cacheRead + m.cacheWrite;
			used.cost_usd = Math.max(used.cost_usd, roundCost(now.cost - start.cost));
			used.input_tokens = Math.max(used.input_tokens, inputTokens(now) - inputTokens(start));
			used.output_tokens = Math.max(used.output_tokens, now.output - start.output);
			used.cache_read_tokens = Math.max(used.cache_read_tokens, now.cacheRead - start.cacheRead);
			save();
		},
	};
}

/** The sums over every session of `traceId` in `dir`, as resource attributes; {} when there are none. */
export function runTotals(dir, traceId) {
	const sessions = [];
	try {
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(SUFFIX)) continue;
			try {
				const used = JSON.parse(readFileSync(join(dir, name), "utf8"));
				if (used?.trace_id === traceId) sessions.push(used);
			} catch {}
		}
	} catch {}
	if (sessions.length === 0) return {};
	const sum = (key) => sessions.reduce((total, used) => total + (Number(used[key]) || 0), 0);
	const totals = {
		"pi_meter.run.sessions": sessions.length,
		"pi_meter.run.cost_usd": roundCost(sum("cost_usd")),
		"pi_meter.run.model_calls": sum("model_calls"),
		"pi_meter.run.tool_errors": sum("tool_errors"),
		"pi_meter.run.waiting_s": Math.round(sum("waiting_s")),
	};
	if (sessions.every((used) => TOKEN_KEYS.every((key) => isNumber(used[key])))) {
		for (const key of TOKEN_KEYS) totals[`pi_meter.run.${key}`] = sum(key);
	}
	return totals;
}
