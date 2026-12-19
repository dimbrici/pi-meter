// Helpers for a program that opens a trial, such as an eval runner.
//
// One spans folder is one trial. Its trace-context file holds a W3C traceparent, and every
// pi-meter session writing into the folder joins that trace under the named span (see
// joinTrial in ./spans.mjs). A runner that writes the file before any session starts puts
// its own root span on top of the trial. Import these instead of copying them, so pi-meter
// and the runner always claim the folder the same way.

import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { parseTraceparent } from "./otlp.mjs";
import { TRIAL_CONTEXT } from "./spans.mjs";

export { formatTraceparent, parseTraceparent } from "./otlp.mjs";
export { TRIAL_CONTEXT } from "./spans.mjs";

/**
 * Create `path` holding `text`, or throw (code EEXIST) if it exists. The text is written to
 * a temporary file first and then hard-linked into place, which fails when the name is
 * taken, so no reader can ever see the file half written.
 */
export function createComplete(path, text) {
	const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	writeFileSync(temp, text);
	try {
		linkSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

/**
 * Open a trial in `dir`: write `traceparent` to `<dir>/trace-context` before any session
 * starts, creating the folder. True when written; false when the folder already holds a
 * trial, which is left as it was. Throws on a value that is not a traceparent, or when the
 * folder cannot be written.
 */
export function openTrial(dir, traceparent) {
	if (!parseTraceparent(traceparent)) throw new Error(`not a W3C traceparent: ${traceparent}`);
	mkdirSync(dir, { recursive: true });
	try {
		createComplete(join(dir, TRIAL_CONTEXT), `${traceparent}\n`);
		return true;
	} catch (error) {
		if (error?.code === "EEXIST") return false;
		throw error;
	}
}
