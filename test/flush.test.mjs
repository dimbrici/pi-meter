// Tests for resending saved span files (lib/flush.mjs). A fake fetch; real files in a temp directory.

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { flushDir } from "../lib/flush.mjs";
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
const ns = (body) => JSON.parse(body).resourceSpans.map((group) => group.n);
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
	test("sends each file as one request, in order and with the headers, then removes it", async () => {
		const dir = temp();
		write(dir, "1-a.otlp.jsonl", [line(1), line(2)]);
		write(dir, "2-b.otlp.jsonl", [line(3)]);
		writeFileSync(join(dir, "trace-context"), "x\n");
		const { fetch, calls } = fakeFetch();
		const result = await flushDir({ dir, url: "http://h/v1/traces", headers: { k: "v" }, fetch });
		assert.deepEqual(
			calls.map((c) => ns(c.body)),
			[[1, 2], [3]],
		);
		assert.equal(calls[0].url, "http://h/v1/traces");
		assert.equal(calls[0].headers.k, "v");
		assert.equal(calls[0].headers["content-type"], "application/json");
		assert.deepEqual(result, { files: 2, sent: 3, kept: 0, skipped: 0, errors: [] });
		assert.deepEqual(readdirSync(dir).sort(), ["trace-context"]);
	});

	test("sends at most 500 lines per request; a failure keeps the unsent ones, so nothing goes twice", async () => {
		const dir = temp();
		const all = Array.from({ length: 1001 }, (_, i) => i);
		write(dir, "1-a.otlp.jsonl", all.map(line));
		const down = fakeFetch((body) => (ns(body)[0] === 500 ? 503 : 200));
		const first = await flushDir({ dir, url: "http://h/v1/traces", fetch: down.fetch });
		assert.equal(first.sent, 500);
		assert.equal(first.kept, 501);
		assert.match(first.errors[0], /1-a\.otlp\.jsonl: HTTP 503/);

		const up = fakeFetch();
		const second = await flushDir({ dir, url: "http://h/v1/traces", fetch: up.fetch });
		assert.deepEqual(
			up.calls.flatMap((c) => ns(c.body)),
			all.slice(500),
		);
		assert.equal(up.calls.length, 2);
		assert.equal(second.kept, 0);
		assert.deepEqual(readdirSync(dir), []);
	});

	test("a network error or timeout counts as a failed send and moves on to the next file", async () => {
		const dir = temp();
		write(dir, "1-a.otlp.jsonl", [line(1)]);
		write(dir, "2-b.otlp.jsonl", [line(2)]);
		const { fetch } = fakeFetch((body) => (ns(body)[0] === 1 ? "throw" : 200));
		const result = await flushDir({ dir, url: "http://h/v1/traces", fetch });
		assert.equal(result.sent, 1);
		assert.equal(result.kept, 1);
		assert.match(result.errors[0], /connection refused/);
		assert.deepEqual(readdirSync(dir).sort(), ["1-a.otlp.jsonl"]);
	});

	test("skips blank lines and counts lines that are not JSON without sending them", async () => {
		const dir = temp();
		writeFileSync(join(dir, "1-a.otlp.jsonl"), `${line(1)}\n\n{half\n`);
		const { fetch, calls } = fakeFetch();
		const result = await flushDir({ dir, url: "http://h/v1/traces", fetch });
		assert.equal(calls.length, 1);
		assert.equal(result.sent, 1);
		assert.equal(result.skipped, 1);
		assert.deepEqual(readdirSync(dir), []);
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

describe("flushDir and run totals", () => {
	const traceId = "a".repeat(32);
	const saved = (id) => JSON.stringify(exportRequest([{ traceId: id, name: "chat m" }], { arm: "harness" }));
	const resourceOf = (body) =>
		Object.fromEntries(JSON.parse(body).resourceSpans[0].resource.attributes.map((a) => [a.key, a.value]));

	test("adds the totals of each run to its own spans, read when they are sent", async () => {
		const dir = temp();
		const totals = sessionTotals({ dir, id: "s1", traceId });
		totals.setMeter({ cost: 0.5, input: 10, output: 2, cacheRead: 3, cacheWrite: 1 });
		totals.add({ name: "chat m", attributes: attributes({ "pi_meter.step": "llm" }) });
		write(dir, "1-a.otlp.jsonl", [saved(traceId), saved("b".repeat(32))]);
		const { fetch, calls } = fakeFetch();
		await flushDir({ dir, url: "http://x", fetch });
		const [own, other] = JSON.parse(calls[0].body).resourceSpans.map((group) =>
			resourceOf(JSON.stringify({ resourceSpans: [group] })),
		);
		assert.deepEqual(own["pi_meter.run.cost_usd"], { doubleValue: 0.5 });
		assert.deepEqual(own["pi_meter.run.input_tokens"], { intValue: "14" });
		assert.deepEqual(own["pi_meter.run.output_tokens"], { intValue: "2" });
		assert.deepEqual(own["pi_meter.run.cache_read_tokens"], { intValue: "3" });
		assert.deepEqual(own.arm, { stringValue: "harness" });
		assert.equal("pi_meter.run.cost_usd" in other, false, "another run's spans get no totals");
	});
});
