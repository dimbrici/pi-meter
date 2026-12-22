// Settings for sessions that do not inherit the environment of whoever starts the run.
//
// pi sessions in terminal panes or started by other tools do not see the variables of the
// process that set up the run, so a runner cannot reach them through the environment. It can
// write one JSON file instead, `pi-meter.json`, which every session reads at start. The file
// holds the same settings as the environment variables, under the same names, and wins over
// them. Node built-ins only; no file work of its own: the caller passes `readFile`.

import { join } from "node:path";

export const CONFIG_FILE = "pi-meter.json";

/** The settings the file may hold, named as their environment variables. */
export const CONFIG_KEYS = Object.freeze([
	"PI_METER_SPANS_DIR",
	"TRACEPARENT",
	"OTEL_EXPORTER_OTLP_ENDPOINT",
	"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
	"OTEL_EXPORTER_OTLP_HEADERS",
	"OTEL_EXPORTER_OTLP_TRACES_HEADERS",
	"OTEL_SERVICE_NAME",
	"OTEL_RESOURCE_ATTRIBUTES",
]);

/**
 * Where to look, in order: `PI_METER_CONFIG` alone when set; otherwise pi's agent dir, then
 * the default agent dir under `home`, which a session started without `PI_CODING_AGENT_DIR`
 * uses.
 */
export function configPaths(env, agentDir, home) {
	if (env.PI_METER_CONFIG) return [env.PI_METER_CONFIG];
	return [...new Set([join(agentDir, CONFIG_FILE), join(home, ".pi", "agent", CONFIG_FILE)])];
}

/**
 * The known, non-empty text settings in the first file that holds a JSON object, or {} when
 * none does. `readFile(path)` returns the text. Never throws.
 */
export function readConfig(paths, readFile) {
	for (const path of paths) {
		let parsed;
		try {
			parsed = JSON.parse(String(readFile(path)));
		} catch {
			continue;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
		return Object.fromEntries(
			CONFIG_KEYS.filter((key) => typeof parsed[key] === "string" && parsed[key]).map((key) => [key, parsed[key]]),
		);
	}
	return {};
}
