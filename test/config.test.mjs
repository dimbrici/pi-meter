// Tests for the settings file (lib/config.mjs). Pure functions: paths in, text in, values out.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { CONFIG_FILE, configPaths, readConfig } from "../lib/config.mjs";

describe("configPaths", () => {
	test("looks in pi's agent dir, then in the default agent dir under home", () => {
		assert.deepEqual(configPaths({}, "/tmp/harbor-pi-agent", "/root"), [
			`/tmp/harbor-pi-agent/${CONFIG_FILE}`,
			`/root/.pi/agent/${CONFIG_FILE}`,
		]);
	});
	test("names each place once when the agent dir is the default one", () => {
		assert.deepEqual(configPaths({}, "/root/.pi/agent", "/root"), [`/root/.pi/agent/${CONFIG_FILE}`]);
	});
	test("PI_METER_CONFIG names the only file to read", () => {
		assert.deepEqual(configPaths({ PI_METER_CONFIG: "/etc/m.json" }, "/a", "/root"), ["/etc/m.json"]);
	});
});

describe("readConfig", () => {
	const files = (map) => (path) => {
		if (!(path in map)) throw new Error("ENOENT");
		return map[path];
	};

	test("returns the settings pi-meter knows from the first file found", () => {
		const read = files({
			"/b": JSON.stringify({
				TRACEPARENT: "00-aa-bb-01",
				OTEL_EXPORTER_OTLP_ENDPOINT: "http://host.docker.internal:5000",
				OTEL_EXPORTER_OTLP_HEADERS: "x-mlflow-experiment-id=1",
				PI_METER_SPANS_DIR: "/logs/agent/spans",
				OTEL_SERVICE_NAME: "bm",
			}),
		});
		assert.deepEqual(readConfig(["/a", "/b"], read), {
			TRACEPARENT: "00-aa-bb-01",
			OTEL_EXPORTER_OTLP_ENDPOINT: "http://host.docker.internal:5000",
			OTEL_EXPORTER_OTLP_HEADERS: "x-mlflow-experiment-id=1",
			PI_METER_SPANS_DIR: "/logs/agent/spans",
			OTEL_SERVICE_NAME: "bm",
		});
	});
	test("drops keys it does not know and values that are not text", () => {
		const read = files({ "/a": JSON.stringify({ PATH: "/evil", TRACEPARENT: 7, OTEL_SERVICE_NAME: "" }) });
		assert.deepEqual(readConfig(["/a"], read), {});
	});
	test("skips a file that is not a JSON object and reads the next", () => {
		const read = files({ "/a": "not json", "/b": "[1]", "/c": '{"OTEL_SERVICE_NAME":"x"}' });
		assert.deepEqual(readConfig(["/a", "/b", "/c"], read), { OTEL_SERVICE_NAME: "x" });
	});
	test("is empty when no file exists", () => {
		assert.deepEqual(readConfig(["/a"], files({})), {});
	});
});
