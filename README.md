# pi-meter

A [pi](https://pi.dev) extension that records what every session costs: calls, tokens,
dollars, context size and models. The model never sees it (no tool, no message, no prompt
change), and it only records: it limits nothing.

pi already saves the usage and cost of each call in its session file, and pi-meter measures
nothing new. It adds them up and writes the totals to a small file per name, so you can
compare sessions without reading session files. It also records sessions started with
`--no-session`.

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
to `<name>.jsonl`. `<name>` is the session's name in pi (set it with `pi --name` or
`/name`), or `session-<id>` for a session without one. It needs nothing but pi. The folder
is the first that applies:

1. `$PI_METER_DIR`, when set;
2. `<project>/.planning/meter/`, when the project has a `.planning/` folder;
3. `~/.pi/agent/meter/`.

### Naming records from tmux or herdr

pi-meter knows nothing about terminals or agent managers. Whatever starts pi passes the name.

In tmux, to use the window's name:

```bash
pi --name "$(tmux display-message -p '#W')"
```

To do that every time, add a function to your shell profile:

```bash
pit() { pi --name "$(tmux display-message -p '#W')" "$@"; }
```

With herdr, pass the agent's name again after `--`, where it goes to pi:

```bash
herdr agent start worker-1 --kind pi --pane <pane-id> -- --name worker-1
```

`--name` also sets the name shown in pi's session list. Sessions with the same name share
one file, and each line still carries its own session id.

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
| session | `agent` (the session name when the span file starts, else `session-<id>`), `session_id`, `cwd`                                      |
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
