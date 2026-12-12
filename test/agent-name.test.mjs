// Tests for lib/agent-name.mjs, against a fake herdr binary.

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { agentName } from "../lib/agent-name.mjs";

const root = mkdtempSync(join(tmpdir(), "agent-name-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
/** A herdr that prints `output` and exits with `status`. */
function herdr(output, status = 0) {
  const bin = join(root, `herdr-${(made += 1)}`);
  writeFileSync(bin, `#!/bin/sh\ncat <<'END'\n${output}\nEND\nexit ${status}\n`);
  chmodSync(bin, 0o755);
  return { HERDR_PANE_ID: "p1", HERDR_BIN_PATH: bin };
}
const registry = (...agents) => JSON.stringify({ result: { agents } });

describe("agentName", () => {
  test("is the name of the herdr agent in this pane", () => {
    const env = herdr(registry({ pane_id: "p0", name: "other" }, { pane_id: "p1", name: "worker-1" }));
    assert.equal(agentName(env), "worker-1");
  });

  test("is null outside a herdr pane", () => {
    assert.equal(agentName({}), null);
  });

  test("is null when herdr is missing, fails or answers nonsense", () => {
    assert.equal(agentName({ HERDR_PANE_ID: "p1", HERDR_BIN_PATH: join(root, "nope") }), null);
    assert.equal(agentName(herdr(registry({ pane_id: "p1", name: "w" }), 1)), null);
    assert.equal(agentName(herdr("not json")), null);
    assert.equal(agentName(herdr("{}")), null);
  });

  test("is null when the pane has no named agent", () => {
    assert.equal(agentName(herdr(registry({ pane_id: "p9", name: "w" }))), null);
    assert.equal(agentName(herdr(registry({ pane_id: "p1" }))), null);
  });
});
