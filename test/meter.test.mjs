// Tests for lib/meter.mjs: what a whole pi session has cost, counted from the session's
// entries (the objects pi hands an extension) and appended to a per-session record file.
//
// Example tests pin the shapes pi really writes; property tests pin the invariants
// over arbitrary entries (see ./property.mjs for replaying a failure).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import { meterFile, meterOf, recordMeter } from "../lib/meter.mjs";
import { forAll, gen } from "./property.mjs";

const T0 = Date.parse("2026-12-03T10:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const ZERO = {
	calls: 0,
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: 0,
	context: 0,
	models: [],
	firstAt: null,
	lastAt: null,
};

// --- entry builders: the shapes pi writes ---

let nextId = 0;
const newId = () => {
	nextId += 1;
	return nextId.toString(16).padStart(8, "0");
};

const usageOf = ({ input = 0, output = 0, cacheRead = 0, cacheWrite = 0, cost = 0 } = {}) => ({
	input,
	output,
	cacheRead,
	cacheWrite,
	totalTokens: input + output + cacheRead + cacheWrite,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
});
function billed(usage, { at = T0 + 1000, provider, model } = {}) {
	return {
		type: "message",
		id: newId(),
		parentId: null,
		timestamp: iso(at),
		message: {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			stopReason: "stop",
			timestamp: at,
			usage: usageOf(usage),
			...(provider ? { provider } : {}),
			...(model ? { model } : {}),
		},
	};
}
const usageEntry = (usage, { at = T0 + 1000, kind = "title", provider, model } = {}) => ({
	type: "usage",
	id: newId(),
	timestamp: iso(at),
	kind,
	...(provider ? { provider } : {}),
	...(model ? { model } : {}),
	usage: usageOf(usage),
});
const summaryEntry = (type, usage, at = T0 + 1000) => ({
	type,
	id: newId(),
	timestamp: iso(at),
	...(usage ? { usage: usageOf(usage) } : {}),
});
const meta = (type, at = T0 + 1000) => ({ type, id: newId(), timestamp: iso(at), data: {} });

