// Property tests for rules R1 to R6 in docs/SPEC.md.
// Every test title starts with its rule id so the spec can point at it.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import factory from "../extensions/meter.ts";
import { meterFile, recordMeter } from "../lib/meter.mjs";
import { runTotals } from "../lib/totals.mjs";
import { forAll, forAllAsync, gen } from "./property.mjs";

const ROOT = mkdtempSync(join(tmpdir(), "pi-meter-spec-property-"));
const CLEAN_AGENT = mkdtempSync(join(tmpdir(), "pi-meter-spec-agent-"));
const CLEAN_HOME = mkdtempSync(join(tmpdir(), "pi-meter-spec-home-"));
after(() => {
	for (const dir of [ROOT, CLEAN_AGENT, CLEAN_HOME]) rmSync(dir, { recursive: true, force: true });
});

const ENV_KEYS = [
	"PI_METER_SPANS_DIR",
	"PI_METER_DIR",
	"PI_CODING_AGENT_DIR",
	"TRACEPARENT",
	"OTEL_EXPORTER_OTLP_ENDPOINT",
	"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
	"OTEL_EXPORTER_OTLP_HEADERS",
	"OTEL_EXPORTER_OTLP_TRACES_HEADERS",
	"OTEL_SERVICE_NAME",
	"OTEL_RESOURCE_ATTRIBUTES",
	"PI_METER_CONFIG",
	"PI_METER_PROXY",
	"PI_METER_PROXY_UPSTREAM",
	"PI_METER_PROXY_BASE",
	"PI_METER_PROXY_ORIGINAL_BASE",
	"PI_METER_PROXY_LOG",
	"COMMANDCODE_API_BASE",
	"HOME",
];

