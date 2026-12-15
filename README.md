# pi-meter

A [pi](https://pi.dev) extension that records what every session costs: calls, tokens,
dollars, context size and models. The model never sees it (no tool, no message, no prompt
change), and it only records: it limits nothing.

## Install

```bash
pi install git:github.com/dimbrici/pi-meter
```

To try it for one session without installing:

```bash
pi -e git:github.com/dimbrici/pi-meter
```

## Where the records go

Each time the agent settles, one JSON line with the session's running totals is appended
to `<name>.jsonl`. `<name>` is the [herdr](https://herdr.dev) agent's name, or
`session-<id>` without herdr. The folder is the first that applies:

1. `$PI_METER_DIR`, when set;
2. `<project>/.planning/meter/`, when the project has a `.planning/` folder;
3. `~/.pi/agent/meter/`.

A line looks like this (shown wrapped):

```text
{"at":"2026-12-03T11:00:00.000Z","agent":"worker-1","session":"…","cwd":"/work",
 "calls":1,"input":10,"output":2,"cacheRead":0,"cacheWrite":0,"totalTokens":12,
 "cost":0.5,"context":10,"models":["provider/model"],
 "firstAt":"2026-12-03T10:00:01.000Z","lastAt":"2026-12-03T10:00:01.000Z"}
```

The totals are cumulative, so the last line of each session is its cost. With
[jq](https://jqlang.org), dollars per session:

```bash
cat ~/.pi/agent/meter/*.jsonl | jq -s 'group_by(.session) | map(last | {agent, session, cost})'
```

`cost` is the sum of what pi reports for each call, including model work done inside
tools and compaction.

## Step spans (opt-in)

The records above say what a session cost, not where its time went. To see that, turn on
step spans. They are off by default: nothing extra is registered and no extra file is
written, and the records above do not change.

Turn them on with either of:

1. `PI_METER_SPANS_DIR=<folder>`, which only reaches processes that inherit it;
2. a `meter-spans/` folder in pi's agent dir (`$PI_CODING_AGENT_DIR`, else `~/.pi/agent`),
   which every session using that config picks up, including ones started in other
   terminal panes. Use an isolated eval config for this, not your everyday one.

Each session then appends one JSON line per finished step to
`<folder>/<pid>-<session id>.spans.jsonl`, written when the step ends, so a crash loses only
what was still open. When a session shuts down, steps still open are written and marked
`closed_at_shutdown`. The extension sets `PI_METER_SPANS_DIR` for its own process, so helpers
and subprocesses write into the same folder. One folder is one trial: move it away between
trials, or they merge.

```text
{"trace": "<32 hex>", "span": "<16 hex>", "parent": "<16 hex> or null",
 "name": "...", "kind": "session|agent|turn|llm|tool|check",
 "start": 1765800000000, "end": 1765800001234, "attrs": {}}
```

`start` and `end` are epoch milliseconds. `attrs` holds flat string, number or boolean values:

| kind    | attrs                                                                                                                               |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| session | `agent` (the name the record uses), `session_id`, `cwd`                                                                             |
| turn    | `turn_index`                                                                                                                        |
| llm     | `model`, `provider`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `cost_usd`, `stop_reason`, `error` |
| tool    | `tool`, `tool_call_id`, `parent_tool_call_id`, `is_error`                                                                           |
| check   | `command`, `exit_code`, `phase`, `package`, `helper`: not written by pi-meter; other scripts may append them (`parent: null`)       |

Spans only observe. They add no tool, no message and no prompt change, they limit nothing,
and a failure writing them turns spans off for that session and never reaches it. The cost is
one synchronous file append per finished step.

[anyeval](https://github.com/dimbrici/anyeval) loads these files into MLflow and prints time and cost per agent.

## Develop

No runtime dependencies and no build step. With Node 22.19 or newer:

```bash
npm install   # dev tools and git hooks
npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for hooks, commit rules and releases.

## License

[MIT](LICENSE)
