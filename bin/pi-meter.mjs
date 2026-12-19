#!/usr/bin/env node
// pi-meter trial open DIR TRACEPARENT
//     Opens a trial for a runner in any language: writes DIR/trace-context (see openTrial in
//     ../lib/trial.mjs), creating DIR. Exit 1 when DIR already holds a trial.
// pi-meter flush [DIR]
//     Sends the span files that pi-meter sessions saved in DIR (default: the spans folder a
//     session would use, PI_METER_SPANS_DIR or <agent dir>/meter-spans) to the endpoint in the
//     standard OTEL_EXPORTER_OTLP_(TRACES_)ENDPOINT and _HEADERS variables. Values in a
//     pi-meter.json settings file (../lib/config.mjs) win, as they do for sessions. Run it after
//     the sessions have ended. Exit 1 when something is kept for a later run.
// Exit 2 on misuse.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";

import { configPaths, readConfig } from "../lib/config.mjs";

import { flushDir } from "../lib/flush.mjs";
import { headersFrom, parseTraceparent, tracesUrl } from "../lib/otlp.mjs";
import { agentDir, spansDir } from "../lib/spans.mjs";
import { openTrial } from "../lib/trial.mjs";

const USAGE = "usage: pi-meter trial open DIR TRACEPARENT\n       pi-meter flush [DIR]";

function trialOpen([dir, traceparent, ...extra]) {
	if (!dir || !traceparent || extra.length) {
		console.error(USAGE);
		return 2;
	}
	if (!parseTraceparent(traceparent)) {
		console.error(`${USAGE}\npi-meter: not a W3C traceparent: ${traceparent}`);
		return 2;
	}
	if (openTrial(dir, traceparent)) return 0;
	console.error(`pi-meter: ${dir} already holds a trial (trace-context): give each trial its own folder`);
	return 1;
}

async function flush([dirArg, ...extra], env) {
	if (extra.length) {
		console.error(USAGE);
		return 2;
	}
	const url = tracesUrl(env);
	if (!url) {
		console.error(`${USAGE}\npi-meter: set OTEL_EXPORTER_OTLP_ENDPOINT (or OTEL_EXPORTER_OTLP_TRACES_ENDPOINT)`);
		return 2;
	}
	const dir = dirArg ?? spansDir(env, agentDir(env), existsSync);
	if (!dir) {
		console.error(`${USAGE}\npi-meter: no spans folder: pass DIR or set PI_METER_SPANS_DIR`);
		return 2;
	}
	const result = await flushDir({ dir, url, headers: headersFrom(env) });
	const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
	console.log(
		`${dir}: ${plural(result.files, "file")}, ${plural(result.sent, "request")} sent, ${result.kept} kept, ${result.skipped} skipped`,
	);
	for (const error of result.errors) console.error(`pi-meter: kept for later: ${error}`);
	return result.kept ? 1 : 0;
}

async function main(argv, env) {
	const [command, ...rest] = argv;
	if (command === "flush") {
		const config = readConfig(configPaths(env, agentDir(env), homedir()), (path) => readFileSync(path, "utf8"));
		return flush(rest, { ...env, ...config });
	}
	if (command === "trial" && rest[0] === "open") return trialOpen(rest.slice(1));
	console.error(USAGE);
	return 2;
}

process.exitCode = await main(process.argv.slice(2), process.env);