function saveEnv() {
	return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnv(saved) {
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

function cleanEnv({ spansDir, meterDir } = {}) {
	for (const key of ENV_KEYS) delete process.env[key];
	process.env.PI_CODING_AGENT_DIR = CLEAN_AGENT;
	process.env.HOME = CLEAN_HOME;
	if (spansDir) process.env.PI_METER_SPANS_DIR = spansDir;
	if (meterDir) process.env.PI_METER_DIR = meterDir;
}

let caseNumber = 0;
function caseDir(label) {
	const dir = join(ROOT, `${label}-${caseNumber++}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

const BASE_MS = Date.parse("2026-12-03T10:00:00.000Z");

const usageOf = (u) => ({
	input: u.input,
	output: u.output,
	cacheRead: u.cacheRead,
	cacheWrite: u.cacheWrite,
	totalTokens: u.input + u.output + u.cacheRead + u.cacheWrite,
	cost: { total: u.costMicros / 1e6 },
});

const usageGen = gen.record({
	input: gen.int(0, 60),
	output: gen.int(0, 60),
	cacheRead: gen.int(0, 60),
	cacheWrite: gen.int(0, 60),
	costMicros: gen.int(0, 400_000),
});

const positiveUsageGen = gen.record({
	input: gen.int(1, 60),
	output: gen.int(1, 60),
	cacheRead: gen.int(1, 60),
	cacheWrite: gen.int(1, 60),
	costMicros: gen.int(1, 400_000),
});

const ENTRY_KINDS = ["assistant", "toolResult", "compaction", "branch_summary", "usage", "plain"];
const USAGE_KINDS = ["assistant", "toolResult", "compaction", "branch_summary", "usage"];
const NO_ASSISTANT_KINDS = ["toolResult", "compaction", "branch_summary", "usage"];

const stepGen = gen.record({
	kind: gen.pick(ENTRY_KINDS),
	withUsage: gen.bool(),
	usage: usageGen,
});

const usageStepGen = gen.record({
	kind: gen.pick(USAGE_KINDS),
	withUsage: () => true,
	usage: usageGen,
});

const positiveUsageStepGen = gen.record({
	kind: gen.pick(USAGE_KINDS),
	withUsage: () => true,
	usage: positiveUsageGen,
});

function entryOf(step, index, id = `e${index}`) {
	const timestamp = BASE_MS + index * 1000;
	const iso = new Date(timestamp).toISOString();
	const usage = usageOf(step.usage);
	if (step.kind === "assistant") {
		const message = { role: "assistant", provider: "p", model: "m", timestamp };
		if (step.withUsage) message.usage = usage;
		return { type: "message", id, timestamp: iso, message };
	}
	if (step.kind === "toolResult") {
		const message = { role: "toolResult", toolName: "bash", timestamp };
		if (step.withUsage) message.usage = usage;
		return { type: "message", id, timestamp: iso, message };
	}
	if (step.kind === "plain") {
		return { type: "message", id, timestamp: iso, message: { role: "user", timestamp, content: "hi" } };
	}
	const entry = { type: step.kind, id, timestamp: iso };
	if (step.withUsage) entry.usage = usage;
	return entry;
}

function expectedOf(entries) {
	let calls = 0;
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let totalTokens = 0;
	let cost = 0;
	for (const entry of entries) {
		let usage;
		if (entry.type === "message") {
			if (entry.message?.role !== "assistant" && entry.message?.role !== "toolResult") continue;
			usage = entry.message.usage;
		} else if (["usage", "compaction", "branch_summary"].includes(entry.type)) {
			usage = entry.usage;
		}
		if (!usage) continue;
		if (entry.type === "message" && entry.message.role === "assistant") calls += 1;
		input += usage.input;
		output += usage.output;
		cacheRead += usage.cacheRead;
		cacheWrite += usage.cacheWrite;
		totalTokens += usage.totalTokens;
		cost += usage.cost.total;
	}
	return { calls, input, output, cacheRead, cacheWrite, totalTokens, cost: Math.round(cost * 1e6) / 1e6 };
}

function elements(min, max, item) {
	return (rand) => {
		const length = min + Math.floor(rand() * (max - min + 1));
		return Array.from({ length }, () => item(rand));
	};
}

/** At least one assistant call with usage, then random entries, then a cost-only usage entry. */
function r3Case(rand) {
	const first = { ...positiveUsageStepGen(rand), kind: "assistant", withUsage: true };
	const rest = elements(0, 4, stepGen)(rand);
	const costOnly = {
		kind: "usage",
		withUsage: true,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costMicros: 1 + Math.floor(rand() * 400_000) },
	};
	return { steps: [first, ...rest, costOnly], name: rand() < 0.5 ? "agent" : "worker one" };
}

function ctxOf(entries, { sessionId = "s1", name = "agent", cwd = ROOT } = {}) {
	return {
		cwd,
		sessionManager: {
			getEntries: () => entries,
			getSessionId: () => sessionId,
			getSessionName: () => name,
		},
	};
}

function loadHandlers() {
	const handlers = {};
	let registeredTool = false;
	factory({
		on: (event, handler) => {
			handlers[event] = handler;
		},
		registerTool: () => {
			registeredTool = true;
		},
	});
	return { handlers, registeredTool };
}

function latestRecord(file) {
	if (!existsSync(file)) return null;
	const lines = readFileSync(file, "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	return lines.length ? JSON.parse(lines.at(-1)) : null;
}

function onlyTotals(dir) {
	const files = readdirSync(dir).filter((name) => name.endsWith(".totals.json"));
	assert.equal(files.length, 1, `expected one totals file in ${dir}, got ${files.join(", ")}`);
	return JSON.parse(readFileSync(join(dir, files[0]), "utf8"));
}

/** Run one session through the extension's own event handlers and return its entries. */
async function runSessionThroughEvents({ spansDir, sessionId, inherited = [], steps, configPath }) {
	cleanEnv({ spansDir });
	if (configPath) process.env.PI_METER_CONFIG = configPath;
	const { handlers } = loadHandlers();
	const entries = [...inherited];
	const ctx = ctxOf(entries, { sessionId, name: sessionId });
	await handlers.session_start({}, ctx);
	for (let i = 0; i < steps.length; i += 1) {
		const entry = entryOf(steps[i], i, `${sessionId}-e${i}`);
		if (entry.type === "message") {
			// pi calls message_end before storing the message, then turn_end after. A replaced
			// message reaches the handler as a copy, and pi stores the original.
			const message = steps[i].copy ? { ...entry.message } : entry.message;
			await handlers.message_end({ message }, ctx);
			entries.push(entry);
			await handlers.turn_end({}, ctx);
		} else {
			entries.push(entry);
			if (entry.type === "compaction") await handlers.session_compact({ compactionEntry: entry }, ctx);
			else if (entry.type === "branch_summary") await handlers.session_tree({}, ctx);
			else await handlers.turn_end({}, ctx);
		}
	}
	await handlers.session_shutdown({}, ctx);
	return entries;
}

/** A fresh session, a resumed session, a forked session, and one session of another trace. */
function r2Case(rand) {
	const forced = (kind, copy = false) => ({
		...positiveUsageStepGen(rand),
		kind,
		withUsage: true,
		...(copy ? { copy: true } : {}),
	});
	const copySome = (steps) =>
		steps.map((step) =>
			["assistant", "toolResult"].includes(step.kind) && step.copy === undefined
				? { ...step, copy: rand() < 0.5 }
				: step,
		);
	return {
		own0: [forced("assistant", true), ...copySome(elements(1, 2, stepGen)(rand))],
		own1: [forced("compaction"), ...copySome(elements(1, 2, stepGen)(rand))],
		own2: [
			forced("branch_summary"),
			forced("usage"),
			forced("toolResult", true),
			...copySome(elements(1, 2, stepGen)(rand)),
		],
		forkParent: rand() < 0.5 ? "s0" : "s1",
		forkFraction: rand(),
		noise: forced("assistant"),
	};
}

const roundCost = (value) => Math.round(value * 1e6) / 1e6;

test("R1 stored usage entries are counted exactly once in the session record", () => {
	const saved = saveEnv();
	try {
		const r1CaseGen = (rand) => {
			const noAssistant = rand() < 0.5;
			const n = 1 + Math.floor(rand() * 4);
			const entries = [];
			for (let i = 0; i < n; i += 1) {
				if (noAssistant) {
					const kind = NO_ASSISTANT_KINDS[Math.floor(rand() * NO_ASSISTANT_KINDS.length)];
					entries.push({ ...usageStepGen(rand), kind, withUsage: true });
				} else {
					entries.push(stepGen(rand));
				}
			}
			return entries;
		};
		forAll(
			r1CaseGen,
			(steps) => {
				const dir = caseDir("r1");
				const file = join(dir, "record.jsonl");
				const entries = steps.map((step, index) => entryOf(step, index));
				const expected = expectedOf(entries);
				const record = recordMeter({
					file,
					entries,
					session: "s1",
					agent: "agent",
					cwd: dir,
					now: new Date(BASE_MS),
				});
				const hasFigures = expected.calls > 0 || expected.totalTokens > 0 || expected.cost > 0;
				if (!hasFigures) {
					assert.equal(record, null);
					assert.equal(existsSync(file), false);
					return;
				}
				assert.ok(record, "a record is written when there is usage to report");
				assert.equal(record.calls, expected.calls);
				assert.equal(record.input, expected.input);
				assert.equal(record.output, expected.output);
				assert.equal(record.cacheRead, expected.cacheRead);
				assert.equal(record.cacheWrite, expected.cacheWrite);
				assert.equal(record.totalTokens, expected.totalTokens);
				assert.equal(record.cost, expected.cost);
				const again = recordMeter({
					file,
					entries,
					session: "s1",
					agent: "agent",
					cwd: dir,
					now: new Date(BASE_MS),
					last: record,
				});
				assert.equal(again, null, "unchanged entries are not added a second time");
			},
			{ runs: 120, seed: 1101 },
		);
	} finally {
		restoreEnv(saved);
	}
});

test("R2 run totals equal the sum of every session's own work, split, resumed or forked", async () => {
	const saved = saveEnv();
	try {
		await forAllAsync(
			r2Case,
			async (value) => {
				const dir = caseDir("r2");
				const spansDir = join(dir, "spans");
				mkdirSync(spansDir, { recursive: true });
				try {
					const entries0 = await runSessionThroughEvents({ spansDir, sessionId: "s0", steps: value.own0 });
					const traceparent = readFileSync(join(spansDir, "trace-context"), "utf8").trim();
					const traceId = traceparent.split("-")[1];
					assert.match(traceId, /^[0-9a-f]{32}$/);
					const entries1 = await runSessionThroughEvents({
						spansDir,
						sessionId: "s1",
						inherited: entries0,
						steps: value.own1,
					});
					const parent = value.forkParent === "s0" ? entries0 : entries1;
					const prefixCount = 1 + Math.floor(value.forkFraction * (parent.length - 1));
					const inherited2 = parent.slice(0, prefixCount);
					const entries2 = await runSessionThroughEvents({
						spansDir,
						sessionId: "s2",
						inherited: inherited2,
						steps: value.own2,
					});
					const otherTrace = "b".repeat(32);
					const configPath = join(dir, "other-meter.json");
					writeFileSync(configPath, JSON.stringify({ TRACEPARENT: `00-${otherTrace}-${"c".repeat(16)}-01` }));
					await runSessionThroughEvents({
						spansDir,
						sessionId: "noise",
						steps: [value.noise],
						configPath,
					});
					const own0 = expectedOf(entries0);
					const own1 = expectedOf(entries1.slice(entries0.length));
					const own2 = expectedOf(entries2.slice(inherited2.length));
					const inputTokens = (meter) => meter.input + meter.cacheRead + meter.cacheWrite;
					const totals = runTotals(spansDir, traceId);
					assert.equal(totals["pi_meter.run.sessions"], 3);
					assert.equal(totals["pi_meter.run.cost_usd"], roundCost(own0.cost + own1.cost + own2.cost));
					assert.equal(totals["pi_meter.run.input_tokens"], inputTokens(own0) + inputTokens(own1) + inputTokens(own2));
					assert.equal(totals["pi_meter.run.output_tokens"], own0.output + own1.output + own2.output);
					assert.equal(totals["pi_meter.run.cache_read_tokens"], own0.cacheRead + own1.cacheRead + own2.cacheRead);
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}
			},
			{ runs: 60, seed: 2202 },
		);
	} finally {
		restoreEnv(saved);
	}
});

test("R3 session records and totals files use the same counting and agree", async () => {
	const saved = saveEnv();
	try {
		await forAllAsync(
			r3Case,
			async (value) => {
				const dir = caseDir("r3");
				const spansDir = join(dir, "spans");
				const meterDir = join(dir, "records");
				mkdirSync(spansDir, { recursive: true });
				mkdirSync(meterDir, { recursive: true });
				cleanEnv({ spansDir, meterDir });
				const { handlers } = loadHandlers();
				const entries = [];
				const ctx = ctxOf(entries, { sessionId: "r3", name: value.name });
				await handlers.session_start({}, ctx);
				for (let i = 0; i < value.steps.length; i += 1) {
					const entry = entryOf(value.steps[i], i);
					if (entry.type === "message") {
						await handlers.message_end({ message: entry.message }, ctx);
						entries.push(entry);
						await handlers.turn_end({}, ctx);
					} else {
						entries.push(entry);
						if (entry.type === "compaction") await handlers.session_compact({ compactionEntry: entry }, ctx);
						else if (entry.type === "branch_summary") await handlers.session_tree({}, ctx);
						else await handlers.turn_end({}, ctx);
					}
				}
				await handlers.session_shutdown({}, ctx);
				const totals = onlyTotals(spansDir);
				const safe = value.name.replace(/[^A-Za-z0-9._-]/g, "-");
				const record = latestRecord(join(meterDir, `${safe}.jsonl`));
				if (!record) {
					assert.equal(totals.cost_usd, 0);
					assert.equal(totals.input_tokens, 0);
					assert.equal(totals.output_tokens, 0);
					assert.equal(totals.cache_read_tokens, 0);
				} else {
					assert.equal(totals.cost_usd, record.cost);
					assert.equal(totals.input_tokens, record.input + record.cacheRead + record.cacheWrite);
					assert.equal(totals.output_tokens, record.output);
					assert.equal(totals.cache_read_tokens, record.cacheRead);
				}
				rmSync(dir, { recursive: true, force: true });
			},
			{ runs: 50, seed: 3303 },
		);
	} finally {
		restoreEnv(saved);
	}
});

test("R4 totals and records never go down, and a stopped session keeps every finished call", async () => {
	const saved = saveEnv();
	const totalKeys = [
		"cost_usd",
		"input_tokens",
		"output_tokens",
		"cache_read_tokens",
		"model_calls",
		"tool_errors",
		"waiting_s",
	];
	const recordKeys = ["calls", "input", "output", "cacheRead", "cacheWrite", "totalTokens", "cost"];
	try {
		const r4Steps = (rand) => {
			const first = { ...positiveUsageStepGen(rand), kind: "assistant", withUsage: true };
			return [first, ...elements(0, 5, stepGen)(rand)];
		};
		await forAllAsync(
			r4Steps,
			async (steps) => {
				const dir = caseDir("r4");
				const spansDir = join(dir, "spans");
				const meterDir = join(dir, "records");
				mkdirSync(spansDir, { recursive: true });
				mkdirSync(meterDir, { recursive: true });
				cleanEnv({ spansDir, meterDir });
				const { handlers } = loadHandlers();
				const entries = [];
				const ctx = ctxOf(entries, { sessionId: "r4", name: "agent" });
				await handlers.session_start({}, ctx);
				let expected = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
				let previousTotals = onlyTotals(spansDir);
				let previousRecord = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
				const account = (entry) => {
					const one = expectedOf([entry]);
					expected = {
						calls: expected.calls + one.calls,
						input: expected.input + one.input,
						output: expected.output + one.output,
						cacheRead: expected.cacheRead + one.cacheRead,
						cacheWrite: expected.cacheWrite + one.cacheWrite,
						totalTokens: expected.totalTokens + one.totalTokens,
						cost: roundCost(expected.cost + one.cost),
					};
				};
				const check = () => {
					const totals = onlyTotals(spansDir);
					const record = latestRecord(join(meterDir, "agent.jsonl"));
					const currentRecord = record ?? {
						calls: 0,
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: 0,
					};
					for (const key of totalKeys) {
						assert.ok((Number(totals[key]) || 0) >= (Number(previousTotals[key]) || 0), `totals ${key} went down`);
					}
					for (const key of recordKeys) {
						assert.ok(
							(Number(currentRecord[key]) || 0) >= (Number(previousRecord[key]) || 0),
							`record ${key} went down`,
						);
					}
					assert.equal(totals.cost_usd, expected.cost);
					assert.equal(totals.input_tokens, expected.input + expected.cacheRead + expected.cacheWrite);
					assert.equal(totals.output_tokens, expected.output);
					assert.equal(totals.cache_read_tokens, expected.cacheRead);
					assert.equal(currentRecord.calls, expected.calls);
					assert.equal(currentRecord.input, expected.input);
					assert.equal(currentRecord.output, expected.output);
					assert.equal(currentRecord.cacheRead, expected.cacheRead);
					assert.equal(currentRecord.cacheWrite, expected.cacheWrite);
					assert.equal(currentRecord.totalTokens, expected.totalTokens);
					assert.equal(currentRecord.cost, expected.cost);
					previousTotals = totals;
					previousRecord = currentRecord;
				};
				for (let i = 0; i < steps.length; i += 1) {
					const entry = entryOf(steps[i], i);
					if (entry.type === "message") {
						await handlers.message_end({ message: entry.message }, ctx);
						account(entry);
						check();
						entries.push(entry);
						await handlers.turn_end({}, ctx);
						check();
					} else {
						entries.push(entry);
						account(entry);
						if (entry.type === "compaction") await handlers.session_compact({ compactionEntry: entry }, ctx);
						else if (entry.type === "branch_summary") await handlers.session_tree({}, ctx);
						else await handlers.turn_end({}, ctx);
						check();
					}
				}
				rmSync(dir, { recursive: true, force: true });
			},
			{ runs: 40, seed: 4404 },
		);
	} finally {
		restoreEnv(saved);
	}
});

test("R5 a linked worktree records into the matching main checkout folder", () => {
	const gitEnv = { ...process.env };
	for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) delete gitEnv[key];
	const git = (cwd, ...args) => {
		const result = spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
		assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
		return result.stdout;
	};
	const saved = saveEnv();
	try {
		forAll(
			gen.record({
				segments: gen.array(gen.pick(["a", "b", "c"]), 2),
				name: gen.pick(["agent", "worker one", "team/z"]),
				wtPlanning: gen.bool(),
			}),
			(value) => {
				const dir = caseDir("r5");
				const main = join(dir, "main");
				const worktree = join(dir, "worktree");
				mkdirSync(main);
				git(main, "init", "-q");
				git(main, "config", "user.email", "test@example.com");
				git(main, "config", "user.name", "Test");
				writeFileSync(join(main, "README.md"), "x\n");
				git(main, "add", "README.md");
				git(main, "commit", "-q", "-m", "init");
				git(main, "worktree", "add", "-q", "-b", "side", worktree);
				const relative = join("case", ...value.segments);
				const withPlanning = join(main, relative, "with");
				const withoutPlanning = join(main, relative, "without");
				mkdirSync(withPlanning, { recursive: true });
				mkdirSync(join(withPlanning, ".planning"), { recursive: true });
				mkdirSync(withoutPlanning, { recursive: true });
				const wtWith = join(worktree, relative, "with");
				const wtWithout = join(worktree, relative, "without");
				mkdirSync(wtWith, { recursive: true });
				mkdirSync(wtWithout, { recursive: true });
				if (value.wtPlanning) mkdirSync(join(wtWithout, ".planning"), { recursive: true });
				const safe = value.name.replace(/[^A-Za-z0-9._-]/g, "-");
				const envDir = join(dir, "env-meter");
				assert.equal(
					meterFile(wtWith, value.name, { env: {}, home: CLEAN_HOME }),
					join(realpathSync(main), relative, "with", ".planning", "meter", `${safe}.jsonl`),
				);
				assert.equal(
					meterFile(wtWithout, value.name, { env: {}, home: CLEAN_HOME }),
					join(CLEAN_HOME, ".pi", "agent", "meter", `${safe}.jsonl`),
				);
				assert.equal(
					meterFile(wtWith, value.name, { env: { PI_METER_DIR: envDir }, home: CLEAN_HOME }),
					join(envDir, `${safe}.jsonl`),
				);
				rmSync(dir, { recursive: true, force: true });
			},
			{ runs: 3, seed: 5505 },
		);
	} finally {
		restoreEnv(saved);
	}
});

test("R6 measuring never throws into the session or changes what pi sees", async () => {
	const saved = saveEnv();
	try {
		await forAllAsync(
			gen.record({
				spans: gen.bool(),
				ctxMode: gen.pick(["null", "missing", "entriesThrow", "entriesNull", "idsThrow", "cwdBad", "valid"]),
				eventMode: gen.pick(["null", "empty", "badMessage", "compaction", "validMessage"]),
				handler: gen.pick([
					"session_start",
					"agent_settled",
					"session_tree",
					"turn_end",
					"session_compact",
					"session_shutdown",
					"agent_start",
					"agent_end",
					"turn_start",
					"before_provider_request",
					"message_end",
					"session_before_compact",
					"tool_execution_start",
					"tool_execution_end",
				]),
			}),
			async (value) => {
				const dir = caseDir("r6");
				const spansDir = join(dir, "spans");
				const meterDir = join(dir, "records");
				mkdirSync(spansDir, { recursive: true });
				mkdirSync(meterDir, { recursive: true });
				cleanEnv(value.spans ? { spansDir, meterDir } : { meterDir });
				const { handlers, registeredTool } = loadHandlers();
				assert.equal(registeredTool, false, "the meter registers no tool");
				const entries = [];
				let ctx;
				if (value.ctxMode === "null") ctx = null;
				else if (value.ctxMode === "missing") ctx = {};
				else if (value.ctxMode === "entriesThrow") {
					ctx = {
						cwd: dir,
						sessionManager: {
							getEntries: () => {
								throw new Error("entries failed");
							},
							getSessionId: () => "s6",
							getSessionName: () => "agent",
						},
					};
				} else if (value.ctxMode === "entriesNull") {
					ctx = {
						cwd: dir,
						sessionManager: {
							getEntries: () => null,
							getSessionId: () => "s6",
							getSessionName: () => "agent",
						},
					};
				} else if (value.ctxMode === "idsThrow") {
					ctx = {
						cwd: dir,
						sessionManager: {
							getEntries: () => entries,
							getSessionId: () => {
								throw new Error("id failed");
							},
							getSessionName: () => {
								throw new Error("name failed");
							},
						},
					};
				} else if (value.ctxMode === "cwdBad") {
					ctx = ctxOf(entries, { sessionId: "s6", name: "agent", cwd: null });
				} else {
					ctx = ctxOf(entries, { sessionId: "s6", name: "agent", cwd: dir });
				}
				const usage = usageOf({ input: 3, output: 2, cacheRead: 1, cacheWrite: 0, costMicros: 5000 });
				const event =
					value.eventMode === "null"
						? null
						: value.eventMode === "empty"
							? {}
							: value.eventMode === "badMessage"
								? { message: { role: "assistant", usage: null } }
								: value.eventMode === "compaction"
									? { compactionEntry: { usage: null } }
									: { message: { role: "assistant", model: "m", usage } };
				const entriesBefore = JSON.stringify(entries);
				const eventBefore = JSON.stringify(event);
				if (handlers.session_start) {
					const startBefore = JSON.stringify(event);
					const result = handlers.session_start(event, ctx);
					assert.equal(await result, undefined, "session_start returns nothing");
					assert.equal(JSON.stringify(event), startBefore, "session_start does not change the event");
				}
				const handler = handlers[value.handler];
				if (handler) {
					const result = handler(event, ctx);
					assert.ok(result && typeof result.then === "function", `${value.handler} is async like pi expects`);
					assert.equal(await result, undefined, `${value.handler} returns nothing to pi`);
					assert.equal(JSON.stringify(event), eventBefore, `${value.handler} does not change the event`);
					assert.equal(JSON.stringify(entries), entriesBefore, `${value.handler} does not change the entries`);
				}
				assert.equal(process.env.PI_METER_PROXY_UPSTREAM, undefined, "proxy off adds no upstream variable");
				assert.equal(process.env.PI_METER_PROXY_BASE, undefined, "proxy off adds no parent proxy record");
				assert.equal(process.env.PI_METER_PROXY_ORIGINAL_BASE, undefined, "proxy off adds no original base record");
				assert.equal(process.env.COMMANDCODE_API_BASE, undefined, "proxy off changes no provider base");
				const beforeShutdown = { event: JSON.stringify(event), entries: JSON.stringify(entries) };
				if (handlers.session_shutdown) {
					const result = handlers.session_shutdown(event, ctx);
					assert.equal(await result, undefined, "session_shutdown returns nothing");
					assert.equal(JSON.stringify(event), beforeShutdown.event, "session_shutdown does not change the event");
					assert.equal(JSON.stringify(entries), beforeShutdown.entries, "session_shutdown does not change the entries");
				}
				rmSync(dir, { recursive: true, force: true });
			},
			{ runs: 60, seed: 6606 },
		);
	} finally {
		restoreEnv(saved);
	}
});
