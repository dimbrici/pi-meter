// Property tests for run totals, through the extension's own event handlers: for any
// sequence of entries, split into resumed sessions at random points, the totals files add
// up to meterOf of all entries and no totals file ever goes down.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import factory from "../extensions/meter.ts";
import { meterOf } from "../lib/meter.mjs";
import { forAll, gen } from "./property.mjs";

const made = [];
after(() => {
	for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const ENV = [
	"PI_METER_SPANS_DIR",
	"PI_CODING_AGENT_DIR",
	"TRACEPARENT",
	"OTEL_EXPORTER_OTLP_ENDPOINT",
	"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
	"OTEL_EXPORTER_OTLP_HEADERS",
	"OTEL_EXPORTER_OTLP_TRACES_HEADERS",
	"OTEL_SERVICE_NAME",
	"OTEL_RESOURCE_ATTRIBUTES",
	"PI_METER_CONFIG",
	"HOME",
];

function load() {
	const handlers = {};
	factory({
		on: (event, handler) => {
			handlers[event] = handler;
		},
		registerTool: () => assert.fail("the meter must not register a tool"),
	});
	return handlers;
}

const BASE = Date.parse("2026-12-03T10:00:00.000Z");

const usageOf = (u) => ({
	input: u.input,
	output: u.output,
	cacheRead: u.cacheRead,
	cacheWrite: u.cacheWrite,
	totalTokens: u.input + u.output + u.cacheRead + u.cacheWrite,
	cost: { total: u.costMicros / 1e6 },
});

const stepGen = gen.record({
	resume: gen.bool(),
	kind: gen.pick(["assistant", "toolResult", "compaction", "branch_summary", "usage"]),
	withUsage: gen.bool(),
	usage: gen.record({
		input: gen.int(0, 100),
		output: gen.int(0, 100),
		cacheRead: gen.int(0, 100),
		cacheWrite: gen.int(0, 100),
		costMicros: gen.int(0, 200000),
	}),
});

const entryOf = (step, index) => {
	const timestamp = BASE + index * 1000;
	const iso = new Date(timestamp).toISOString();
	const usage = usageOf(step.usage);
	if (step.kind === "assistant") {
		return {
			type: "message",
			id: `e${index}`,
			timestamp: iso,
			message: { role: "assistant", provider: "p", model: "m", timestamp, usage },
		};
	}
	if (step.kind === "toolResult") {
		const message = { role: "toolResult", toolName: "bash", timestamp };
		if (step.withUsage) message.usage = usage;
		return { type: "message", id: `e${index}`, timestamp: iso, message };
	}
	return { type: step.kind, id: `e${index}`, timestamp: iso, usage };
};

const NUMERIC_KEYS = [
	"cost_usd",
	"input_tokens",
	"output_tokens",
	"cache_read_tokens",
	"model_calls",
	"tool_errors",
	"waiting_s",
];

test("run totals equal meterOf across resumed sessions and never go down", async () => {
	const saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
	const root = mkdtempSync(join(tmpdir(), "meter-property-"));
	made.push(root);
	const agentDir = mkdtempSync(join(tmpdir(), "meter-property-agent-"));
	const home = mkdtempSync(join(tmpdir(), "meter-property-home-"));
	made.push(agentDir, home);
	for (const key of ENV) delete process.env[key];
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.HOME = home;
	const pending = [];

	try {
		forAll(
			gen.array(stepGen, 12),
			(steps) => {
				const caseRoot = mkdtempSync(join(root, "case-"));
				mkdirSync(join(caseRoot, ".planning"));
				const dir = join(caseRoot, "spans");
				mkdirSync(dir);
				process.env.PI_METER_SPANS_DIR = dir;
				const entries = [];
				const lastSeen = new Map();
				let sessionId = "s0";
				const ctx = {
					cwd: caseRoot,
					sessionManager: {
						getEntries: () => entries,
						getSessionId: () => sessionId,
						getSessionName: () => undefined,
					},
				};
				const invoke = (handler, event) => {
					const result = handler(event, ctx);
					if (result && typeof result.then === "function") pending.push(result);
				};
				const checkNoDown = () => {
					for (const name of existsSync(dir) ? readdirSync(dir) : []) {
						if (!name.endsWith(".totals.json")) continue;
						const used = JSON.parse(readFileSync(join(dir, name), "utf8"));
						const previous = lastSeen.get(name);
						if (previous) {
							for (const key of NUMERIC_KEYS) {
								const before = Number(previous[key]) || 0;
								const now = Number(used[key]) || 0;
								assert.ok(now >= before, `${name}: ${key} went down from ${before} to ${now}`);
							}
						}
						lastSeen.set(name, used);
					}
				};
				const startSession = (index) => {
					sessionId = `s${index}`;
					const handlers = load();
					invoke(handlers.session_start, {});
					checkNoDown();
					return handlers;
				};

				let sessionIndex = 0;
				let handlers = startSession(sessionIndex);
				try {
					for (let i = 0; i < steps.length; i++) {
						if (steps[i].resume) {
							invoke(handlers.session_shutdown, {});
							checkNoDown();
							sessionIndex += 1;
							handlers = startSession(sessionIndex);
						}
						const entry = entryOf(steps[i], i);
						if (entry.type === "message") {
							invoke(handlers.message_end, { message: entry.message });
							checkNoDown();
							entries.push(entry);
							invoke(handlers.turn_end, {});
							checkNoDown();
						} else {
							entries.push(entry);
							checkNoDown();
							if (entry.type === "compaction") invoke(handlers.session_compact, { compactionEntry: entry });
							else if (entry.type === "branch_summary") invoke(handlers.session_tree, {});
							else invoke(handlers.turn_end, {});
							checkNoDown();
						}
					}
					invoke(handlers.session_shutdown, {});
					checkNoDown();
				} finally {
					try {
						const files = readdirSync(dir).filter((name) => name.endsWith(".totals.json"));
						assert.ok(files.length >= 1);
						let cost = 0;
						let inputTokens = 0;
						let outputTokens = 0;
						let cacheReadTokens = 0;
						for (const name of files) {
							const used = JSON.parse(readFileSync(join(dir, name), "utf8"));
							cost += used.cost_usd;
							inputTokens += used.input_tokens;
							outputTokens += used.output_tokens;
							cacheReadTokens += used.cache_read_tokens;
						}
						const expected = meterOf(entries);
						assert.equal(inputTokens, expected.input + expected.cacheRead + expected.cacheWrite);
						assert.equal(outputTokens, expected.output);
						assert.equal(cacheReadTokens, expected.cacheRead);
						assert.equal(Number(cost.toFixed(6)), expected.cost);
					} finally {
						rmSync(caseRoot, { recursive: true, force: true });
					}
				}
			},
			{ runs: 100, seed: 2025 },
		);
		await Promise.all(pending);
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});
