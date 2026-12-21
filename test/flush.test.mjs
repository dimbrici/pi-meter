// Tests for resending saved span files (lib/flush.mjs). A fake fetch; real files in a temp directory.

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { dropLines, flushDir } from "../lib/flush.mjs";
import { attributes, exportRequest } from "../lib/otlp.mjs";
import { sessionTotals } from "../lib/totals.mjs";

const made = [];
const temp = () => {
	const dir = mkdtempSync(join(tmpdir(), "meter-flush-test-"));
	made.push(dir);
	return dir;
};
after(() => {
	for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const line = (n) => JSON.stringify({ resourceSpans: [{ n }] });
const write = (dir, name, lines) => writeFileSync(join(dir, name), lines.map((l) => `${l}\n`).join(""));

/** A fetch that records bodies and answers with `status(body)` (default 200). */
function fakeFetch(status = () => 200) {
	const calls = [];
	const fetch = async (url, init) => {
		calls.push({ url, headers: init.headers, body: init.body });
		const code = status(init.body);
		if (code === "throw") throw new Error("connection refused");
		return { ok: code >= 200 && code < 300, status: code };
	};
	return { fetch, calls };
}

describe("flushDir", () => {
	test("sends every line in file order with the headers, then renames each file to .sent", async () => {
		const dir = temp();
		write(dir, "1-a.otlp.jsonl", [line(1), line(2)]);
		write(dir, "2-b.otlp.jsonl", [line(3)]);
		writeFileSync(join(dir, "trace-context"), "x\n");
		const { fetch, calls } = fakeFetch();
		const result = await flushDir({ dir, url: "http://h/v1/traces", headers: { k: "v" }, fetch });
		assert.deepEqual(
			calls.map((c) => c.body),
			[line(1), line(2), line(3)],
		);
		assert.equal(calls[0].url, "http://h/v1/traces");
		assert.equal(calls[0].headers.k, "v");
		assert.equal(calls[0].headers["content-type"], "application/json");
		assert.deepEqual(result, { files: 2, sent: 3, kept: 0, skipped: 0, errors: [] });
		assert.deepEqual(readdirSync(dir).sort(), ["1-a.otlp.jsonl.sent", "2-b.otlp.jsonl.sent", "trace-context"]);
	});

	test("on a failed send keeps only the unsent lines, so a second flush sends nothing twice", async () => {
		const dir = temp();
		write(dir, "1-a.otlp.jsonl", [line(1), line(2), line(3)]);
		const down = fakeFetch((body) => (body === line(2) ? 503 : 200));
		const first = await flushDir({ dir, url: "http://h/v1/traces", fetch: down.fetch });
		assert.equal(first.sent, 1);
		assert.equal(first.kept, 2);
		assert.match(first.errors[0], /1-a\.otlp\.jsonl: HTTP 503/);
		assert.equal(readFileSync(join(dir, "1-a.otlp.jsonl"), "utf8"), `${line(2)}\n${line(3)}\n`);

		const up = fakeFetch();
		const second = await flushDir({ dir, url: "http://h/v1/traces", fetch: up.fetch });
		assert.deepEqual(
			up.calls.map((c) => c.body),
			[line(2), line(3)],
		);
		assert.equal(second.kept, 0);
		assert.deepEqual(readdirSync(dir), ["1-a.otlp.jsonl.sent"]);
	});

	test("a network error or timeout counts as a failed send and moves on to the next file", async () => {
		const dir = temp();
		write(dir, "1-a.otlp.jsonl", [line(1)]);
		write(dir, "2-b.otlp.jsonl", [line(2)]);
		const { fetch } = fakeFetch((body) => (body === line(1) ? "throw" : 200));
		const result = await flushDir({ dir, url: "http://h/v1/traces", fetch });
		assert.equal(result.sent, 1);
		assert.equal(result.kept, 1);
		assert.match(result.errors[0], /connection refused/);
		assert.deepEqual(readdirSync(dir).sort(), ["1-a.otlp.jsonl", "2-b.otlp.jsonl.sent"]);
	});

	test("skips blank lines and counts lines that are not JSON without sending them", async () => {
		const dir = temp();
		writeFileSync(join(dir, "1-a.otlp.jsonl"), `${line(1)}\n\n{half\n`);
		const { fetch, calls } = fakeFetch();
		const result = await flushDir({ dir, url: "http://h/v1/traces", fetch });
		assert.equal(calls.length, 1);
		assert.equal(result.skipped, 1);
		assert.deepEqual(readdirSync(dir), ["1-a.otlp.jsonl.sent"]);
	});

	test("an empty or missing folder sends nothing", async () => {
		const { fetch, calls } = fakeFetch();
		assert.deepEqual(await flushDir({ dir: temp(), url: "http://h", fetch }), {
			files: 0,
			sent: 0,
			kept: 0,
			skipped: 0,
			errors: [],
		});
		const missing = await flushDir({ dir: join(temp(), "nope"), url: "http://h", fetch });
		assert.equal(missing.files, 0);
		assert.equal(calls.length, 0);
	});
});

describe("dropLines", () => {
	test("takes out the given lines, and the file with the last one", () => {
		const dir = temp();
		const path = join(dir, "1-a.otlp.jsonl");
		write(dir, "1-a.otlp.jsonl", [line(1), line(2), line(3)]);
		dropLines(path, [line(1), line(3)]);
		assert.equal(readFileSync(path, "utf8"), `${line(2)}\n`);
		dropLines(path, [line(2)]);
		assert.deepEqual(readdirSync(dir), []);
	});
});

describe("flushDir and run totals", () => {
	const traceId = "a".repeat(32);
	const saved = (id) => JSON.stringify(exportRequest([{ traceId: id, name: "chat m" }], { arm: "harness" }));
	const resourceOf = (body) =>
		Object.fromEntries(JSON.parse(body).resourceSpans[0].resource.attributes.map((a) => [a.key, a.value]));

	test("adds the totals of each line's own run, read when it is sent", async () => {
		const dir = temp();
		const totals = sessionTotals({ dir, id: "s1", traceId });
		totals.add({ name: "chat m", attributes: attributes({ "pi_meter.step": "llm", "pi_meter.cost_usd": 0.5 }) });
		write(dir, "1-a.otlp.jsonl", [saved(traceId), saved("b".repeat(32))]);
		const { fetch, calls } = fakeFetch();
		await flushDir({ dir, url: "http://x", fetch });
		assert.deepEqual(resourceOf(calls[0].body)["pi_meter.run.cost_usd"], { doubleValue: 0.5 });
		assert.deepEqual(resourceOf(calls[0].body).arm, { stringValue: "harness" });
		assert.equal("pi_meter.run.cost_usd" in resourceOf(calls[1].body), false, "another run's line gets no totals");
	});
});
