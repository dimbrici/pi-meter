// Tests for the span sink (lib/export.mjs). A fake fetch and a fake appendLine: no network, no disk.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createSink } from "../lib/export.mjs";

const span = (id) => ({ traceId: "t".repeat(32), spanId: id.repeat(16), name: `s${id}` });
const spansOf = (request) => request.resourceSpans[0].scopeSpans[0].spans;

function rig(options = {}) {
	const lines = [];
	const errors = [];
	const calls = [];
	const sink = createSink({
		url: null,
		headers: {},
		resource: { "service.name": "svc" },
		appendLine: (line) => lines.push(line),
		dropLines: (sent) => {
			for (const line of sent) lines.splice(lines.indexOf(line), 1);
		},
		onError: (message) => errors.push(message),
		...options,
		fetch: options.fetch && ((url, init) => (calls.push({ url, init }), options.fetch(url, init))),
	});
	return { sink, lines, errors, calls };
}
const ok = async () => ({ ok: true, status: 200 });

describe("file mode", () => {
	test("add writes one ExportTraceServiceRequest line per span at once", async () => {
		const { sink, lines } = rig();
		sink.add(span("1"));
		sink.add(span("2"));
		assert.equal(lines.length, 2);
		const first = JSON.parse(lines[0]);
		assert.equal(first.resourceSpans[0].resource.attributes[0].value.stringValue, "svc");
		assert.deepEqual(spansOf(first), [span("1")]);
		assert.deepEqual(spansOf(JSON.parse(lines[1])), [span("2")]);
		assert.ok(!lines[0].includes("\n"));
		await sink.flush();
		assert.equal(lines.length, 2);
	});
});

