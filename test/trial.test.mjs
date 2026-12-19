// Tests for the trial helpers (lib/trial.mjs). Each case works in its own temp directory.

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { createComplete, openTrial, TRIAL_CONTEXT } from "../lib/trial.mjs";

const made = [];
const temp = () => {
	const dir = mkdtempSync(join(tmpdir(), "meter-trial-test-"));
	made.push(dir);
	return dir;
};
after(() => {
	for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const TP = `00-${"a".repeat(32)}-${"b".repeat(16)}-01`;

describe("createComplete", () => {
	test("creates the file with the text and leaves no temporary file", () => {
		const dir = temp();
		createComplete(join(dir, "f"), "hello\n");
		assert.equal(readFileSync(join(dir, "f"), "utf8"), "hello\n");
		assert.deepEqual(readdirSync(dir), ["f"]);
	});

	test("throws EEXIST and keeps the old text when the file exists", () => {
		const dir = temp();
		writeFileSync(join(dir, "f"), "old");
		assert.throws(() => createComplete(join(dir, "f"), "new"), { code: "EEXIST" });
		assert.equal(readFileSync(join(dir, "f"), "utf8"), "old");
		assert.deepEqual(readdirSync(dir), ["f"]);
	});
});

describe("openTrial", () => {
	test("writes the traceparent to trace-context, creating the folder", () => {
		const dir = join(temp(), "trial-1");
		assert.equal(openTrial(dir, TP), true);
		assert.equal(readFileSync(join(dir, TRIAL_CONTEXT), "utf8"), `${TP}\n`);
	});

	test("returns false and changes nothing when the folder already holds a trial", () => {
		const dir = temp();
		writeFileSync(join(dir, TRIAL_CONTEXT), "taken\n");
		assert.equal(openTrial(dir, TP), false);
		assert.equal(readFileSync(join(dir, TRIAL_CONTEXT), "utf8"), "taken\n");
	});

	test("rejects a value that is not a W3C traceparent", () => {
		const dir = temp();
		assert.throws(() => openTrial(dir, "nope"), /traceparent/);
		assert.deepEqual(readdirSync(dir), []);
	});
});
