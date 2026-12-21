// Resend the span files pi-meter saved, once an endpoint is up.
//
// A session writes <dir>/<pid>-<session>.otlp.jsonl when it has no endpoint or a send fails:
// one OTLP/HTTP JSON ExportTraceServiceRequest per line. flushDir POSTs those lines in order.
// A file whose lines were all accepted is renamed to *.otlp.jsonl.sent. When a send fails, the
// file is rewritten to hold only the lines not yet accepted, so running it again never sends a
// span twice. Each line is sent with its run's totals (see totals.mjs). Run it after the trial's sessions have ended: a live session may still append.

import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { attributes } from "./otlp.mjs";
import { runTotals } from "./totals.mjs";

/** The suffix of the files a session writes spans to. */
export const SPAN_FILE_SUFFIX = ".otlp.jsonl";

const parse = (text) => {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
};

/** A saved request with the totals of its run as they are now; unchanged when there are none. */
function withTotals(request, dir) {
	const group = request?.resourceSpans?.[0];
	const traceId = group?.scopeSpans?.[0]?.spans?.[0]?.traceId;
	if (traceId) group.resource?.attributes?.push(...attributes(runTotals(dir, traceId)));
	return JSON.stringify(request);
}

/** POST one line; resolves to null when accepted, else the reason. Never rejects. */
async function post({ url, headers, fetch, timeoutMs }, body) {
	try {
		const response = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body,
			signal: AbortSignal.timeout(timeoutMs),
		});
		return response.ok ? null : `HTTP ${response.status}`;
	} catch (error) {
		return String(error?.message ?? error);
	}
}

/**
 * Send every span file in `dir` to the OTLP/HTTP traces `url`. Returns counts of files
 * seen, lines sent, lines kept for later and non-JSON lines skipped, plus one error message
 * per file that stopped early.
 */
export async function flushDir({ dir, url, headers = {}, fetch = globalThis.fetch, timeoutMs = 30_000 }) {
	const result = { files: 0, sent: 0, kept: 0, skipped: 0, errors: [] };
	let names;
	try {
		names = readdirSync(dir)
			.filter((name) => name.endsWith(SPAN_FILE_SUFFIX))
			.sort();
	} catch {
		return result;
	}
	for (const name of names) {
		result.files++;
		const path = join(dir, name);
		const lines = readFileSync(path, "utf8")
			.split("\n")
			.filter((text) => text.trim());
		let done = 0;
		let failure = null;
		for (const text of lines) {
			const request = parse(text);
			if (request === undefined) {
				result.skipped++;
				done++;
				continue;
			}
			failure = await post({ url, headers, fetch, timeoutMs }, withTotals(request, dir));
			if (failure) break;
			result.sent++;
			done++;
		}
		if (!failure) {
			renameSync(path, `${path}.sent`);
			continue;
		}
		const rest = lines.slice(done);
		result.kept += rest.length;
		result.errors.push(`${name}: ${failure}`);
		const temp = `${path}.${process.pid}.tmp`;
		writeFileSync(temp, rest.map((text) => `${text}\n`).join(""));
		renameSync(temp, path);
	}
	return result;
}
