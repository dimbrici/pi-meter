// Where finished spans go: a file, or an OTLP/HTTP endpoint with the file as the fallback.
//
// File mode writes each span at once as its own ExportTraceServiceRequest line, so a crash
// loses only the steps still open. Endpoint mode buffers spans and sends them on flush(),
// or as soon as `maxBatch` are waiting, so one request stays far below a backend's limit;
// a batch that cannot be delivered is written to the file instead, so nothing is lost.
// `totals()` gives what the run used so far; it is read for every request sent.
// No file work, network or clock of its own: the caller passes in `appendLine` and `fetch`.
// Never throws or rejects.

import { exportRequest } from "./otlp.mjs";

export function createSink({
	url,
	headers = {},
	resource,
	totals = () => ({}),
	appendLine,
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
	const toFile = (spans) => {
		try {
			// No totals here: a saved line is sent later, when they have changed (see flush.mjs).
			appendLine(JSON.stringify(exportRequest(spans, resource)));
		} catch (error) {
			report(`could not write the span file: ${error?.message ?? error}`);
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
		} catch (error) {
			report(String(error?.message ?? error));
			toFile(spans);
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
			if (!url) return appendLine(JSON.stringify(exportRequest([span], resource)));
			buffer.push(span);
			if (buffer.length >= maxBatch) start();
		},
		async flush() {
			start();
			await Promise.all(inflight);
		},
	};
}