describe("meterOf: examples", () => {
	test("sums the whole session", () => {
		const meter = meterOf([
			billed({ input: 100, output: 10, cost: 1 }, { at: T0 - 5000 }),
			billed({ input: 20, output: 5, cacheRead: 3, cacheWrite: 2, cost: 0.25 }, { at: T0 + 1000 }),
			billed({ input: 30, output: 7, cost: 0.5 }, { at: T0 + 2000 }),
		]);
		assert.equal(meter.calls, 3);
		assert.equal(meter.input, 150);
		assert.equal(meter.output, 22);
		assert.equal(meter.cacheRead, 3);
		assert.equal(meter.cacheWrite, 2);
		assert.equal(meter.totalTokens, 177);
		assert.equal(meter.cost, 1.75);
		assert.equal(meter.firstAt, T0 - 5000);
		assert.equal(meter.lastAt, T0 + 2000);
	});

	test("usage, compaction and branch_summary entries count toward totals but not as calls", () => {
		const meter = meterOf([
			billed({ input: 10, cost: 0.1 }, { at: T0 + 1000 }),
			usageEntry({ input: 5, cost: 0.05 }, { at: T0 + 2000, kind: "some-future-kind" }),
			summaryEntry("compaction", { input: 7, cost: 0.07 }, T0 + 3000),
			summaryEntry("branch_summary", { output: 3, cost: 0.03 }, T0 + 4000),
			summaryEntry("compaction", null, T0 + 5000),
			meta("custom", T0 + 6000),
		]);
		assert.equal(meter.calls, 1);
		assert.equal(meter.input, 22);
		assert.equal(meter.output, 3);
		assert.equal(meter.totalTokens, 25);
		assert.equal(meter.cost, 0.25);
		assert.equal(meter.lastAt, T0 + 4000);
	});

	test("context is input + cache of the newest counted assistant message", () => {
		const meter = meterOf([
			billed({ input: 10, cacheRead: 100, cacheWrite: 5 }, { at: T0 + 1000 }),
			billed({ input: 20, output: 999, cacheRead: 200, cacheWrite: 7 }, { at: T0 + 2000 }),
			usageEntry({ input: 5000 }, { at: T0 + 3000 }),
		]);
		assert.equal(meter.context, 227);
	});

	test("missing or non-finite numbers count as 0, and time may come from message.timestamp", () => {
		const odd = billed({ input: 4 }, { at: T0 + 1000 });
		odd.message.usage.output = "lots";
		odd.message.usage.cacheRead = null;
		odd.message.usage.cacheWrite = Infinity;
		delete odd.message.usage.cost;
		delete odd.timestamp;
		const meter = meterOf([odd, { type: "usage", usage: { input: null } }]);
		assert.equal(meter.calls, 1);
		assert.equal(meter.input, 4);
		assert.equal(meter.output, 0);
		assert.equal(meter.cacheRead, 0);
		assert.equal(meter.cacheWrite, 0);
		assert.equal(meter.cost, 0);
		assert.equal(meter.firstAt, T0 + 1000);
	});

	test("models are unique, sorted provider/model names", () => {
		const meter = meterOf([
			billed({ input: 1 }, { provider: "openai", model: "gpt-z" }),
			billed({ input: 1 }, { provider: "anthropic", model: "claude-x" }),
			usageEntry({ input: 1 }, { provider: "anthropic", model: "claude-x" }),
			billed({ input: 1 }),
		]);
		assert.deepEqual(meter.models, ["anthropic/claude-x", "openai/gpt-z"]);
	});

	test("an assistant message with no usage is not a call; user messages are ignored", () => {
		const bare = billed({});
		delete bare.message.usage;
		const user = {
			type: "message",
			id: "u",
			timestamp: iso(T0),
			message: { role: "user", usage: usageOf({ input: 9 }) },
		};
		assert.equal(meterOf([bare, user]).calls, 0);
		assert.equal(meterOf([bare, user]).input, 0);
	});

	test("usage a tool reports for nested model work counts toward totals but not as a call", () => {
		const nested = {
			type: "message",
			id: newId(),
			timestamp: iso(T0 + 2000),
			message: {
				role: "toolResult",
				toolCallId: "c1",
				content: [],
				timestamp: T0 + 2000,
				usage: usageOf({ input: 40, output: 5, cost: 0.2 }),
			},
		};
		const meter = meterOf([billed({ input: 10, output: 1, cost: 0.1 }), nested]);
		assert.equal(meter.calls, 1);
		assert.equal(meter.input, 50);
		assert.equal(meter.cost, 0.3);
		assert.equal(meter.context, 10);
	});

	test("cost is rounded to a millionth of a dollar", () => {
		const meter = meterOf([billed({ cost: 0.1 }), billed({ cost: 0.2 })]);
		assert.equal(meter.cost, 0.3);
	});

	test("empty and non-array input give zeros", () => {
		assert.deepEqual(meterOf([]), ZERO);
		for (const bad of [undefined, null, 42, "text", {}]) assert.deepEqual(meterOf(bad), ZERO);
	});
});

describe("meterOf: properties", () => {
	const usageGen = gen.record({
		input: gen.int(0, 5000),
		output: gen.int(0, 5000),
		cacheRead: gen.int(0, 5000),
		cacheWrite: gen.int(0, 5000),
		cents: gen.int(0, 500),
	});
	const counted = gen.record({
		usage: usageGen,
		form: gen.pick(["assistant", "usage", "compaction", "branch_summary"]),
		offset: gen.int(-3000, 3000),
	});

	test("totals equal the sum of the per-entry usage", () => {
		forAll(gen.array(counted, 15), (items) => {
			const entries = items.map(({ usage, form, offset }) => {
				const u = { ...usage, cost: usage.cents / 100 };
				const at = T0 + offset;
				if (form === "assistant") return billed(u, { at });
				if (form === "usage") return usageEntry(u, { at });
				return summaryEntry(form, u, at);
			});
			const sum = (key) => items.reduce((total, item) => total + item.usage[key], 0);
			const meter = meterOf(entries);
			assert.equal(meter.input, sum("input"));
			assert.equal(meter.output, sum("output"));
			assert.equal(meter.cacheRead, sum("cacheRead"));
			assert.equal(meter.cacheWrite, sum("cacheWrite"));
			assert.equal(meter.totalTokens, sum("input") + sum("output") + sum("cacheRead") + sum("cacheWrite"));
			assert.equal(meter.calls, items.filter((item) => item.form === "assistant").length);
			assert.ok(Math.abs(meter.cost - sum("cents") / 100) < 1e-6);
		});
	});

	test("arbitrary arrays and values never throw and always give finite totals", () => {
		const value = gen.oneOf(
			gen.int(-5, 5),
			gen.bool(),
			gen.pick([null, undefined, "x", NaN, Infinity, [], {}]),
			gen.record({
				type: gen.pick(["message", "usage", "compaction", "branch_summary", "custom"]),
				usage: gen.pick([null, 3, "u", {}, { input: "7", cost: 5 }]),
				message: gen.pick([null, 1, { role: "assistant" }, { role: "assistant", usage: { input: 2 } }]),
			}),
		);
		forAll(gen.array(value, 20), (entries) => {
			const meter = meterOf(entries);
			assert.ok(
				[
					meter.calls,
					meter.input,
					meter.output,
					meter.cacheRead,
					meter.cacheWrite,
					meter.totalTokens,
					meter.cost,
					meter.context,
				].every(Number.isFinite),
			);
		});
	});
});

