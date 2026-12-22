// Tests for the span sink (lib/export.mjs). A fake fetch; real span files in a temp directory.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { createSink } from "../lib/export.mjs";
import { attributes } from "../lib/otlp.mjs";
import { sessionTotals } from "../lib/totals.mjs";

const made = [];
after(() => {
	for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const TRACE = "t".repeat(32);
const span = (id) => ({ traceId: TRACE, spanId: id.repeat(16), name: `s${id}` });
const spansOf = (request) => request.resourceSpans.flatMap((group) => group.scopeSpans[0].spans);
const resourceOf = (body) =>
	Object.fromEntries(JSON.parse(body).resourceSpans[0].resource.attributes.map((a) => [a.key, a.value]));

function rig(options = {}) {
	const dir = mkdtempSync(join(tmpdir(), "meter-export-test-"));
	made.push(dir);
	const file = join(dir, "1-a.otlp.jsonl");
	const errors = [];
	const calls = [];
	const sink = createSink({
		file,
		url: null,
		headers: {},
		resource: { "service.name": "svc" },
		onError: (message) => errors.push(message),
		...options,
		fetch: options.fetch && ((url, init) => (calls.push({ url, init }), options.fetch(url, init))),
	});
	const lines = () => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
	const names = () => lines().flatMap((line) => spansOf(JSON.parse(line)).map((s) => s.name));
	const posted = () => calls.map((call) => spansOf(JSON.parse(call.init.body)).map((s) => s.name));
	return { sink, dir, file, lines, names, posted, errors, calls };
}
const ok = async () => ({ ok: true, status: 200 });
const refuse = async () => ({ ok: false, status: 500 });
/** A fetch that answers only when `release()` is called. */
function gate() {
	let release;
	const opened = new Promise((resolve) => {
		release = resolve;
	});
	const fetch = async () => {
		await opened;
		return { ok: true, status: 200 };
	};
	return { release, fetch };
}

describe("file mode", () => {
	test("add writes one ExportTraceServiceRequest line per span at once, and nothing is sent", async () => {
		const { sink, lines, names } = rig();
		sink.add(span("1"));
		sink.add(span("2"));
		assert.deepEqual(names(), ["s1", "s2"]);
		assert.deepEqual(resourceOf(lines()[0]), { "service.name": { stringValue: "svc" } });
		await sink.flush();
		assert.equal(lines().length, 2);
	});

	test("a disk that cannot be written is reported, not thrown", () => {
		const { sink, errors } = rig({ file: join("/nonexistent", "a.otlp.jsonl") });
		assert.doesNotThrow(() => sink.add(span("1")));
		assert.match(errors[0], /could not write/);
	});
});

describe("endpoint mode", () => {
	test("add only writes the file; flush POSTs it as one request with the headers", async () => {
		const { sink, names, calls, posted, file } = rig({ url: "http://h/v1/traces", headers: { "x-k": "v" }, fetch: ok });
		sink.add(span("1"));
		sink.add(span("2"));
		assert.deepEqual(names(), ["s1", "s2"], "a session killed now loses nothing");
		assert.equal(calls.length, 0);
		await sink.flush();
		assert.equal(calls[0].url, "http://h/v1/traces");
		assert.equal(calls[0].init.method, "POST");
		assert.deepEqual(calls[0].init.headers, { "content-type": "application/json", "x-k": "v" });
		assert.deepEqual(posted(), [["s1", "s2"]]);
		assert.equal(JSON.parse(calls[0].init.body).resourceSpans.length, 1);
		assert.equal(existsSync(file), false, "the file goes with the last line");
	});

	test("a full batch is sent without waiting for flush, and flush drains the rest", async () => {
		const { sink, posted, names } = rig({ url: "http://h", fetch: ok, maxBatch: 2 });
		sink.add(span("1"));
		sink.add(span("2"));
		sink.add(span("3"));
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(posted(), [["s1", "s2"]]);
		assert.deepEqual(names(), ["s3"]);
		sink.add(span("4"));
		sink.add(span("5"));
		await sink.flush();
		assert.deepEqual(posted(), [["s1", "s2"], ["s3", "s4"], ["s5"]]);
		assert.deepEqual(names(), []);
	});

	test("flush with nothing waiting sends nothing", async () => {
		const { sink, calls, errors } = rig({ url: "http://h", fetch: ok });
		await sink.flush();
		assert.equal(calls.length, 0);
		assert.deepEqual(errors, []);
	});

	test("a failure stops and keeps the lines, and the next flush sends them first", async () => {
		const answers = [500, 200, 200];
		const { sink, posted, names, errors } = rig({
			url: "http://h",
			maxBatch: 2,
			fetch: async () => {
				const status = answers.shift();
				return { ok: status === 200, status };
			},
		});
		sink.add(span("1"));
		await sink.flush();
		assert.deepEqual(names(), ["s1"]);
		assert.equal(errors.length, 1);
		assert.match(errors[0], /500/);
		sink.add(span("2"));
		sink.add(span("3"));
		await sink.flush();
		assert.deepEqual(posted().slice(1), [["s1", "s2"], ["s3"]]);
		assert.deepEqual(names(), []);
	});

	test("a thrown fetch keeps the file", async () => {
		const { sink, names, errors } = rig({
			url: "http://h",
			fetch: async () => {
				throw new Error("refused");
			},
		});
		sink.add(span("1"));
		await sink.flush();
		assert.deepEqual(names(), ["s1"]);
		assert.match(errors[0], /refused/);
	});

	test("a fetch that never answers is aborted after timeoutMs", async () => {
		let signal;
		const { sink, names, errors } = rig({
			url: "http://h",
			timeoutMs: 20,
			fetch: (_url, init) => {
				signal = init.signal;
				return new Promise((_, reject) => {
					const alive = setTimeout(() => {}, 5000);
					signal.addEventListener("abort", () => {
						clearTimeout(alive);
						reject(signal.reason);
					});
				});
			},
		});
		sink.add(span("1"));
		await sink.flush();
		assert.equal(signal.aborted, true);
		assert.deepEqual(names(), ["s1"]);
		assert.equal(errors.length, 1);
	});

	test("lines added during a send survive it, and are not sent twice", async () => {
		const held = gate();
		const { sink, posted, names } = rig({ url: "http://h", fetch: held.fetch });
		sink.add(span("1"));
		const first = sink.flush();
		await new Promise((resolve) => setImmediate(resolve));
		sink.add(span("2"));
		assert.deepEqual(names(), ["s1", "s2"]);
		const second = sink.flush();
		held.release();
		await Promise.all([first, second]);
		assert.deepEqual(posted(), [["s1"], ["s2"]]);
		assert.deepEqual(names(), []);
	});

	test("never rejects, even when onError throws", async () => {
		const { sink } = rig({
			url: "http://h",
			fetch: refuse,
			onError: () => {
				throw new Error("stderr");
			},
		});
		sink.add(span("1"));
		await assert.doesNotReject(sink.flush());
	});
});

describe("run totals", () => {
	test("are read for every request, and left out of the saved lines", async () => {
		const answers = [500, 200];
		const { sink, dir, lines, calls } = rig({
			url: "http://x",
			fetch: async () => {
				const status = answers.shift();
				return { ok: status === 200, status };
			},
		});
		const totals = sessionTotals({ dir, id: "s1", traceId: TRACE });
		const spend = () =>
			totals.add({ name: "chat m", attributes: attributes({ "pi_meter.step": "llm", "pi_meter.cost_usd": 0.5 }) });
		spend();
		sink.add(span("1"));
		await sink.flush();
		assert.deepEqual(resourceOf(lines()[0]), { "service.name": { stringValue: "svc" } });
		spend();
		await sink.flush();
		assert.deepEqual(
			calls.map((call) => resourceOf(call.init.body)["pi_meter.run.model_calls"]),
			[{ intValue: "1" }, { intValue: "2" }],
		);
	});
});
