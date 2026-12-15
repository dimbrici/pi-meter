// Tests for the extension entry. Node strips its types itself, and its only import
// from pi is type-only, so no pi install is needed. Each case works in its own temp
// directory, removed afterwards.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
});

describe("meter entry: step spans", () => {
	const spanFiles = (dir) => readdirSync(dir).filter((name) => name.endsWith(".spans.jsonl"));
	const spansIn = (dir) =>
		spanFiles(dir).flatMap((name) =>
			readFileSync(join(dir, name), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line)),
		);
	let savedDir;
	let savedAgentDir;

	beforeEach(() => {
		savedDir = process.env.PI_METER_SPANS_DIR;
		savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		delete process.env.PI_METER_SPANS_DIR;
		// An empty agent dir, so a spans folder on this machine cannot turn spans on.
		process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "meter-agent-"));
		made.push(process.env.PI_CODING_AGENT_DIR);
	});
	afterEach(() => {
		for (const [key, value] of [
			["PI_METER_SPANS_DIR", savedDir],
			["PI_CODING_AGENT_DIR", savedAgentDir],
		]) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	test("spans are off by default: only the two meter handlers, no span file", async () => {
		const handlers = load();
		assert.deepEqual(Object.keys(handlers).sort(), ["agent_settled", "session_start"]);
		assert.equal(process.env.PI_METER_SPANS_DIR, undefined);
	});

	test("PI_METER_SPANS_DIR turns spans on and writes one file per session", async () => {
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
		assert.match(file, new RegExp(`^${process.pid}-abc\\.spans\\.jsonl$`));
		const spans = spansIn(dir);
		assert.deepEqual(
			spans.map((span) => span.kind),
			["tool", "turn", "agent", "session"],
		);
		assert.equal(spans[0].attrs.is_error, true);
		assert.equal(
			spans[3].attrs.agent,
			"session-abc",
			"the span agent is the session name, or session-<id> without one",
		);
	});

	test("the session span carries pi's session name when it has one", async () => {
		process.env.PI_METER_SPANS_DIR = join(root, "spans");
		const handlers = load();
		const ctx = ctxOf([call(1_000)], () => "worker-1");
		await handlers.session_start({}, ctx);
		await handlers.session_shutdown({});
		const [span] = spansIn(join(root, "spans"));
		assert.equal(span.name, "worker-1");
		assert.equal(span.attrs.agent, "worker-1");
	});

	test("the meter's own record is still written when spans are on", async () => {
		process.env.PI_METER_SPANS_DIR = join(root, "spans");
		const handlers = load();
		const ctx = ctxOf([call(1_000)]);
		await handlers.session_start({}, ctx);
		await handlers.agent_settled({}, ctx);
		assert.equal(recordsOf().length, 1);
	});

	test("a spans folder in the pi agent dir turns spans on, and children inherit PI_METER_SPANS_DIR", async () => {
		const dir = join(process.env.PI_CODING_AGENT_DIR, "meter-spans");
		mkdirSync(dir);
		load();
		assert.equal(process.env.PI_METER_SPANS_DIR, dir);
	});

	test("an unwritable spans folder switches spans off for the session and never throws", async () => {
		process.env.PI_METER_SPANS_DIR = join(root, "not-a-dir", "spans");
		writeFileSync(join(root, "not-a-dir"), "a file where the folder should be");
		const handlers = load();
		const ctx = ctxOf([call(1_000)]);
		await assert.doesNotReject(async () => handlers.session_start({}, ctx));
		await assert.doesNotReject(async () => handlers.agent_start({}));
		await assert.doesNotReject(async () => handlers.session_shutdown({}));
		await handlers.agent_settled({}, ctx);
		assert.equal(recordsOf().length, 1, "the meter keeps recording");
	});
});
