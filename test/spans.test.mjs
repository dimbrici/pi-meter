// Tests for the step span writer (lib/spans.mjs).
//
// The clock and the ids are fake, so every span the tracer writes is predictable.
// Nothing here touches the disk.

import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";

import { exportRequest, formatTraceparent } from "../lib/otlp.mjs";
import {
	agentDir,
	claimTrialContext,
	createTracer,
	joinTrial,
	readTrialContext,
	spansDir,
	TRIAL_CONTEXT,
} from "../lib/spans.mjs";

/** A tracer with a clock we move by hand and ids that count up: 0..01, 0..02, ... */
function rig(extra = {}) {
	const lines = [];
	let t = 1000;
	let n = 0;
	const tracer = createTracer({
		write: (span) => lines.push(span),
		now: () => t,
		newId: (bytes) => (bytes === 16 ? "a".repeat(32) : String(++n).padStart(bytes * 2, "0")),
		...extra,
	});
	return {
		tracer,
		at: (ms) => {
			t = ms;
		},
		spans: () => lines,
		lines,
	};
}
const byName = (spans, name) => spans.find((s) => s.name === name);
const INTERNAL = 1;
const CLIENT = 3;
const ERROR = 2;

/** An OTLP KeyValue array as a plain object (int64 strings become numbers). */
const attrs = (span) =>
	Object.fromEntries(
		span.attributes.map(({ key, value }) => {
			if ("intValue" in value) return [key, Number(value.intValue)];
			if ("arrayValue" in value) return [key, value.arrayValue.values.map((v) => v.stringValue)];
			return [key, Object.values(value)[0]];
		}),
	);
const ms = (span) => [
	Number(BigInt(span.startTimeUnixNano) / 1000000n),
	Number(BigInt(span.endTimeUnixNano) / 1000000n),
];

describe("agentDir", () => {
	test("PI_CODING_AGENT_DIR wins, else ~/.pi/agent", () => {
		assert.equal(agentDir({ PI_CODING_AGENT_DIR: "/cfg" }, "/home/u"), "/cfg");
		assert.equal(agentDir({}, "/home/u"), join("/home/u", ".pi", "agent"));
		assert.equal(agentDir({ PI_CODING_AGENT_DIR: "" }, "/home/u"), join("/home/u", ".pi", "agent"));
	});
});

describe("spansDir", () => {
	const yes = () => true;
	const no = () => false;
	test("PI_METER_SPANS_DIR wins over the agent dir folder", () => {
		assert.equal(spansDir({ PI_METER_SPANS_DIR: "/x" }, "/agent", yes), "/x");
	});
	test("an empty PI_METER_SPANS_DIR is ignored", () => {
		assert.equal(spansDir({ PI_METER_SPANS_DIR: "" }, "/agent", yes), join("/agent", "meter-spans"));
	});
	test("the agent dir meter-spans folder turns tracing on only if it exists", () => {
		assert.equal(spansDir({}, "/agent", yes), join("/agent", "meter-spans"));
		assert.equal(spansDir({}, "/agent", no), null);
	});
});

