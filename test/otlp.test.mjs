// Tests for the OTLP helpers (lib/otlp.mjs): pure functions, no I/O.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
	attributes,
	exportRequest,
	formatTraceparent,
	headersFrom,
	nanos,
	parseTraceparent,
	resourceFrom,
	SCHEMA_URL,
	tracesUrl,
} from "../lib/otlp.mjs";

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const SPAN = "b7ad6b7169203331";

describe("parseTraceparent", () => {
	test("accepts a valid W3C value", () => {
		assert.deepEqual(parseTraceparent(`00-${TRACE}-${SPAN}-01`), { traceId: TRACE, spanId: SPAN });
		assert.deepEqual(parseTraceparent(`00-${TRACE}-${SPAN}-00`), { traceId: TRACE, spanId: SPAN });
	});
	test("rejects junk, wrong lengths, uppercase, zero ids and version ff, and never throws", () => {
		const bad = [
			undefined,
			null,
			42,
			{},
			"",
			"junk",
			`00-${TRACE}-${SPAN}`,
			`00-${TRACE}-${SPAN}-1`,
			`00-${TRACE.slice(1)}-${SPAN}-01`,
			`00-${TRACE}-${SPAN}0-01`,
			`00-${TRACE.toUpperCase()}-${SPAN}-01`,
			`00-${"0".repeat(32)}-${SPAN}-01`,
			`00-${TRACE}-${"0".repeat(16)}-01`,
			`ff-${TRACE}-${SPAN}-01`,
			`00-${TRACE}-${SPAN}-01-extra`,
			`00-${"g".repeat(32)}-${SPAN}-01`,
		];
		for (const value of bad) assert.equal(parseTraceparent(value), null, String(value));
	});
});

describe("formatTraceparent", () => {
	test("builds a sampled version 00 value that parses back", () => {
		const value = formatTraceparent(TRACE, SPAN);
		assert.equal(value, `00-${TRACE}-${SPAN}-01`);
		assert.deepEqual(parseTraceparent(value), { traceId: TRACE, spanId: SPAN });
	});
});

describe("attributes", () => {
	test("maps each value type to its OTLP JSON form", () => {
		assert.deepEqual(attributes({ s: "x", b: false, i: 5, big: 2 ** 40, d: 0.25, a: ["p", "q"] }), [
			{ key: "s", value: { stringValue: "x" } },
			{ key: "b", value: { boolValue: false } },
			{ key: "i", value: { intValue: "5" } },
			{ key: "big", value: { intValue: "1099511627776" } },
			{ key: "d", value: { doubleValue: 0.25 } },
			{ key: "a", value: { arrayValue: { values: [{ stringValue: "p" }, { stringValue: "q" }] } } },
		]);
	});
	test("skips undefined and null, keeps empty strings and zero", () => {
		assert.deepEqual(attributes({ a: undefined, b: null, c: "", d: 0 }), [
			{ key: "c", value: { stringValue: "" } },
			{ key: "d", value: { intValue: "0" } },
		]);
	});
	test("a number beyond the safe integer range is a double", () => {
		assert.deepEqual(attributes({ n: 2 ** 60 }), [{ key: "n", value: { doubleValue: 2 ** 60 } }]);
	});
});

describe("nanos", () => {
	test("is epoch nanoseconds as a decimal string, exact beyond 53 bits", () => {
		assert.equal(nanos(1765800000000), "1765800000000000000");
		assert.equal(nanos(1), "1000000");
		assert.equal(nanos(1765800000000.4), "1765800000000000000");
	});
});

describe("exportRequest", () => {
	test("wraps spans in resource and scope with the schema url", () => {
		const spans = [{ spanId: SPAN }];
		assert.deepEqual(exportRequest(spans, { "service.name": "svc" }), {
			resourceSpans: [
				{
					resource: { attributes: [{ key: "service.name", value: { stringValue: "svc" } }] },
					scopeSpans: [{ scope: { name: "pi-meter" }, schemaUrl: SCHEMA_URL, spans }],
				},
			],
		});
	});
	test("the schema url pins the GenAI conventions release", () => {
		assert.equal(SCHEMA_URL, "https://opentelemetry.io/schemas/semconv-genai-dev/0.1.0-dev");
	});
});

describe("tracesUrl", () => {
	test("the traces endpoint is used as is", () => {
		assert.equal(
			tracesUrl({
				OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://h:1/custom",
				OTEL_EXPORTER_OTLP_ENDPOINT: "http://other",
			}),
			"http://h:1/custom",
		);
	});
	test("the base endpoint gets /v1/traces, trailing slash removed", () => {
		assert.equal(tracesUrl({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://h:5000" }), "http://h:5000/v1/traces");
		assert.equal(tracesUrl({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://h:5000/" }), "http://h:5000/v1/traces");
	});
	test("empty or missing is null", () => {
		assert.equal(tracesUrl({}), null);
		assert.equal(tracesUrl({ OTEL_EXPORTER_OTLP_ENDPOINT: "", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "" }), null);
		assert.equal(
			tracesUrl({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "", OTEL_EXPORTER_OTLP_ENDPOINT: "http://h" }),
			"http://h/v1/traces",
		);
	});
});

describe("headersFrom", () => {
	test("parses key=value pairs, trims and percent-decodes values", () => {
		assert.deepEqual(headersFrom({ OTEL_EXPORTER_OTLP_HEADERS: " a=1 , b = x%20y,c=%zz" }), {
			a: "1",
			b: "x y",
			c: "%zz",
		});
	});
	test("skips entries without =, keeps = inside values", () => {
		assert.deepEqual(headersFrom({ OTEL_EXPORTER_OTLP_HEADERS: "novalue,k=a=b" }), { k: "a=b" });
	});
	test("the traces headers win when non-empty", () => {
		assert.deepEqual(headersFrom({ OTEL_EXPORTER_OTLP_TRACES_HEADERS: "t=1", OTEL_EXPORTER_OTLP_HEADERS: "g=2" }), {
			t: "1",
		});
		assert.deepEqual(headersFrom({ OTEL_EXPORTER_OTLP_TRACES_HEADERS: "", OTEL_EXPORTER_OTLP_HEADERS: "g=2" }), {
			g: "2",
		});
		assert.deepEqual(headersFrom({}), {});
	});
});

describe("resourceFrom", () => {
	test("the service name comes from OTEL_SERVICE_NAME, else pi-meter", () => {
		assert.deepEqual(resourceFrom({ OTEL_SERVICE_NAME: "mine" }), { "service.name": "mine" });
		assert.deepEqual(resourceFrom({ OTEL_SERVICE_NAME: "" }), { "service.name": "pi-meter" });
		assert.deepEqual(resourceFrom({}), { "service.name": "pi-meter" });
	});

	test("OTEL_RESOURCE_ATTRIBUTES adds labels, percent-decoded, and skips what is not key=value", () => {
		assert.deepEqual(resourceFrom({ OTEL_RESOURCE_ATTRIBUTES: "arm=harness, task=add%2Cflag,broken,=x,url=a=b" }), {
			"service.name": "pi-meter",
			arm: "harness",
			task: "add,flag",
			url: "a=b",
		});
	});

	test("a service.name among the labels counts, but OTEL_SERVICE_NAME wins over it", () => {
		const OTEL_RESOURCE_ATTRIBUTES = "service.name=label";
		assert.equal(resourceFrom({ OTEL_RESOURCE_ATTRIBUTES })["service.name"], "label");
		assert.equal(resourceFrom({ OTEL_RESOURCE_ATTRIBUTES, OTEL_SERVICE_NAME: "mine" })["service.name"], "mine");
	});
});