describe("meterFile", () => {
	let root;
	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "meter-file-test-")));
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));
	const home = join(tmpdir(), "meter-home");
	const plain = { env: {}, home };
	const git = (cwd, ...args) => {
		const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
		delete env.GIT_DIR;
		delete env.GIT_WORK_TREE;
		delete env.GIT_COMMON_DIR;
		return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	};
	const makeRepo = (dir, files = {}) => {
		mkdirSync(dir, { recursive: true });
		git(dir, "init", "-q");
		git(dir, "config", "user.email", "test@example.com");
		git(dir, "config", "user.name", "Test");
		git(dir, "config", "commit.gpgsign", "false");
		writeFileSync(join(dir, "README.md"), "repo\n");
		for (const [path, text] of Object.entries(files)) {
			const full = join(dir, path);
			mkdirSync(join(full, ".."), { recursive: true });
			writeFileSync(full, text);
		}
		git(dir, "add", "-A");
		git(dir, "commit", "-q", "-m", "init");
		return dir;
	};

	test("in a project with .planning/ it is .planning/meter/<name>.jsonl", () => {
		mkdirSync(join(root, ".planning"));
		assert.equal(meterFile(root, "worker-1", plain), join(root, ".planning", "meter", "worker-1.jsonl"));
	});
	test("anywhere else it goes under ~/.pi/agent/meter, so a plain pi project gets no new folder", () => {
		assert.equal(meterFile(root, "worker-1", plain), join(home, ".pi", "agent", "meter", "worker-1.jsonl"));
	});
	test("PI_METER_DIR wins over both", () => {
		mkdirSync(join(root, ".planning"));
		assert.equal(meterFile(root, "w", { env: { PI_METER_DIR: "/data/m" }, home: "/h" }), join("/data/m", "w.jsonl"));
	});
	test("keeps letters, digits, dot, underscore and dash, and replaces anything else with a dash", () => {
		assert.equal(meterFile(root, "a/b c:d.e_f-g", plain).endsWith(join("meter", "a-b-c-d.e_f-g.jsonl")), true);
		assert.equal(meterFile(root, "../x", plain).endsWith(join("meter", "..-x.jsonl")), true);
	});
	test("an empty name becomes session", () => {
		assert.equal(meterFile(root, "", plain).endsWith(join("meter", "session.jsonl")), true);
		assert.equal(meterFile(root, undefined, plain).endsWith(join("meter", "session.jsonl")), true);
	});

	test("a real main repo root and subfolder keep today's behaviour", () => {
		const main = makeRepo(join(root, "main"), { "sub/file.txt": "sub\n" });
		mkdirSync(join(main, ".planning"));
		assert.equal(meterFile(main, "w", plain), join(main, ".planning", "meter", "w.jsonl"));
		mkdirSync(join(main, "sub", ".planning"));
		assert.equal(meterFile(join(main, "sub"), "w", plain), join(main, "sub", ".planning", "meter", "w.jsonl"));
		mkdirSync(join(main, "sub", "plain"));
		assert.equal(meterFile(join(main, "sub", "plain"), "w", plain), join(home, ".pi", "agent", "meter", "w.jsonl"));
	});

	test("a linked worktree root writes to the main checkout's .planning/meter", () => {
		const main = makeRepo(join(root, "main"));
		mkdirSync(join(main, ".planning"));
		const wt = join(root, "wt");
		git(main, "worktree", "add", "-q", wt, "-b", "work");
		mkdirSync(join(wt, ".planning"));
		assert.equal(meterFile(wt, "w", plain), join(main, ".planning", "meter", "w.jsonl"));
	});

	test("a linked worktree subfolder maps to the same subfolder in the main checkout", () => {
		const main = makeRepo(join(root, "main"), { "sub/file.txt": "sub\n" });
		mkdirSync(join(main, ".planning"));
		mkdirSync(join(main, "sub", ".planning"));
		const wt = join(root, "wt");
		git(main, "worktree", "add", "-q", wt, "-b", "work");
		mkdirSync(join(wt, "sub", ".planning"));
		mkdirSync(join(main, "sub", "other"));
		assert.equal(meterFile(join(wt, "sub"), "w", plain), join(main, "sub", ".planning", "meter", "w.jsonl"));
		assert.equal(
			meterFile(join(wt, "sub", "other"), "w", plain),
			join(home, ".pi", "agent", "meter", "w.jsonl"),
			"a subfolder of the main checkout without .planning/ goes to home, not the repo root",
		);
	});

	test("a linked worktree whose main folder has no .planning/ goes to home, even if the worktree has one", () => {
		const main = makeRepo(join(root, "main"));
		const wt = join(root, "wt");
		git(main, "worktree", "add", "-q", wt, "-b", "work");
		mkdirSync(join(wt, ".planning"));
		assert.equal(meterFile(wt, "w", plain), join(home, ".pi", "agent", "meter", "w.jsonl"));
	});

	test("a record written from a linked worktree survives git worktree remove", () => {
		const main = makeRepo(join(root, "main"));
		mkdirSync(join(main, ".planning"));
		const wt = join(root, "wt");
		git(main, "worktree", "add", "-q", wt, "-b", "work");
		const file = meterFile(wt, "worker-1", plain);
		recordMeter({
			file,
			entries: [billed({ input: 1, output: 2, cost: 0.25 })],
			session: "s",
			agent: "worker-1",
			cwd: wt,
			now: new Date(T0),
		});
		git(main, "worktree", "remove", wt);
		const record = JSON.parse(readFileSync(file, "utf8").trim());
		assert.equal(file, join(main, ".planning", "meter", "worker-1.jsonl"));
		assert.equal(record.cwd, wt);
	});

	test("PI_METER_DIR wins over a linked worktree's main checkout", () => {
		const main = makeRepo(join(root, "main"));
		mkdirSync(join(main, ".planning"));
		const wt = join(root, "wt");
		git(main, "worktree", "add", "-q", wt, "-b", "work");
		assert.equal(meterFile(wt, "w", { env: { PI_METER_DIR: "/data/m" }, home }), join("/data/m", "w.jsonl"));
	});

	test("a non-repo folder keeps today's behaviour", () => {
		const plainDir = join(root, "plain");
		mkdirSync(join(plainDir, ".planning"), { recursive: true });
		assert.equal(meterFile(plainDir, "w", plain), join(plainDir, ".planning", "meter", "w.jsonl"));
		assert.equal(meterFile(root, "w", plain), join(home, ".pi", "agent", "meter", "w.jsonl"));
	});

	test("a submodule keeps today's behaviour, not the main checkout's .planning", () => {
		const origin = makeRepo(join(root, "origin"));
		const main = makeRepo(join(root, "main"));
		mkdirSync(join(main, ".planning"));
		git(main, "-c", "protocol.file.allow=always", "submodule", "add", "-q", origin, "mod");
		git(main, "commit", "-q", "-m", "add submodule");
		const mod = join(main, "mod");
		assert.equal(meterFile(mod, "w", plain), join(home, ".pi", "agent", "meter", "w.jsonl"));
		mkdirSync(join(mod, ".planning"));
		assert.equal(meterFile(mod, "w", plain), join(mod, ".planning", "meter", "w.jsonl"));
	});

	test("a bare repo with a linked worktree keeps today's behaviour", () => {
		const source = makeRepo(join(root, "source"));
		const bare = join(root, "bare.git");
		git(root, "clone", "-q", "--bare", source, bare);
		const wt = join(root, "bare-wt");
		git(bare, "worktree", "add", "-q", wt, "-b", "bare-work");
		mkdirSync(join(root, ".planning"));
		assert.equal(meterFile(wt, "w", plain), join(home, ".pi", "agent", "meter", "w.jsonl"));
	});

	test("GIT_DIR in the environment is ignored when asking git about the cwd", () => {
		const main = makeRepo(join(root, "main"));
		mkdirSync(join(main, ".planning"));
		const wt = join(root, "wt");
		git(main, "worktree", "add", "-q", wt, "-b", "work");
		const saved = process.env.GIT_DIR;
		process.env.GIT_DIR = join(root, "elsewhere.git");
		try {
			assert.equal(meterFile(wt, "w", { home }), join(main, ".planning", "meter", "w.jsonl"));
		} finally {
			if (saved === undefined) delete process.env.GIT_DIR;
			else process.env.GIT_DIR = saved;
		}
	});

	test("a symlinked cwd uses its real path to find the linked worktree", () => {
		const main = makeRepo(join(root, "main"));
		mkdirSync(join(main, ".planning"));
		const wt = join(root, "wt");
		git(main, "worktree", "add", "-q", wt, "-b", "work");
		const link = join(root, "link");
		symlinkSync(wt, link);
		assert.equal(meterFile(link, "w", plain), join(main, ".planning", "meter", "w.jsonl"));
	});

	test("a hung git falls back to today's behaviour within a few seconds", () => {
		const bin = join(root, "bin");
		mkdirSync(bin, { recursive: true });
		const fake = join(bin, "git");
		writeFileSync(fake, "#!/bin/sh\nexec sleep 8\n", { mode: 0o755 });
		const plainDir = join(root, "hang");
		mkdirSync(join(plainDir, ".planning"), { recursive: true });
		const saved = process.env.PATH;
		process.env.PATH = `${bin}:${saved ?? ""}`;
		try {
			const started = Date.now();
			assert.equal(meterFile(plainDir, "w", plain), join(plainDir, ".planning", "meter", "w.jsonl"));
			assert.ok(Date.now() - started < 5_000, "the git lookup must time out instead of hanging");
		} finally {
			process.env.PATH = saved;
		}
	});
});

