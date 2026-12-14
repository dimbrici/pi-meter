// Tests for the extension entry. Node strips its types itself, and its only import
// from pi is type-only, so no pi install is needed. Each case works in its own temp
// directory, removed afterwards.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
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