describe("endpoint mode", () => {
	test("a finished span is on disk before it is sent, and leaves once it is accepted", async () => {
		const { sink, lines } = rig({ url: "http://h", fetch: ok });
		sink.add(span("1"));
		assert.deepEqual(
			lines.map((line) => spansOf(JSON.parse(line))),
			[[span("1")]],
			"a session killed now loses nothing",
		);
		await sink.flush();
		assert.deepEqual(lines, []);
	});

	test("only accepted spans leave the file: a refused batch and newer spans stay", async () => {
		const answers = [500, 200];
		const { sink, lines } = rig({
			url: "http://h",
			fetch: async () => {
				const status = answers.shift();
				return { ok: status === 200, status };
			},
		});
		sink.add(span("1"));
		await sink.flush();
		sink.add(span("2"));
		const sending = sink.flush();
		sink.add(span("3"));
		await sending;
		assert.deepEqual(
			lines.map((line) => spansOf(JSON.parse(line))[0].name),
			["s1", "s3"],
		);
	});

	test("a disk that cannot be written does not stop the sending", async () => {
		const { sink, calls } = rig({
			url: "http://h",
			fetch: ok,
			appendLine: () => {
				throw new Error("disk");
			},
		});
		sink.add(span("1"));
		await sink.flush();
		assert.equal(calls.length, 1);
	});

	test("add buffers; flush POSTs one request with the headers", async () => {
		const { sink, lines, calls } = rig({ url: "http://h/v1/traces", headers: { "x-k": "v" }, fetch: ok });
		sink.add(span("1"));
		sink.add(span("2"));
		assert.equal(calls.length, 0);
		await sink.flush();
		assert.equal(calls.length, 1);
		assert.equal(calls[0].url, "http://h/v1/traces");
		assert.equal(calls[0].init.method, "POST");
		assert.deepEqual(calls[0].init.headers, { "content-type": "application/json", "x-k": "v" });
		assert.deepEqual(spansOf(JSON.parse(calls[0].init.body)), [span("1"), span("2")]);
		assert.equal(lines.length, 0, "nothing in the file when the POST succeeds");
	});

	test("a full batch is sent without waiting for flush, so one request stays small", async () => {
		const { sink, calls } = rig({ url: "http://h", fetch: ok, maxBatch: 2 });
		sink.add(span("1"));
		assert.equal(calls.length, 0);
		sink.add(span("2"));
		assert.equal(calls.length, 1);
		assert.deepEqual(spansOf(JSON.parse(calls[0].init.body)), [span("1"), span("2")]);
		sink.add(span("3"));
		await sink.flush();
		assert.equal(calls.length, 2);
		assert.deepEqual(spansOf(JSON.parse(calls[1].init.body)), [span("3")]);
	});

	test("flush with nothing buffered sends nothing", async () => {
		const { sink, calls } = rig({ url: "http://h", fetch: ok });
		await sink.flush();
		assert.equal(calls.length, 0);
	});

	test("a 500 keeps the spans in the file and reports once", async () => {
		const { sink, lines, errors } = rig({ url: "http://h", fetch: async () => ({ ok: false, status: 500 }) });
		sink.add(span("1"));
		sink.add(span("2"));
		await sink.flush();
		assert.deepEqual(
			lines.flatMap((line) => spansOf(JSON.parse(line))),
			[span("1"), span("2")],
		);
		assert.equal(errors.length, 1);
		assert.match(errors[0], /500/);
	});

	test("a thrown fetch falls back to the file", async () => {
		const { sink, lines, errors } = rig({
			url: "http://h",
			fetch: async () => {
				throw new Error("refused");
			},
		});
		sink.add(span("1"));
		await sink.flush();
		assert.equal(lines.length, 1);
		assert.equal(errors.length, 1);
		assert.match(errors[0], /refused/);
	});

	test("a fetch that never answers is aborted after timeoutMs and falls back", async () => {
		let signal;
		const { sink, lines, errors } = rig({
			url: "http://h",
			timeoutMs: 20,
			fetch: (_url, init) => {
				signal = init.signal;
				return new Promise(() => {});
			},
		});
		sink.add(span("1"));
		await sink.flush();
		assert.equal(signal.aborted, true);
		assert.equal(lines.length, 1);
		assert.equal(errors.length, 1);
	});

	test("a flush while another runs does not send a span twice", async () => {
		let release;
		const gate = new Promise((resolve) => {
			release = resolve;
		});
		const { sink, calls, lines } = rig({
			url: "http://h",
			fetch: async () => {
				await gate;
				return { ok: true, status: 200 };
			},
		});
		sink.add(span("1"));
		const first = sink.flush();
		sink.add(span("2"));
		const second = sink.flush();
		release();
		await Promise.all([first, second]);
		const sent = calls.flatMap((c) => spansOf(JSON.parse(c.init.body)).map((s) => s.name));
		assert.deepEqual(sent.sort(), ["s1", "s2"]);
		assert.equal(lines.length, 0);
	});

	test("never rejects, even when appendLine and onError throw", async () => {
		const sink = createSink({
			url: "http://h",
			headers: {},
			resource: { "service.name": "svc" },
			appendLine: () => {
				throw new Error("disk");
			},
			fetch: async () => ({ ok: false, status: 503 }),
			onError: () => {
				throw new Error("stderr");
			},
		});
		sink.add(span("1"));
		await assert.doesNotReject(sink.flush());
	});
});

describe("run totals", () => {
	const resourceOf = (body) =>
		Object.fromEntries(JSON.parse(body).resourceSpans[0].resource.attributes.map((a) => [a.key, a.value]));

	test("are read again for every request, and sent beside the resource", async () => {
		let calls = 0;
		const { sink, calls: posts } = rig({ url: "http://x", fetch: ok, totals: () => ({ calls: ++calls }) });
		sink.add(span("1"));
		await sink.flush();
		sink.add(span("2"));
		await sink.flush();
		assert.deepEqual(
			posts.map((post) => resourceOf(post.init.body)),
			[1, 2].map((n) => ({ "service.name": { stringValue: "svc" }, calls: { intValue: String(n) } })),
		);
	});

	test("are left out of saved lines, which are sent later when the totals have moved on", async () => {
		const { sink, lines } = rig({
			url: "http://x",
			fetch: async () => ({ ok: false, status: 500 }),
			totals: () => ({ calls: 1 }),
		});
		sink.add(span("1"));
		await sink.flush();
		assert.deepEqual(resourceOf(lines[0]), { "service.name": { stringValue: "svc" } });
	});

	test("that cannot be read do not stop the spans", async () => {
		const { sink, calls } = rig({
			url: "http://x",
			fetch: ok,
			totals: () => {
				throw new Error("gone");
			},
		});
		sink.add(span("1"));
		await sink.flush();
		assert.equal(calls.length, 1);
	});
});