describe("recordMeter", () => {
	let root;
	let file;
	const now = new Date("2026-12-03T11:00:00.000Z");
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "meter-test-"));
		file = join(root, "meter", "agent-1.jsonl");
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));
	const lines = () =>
		readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));

	test("the record names the working folder, so agents of two projects sharing one folder stay apart", () => {
		recordMeter({ file, entries: [billed({ input: 1 })], session: "s", agent: "a", cwd: "/work/p", now });
		assert.equal(lines()[0].cwd, "/work/p");
	});

	test("writes one line with the right fields and returns the record", () => {
		const entries = [billed({ input: 10, output: 2, cost: 0.5 }, { at: T0 + 1000, provider: "p", model: "m" })];
		const record = recordMeter({ file, entries, session: "s1", agent: "agent-1", cwd: "/work", now });
		assert.deepEqual(lines(), [record]);
		assert.deepEqual(record, {
			at: now.toISOString(),
			agent: "agent-1",
			session: "s1",
			cwd: "/work",
			calls: 1,
			input: 10,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 12,
			cost: 0.5,
			context: 10,
			models: ["p/m"],
			firstAt: iso(T0 + 1000),
			lastAt: iso(T0 + 1000),
		});
	});

	test("returns null and writes nothing when there are no calls, tokens or cost", () => {
		assert.equal(recordMeter({ file, entries: [], session: "s", agent: "a", now }), null);
		assert.equal(
			recordMeter({
				file,
				entries: [usageEntry({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })],
				session: "s",
				agent: "a",
				now,
			}),
			null,
		);
		assert.equal(recordMeter({ file, entries: "nope", session: "s", agent: "a", now }), null);
		assert.equal(existsSync(file), false);
	});

	test("records a usage entry without any assistant call", () => {
		const record = recordMeter({ file, entries: [usageEntry({ input: 5 })], session: "s", agent: "a", now });
		assert.ok(record, "a usage entry with tokens writes a record");
		assert.equal(record.calls, 0);
		assert.equal(record.input, 5);
	});

	test("returns null and writes nothing when nothing changed since last", () => {
		const entries = [billed({ input: 10, output: 2 })];
		const first = recordMeter({ file, entries, session: "s", agent: "a", now });
		assert.equal(recordMeter({ file, entries, session: "s", agent: "a", now, last: first }), null);
		const more = usageEntry({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.5 });
		const changed = [entries[0], more];
		const second = recordMeter({ file, entries: changed, session: "s", agent: "a", now, last: first });
		assert.ok(second, "a cost-only usage entry writes a new line");
		assert.equal(second.cost, first.cost + 0.5);
		assert.equal(second.calls, first.calls);
		assert.equal(lines().length, 2);
	});

	test("appends a second line when a new call arrived, with cumulative totals", () => {
		const entries = [billed({ input: 10, output: 2, cost: 0.1 })];
		const first = recordMeter({ file, entries, session: "s", agent: "a", now });
		entries.push(billed({ input: 5, output: 1, cost: 0.2 }, { at: T0 + 2000 }));
		const second = recordMeter({ file, entries, session: "s", agent: "a", now, last: first });
		assert.equal(second.calls, 2);
		assert.equal(second.totalTokens, 18);
		assert.equal(second.cost, 0.3);
		assert.equal(lines().length, 2);
	});
});
