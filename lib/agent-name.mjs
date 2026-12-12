// The name herdr gave the agent in this pane, so that its record file is easy to find.
//
// Node built-ins only. herdr is optional: every failure means "no name".

import { spawnSync } from "node:child_process";

/**
 * The name `herdr agent list` shows for the pane in `HERDR_PANE_ID`, or null outside
 * herdr or when it cannot be read. The binary is `HERDR_BIN_PATH`, else `herdr`.
 */
export function agentName(env = process.env) {
  const pane = env.HERDR_PANE_ID;
  if (!pane) return null;
  try {
    const { status, stdout } = spawnSync(env.HERDR_BIN_PATH || "herdr", ["agent", "list"], {
      encoding: "utf8",
      timeout: 15_000,
      env,
    });
    if (status !== 0) return null;
    return JSON.parse(stdout).result.agents.find((agent) => agent?.pane_id === pane)?.name || null;
  } catch {
    return null;
  }
}
