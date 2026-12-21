// What a whole run used, over all its sessions.
//
// A run is every session in one trace: an orchestrator and its workers, for example. No
// session sees the others, but they share the spans folder. So each session keeps its own
// totals there, in <pid>-<session id>-<span id>.totals.json, rewritten after every model and
// tool call, and whoever sends spans adds up the files of its trace. A session that is killed
// still counts, up to its last finished call.
//
// Node built-ins only. Never throws: totals are extra, the spans matter more.

import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SUFFIX = ".totals.json";
/** A shell command running longer than this counts as waiting: a sleep, a poll, a long test. */
const LONG_COMMAND_S = 15;

const attributeOf = (span, key) => {
	const value = span.attributes?.find((attribute) => attribute.key === key)?.value;
	return value && Object.values(value)[0];
};
const seconds = (span) => Number(BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)) / 1e9;

/** One session's totals, saved in `dir` under `id`. `add(span)` takes each finished OTLP span. */
export function sessionTotals({ dir, id, traceId }) {
	const used = { trace_id: traceId, cost_usd: 0, model_calls: 0, tool_errors: 0, waiting_s: 0 };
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
				used.cost_usd += Number(attributeOf(span, "pi_meter.cost_usd") ?? 0);
			} else if (step === "tool") {
				if (attributeOf(span, "error.type")) used.tool_errors++;
				if (attributeOf(span, "gen_ai.tool.name") === "bash" && seconds(span) > LONG_COMMAND_S) {
					used.waiting_s += seconds(span);
				}
			} else return;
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
	return {
		"pi_meter.run.sessions": sessions.length,
		"pi_meter.run.cost_usd": Number(sum("cost_usd").toFixed(6)),
		"pi_meter.run.model_calls": sum("model_calls"),
		"pi_meter.run.tool_errors": sum("tool_errors"),
		"pi_meter.run.waiting_s": Math.round(sum("waiting_s")),
	};
}
