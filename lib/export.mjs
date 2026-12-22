// Where finished spans go: a file, and from there an OTLP/HTTP endpoint when there is one.
//
// Every span is appended to the file the moment it finishes, as its own ExportTraceServiceRequest
// line, so a killed session loses only the steps still open. The file is the send queue (see
// flush.mjs): with an endpoint, flush() sends all of it, and `maxBatch` new lines send the oldest
// `maxBatch` without waiting. A failed send keeps the lines for the next one. A span that could
// not be written is never sent. Never throws or rejects.

import { appendFileSync, existsSync } from "node:fs";

import { MAX_BATCH, sendBatch } from "./flush.mjs";
import { exportRequest } from "./otlp.mjs";

export function createSink({
	file,
	url,
	headers = {},
	resource,
	fetch,
	timeoutMs = 2000,
	maxBatch = MAX_BATCH,
	onError,
}) {
	let waiting = 0; // lines added since a full batch last set off a send
	let queue = Promise.resolve(); // sends run one after another

	const report = (message) => {
		try {
			onError?.(message);
		} catch {}
	};
	/** Send the oldest batch; false when there is nothing more to do. */
	const sendOldest = async () => {
		if (!existsSync(file)) return false;
		const { failure } = await sendBatch(file, { url, headers, fetch, timeoutMs }, maxBatch);
		if (failure) report(failure);
		return !failure;
	};
	const enqueue = (job) => {
		queue = queue.then(job).catch((error) => report(String(error?.message ?? error)));
		return queue;
	};

	return {
		add(span) {
			try {
				// No totals here: a saved line is sent later, when they have changed.
				appendFileSync(file, `${JSON.stringify(exportRequest([span], resource))}\n`);
			} catch (error) {
				return report(`could not write the span file: ${error?.message ?? error}`);
			}
			if (url && ++waiting >= maxBatch) {
				waiting = 0;
				enqueue(sendOldest);
			}
		},
		async flush() {
			if (!url) return;
			await enqueue(async () => {
				while (await sendOldest());
			});
		},
	};
}
