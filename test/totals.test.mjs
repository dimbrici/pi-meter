// Tests for run totals (lib/totals.mjs): each session keeps its own in the spans folder, and
// anyone can add them up. Real files in a temp directory.

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { attributes, nanos } from "../lib/otlp.mjs";
import { runTotals, sessionTotals } from "../lib/totals.mjs";

const made = [];
const temp = () => {
	const dir = mkdtempSync(join(tmpdir(), "meter-totals-test-"));
	made.push(dir);
	return dir;
};
after(() => {
	for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const traceId = "a".repeat(32);
const chat = (cost) => ({
	name: "chat m",
	attributes: attributes({ "pi_meter.step": "llm", "pi_meter.cost_usd": cost }),
});
const tool = (name, seconds, error) => ({
	name: `execute_tool ${name}`,
	startTimeUnixNano: nanos(0),
	endTimeUnixNano: nanos(seconds * 1000),
	attributes: attributes({ "pi_meter.step": "tool", "gen_ai.tool.name": name, "error.type": error }),
});
const meter = ({ cost = 0, input = 0, output = 0, cacheRead = 0, cacheWrite = 0 } = {}) => ({
	cost,
	input,
	output,
	cacheRead,
	cacheWrite,
});

describe("run totals", () => {
	test("add up every session of the run", () => {
		const dir = temp();
		const one = sessionTotals({ dir, id: "one", traceId });
		const two = sessionTotals({ dir, id: "two", traceId });
		one.add(chat(0.1));
		one.add(chat(0.2));
		one.setMeter(meter({ cost: 0.3, input: 100, output: 20, cacheRead: 30, cacheWrite: 5 }));
		two.add(chat(undefined));
		two.add(tool("bash", 20));
		two.add(tool("bash", 2, "tool_error"));
		two.add(tool("read", 40));
		two.add({ name: "turn 1", attributes: attributes({ "pi_meter.step": "turn" }) });
		two.setMeter(meter({ cost: 0.2, input: 10, cacheRead: 4 }));
		assert.deepEqual(runTotals(dir, traceId), {
			"pi_meter.run.sessions": 2,
			"pi_meter.run.cost_usd": 0.5,
			"pi_meter.run.input_tokens": 149,
			"pi_meter.run.output_tokens": 20,
			"pi_meter.run.cache_read_tokens": 34,
			"pi_meter.run.model_calls": 3,
			"pi_meter.run.tool_errors": 1,
			"pi_meter.run.waiting_s": 20,
		});
	});

	test("take usage from the meter, less the base at session_start", () => {
		const dir = temp();
		const one = sessionTotals({
			dir,
			id: "one",
			traceId,
			base: meter({ cost: 0.4, input: 10, output: 2, cacheRead: 3, cacheWrite: 5 }),
		});
		one.setMeter(meter({ cost: 0.9, input: 25, output: 7, cacheRead: 9, cacheWrite: 5 }));
		one.add(chat(100));
		const used = JSON.parse(readFileSync(join(dir, "one.totals.json"), "utf8"));
		assert.equal(used.cost_usd, 0.5, "llm spans do not add cost");
		assert.equal(used.input_tokens, 21);
		assert.equal(used.output_tokens, 5);
		assert.equal(used.cache_read_tokens, 6);
		assert.equal(used.model_calls, 1);
	});

	test("leave out sessions of another run in the same folder", () => {
		const dir = temp();
		sessionTotals({ dir, id: "one", traceId }).setMeter(meter({ cost: 1 }));
		sessionTotals({ dir, id: "two", traceId: "b".repeat(32) }).setMeter(meter({ cost: 5 }));
		assert.equal(runTotals(dir, traceId)["pi_meter.run.cost_usd"], 1);
	});

	test("leave out token fields when a session of the trace has none", () => {
		const dir = temp();
		writeFileSync(
			join(dir, "old.totals.json"),
			JSON.stringify({ trace_id: traceId, cost_usd: 1, model_calls: 1, tool_errors: 0, waiting_s: 0 }),
		);
		sessionTotals({ dir, id: "one", traceId }).setMeter(meter({ cost: 0.2, input: 5, output: 1, cacheRead: 2 }));
		const totals = runTotals(dir, traceId);
		assert.equal(totals["pi_meter.run.sessions"], 2);
		assert.equal(totals["pi_meter.run.cost_usd"], 1.2);
		assert.equal("pi_meter.run.input_tokens" in totals, false);
		assert.equal("pi_meter.run.output_tokens" in totals, false);
		assert.equal("pi_meter.run.cache_read_tokens" in totals, false);
	});

	test("skip a file that cannot be read, and are empty without any", () => {
		const dir = temp();
		assert.deepEqual(runTotals(dir, traceId), {});
		assert.deepEqual(runTotals(join(dir, "missing"), traceId), {});
		writeFileSync(join(dir, "bad.totals.json"), "{");
		sessionTotals({ dir, id: "one", traceId }).add(chat(1));
		assert.equal(runTotals(dir, traceId)["pi_meter.run.sessions"], 1);
	});

	test("are replaced as a whole, so no temporary file stays behind", () => {
		const dir = temp();
		const one = sessionTotals({ dir, id: "one", traceId });
		one.setMeter(meter({ cost: 1 }));
		one.setMeter(meter({ cost: 1 }));
		assert.deepEqual(readdirSync(dir), ["one.totals.json"]);
	});

	test("a folder that cannot be written never throws", () => {
		const one = sessionTotals({ dir: join(temp(), "missing"), id: "one", traceId });
		assert.doesNotThrow(() => one.add(chat(1)));
		assert.doesNotThrow(() => one.setMeter(meter({ cost: 1, input: 2 })));
	});
});