describe("a full session", () => {
	function run(extra) {
		const r = rig(extra);
		const { tracer, at } = r;
		tracer.sessionStart({ sessionId: "sess", name: "worker", cwd: "/w" });
		at(1100);
		tracer.agentStart();
		at(1200);
		tracer.turnStart({ turnIndex: 0 });
		at(1250);
		tracer.providerRequest();
		at(1300);
		tracer.providerRequest(); // a second request before the answer must not move the start
		at(2000);
		tracer.assistantEnd({
			model: "m1",
			provider: "p1",
			stopReason: "toolUse",
			usage: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, cost: { total: 0.25 } },
		});
		at(2100);
		tracer.toolStart({ toolCallId: "c1", toolName: "bash" });
		at(2200);
		tracer.toolStart({ toolCallId: "c2", toolName: "read", parentToolCallId: "c1" });
		at(2300);
		tracer.toolEnd({ toolCallId: "c2", isError: true });
		at(2400);
		tracer.toolEnd({ toolCallId: "c1", isError: false });
		at(2500);
		tracer.turnEnd();
		at(2600);
		tracer.turnStart({ turnIndex: 1 });
		at(2700);
		tracer.turnEnd();
		at(2800);
		tracer.agentEnd();
		at(2900);
		tracer.shutdown();
		return r.spans();
	}

	test("emits every span once, children before parents, in the OTLP shape", () => {
		const spans = run();
		assert.deepEqual(
			spans.map((s) => s.name),
			["chat m1", "execute_tool read", "execute_tool bash", "turn 0", "turn 1", "agent run", "invoke_agent worker"],
		);
		for (const s of spans) {
			assert.equal(s.traceId, "a".repeat(32));
			assert.match(s.spanId, /^[0-9a-f]{16}$/);
			assert.match(s.startTimeUnixNano, /^\d+$/);
			assert.match(s.endTimeUnixNano, /^\d+$/);
		}
	});

	test("parents and kinds follow the spec", () => {
		const spans = run();
		const session = byName(spans, "invoke_agent worker");
		const agent = byName(spans, "agent run");
		const turn0 = byName(spans, "turn 0");
		const bash = byName(spans, "execute_tool bash");
		assert.equal(session.kind, INTERNAL);
		assert.equal("parentSpanId" in session, false, "no parent without a TRACEPARENT");
		assert.equal(agent.parentSpanId, session.spanId);
		assert.equal(turn0.parentSpanId, agent.spanId);
		assert.equal(byName(spans, "turn 1").parentSpanId, agent.spanId);
		assert.equal(byName(spans, "chat m1").parentSpanId, turn0.spanId);
		assert.equal(byName(spans, "chat m1").kind, CLIENT);
		assert.equal(bash.parentSpanId, turn0.spanId);
		assert.equal(byName(spans, "execute_tool read").parentSpanId, bash.spanId);
		assert.equal(bash.kind, INTERNAL);
	});

	test("times", () => {
		const spans = run();
		const t = (name) => ms(byName(spans, name));
		assert.deepEqual(t("invoke_agent worker"), [1000, 2900]);
		assert.deepEqual(t("agent run"), [1100, 2800]);
		assert.deepEqual(t("turn 0"), [1200, 2500]);
		assert.deepEqual(t("turn 1"), [2600, 2700]);
		assert.deepEqual(t("chat m1"), [1250, 2000]);
		assert.deepEqual(t("execute_tool bash"), [2100, 2400]);
		assert.deepEqual(t("execute_tool read"), [2200, 2300]);
		assert.equal(byName(spans, "turn 0").startTimeUnixNano, "1200000000");
	});

	test("attributes (a session span ends at shutdown, which is normal, so it is not marked)", () => {
		const spans = run();
		assert.deepEqual(attrs(byName(spans, "invoke_agent worker")), {
			"gen_ai.operation.name": "invoke_agent",
			"gen_ai.agent.name": "worker",
			"gen_ai.conversation.id": "sess",
			"pi_meter.step": "session",
			"pi_meter.cwd": "/w",
		});
		assert.deepEqual(attrs(byName(spans, "agent run")), { "pi_meter.step": "agent" });
		assert.deepEqual(attrs(byName(spans, "turn 1")), { "pi_meter.step": "turn", "pi_meter.turn_index": 1 });
		assert.deepEqual(attrs(byName(spans, "chat m1")), {
			"gen_ai.operation.name": "chat",
			"gen_ai.provider.name": "p1",
			"gen_ai.request.model": "m1",
			"gen_ai.response.model": "m1",
			"gen_ai.conversation.id": "sess",
			"gen_ai.usage.input_tokens": 15,
			"gen_ai.usage.output_tokens": 5,
			"gen_ai.usage.cache_read.input_tokens": 3,
			"gen_ai.usage.cache_write.input_tokens": 2,
			"gen_ai.response.finish_reasons": ["toolUse"],
			"pi_meter.cost_usd": 0.25,
			"pi_meter.step": "llm",
		});
		assert.deepEqual(attrs(byName(spans, "execute_tool read")), {
			"gen_ai.operation.name": "execute_tool",
			"gen_ai.tool.name": "read",
			"gen_ai.tool.call.id": "c2",
			"gen_ai.agent.name": "worker",
			"gen_ai.conversation.id": "sess",
			"pi_meter.parent_tool_call_id": "c1",
			"pi_meter.step": "tool",
			"error.type": "tool_error",
		});
		assert.equal(attrs(byName(spans, "execute_tool bash"))["error.type"], undefined);
	});

	test("status is ERROR only for failed tool calls", () => {
		const spans = run();
		assert.deepEqual(byName(spans, "execute_tool read").status, { code: ERROR });
		for (const name of ["execute_tool bash", "chat m1", "turn 0", "agent run", "invoke_agent worker"]) {
			assert.equal("status" in byName(spans, name), false, name);
		}
	});

	test("a TRACEPARENT is adopted: its trace id, and its span id as the session parent", () => {
		const traceparent = formatTraceparent("b".repeat(32), "c".repeat(16));
		const spans = run({ traceparent });
		for (const s of spans) assert.equal(s.traceId, "b".repeat(32));
		assert.equal(byName(spans, "invoke_agent worker").parentSpanId, "c".repeat(16));
		assert.notEqual(byName(spans, "agent run").parentSpanId, "c".repeat(16));
	});

	test("an invalid TRACEPARENT is ignored", () => {
		for (const traceparent of ["junk", "", undefined, `00-${"0".repeat(32)}-${"c".repeat(16)}-01`]) {
			const spans = run({ traceparent });
			assert.equal(byName(spans, "invoke_agent worker").traceId, "a".repeat(32));
			assert.equal("parentSpanId" in byName(spans, "invoke_agent worker"), false);
		}
	});

	test("shutdown after a clean run adds nothing and later calls do nothing", () => {
		const r = rig();
		r.tracer.sessionStart({ sessionId: "s" });
		r.tracer.shutdown();
		const count = r.lines.length;
		assert.equal(count, 1);
		assert.equal(r.spans()[0].name, "invoke_agent session");
		assert.equal(attrs(r.spans()[0])["pi_meter.closed_at_shutdown"], undefined);
		r.tracer.sessionStart({ sessionId: "again" });
		r.tracer.turnStart({ turnIndex: 0 });
		r.tracer.shutdown();
		assert.equal(r.lines.length, count);
	});
});

