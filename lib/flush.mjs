// The span files are the send queue: how lines leave them for an OTLP/HTTP endpoint.
//
// <dir>/<pid>-<session>.otlp.jsonl holds what a session has not delivered: it has no endpoint, or
// a send has not succeeded yet. Each line is one OTLP/HTTP JSON ExportTraceServiceRequest.
// sendBatch POSTs the first lines of a file as one request, with their runs' totals as they are
// now (see totals.mjs), and on success takes those lines out; the file goes with the last one.
// The live sink (export.mjs) and flushDir both send this way. Sending a file from two processes
// at once would lose lines, so run flushDir after the trial's sessions have ended.

import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { attributes } from "./otlp.mjs";
import { runTotals } from "./totals.mjs";

/** The suffix of the files a session writes spans to. */
export const SPAN_FILE_SUFFIX = ".otlp.jsonl";

/** The most lines one request carries, so it stays far below a backend's limit. */
export const MAX_BATCH = 500;

const parse = (text) => {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
};

const linesOf = (path) => {
	try {
		return readFileSync(path, "utf8")
			.split("\n")
			.filter((text) => text.trim());
	} catch (error) {
		if (error?.code === "ENOENT") return [];
		throw error;
	}
};

/** Take the first `count` lines out of the file. Replaced as a whole, so a crash never leaves half of it. */
function removeHead(path, count) {
	const rest = linesOf(path).slice(count);
	if (rest.length === 0) return rmSync(path, { force: true });
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, rest.map((text) => `${text}\n`).join(""));
	renameSync(temp, path);
}

/** Saved requests as one: spans of the same sender and run share a group, which gets the run's totals. */
function merge(requests, dir) {
	const groups = new Map();
	for (const group of requests.flatMap((request) => request?.resourceSpans ?? [])) {
		const scope = group?.scopeSpans?.[0];
		const traceId = scope?.spans?.[0]?.traceId;
		const key = traceId ? JSON.stringify([group.resource, scope.scope, traceId]) : group;
		const same = groups.get(key);
		if (same) same.group.scopeSpans[0].spans.push(...scope.spans);
		else groups.set(key, { group, traceId });
	}
	for (const { group, traceId } of groups.values()) {
		if (traceId) group.resource?.attributes?.push(...attributes(runTotals(dir, traceId)));
	}
	return { resourceSpans: [...groups.values()].map(({ group }) => group) };
}

/** POST one request; resolves to null when accepted, else the reason. Never rejects. */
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
 * Send the first `max` lines of the span file at `path` to `to` ({ url, headers, fetch,
 * timeoutMs }). Lines that are not JSON are not sent, and leave with the others. Returns the
 * lines `sent` and `skipped`, and the `failure` that left the file as it was, or null. Lines
 * appended meanwhile stay. Throws on a file error.
 */
export async function sendBatch(path, to, max = MAX_BATCH) {
	const lines = linesOf(path).slice(0, max);
	const requests = lines.map(parse).filter((request) => request !== undefined);
	if (requests.length) {
		const failure = await post(to, JSON.stringify(merge(requests, dirname(path))));
		if (failure) return { sent: 0, skipped: 0, failure };
	}
	removeHead(path, lines.length);
	return { sent: requests.length, skipped: lines.length - requests.length, failure: null };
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
		let batch;
		do {
			batch = await sendBatch(path, { url, headers, fetch, timeoutMs });
			result.sent += batch.sent;
			result.skipped += batch.skipped;
		} while (!batch.failure && linesOf(path).length);
		if (batch.failure) {
			result.kept += linesOf(path).length;
			result.errors.push(`${name}: ${batch.failure}`);
		}
	}
	return result;
}
