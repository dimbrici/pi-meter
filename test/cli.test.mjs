// Tests for the pi-meter command (bin/pi-meter.mjs), run as a child process against a local
// HTTP server standing in for an OTLP endpoint.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const BIN = new URL("../bin/pi-meter.mjs", import.meta.url).pathname;

const made = [];
const temp = () => {
	const dir = mkdtempSync(join(tmpdir(), "meter-cli-test-"));
	made.push(dir);
	return dir;
};

let server;
let endpoint;
const received = [];
before(async () => {
	server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			received.push({ url: req.url, header: req.headers["x-mlflow-experiment-id"], body });
			res.writeHead(200).end("{}");
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	endpoint = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
	server.close();
	for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** Run the command; resolves to { code, stdout, stderr } whatever the exit code. */
async function cli(args, env) {
	try {
		const { stdout, stderr } = await run(process.execPath, [BIN, ...args], { env: { PATH: process.env.PATH, ...env } });
		return { code: 0, stdout, stderr };
	} catch (error) {
		return { code: error.code, stdout: error.stdout, stderr: error.stderr };
	}
}

describe("pi-meter flush", () => {
	test("sends a folder's span files to the OTEL endpoint with its headers", async () => {
		const dir = temp();
		writeFileSync(join(dir, "1-a.otlp.jsonl"), '{"resourceSpans":[]}\n');
		received.length = 0;
		const out = await cli(["flush", dir], {
			OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
			OTEL_EXPORTER_OTLP_HEADERS: "x-mlflow-experiment-id=7",
		});
		assert.equal(out.code, 0, out.stderr);
		assert.match(out.stdout, /1 file, 1 request sent, 0 kept/);
		assert.deepEqual(received, [{ url: "/v1/traces", header: "7", body: '{"resourceSpans":[]}' }]);
		assert.deepEqual(readdirSync(dir), ["1-a.otlp.jsonl.sent"]);
	});

	test("without a folder argument uses the spans folder pi-meter would use", async () => {
		const agent = temp();
		mkdirSync(join(agent, "meter-spans"));
		writeFileSync(join(agent, "meter-spans", "1-a.otlp.jsonl"), "{}\n");
		const out = await cli(["flush"], { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, PI_CODING_AGENT_DIR: agent });
		assert.equal(out.code, 0, out.stderr);
		assert.deepEqual(readdirSync(join(agent, "meter-spans")), ["1-a.otlp.jsonl.sent"]);
	});

	test("reads the endpoint, headers and folder from a pi-meter.json settings file", async () => {
		const agent = temp();
		const dir = join(temp(), "spans");
		mkdirSync(dir);
		writeFileSync(join(dir, "1-a.otlp.jsonl"), "{}\n");
		writeFileSync(
			join(agent, "pi-meter.json"),
			JSON.stringify({
				OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
				OTEL_EXPORTER_OTLP_HEADERS: "x-mlflow-experiment-id=5",
				PI_METER_SPANS_DIR: dir,
			}),
		);
		received.length = 0;
		const out = await cli(["flush"], { PI_CODING_AGENT_DIR: agent, HOME: temp() });
		assert.equal(out.code, 0, out.stderr);
		assert.equal(received[0].header, "5");
		assert.deepEqual(readdirSync(dir), ["1-a.otlp.jsonl.sent"]);
	});

	test("exits 1 and keeps the file when the endpoint is down", async () => {
		const dir = temp();
		writeFileSync(join(dir, "1-a.otlp.jsonl"), "{}\n");
		const out = await cli(["flush", dir], { OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9" });
		assert.equal(out.code, 1);
		assert.match(out.stderr, /1-a\.otlp\.jsonl/);
		assert.deepEqual(readdirSync(dir), ["1-a.otlp.jsonl"]);
	});

	test("exits 2 with usage when no endpoint is set or the command is unknown", async () => {
		const noEndpoint = await cli(["flush", temp()], {});
		assert.equal(noEndpoint.code, 2);
		assert.match(noEndpoint.stderr, /OTEL_EXPORTER_OTLP_ENDPOINT/);
		const unknown = await cli(["nope"], {});
		assert.equal(unknown.code, 2);
		assert.match(unknown.stderr, /pi-meter flush/);
	});
});

describe("pi-meter trial open", () => {
	const TP = `00-${"a".repeat(32)}-${"b".repeat(16)}-01`;

	test("writes the folder's trace-context, creating the folder", async () => {
		const dir = join(temp(), "trial-1");
		const out = await cli(["trial", "open", dir, TP], {});
		assert.equal(out.code, 0, out.stderr);
		assert.equal(readFileSync(join(dir, "trace-context"), "utf8"), `${TP}\n`);
	});

	test("exits 1 and leaves the file when the folder already holds a trial", async () => {
		const dir = temp();
		writeFileSync(join(dir, "trace-context"), "taken\n");
		const out = await cli(["trial", "open", dir, TP], {});
		assert.equal(out.code, 1);
		assert.match(out.stderr, /already holds a trial/);
		assert.equal(readFileSync(join(dir, "trace-context"), "utf8"), "taken\n");
	});

	test("exits 2 on a value that is not a traceparent or missing arguments", async () => {
		assert.equal((await cli(["trial", "open", temp(), "nope"], {})).code, 2);
		assert.equal((await cli(["trial", "open", temp()], {})).code, 2);
	});
});