describe("usage input tokens", () => {
	// pi's usage.input excludes cached tokens; the GenAI input_tokens includes them.
	const inputTokens = (usage) => {
		const r = rig();
		r.tracer.sessionStart({ sessionId: "s" });
		r.tracer.assistantEnd({ model: "m", usage });
		return attrs(byName(r.spans(), "chat m"))["gen_ai.usage.input_tokens"];
	};
	test("is input + cacheRead + cacheWrite, missing parts as 0", () => {
		assert.equal(inputTokens({ input: 10, cacheRead: 3 }), 13);
		assert.equal(inputTokens({ cacheWrite: 4 }), 4);
	});
	test("is left out only when all three are missing", () => {
		assert.equal(inputTokens({}), undefined);
		assert.equal(inputTokens({ output: 2 }), undefined);
	});
});

describe("llm spans", () => {
	test("without a provider request the span starts at its turn", () => {
		const r = rig();
		r.tracer.sessionStart({ sessionId: "s" });
		r.at(1100);
		r.tracer.turnStart({ turnIndex: 0 });
		r.at(1500);
		r.tracer.assistantEnd({ model: "m", usage: {} });
		assert.deepEqual(ms(byName(r.spans(), "chat m")), [1100, 1500]);
	});

	test("without a model the name is just chat", () => {
		const r = rig();
		r.tracer.sessionStart({ sessionId: "s" });
		r.tracer.assistantEnd({ usage: {} });
		assert.ok(byName(r.spans(), "chat"));
	});

	test("the next llm span starts at its own provider request, and errors are flagged", () => {
		const r = rig();
		r.tracer.sessionStart({ sessionId: "s" });
		r.tracer.turnStart({ turnIndex: 0 });
		r.at(1100);
		r.tracer.providerRequest();
		r.at(1200);
		r.tracer.assistantEnd({ model: "m", usage: {} });
		r.at(1300);
		r.tracer.providerRequest();
		r.at(1400);
		r.tracer.assistantEnd({ model: "m", stopReason: "error", errorMessage: "boom" });
		const [a, b] = r.spans().filter((s) => s.kind === CLIENT);
		assert.equal(ms(a)[0], 1100);
		assert.equal(ms(b)[0], 1300);
		assert.equal("status" in a, false);
		assert.equal(attrs(a)["error.type"], undefined);
		assert.deepEqual(b.status, { code: ERROR });
		assert.equal(attrs(b)["error.type"], "provider_error");
	});

	test("an errorMessage alone counts as an error", () => {
		const r = rig();
		r.tracer.sessionStart({ sessionId: "s" });
		r.tracer.assistantEnd({ model: "m", errorMessage: "x" });
		assert.deepEqual(byName(r.spans(), "chat m").status, { code: ERROR });
	});
});

