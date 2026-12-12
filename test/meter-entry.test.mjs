// Tests for the extension entry. Node strips its types itself, and its only import
// from pi is type-only, so no pi install is needed. Each case works in its own temp
// directory, removed afterwards.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import factory from "../extensions/meter.ts";

const made = [];
let root;
let savedPane;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "meter-entry-test-"));
  // A harness project: records go to its .planning/meter/.
  mkdirSync(join(root, ".planning"));
  made.push(root);
  // No herdr pane: the name must fall back to session-<id>.
  savedPane = process.env.HERDR_PANE_ID;
  delete process.env.HERDR_PANE_ID;
});
after(() => {
  if (savedPane !== undefined) process.env.HERDR_PANE_ID = savedPane;
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** The factory run against a fake pi that records handlers and fails on registerTool. */
function load() {
  const handlers = {};
  const pi = {
    on: (event, handler) => {
      handlers[event] = handler;
    },
    registerTool: () => assert.fail("the meter must not register a tool"),
  };
  factory(pi);
  return handlers;
}

const call = (at) => ({
  type: "message",
  id: `m${at}`,
  timestamp: new Date(at).toISOString(),
  message: {
    role: "assistant",
    timestamp: at,
    usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { total: 0.1 } },
  },
});

const ctxOf = (entries) => ({ cwd: root, sessionManager: { getEntries: () => entries, getSessionId: () => "abc" } });
const recordsOf = () =>
  readFileSync(join(root, ".planning", "meter", "session-abc.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));

describe("meter entry", () => {
  test("records the session on agent_settled, once per change, and registers no tool", async () => {
    const handlers = load();
    const entries = [call(1_000)];
    const ctx = ctxOf(entries);
    await handlers.session_start({}, ctx);
    await handlers.agent_settled({}, ctx);
    const [record] = recordsOf();
    assert.equal(record.session, "abc");
    assert.equal(record.agent, "session-abc");
    assert.equal(record.calls, 1);

    await handlers.agent_settled({}, ctx);
    assert.equal(recordsOf().length, 1, "nothing new, nothing recorded");

    entries.push(call(2_000));
    await handlers.agent_settled({}, ctx);
    assert.equal(recordsOf().length, 2);
  });

  test("a failing session manager never throws out of the handler", async () => {
    const handlers = load();
    const ctx = { cwd: root, sessionManager: { getEntries: () => { throw new Error("boom"); }, getSessionId: () => "abc" } };
    await handlers.session_start({}, ctx);
    await assert.doesNotReject(async () => handlers.agent_settled({}, ctx));
  });
});
