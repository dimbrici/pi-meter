// Tests for the extension entry. Node strips its types itself, and its only import
// from pi is type-only, so no pi install is needed. Each case works in its own temp
// directory, removed afterwards.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import factory from "../extensions/meter.ts";

const made = [];
let root;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "meter-entry-test-"));
	// A harness project: records go to its .planning/meter/.
	mkdirSync(join(root, ".planning"));
	made.push(root);
});
after(() => {
	for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** The factory run against a fake pi that records handlers and fails on registerTool. */
function load() {
	const handlers = {};
	const pi = {
		on: (event, handler) => {
			handlers[event] = handler;
		},
		registerTool: () => assert.fail("the meter must not register a tool"),
	};
	factory(pi);
	return handlers;
}

const call = (at) => ({
	type: "message",
	id: `m${at}`,
	timestamp: new Date(at).toISOString(),
	message: {
		role: "assistant",
		timestamp: at,
		usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { total: 0.1 } },
	},
});

const ctxOf = (entries, sessionName = () => undefined) => ({
	cwd: root,
	sessionManager: { getEntries: () => entries, getSessionId: () => "abc", getSessionName: sessionName },
});
const recordsOf = (name = "session-abc") =>
	readFileSync(join(root, ".planning", "meter", `${name}.jsonl`), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));

describe("meter entry", () => {
	test("records the session on agent_settled, once per change, and registers no tool", async () => {
		const handlers = load();
		const entries = [call(1_000)];
		const ctx = ctxOf(entries);
		await handlers.agent_settled({}, ctx);
		const [record] = recordsOf();
		assert.equal(record.session, "abc");
		assert.equal(record.agent, "session-abc");
		assert.equal(record.calls, 1);

		await handlers.agent_settled({}, ctx);
		assert.equal(recordsOf().length, 1, "nothing new, nothing recorded");

		entries.push(call(2_000));
		await handlers.agent_settled({}, ctx);
		assert.equal(recordsOf().length, 2);
	});

	test("a named session is recorded under its name, including one given part way", async () => {
		const handlers = load();
		const entries = [call(1_000)];
		let sessionName;
		const ctx = ctxOf(entries, () => sessionName);
		await handlers.agent_settled({}, ctx);
		assert.equal(recordsOf()[0].agent, "session-abc");

		sessionName = "fix login";
		entries.push(call(2_000));
		await handlers.agent_settled({}, ctx);
		const [record] = recordsOf("fix-login");
		assert.equal(record.agent, "fix login");
		assert.equal(record.calls, 2);
	});

	test("a failing session manager never throws out of the handler", async () => {
		const handlers = load();
		const ctx = {
			cwd: root,
			sessionManager: {
				getEntries: () => {
					throw new Error("boom");
				},
				getSessionId: () => "abc",
				getSessionName: () => undefined,
			},
		};
		await assert.doesNotReject(async () => handlers.agent_settled({}, ctx));
	});

	test("turn_end alone writes the session's record before the session settles", async () => {
		const handlers = load();
		const entries = [call(1_000)];
		const ctx = ctxOf(entries);
		await handlers.turn_end({}, ctx);
		assert.equal(recordsOf().length, 1);
		assert.equal(recordsOf()[0].calls, 1);

		entries.push(call(2_000));
		await handlers.turn_end({}, ctx);
		assert.equal(recordsOf().length, 2);
		assert.equal(recordsOf()[1].calls, 2);
	});

	test("session_compact writes the session's record before the session settles", async () => {
		const handlers = load();
		await handlers.session_compact({}, ctxOf([call(1_000)]));
		assert.equal(recordsOf().length, 1);
		assert.equal(recordsOf()[0].calls, 1);
	});

	test("session_tree writes the session's record", async () => {
		const handlers = load();
		await handlers.session_tree({}, ctxOf([call(1_000)]));
		assert.equal(recordsOf().length, 1);
		assert.equal(recordsOf()[0].calls, 1);
	});

	test("session_shutdown writes the session's record when the session did not settle", async () => {
		const handlers = load();
		await handlers.session_shutdown({}, ctxOf([call(1_000)]));
		assert.equal(recordsOf().length, 1);
		assert.equal(recordsOf()[0].calls, 1);
	});

	test("shutdown after settle writes nothing new", async () => {
		const handlers = load();
		const entries = [call(1_000)];
		const ctx = ctxOf(entries);
		await handlers.agent_settled({}, ctx);
		await handlers.turn_end({}, ctx);
		await handlers.session_compact({}, ctx);
		await handlers.session_shutdown({}, ctx);
		assert.equal(recordsOf().length, 1);
	});

	test("a resumed session with no new work writes nothing at shutdown", async () => {
		const handlers = load();
		const entries = [call(1_000)];
		const ctx = ctxOf(entries);
		await handlers.session_start({}, ctx);
		await handlers.session_shutdown({}, ctx);
		assert.equal(existsSync(join(root, ".planning", "meter", "session-abc.jsonl")), false);

		entries.push({
			type: "usage",
			id: "u1",
			timestamp: new Date(2_000).toISOString(),
			kind: "title",
			usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 4, cost: { total: 0.01 } },
		});
		await handlers.session_shutdown({}, ctx);
		const [record] = recordsOf();
		assert.equal(record.calls, 1);
		assert.equal(record.totalTokens, 16);
	});

	test("an empty session still records on its first new call", async () => {
		const handlers = load();
		const entries = [];
		const ctx = ctxOf(entries);
		await handlers.session_start({}, ctx);
		await handlers.session_shutdown({}, ctx);
		assert.equal(existsSync(join(root, ".planning", "meter", "session-abc.jsonl")), false);

		entries.push(call(1_000));
		await handlers.session_shutdown({}, ctx);
		assert.equal(recordsOf().length, 1);
	});

	test("a failing record write never throws out of turn_end", async () => {
		const handlers = load();
		writeFileSync(join(root, ".planning", "meter"), "not a folder\n");
		await assert.doesNotReject(async () => handlers.turn_end({}, ctxOf([call(1_000)])));
	});
});