describe("unexpected order", () => {
	test("is ignored and never throws", () => {
		const r = rig();
		const t = r.tracer;
		assert.doesNotThrow(() => {
			t.turnStart({ turnIndex: 0 }); // no session yet
			t.agentStart();
			t.assistantEnd({ model: "m" });
			t.sessionStart({ sessionId: "s" });
			t.turnEnd(); // no turn open
			t.agentEnd(); // no agent open
			t.toolEnd({ toolCallId: "nope", isError: false });
			t.toolStart(undefined);
			t.assistantEnd(undefined);
			t.sessionStart({ sessionId: "dup" }); // second session start
		});
		assert.equal(r.lines.length, 0);
	});

	test("a duplicate tool id is ignored", () => {
		const r = rig();
		r.tracer.sessionStart({ sessionId: "s" });
		r.tracer.toolStart({ toolCallId: "c", toolName: "bash" });
		r.tracer.toolStart({ toolCallId: "c", toolName: "bash" }); // duplicate id: ignored
		r.tracer.toolEnd({ toolCallId: "c", isError: false });
		assert.equal(r.spans().length, 1);
	});
});

describe("shutdown with spans still open", () => {
	test("closes them innermost first, marked, then goes inert", () => {
		const r = rig();
		const t = r.tracer;
		t.sessionStart({ sessionId: "s", name: "w" });
		r.at(1100);
		t.agentStart();
		r.at(1200);
		t.turnStart({ turnIndex: 0 });
		r.at(1300);
		t.providerRequest();
		r.at(1400);
		t.toolStart({ toolCallId: "c1", toolName: "bash" });
		r.at(5000);
		t.shutdown();
		const spans = r.spans();
		assert.deepEqual(
			spans.map((s) => s.name),
			["execute_tool bash", "chat", "turn 0", "agent run", "invoke_agent w"],
		);
		for (const s of spans) {
			assert.equal(ms(s)[1], 5000);
			const marked = attrs(s)["pi_meter.closed_at_shutdown"];
			assert.equal(marked, s.name.startsWith("invoke_agent") ? undefined : true, s.name);
		}
		assert.equal(ms(spans[1])[0], 1300);
		assert.equal(spans[1].kind, CLIENT);
		const count = r.lines.length;
		t.turnStart({ turnIndex: 1 });
		t.toolEnd({ toolCallId: "c1", isError: false });
		t.shutdown();
		assert.equal(r.lines.length, count);
	});
});

describe("preset ids", () => {
	test("traceId and sessionSpanId, when given, name the trace and the session span", () => {
		const r = rig({ traceId: "e".repeat(32), sessionSpanId: "f".repeat(16) });
		r.tracer.sessionStart({ sessionId: "s", name: "w" });
		r.tracer.shutdown();
		const [span] = r.spans();
		assert.equal(span.traceId, "e".repeat(32));
		assert.equal(span.spanId, "f".repeat(16));
	});
	test("a valid traceparent still wins over a preset traceId", () => {
		const r = rig({ traceparent: formatTraceparent("b".repeat(32), "c".repeat(16)), traceId: "e".repeat(32) });
		r.tracer.sessionStart({ sessionId: "s" });
		r.tracer.shutdown();
		assert.equal(r.spans()[0].traceId, "b".repeat(32));
	});
});

