// Where finished spans go: a file, and from there an OTLP/HTTP endpoint when there is one.
//
// Every span is written to the file the moment it finishes, as its own ExportTraceServiceRequest
// line, so a killed session loses only the steps still open. With an endpoint, spans are also
// buffered and sent on flush(), or as soon as `maxBatch` are waiting, so one request stays far
// below a backend's limit; an accepted batch then leaves the file. So the file always holds what
// was not delivered. `totals()` gives what the run used so far; it is read for every request sent.
// No file work, network or clock of its own: the caller passes in `appendLine`, `dropLines` and
// `fetch`. Never rejects.

import { exportRequest } from "./otlp.mjs";

export function createSink({
	url,
	headers = {},
	resource,
	totals = () => ({}),
	appendLine,
	dropLines,
	fetch,
	timeoutMs = 2000,
	maxBatch = 500,
	onError,
}) {
	let buffer = [];
	const inflight = new Set();

	const report = (message) => {
		try {
			onError?.(message);
		} catch {}
	};
	const currentTotals = () => {
		try {
			return totals();
		} catch {
			return {};
		}
	};
	// No totals here: a saved line is sent later, when they have changed (see flush.mjs).
	const lineOf = (span) => JSON.stringify(exportRequest([span], resource));
	const onDisk = (what, work) => {
		try {
			work();
		} catch (error) {
			report(`could not ${what} the span file: ${error?.message ?? error}`);
		}
	};

	const send = async (spans) => {
		const controller = new AbortController();
		let timer;
		try {
			const timeout = new Promise((_, reject) => {
				timer = setTimeout(() => {
					controller.abort();
					reject(new Error(`timed out after ${timeoutMs} ms`));
				}, timeoutMs);
			});
			const response = await Promise.race([
				fetch(url, {
					method: "POST",
					headers: { "content-type": "application/json", ...headers },
					body: JSON.stringify(exportRequest(spans, { ...resource, ...currentTotals() })),
					signal: controller.signal,
				}),
				timeout,
			]);
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			onDisk("clean up", () => dropLines(spans.map(lineOf)));
		} catch (error) {
			report(String(error?.message ?? error));
		} finally {
			clearTimeout(timer);
		}
	};

	const start = () => {
		if (buffer.length === 0) return;
		const batch = buffer;
		buffer = [];
		const job = send(batch).finally(() => inflight.delete(job));
		inflight.add(job);
	};

	return {
		add(span) {
			if (!url) return appendLine(lineOf(span));
			onDisk("write", () => appendLine(lineOf(span)));
			buffer.push(span);
			if (buffer.length >= maxBatch) start();
		},
		async flush() {
			start();
			await Promise.all(inflight);
		},
	};
}