describe("meter entry: step spans", () => {
	const spanFiles = (dir) => (existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".otlp.jsonl")) : []);
	/** Each file line is one ExportTraceServiceRequest; these are the spans in all of them. */
	const spansIn = (dir) =>
		spanFiles(dir).flatMap((name) =>
			readFileSync(join(dir, name), "utf8")
				.trim()
				.split("\n")
				.flatMap((line) => JSON.parse(line).resourceSpans[0].scopeSpans[0].spans),
		);
	const attrOf = (span, key) => {
		const value = span.attributes.find((a) => a.key === key)?.value;
		return value && Object.values(value)[0];
	};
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
	let saved;
	let savedFetch;

	beforeEach(() => {
		saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
		savedFetch = globalThis.fetch;
		for (const key of ENV) delete process.env[key];
		// An empty agent dir, so a spans folder on this machine cannot turn spans on.
		process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "meter-agent-"));
		made.push(process.env.PI_CODING_AGENT_DIR);
		// An empty home too, so a settings file on this machine cannot either.
		process.env.HOME = mkdtempSync(join(tmpdir(), "meter-home-"));
		made.push(process.env.HOME);
	});
	afterEach(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		globalThis.fetch = savedFetch;
	});

	test("spans are off by default: only the cost record handlers, no span file", async () => {
		const handlers = load();
		assert.deepEqual(Object.keys(handlers).sort(), [
			"agent_settled",
			"message_end",
			"session_compact",
			"session_shutdown",
			"session_start",
			"session_tree",
			"turn_end",
		]);
		assert.equal(process.env.PI_METER_SPANS_DIR, undefined);
	});

	test("PI_METER_SPANS_DIR turns spans on and writes one .otlp.jsonl file per process and session", async () => {
		const dir = join(root, "spans");
		process.env.PI_METER_SPANS_DIR = dir;
		const handlers = load();
		for (const event of [
			"session_start",
			"session_shutdown",
			"agent_start",
			"agent_end",
			"turn_start",
			"turn_end",
			"before_provider_request",
			"message_end",
			"tool_execution_start",
			"tool_execution_end",
			"session_before_compact",
			"session_compact",
			"session_tree",
			"agent_settled",
		]) {
			assert.equal(typeof handlers[event], "function", event);
		}
		const ctx = ctxOf([call(1_000)]);
		await handlers.session_start({}, ctx);
		await handlers.agent_start({});
		await handlers.turn_start({ turnIndex: 0 });
		await handlers.tool_execution_start({ toolCallId: "c1", toolName: "bash" });
		await handlers.tool_execution_end({ toolCallId: "c1", isError: true });
		await handlers.turn_end({});
		await handlers.agent_end({});
		await handlers.session_shutdown({});
		const [file] = spanFiles(dir);
		assert.match(file, new RegExp(`^${process.pid}-abc\\.otlp\\.jsonl$`));
		const spans = spansIn(dir);
		assert.deepEqual(
			spans.map((span) => attrOf(span, "pi_meter.step")),
			["tool", "turn", "agent", "session"],
		);
		assert.equal(attrOf(spans[0], "error.type"), "tool_error");
		assert.equal(
			attrOf(spans[3], "gen_ai.agent.name"),
			"session-abc",
			"the span agent is the session name, or session-<id> without one",
		);
	});

	test("a compaction's model call is in the spans and in the session's run totals, once", async () => {
		const dir = join(root, "spans");
		process.env.PI_METER_SPANS_DIR = dir;
		const handlers = load();
		const entries = [call(1_000)];
		const ctx = { ...ctxOf(entries), model: { provider: "p1", id: "m1" } };
		const usage = { input: 40, output: 8, cost: { total: 0.5 } };
		await handlers.session_start({}, ctx);
		const message = { role: "assistant", model: "m1", usage: { cost: { total: 0.25 } } };
		await handlers.message_end({ message }, ctx);
		const totalsFile = () => {
			const [totals] = readdirSync(dir).filter((name) => name.endsWith(".totals.json"));
			return JSON.parse(readFileSync(join(dir, totals), "utf8"));
		};
		assert.equal(totalsFile().cost_usd, 0.25, "the ending message counts before it is stored");
		entries.push({ type: "message", id: "m2", timestamp: new Date(2_000).toISOString(), message });
		await handlers.turn_end({}, ctx);
		assert.equal(totalsFile().cost_usd, 0.25, "the stored message is not counted twice");
		const before = await handlers.session_before_compact({}, ctx);
		assert.equal(before, undefined, "returning a value here would change the compaction");
		await new Promise((done) => setTimeout(done, 20));
		const compactionEntry = { type: "compaction", id: "c1", timestamp: new Date(3_000).toISOString(), usage };
		entries.push(compactionEntry);
		await handlers.session_compact({ compactionEntry }, ctx);
		await handlers.session_shutdown({}, ctx);
		const calls = spansIn(dir).filter((span) => attrOf(span, "pi_meter.step") === "llm");
		assert.deepEqual(
			calls.map((span) => [span.name, attrOf(span, "pi_meter.cost_usd")]),
			[
				["chat m1", 0.25],
				["chat m1", 0.5],
			],
		);
		const used = totalsFile();
		assert.equal(used.cost_usd, 0.75);
		assert.equal(used.input_tokens, 40);
		assert.equal(used.output_tokens, 8);
		assert.equal(used.cache_read_tokens, 0);
		assert.equal(used.model_calls, 2);
		assert.ok(
			BigInt(calls[1].endTimeUnixNano) - BigInt(calls[1].startTimeUnixNano) >= 10_000_000n,
			"it has a duration",
		);
	});

	test("message_end counts an ending assistant or toolResult message once", async () => {
		const dir = join(root, "spans");
		process.env.PI_METER_SPANS_DIR = dir;
		const handlers = load();
		const entries = [];
		const ctx = ctxOf(entries);
		await handlers.session_start({}, ctx);
		const totalsFile = () => {
			const [totals] = readdirSync(dir).filter((name) => name.endsWith(".totals.json"));
			return JSON.parse(readFileSync(join(dir, totals), "utf8"));
		};
		const assistant = call(2_000).message;
		const toolResult = {
			role: "toolResult",
			timestamp: 3_000,
			usage: { input: 5, output: 1, cacheRead: 2, cacheWrite: 3, cost: { total: 0.2 } },
		};
		const plainResult = { role: "toolResult", timestamp: 4_000 };
		await handlers.message_end({ message: assistant }, ctx);
		assert.equal(totalsFile().input_tokens, 10);
		assert.equal(totalsFile().model_calls, 1);
		entries.push({ type: "message", id: "m1", timestamp: new Date(2_000).toISOString(), message: assistant });
		await handlers.message_end({ message: toolResult }, ctx);
		assert.equal(totalsFile().cost_usd, 0.3);
		assert.equal(totalsFile().input_tokens, 20);
		assert.equal(totalsFile().output_tokens, 3);
		assert.equal(totalsFile().cache_read_tokens, 2);
		assert.equal(totalsFile().model_calls, 1);
		entries.push({ type: "message", id: "m2", timestamp: new Date(3_000).toISOString(), message: toolResult });
		await handlers.message_end({ message: plainResult }, ctx);
		assert.equal(totalsFile().cost_usd, 0.3);
		entries.push({ type: "message", id: "m3", timestamp: new Date(4_000).toISOString(), message: plainResult });
		await handlers.turn_end({}, ctx);
		assert.equal(totalsFile().cost_usd, 0.3);
		assert.equal(totalsFile().input_tokens, 20);
		assert.equal(totalsFile().model_calls, 1);
	});

	test("a replaced message is counted once in the totals file and the record", async () => {
		const dir = join(root, "spans");
		process.env.PI_METER_SPANS_DIR = dir;
		const handlers = load();
		const entries = [];
		const ctx = ctxOf(entries);
		await handlers.session_start({}, ctx);
		const totalsFile = () => {
			const [totals] = readdirSync(dir).filter((name) => name.endsWith(".totals.json"));
			return JSON.parse(readFileSync(join(dir, totals), "utf8"));
		};
		const original = call(2_000);
		const replacement = { ...original.message };
		await handlers.message_end({ message: replacement }, ctx);
		assert.equal(totalsFile().cost_usd, 0.1);
		assert.equal(totalsFile().input_tokens, 10);
		assert.equal(recordsOf().at(-1).cost, 0.1);
		assert.equal(recordsOf().at(-1).input, 10);
		entries.push(original);
		await handlers.turn_end({}, ctx);
		assert.equal(totalsFile().cost_usd, 0.1);
		assert.equal(totalsFile().input_tokens, 10);
		assert.equal(recordsOf().at(-1).cost, 0.1);
		assert.equal(recordsOf().at(-1).input, 10);
	});

	test("a resumed session counts only its new work", async () => {
		const dir = join(root, "spans");
		process.env.PI_METER_SPANS_DIR = dir;
		const handlers = load();
		const entries = [call(1_000)];
		const ctx = ctxOf(entries);
		await handlers.session_start({}, ctx);
		const next = call(2_000);
		await handlers.message_end({ message: next.message }, ctx);
		entries.push(next);
		await handlers.turn_end({}, ctx);
		const [totals] = readdirSync(dir).filter((name) => name.endsWith(".totals.json"));
		const used = JSON.parse(readFileSync(join(dir, totals), "utf8"));
		assert.equal(used.cost_usd, 0.1);
		assert.equal(used.input_tokens, 10);
		assert.equal(used.output_tokens, 2);
		assert.equal(used.cache_read_tokens, 0);
	});

	test("session_tree updates the totals and writes the record", async () => {
		const dir = join(root, "spans");
		process.env.PI_METER_SPANS_DIR = dir;
		const handlers = load();
		const entries = [call(1_000)];
		const ctx = ctxOf(entries);
		await handlers.session_start({}, ctx);
		entries.push({
			type: "branch_summary",
			id: "b1",
			timestamp: new Date(2_000).toISOString(),
			usage: { input: 7, output: 3, cacheRead: 2, cacheWrite: 1, totalTokens: 13, cost: { total: 0.4 } },
		});
		await handlers.session_tree({}, ctx);
		assert.equal(recordsOf().length, 1);
		const [totals] = readdirSync(dir).filter((name) => name.endsWith(".totals.json"));
		const used = JSON.parse(readFileSync(join(dir, totals), "utf8"));
		assert.equal(used.cost_usd, 0.4);
		assert.equal(used.input_tokens, 10);
		assert.equal(used.output_tokens, 3);
		assert.equal(used.cache_read_tokens, 2);
	});

	test("the session span carries pi's session name when it has one", async () => {
		process.env.PI_METER_SPANS_DIR = join(root, "spans");
		const handlers = load();
		const ctx = ctxOf([call(1_000)], () => "worker-1");
		await handlers.session_start({}, ctx);
		await handlers.session_shutdown({});
		const [span] = spansIn(join(root, "spans"));
		assert.equal(span.name, "invoke_agent worker-1");
		assert.equal(attrOf(span, "gen_ai.agent.name"), "worker-1");
	});

	test("the meter's own record is still written when spans are on", async () => {
		process.env.PI_METER_SPANS_DIR = join(root, "spans");
		const handlers = load();
		const entries = [];
		const ctx = ctxOf(entries);
		await handlers.session_start({}, ctx);
		entries.push(call(1_000));
		await handlers.agent_settled({}, ctx);
		assert.equal(recordsOf().length, 1);
	});

	test("a spans folder in the pi agent dir turns spans on, and children inherit PI_METER_SPANS_DIR", async () => {
		const dir = join(process.env.PI_CODING_AGENT_DIR, "meter-spans");
		mkdirSync(dir);
		load();
		assert.equal(process.env.PI_METER_SPANS_DIR, dir);
	});

	test("TRACEPARENT in the environment makes the session join that trace", async () => {
		process.env.PI_METER_SPANS_DIR = join(root, "spans");
		process.env.TRACEPARENT = `00-${"b".repeat(32)}-${"c".repeat(16)}-01`;
		const handlers = load();
		await handlers.session_start({}, ctxOf([call(1_000)]));
		await handlers.session_shutdown({});
		const [span] = spansIn(join(root, "spans"));
		assert.equal(span.traceId, "b".repeat(32));
		assert.equal(span.parentSpanId, "c".repeat(16));
	});

	describe("a pi-meter.json settings file", () => {
		const settings = (dir, values) => {
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "pi-meter.json"), JSON.stringify(values));
		};

		test("in the default agent dir under home reaches a session whose env has none of it", async () => {
			// A worker started in a terminal pane: no PI_CODING_AGENT_DIR, no PI_METER_SPANS_DIR.
			delete process.env.PI_CODING_AGENT_DIR;
			const dir = join(root, "spans");
			const trial = `00-${"a".repeat(32)}-${"b".repeat(16)}-01`;
			settings(join(process.env.HOME, ".pi", "agent"), { PI_METER_SPANS_DIR: dir, TRACEPARENT: trial });
			const handlers = load();
			assert.equal(process.env.PI_METER_SPANS_DIR, dir);
			await handlers.session_start({}, ctxOf([call(1_000)]));
			await handlers.session_shutdown({});
			const [span] = spansIn(dir);
			assert.equal(span.traceId, "a".repeat(32));
			assert.equal(span.parentSpanId, "b".repeat(16), "every session hangs under the given span");
			assert.equal(existsSync(join(dir, "trace-context")), false, "the folder is not claimed");
		});

		test("wins over the environment, and its endpoint and headers are used to send", async () => {
			const dir = join(root, "spans");
			process.env.PI_METER_SPANS_DIR = join(root, "elsewhere");
			process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://wrong:1";
			settings(process.env.PI_CODING_AGENT_DIR, {
				PI_METER_SPANS_DIR: dir,
				OTEL_EXPORTER_OTLP_ENDPOINT: "http://host.docker.internal:5000",
				OTEL_EXPORTER_OTLP_HEADERS: "x-mlflow-experiment-id=3",
			});
			const sent = [];
			globalThis.fetch = async (url, init) => {
				sent.push({ url, header: init.headers["x-mlflow-experiment-id"] });
				return { ok: true, status: 200, text: async () => "{}" };
			};
			const handlers = load();
			await handlers.session_start({}, ctxOf([call(1_000)]));
			await handlers.session_shutdown({});
			assert.deepEqual(sent, [{ url: "http://host.docker.internal:5000/v1/traces", header: "3" }]);
			assert.deepEqual(spanFiles(dir), []);
		});
	});

	describe("with an OTLP endpoint", () => {
		const run = async (handlers) => {
			await handlers.session_start({}, ctxOf([call(1_000)]));
			await handlers.agent_start({});
			await handlers.tool_execution_start({ toolCallId: "c1", toolName: "bash" });
			await handlers.tool_execution_end({ toolCallId: "c1", isError: false });
			await handlers.agent_end({});
			await handlers.session_shutdown({});
		};

		test("spans are POSTed to <endpoint>/v1/traces at session_shutdown, with the headers, and no file is written", async () => {
			const dir = join(root, "spans");
			process.env.PI_METER_SPANS_DIR = dir;
			process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:5000/";
			process.env.OTEL_EXPORTER_OTLP_HEADERS = "x-mlflow-experiment-id=1";
			const posts = [];
			globalThis.fetch = async (url, init) => {
				posts.push({ url, init });
				return { ok: true, status: 200 };
			};
			await run(load());
			assert.ok(posts.length >= 1);
			for (const post of posts) {
				assert.equal(post.url, "http://127.0.0.1:5000/v1/traces");
				assert.equal(post.init.headers["x-mlflow-experiment-id"], "1");
				assert.equal(post.init.headers["content-type"], "application/json");
			}
			const sent = posts.flatMap((p) => JSON.parse(p.init.body).resourceSpans[0].scopeSpans[0].spans);
			assert.deepEqual(
				sent.map((span) => span.name),
				["execute_tool bash", "agent run", "invoke_agent session-abc"],
			);
			assert.deepEqual(spanFiles(dir), [], "nothing on disk when the POST succeeds");
		});

		test("labels go out with every request, and the last session to close sends the run's totals", async () => {
			process.env.PI_METER_SPANS_DIR = join(root, "spans");
			process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:5000";
			process.env.OTEL_RESOURCE_ATTRIBUTES = "arm=harness";
			const resources = [];
			globalThis.fetch = async (_url, init) => {
				const { attributes } = JSON.parse(init.body).resourceSpans[0].resource;
				resources.push(Object.fromEntries(attributes.map((a) => [a.key, Object.values(a.value)[0]])));
				return { ok: true, status: 200 };
			};
			const start = async (id) => {
				const handlers = load();
				const manager = { getEntries: () => [], getSessionId: () => id, getSessionName: () => id };
				await handlers.session_start({}, { cwd: root, sessionManager: manager });
				return handlers;
			};
			const boss = await start("boss");
			const worker = await start("worker");
			await boss.message_end({ message: call(1_000).message });
			await worker.message_end({ message: call(2_000).message });
			await worker.tool_execution_start({ toolCallId: "c1", toolName: "bash" });
			await worker.tool_execution_end({ toolCallId: "c1", isError: true });
			// The worker is killed: no session_shutdown. What it used must still count.
			await boss.session_shutdown({});
			assert.deepEqual(resources.at(-1), {
				"service.name": "pi-meter",
				arm: "harness",
				"pi_meter.run.sessions": "2",
				"pi_meter.run.cost_usd": 0.2,
				"pi_meter.run.input_tokens": "20",
				"pi_meter.run.output_tokens": "4",
				"pi_meter.run.cache_read_tokens": "0",
				"pi_meter.run.model_calls": "2",
				"pi_meter.run.tool_errors": "1",
				"pi_meter.run.waiting_s": "0",
			});
		});

		test("a killed session leaves its finished steps in the file", async () => {
			const dir = join(root, "spans");
			process.env.PI_METER_SPANS_DIR = dir;
			process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:5000";
			globalThis.fetch = async () => ({ ok: true, status: 200 });
			const handlers = load();
			await handlers.session_start({}, ctxOf([]));
			await handlers.agent_start({});
			await handlers.tool_execution_start({ toolCallId: "c1", toolName: "bash" });
			await handlers.tool_execution_end({ toolCallId: "c1", isError: false });
			// Killed here: no agent_end, no session_shutdown.
			assert.deepEqual(
				spansIn(dir).map((span) => span.name),
				["execute_tool bash"],
			);
		});

		test("a failed POST keeps the spans in the file and reports on stderr", async () => {
			const dir = join(root, "spans");
			process.env.PI_METER_SPANS_DIR = dir;
			process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:5000";
			globalThis.fetch = async () => ({ ok: false, status: 500 });
			const written = [];
			const realWrite = process.stderr.write;
			process.stderr.write = (chunk) => {
				written.push(String(chunk));
				return true;
			};
			try {
				await run(load());
			} finally {
				process.stderr.write = realWrite;
			}
			assert.equal(spansIn(dir).length, 3);
			assert.ok(written.some((line) => /^meter: span export failed, kept in .*\.otlp\.jsonl: .*500/.test(line)));
		});
	});

	describe("the trial's trace context", () => {
		const ctxFor = (id) => ({
			cwd: root,
			sessionManager: { getEntries: () => [call(1_000)], getSessionId: () => id, getSessionName: () => undefined },
		});
		const session = async (id) => {
			const handlers = load();
			await handlers.session_start({}, ctxFor(id));
			await handlers.session_shutdown({});
		};
		const sessionSpan = (dir, id) =>
			spansIn(dir).find(
				(span) => span.name.startsWith("invoke_agent") && attrOf(span, "gen_ai.conversation.id") === id,
			);

		test("the first session writes trace-context naming its own session span, which has no parent", async () => {
			const dir = join(root, "spans");
			process.env.PI_METER_SPANS_DIR = dir;
			await session("one");
			const span = sessionSpan(dir, "one");
			assert.equal("parentSpanId" in span, false);
			assert.equal(readFileSync(join(dir, "trace-context"), "utf8"), `00-${span.traceId}-${span.spanId}-01\n`);
		});

		test("a later session in the folder joins that trace under the first session, and the file is unchanged", async () => {
			const dir = join(root, "spans");
			process.env.PI_METER_SPANS_DIR = dir;
			await session("one");
			const before = readFileSync(join(dir, "trace-context"), "utf8");
			await session("two");
			const first = sessionSpan(dir, "one");
			const second = sessionSpan(dir, "two");
			assert.equal(second.traceId, first.traceId);
			assert.equal(second.parentSpanId, first.spanId);
			for (const span of spansIn(dir)) assert.equal(span.traceId, first.traceId);
			assert.equal(readFileSync(join(dir, "trace-context"), "utf8"), before);
		});

		test("claiming the folder leaves no temporary file behind", async () => {
			const dir = join(root, "spans");
			process.env.PI_METER_SPANS_DIR = dir;
			await session("one");
			await session("two");
			const names = readdirSync(dir);
			assert.ok(names.includes("trace-context"));
			assert.deepEqual(
				names.filter((name) => name.endsWith(".tmp")),
				[],
			);
		});

		test("a trace-context already in the folder wins over TRACEPARENT", async () => {
			const dir = join(root, "spans");
			mkdirSync(dir);
			process.env.PI_METER_SPANS_DIR = dir;
			writeFileSync(join(dir, "trace-context"), `00-${"a".repeat(32)}-${"b".repeat(16)}-01\n`);
			process.env.TRACEPARENT = `00-${"d".repeat(32)}-${"e".repeat(16)}-01`;
			await session("one");
			const span = sessionSpan(dir, "one");
			assert.equal(span.traceId, "a".repeat(32));
			assert.equal(span.parentSpanId, "b".repeat(16));
			assert.equal(readFileSync(join(dir, "trace-context"), "utf8"), `00-${"a".repeat(32)}-${"b".repeat(16)}-01\n`);
		});

		test("TRACEPARENT is used when the folder has no trace-context, and the claimed file carries its trace id", async () => {
			const dir = join(root, "spans");
			process.env.PI_METER_SPANS_DIR = dir;
			process.env.TRACEPARENT = `00-${"d".repeat(32)}-${"e".repeat(16)}-01`;
			await session("one");
			const span = sessionSpan(dir, "one");
			assert.equal(span.traceId, "d".repeat(32));
			assert.equal(span.parentSpanId, "e".repeat(16));
			assert.equal(readFileSync(join(dir, "trace-context"), "utf8"), `00-${"d".repeat(32)}-${span.spanId}-01\n`);
		});
	});

	test("an unwritable spans folder switches spans off for the session and never throws", async () => {
		process.env.PI_METER_SPANS_DIR = join(root, "not-a-dir", "spans");
		writeFileSync(join(root, "not-a-dir"), "a file where the folder should be");
		const handlers = load();
		const entries = [];
		const ctx = ctxOf(entries);
		await assert.doesNotReject(async () => handlers.session_start({}, ctx));
		await assert.doesNotReject(async () => handlers.agent_start({}));
		await assert.doesNotReject(async () => handlers.session_shutdown({}));
		entries.push(call(1_000));
		await handlers.agent_settled({}, ctx);
		assert.equal(recordsOf().length, 1, "the meter keeps recording");
	});
});