describe("joinTrial", () => {
	/** An in-memory folder whose create fails when the file exists, as an exclusive create does. */
	function folder(initial = {}) {
		const files = { ...initial };
		return {
			files,
			createExclusive: (path, text) => {
				if (path in files) throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
				files[path] = text;
			},
			readFile: (path) => {
				if (!(path in files)) throw new Error("ENOENT");
				return files[path];
			},
		};
	}
	let n = 0;
	const newId = (bytes) => String(++n).padStart(bytes * 2, "0");
	const file = join("/spans", TRIAL_CONTEXT);

	test("the first session claims the folder with its own trace and session span, and has no parent", () => {
		const f = folder();
		const got = joinTrial({ dir: "/spans", newId, ...f });
		assert.equal(got.traceparent, undefined);
		assert.equal(f.files[file], `${formatTraceparent(got.traceId, got.sessionSpanId)}\n`);
	});
	test("the second session joins the first: it hangs under the first session span", () => {
		const f = folder();
		const first = joinTrial({ dir: "/spans", newId, ...f });
		const second = joinTrial({ dir: "/spans", newId, ...f });
		assert.equal(second.traceparent, formatTraceparent(first.traceId, first.sessionSpanId));
		assert.notEqual(second.sessionSpanId, first.sessionSpanId);
		assert.equal(second.traceId, first.traceId, "the trace it joined, not the one it offered");
	});
	test("the claim comes before the read, so two sessions can never both start a trace", () => {
		// The file appears between the second session's ids and its claim: it must still join.
		const f = folder();
		const other = formatTraceparent("9".repeat(32), "8".repeat(16));
		const racing = {
			...f,
			createExclusive: (path, text) => {
				f.createExclusive(path, `${other}\n`);
				f.createExclusive(path, text);
			},
		};
		const got = joinTrial({ dir: "/spans", newId, ...racing });
		assert.equal(got.traceparent, other);
	});
	test("an inherited TRACEPARENT is used only to claim an empty folder", () => {
		const inherited = formatTraceparent("d".repeat(32), "c".repeat(16));
		const empty = folder();
		const claimed = joinTrial({ dir: "/spans", inherited, newId, ...empty });
		assert.equal(claimed.traceparent, inherited);
		assert.equal(claimed.traceId, "d".repeat(32));
		assert.ok(empty.files[file].startsWith(`00-${"d".repeat(32)}-`));

		const trial = formatTraceparent("a".repeat(32), "b".repeat(16));
		const full = folder({ [file]: `${trial}\n` });
		assert.equal(joinTrial({ dir: "/spans", inherited, newId, ...full }).traceparent, trial);
	});
	test("a given traceparent is the trial: the session hangs under it and claims nothing", () => {
		const given = formatTraceparent("e".repeat(32), "f".repeat(16));
		const inherited = formatTraceparent("d".repeat(32), "c".repeat(16));
		const trial = formatTraceparent("a".repeat(32), "b".repeat(16));
		const full = folder({ [file]: `${trial}\n` });
		const got = joinTrial({ dir: "/spans", given, inherited, newId, ...full });
		assert.equal(got.traceparent, given);
		assert.equal(got.traceId, "e".repeat(32));
		assert.equal(full.files[file], `${trial}\n`, "the folder is left alone");
		const empty = folder();
		joinTrial({ dir: "/spans", given, newId, ...empty });
		assert.deepEqual(empty.files, {});
	});
	test("an unusable folder falls back to the inherited TRACEPARENT, then to a trace of its own", () => {
		const broken = {
			createExclusive: () => {
				throw new Error("EACCES");
			},
			readFile: () => {
				throw new Error("EACCES");
			},
		};
		const inherited = formatTraceparent("d".repeat(32), "c".repeat(16));
		assert.equal(joinTrial({ dir: "/spans", inherited, newId, ...broken }).traceparent, inherited);
		assert.equal(joinTrial({ dir: "/spans", newId, ...broken }).traceparent, undefined);
	});
});

describe("readTrialContext", () => {
	const value = formatTraceparent("b".repeat(32), "c".repeat(16));
	test("reads <dir>/trace-context", () => {
		let asked;
		const got = readTrialContext("/spans", (path) => {
			asked = path;
			return value;
		});
		assert.equal(got, value);
		assert.equal(asked, join("/spans", TRIAL_CONTEXT));
		assert.equal(TRIAL_CONTEXT, "trace-context");
	});
	test("trims the content", () => {
		assert.equal(
			readTrialContext("/spans", () => `  ${value}\n`),
			value,
		);
	});
	test("invalid content gives null", () => {
		for (const text of ["junk", "", "\n", `00-${"0".repeat(32)}-${"c".repeat(16)}-01`]) {
			assert.equal(
				readTrialContext("/spans", () => text),
				null,
				text,
			);
		}
	});
	test("a read error gives null", () => {
		assert.equal(
			readTrialContext("/spans", () => {
				throw new Error("ENOENT");
			}),
			null,
		);
	});
});

describe("claimTrialContext", () => {
	test("writes the value and a newline with createExclusive, and returns true", () => {
		const calls = [];
		const ok = claimTrialContext("/spans", "00-x", (path, text) => calls.push([path, text]));
		assert.equal(ok, true);
		assert.deepEqual(calls, [[join("/spans", TRIAL_CONTEXT), "00-x\n"]]);
	});
	test("returns false, without throwing, when createExclusive throws", () => {
		const ok = claimTrialContext("/spans", "00-x", () => {
			throw new Error("EEXIST");
		});
		assert.equal(ok, false);
	});
});

describe("real shape", () => {
	test("a 3-span session survives JSON with hex ids, string nanos and parents in the request", () => {
		const bytes = (n) => Array.from({ length: n }, () => Math.floor(Math.random() * 256));
		const hex = (n) =>
			bytes(n)
				.map((b) => b.toString(16).padStart(2, "0"))
				.join("");
		const spans = [];
		const tracer = createTracer({ write: (span) => spans.push(span), now: () => 1765800000123, newId: hex });
		tracer.sessionStart({ sessionId: "s", name: "w" });
		tracer.agentStart();
		tracer.turnStart({ turnIndex: 0 });
		tracer.turnEnd();
		tracer.agentEnd();
		tracer.shutdown();
		assert.equal(spans.length, 3);

		const req = JSON.parse(JSON.stringify(exportRequest(spans, { "service.name": "pi-meter" })));
		const sent = req.resourceSpans[0].scopeSpans[0].spans;
		const ids = new Set(sent.map((s) => s.spanId));
		for (const s of sent) {
			assert.match(s.traceId, /^[0-9a-f]{32}$/);
			assert.match(s.spanId, /^[0-9a-f]{16}$/);
			assert.equal(typeof s.startTimeUnixNano, "string");
			assert.equal(s.endTimeUnixNano, "1765800000123000000");
			if (s.parentSpanId !== undefined) assert.ok(ids.has(s.parentSpanId), "parent is in the same request");
		}
		assert.equal(sent.filter((s) => s.parentSpanId === undefined).length, 1, "only the session span is a root");
	});
});

describe("compaction", () => {
	const usage = { input: 40, output: 8, cacheRead: 2, cacheWrite: 0, cost: { total: 0.5 } };
	const summary = { provider: "p1", model: "m1", usage };

	test("a compaction with usage is a model call of its own, from its provider request on", () => {
		const r = rig();
		r.tracer.sessionStart({ sessionId: "s" });
		r.at(1100);
		r.tracer.providerRequest();
		r.at(1900);
		r.tracer.compaction(summary);
		const span = byName(r.spans(), "chat m1");
		assert.equal(span.kind, CLIENT);
		assert.deepEqual(ms(span), [1100, 1900]);
		assert.equal(attrs(span)["pi_meter.step"], "llm");
		assert.equal(attrs(span)["pi_meter.compaction"], true);
		assert.equal(attrs(span)["pi_meter.cost_usd"], 0.5);
		assert.equal(attrs(span)["gen_ai.usage.input_tokens"], 42);
		assert.equal(attrs(span)["gen_ai.usage.output_tokens"], 8);
	});

	test("one without usage made no call of its own and gets no span", () => {
		const r = rig();
		r.tracer.sessionStart({ sessionId: "s" });
		r.tracer.compaction({ provider: "p1", model: "m1" });
		assert.deepEqual(r.spans(), []);
	});

	for (const [name, end] of [
		["a compaction", (t) => t.compaction(summary)],
		["a compaction without usage", (t) => t.compaction({})],
		["a failed compaction", (t) => t.compactionFailed()],
	]) {
		test(`the model call after ${name} starts at its own provider request`, () => {
			const r = rig();
			r.tracer.sessionStart({ sessionId: "s" });
			r.at(1100);
			r.tracer.providerRequest();
			r.at(1500);
			end(r.tracer);
			r.at(1700);
			r.tracer.providerRequest();
			r.at(2000);
			r.tracer.assistantEnd({ model: "next", usage: {} });
			assert.deepEqual(ms(byName(r.spans(), "chat next")), [1700, 2000]);
		});
	}
});
