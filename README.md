# pi-meter

A [pi](https://pi.dev) extension that records what every session costs: calls, tokens,
dollars, context size and models. The model never sees it (no tool, no message, no prompt
change), and it only records: it limits nothing.

pi already saves the usage and cost of each call in its session file, so by default pi-meter
measures nothing new. It adds them up and writes the totals to a small file per name, so you
can compare sessions without reading session files. It also records sessions started with
`--no-session`. An opt-in local proxy can also count background Command Code calls that pi
never stores (see [Background calls and the opt-in proxy](#background-calls-and-the-opt-in-proxy)).

## Install

```bash
pi install git:github.com/dimbrici/pi-meter
```

To try it for one session without installing:

```bash
pi -e git:github.com/dimbrici/pi-meter
```

## Where the records go

After each message, at the end of each turn, when the agent settles, after a compaction, when
the session tree changes, and when the session shuts down, one JSON line with the session's
running totals is appended to `<name>.jsonl`, but only when calls, tokens or cost changed: a
session stopped before it settles still has its latest record on disk. `<name>` is the session's
name in pi (set it with `pi --name` or `/name`), or `session-<id>` for a session without one.
It needs nothing but pi. The folder is the first that applies:

1. `$PI_METER_DIR`, when set;
2. `<project>/.planning/meter/`, when the project has a `.planning/` folder;
3. `~/.pi/agent/meter/`.

A session in a linked git worktree uses the matching folder in the main checkout as
`<project>`. If that folder has `.planning/`, the record is written there and stays when
the worktree is removed; otherwise it goes to `~/.pi/agent/meter/`.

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
tools and compaction; it leaves out model calls an extension makes without recording usage and calls for which pi stores no usage, namely a request aborted mid-answer and a compaction or branch summary that fails.

## Background calls and the opt-in proxy

pi only stores model calls it makes itself, so a call an extension makes in the background
does not appear in the session file and the totals above miss it. To see those calls, turn on
the opt-in proxy with `PI_METER_PROXY=1`. It is off by default: no server starts. With it off,
the only environment change is restoring `COMMANDCODE_API_BASE` when it equals the parent
proxy address recorded in `PI_METER_PROXY_BASE`: it is set to the real value recorded in
`PI_METER_PROXY_ORIGINAL_BASE`, or deleted when that recorded value is empty (the parent
recorded the variable was unset). An address the user set themselves is never touched, even a
loopback one.

Only the **Command Code provider** is supported in this version. With the proxy on, it sets
`COMMANDCODE_API_BASE` to the local proxy, keeps the real provider address in
`PI_METER_PROXY_UPSTREAM`, records the proxy address it set in `PI_METER_PROXY_BASE` and records
the real value (or an empty value when it was unset) in `PI_METER_PROXY_ORIGINAL_BASE` while the
server runs. Other provider base variables are left alone and their calls are not metered.

The proxy does not start when `HTTP_PROXY` or `HTTPS_PROXY` is set; pi-meter says so and calls
go straight to the provider. Costs follow pi's price table, doubled for DeepSeek V4 models in
Command Code's weekday peak hours (01:00-04:00 and 06:00-10:00 UTC), as its provider does.

**Load order matters.** `pi-meter` must be listed before `pi-commandcode-provider` when pi loads
extensions, because the Command Code provider reads `COMMANDCODE_API_BASE` when it is loaded.
If the selected model does not point at the proxy at session start, pi-meter tells you once
with that load order, and the session record claims no proxy coverage. A child pi process with
`PI_METER_PROXY=1` starts its own proxy to the address in `PI_METER_PROXY_UPSTREAM` and records
its own proxy address and real value, so it never depends on its parent's proxy. A child with
the proxy off restores the real provider address from the parent's record at load time, before
the provider loads. Loading the extension again reuses that real upstream instead of proxying
the proxy. Still uncovered: a child that does not load pi-meter, or loads it after the Command
Code provider, still sends through the parent's proxy.

The proxy passes requests and replies through unchanged and appends one compact line per model
call to `proxy.jsonl` in the meter folder (or `$PI_METER_PROXY_LOG`). Model calls are `POST`
paths ending in `/responses`, `/chat/completions` or `/messages`; quota, whoami and login
checks pass through unlogged. The log holds no API keys, headers or message text; each line
carries the session id, model, token counts, cost and whether usage was known. A reply with no
usage, or a call cut off before its reply ends, is recorded with an unknown cost (`null`),
never as zero. A session record includes only log lines with its own session id, including calls
cut off when pi closes the proxy at exit.

A session record keeps pi's own totals unchanged and adds a separate `proxy` field:
`calls`, token counts, `cost`, `unknownCost` (calls with unknown cost), and a separate
`notRecordedByPi` figure for proxy-seen calls whose four token counts match no stored usage
entry of the same provider or of an entry without a provider, matched one to one. The two
figures are never added together.

What cannot be seen: calls to providers other than Command Code, calls that do not go through
`COMMANDCODE_API_BASE` or the local proxy (for example when the extension is loaded too late),
and calls whose reply carries no usage (counted with unknown cost, not zero). The proxy observes
only Command Code HTTP traffic on this path, not what happens inside a model call.

## Step spans (opt-in)

The records above say what a session cost, not where its time went. To see that, turn on
step spans. They are off by default: no span is recorded and no span file is written, and
the records above do not change.

Turn them on with either of:

1. `PI_METER_SPANS_DIR=<folder>`, which only reaches processes that inherit it;
2. a `meter-spans/` folder in pi's agent dir (`$PI_CODING_AGENT_DIR`, else `~/.pi/agent`),
   which every session using that config picks up, including ones started in other
   terminal panes. Use an isolated eval config for this, not your everyday one.

The spans are standard OpenTelemetry (OTLP, JSON encoding), named after the
[GenAI semantic conventions](https://github.com/open-telemetry/semantic-conventions-genai)
(Development status; pinned to release v0.1.0 through the schema url). pi's own extras are
under `pi_meter.*`.

### Where they go

- With `OTEL_EXPORTER_OTLP_ENDPOINT` (sent to `<endpoint>/v1/traces`) or
  `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` (used as is), the spans are POSTed when an agent run
  ends, when 500 are waiting, and when the session shuts down. `OTEL_EXPORTER_OTLP_HEADERS` (or
  `OTEL_EXPORTER_OTLP_TRACES_HEADERS`) adds request headers, and `OTEL_SERVICE_NAME` sets
  the service name (default `pi-meter`). `OTEL_RESOURCE_ATTRIBUTES` adds labels, see
  [Labels and run totals](#labels-and-run-totals). A send waits 2 seconds at most.
- Every span is first appended to `<folder>/<pid>-<session id>.otlp.jsonl`, one JSON
  `ExportTraceServiceRequest` per line, when its step ends, so a killed session loses only what
  was still open. The file is the send queue: up to 500 lines from its head go out as one
  request, lines the endpoint accepted are taken out, and the file goes with the last one, so
  what is in it was not delivered. A failed send keeps the lines for the next one and prints one
  `meter: span export failed, kept in <file>` line on stderr. A span that cannot be written to
  the file is never sent.

For MLflow:

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:5000
export OTEL_EXPORTER_OTLP_HEADERS=x-mlflow-experiment-id=1
```

Saved files can be sent later, once the endpoint is up, with the same variables set:

```bash
npx pi-meter flush [<folder>]   # default: the spans folder a session would use
```

It sends every `*.otlp.jsonl` file in the folder the same way, in order, up to 500 lines per
request. Accepted lines are removed, and the file with the last one. When a send fails the file
keeps the lines not yet accepted and the command exits 1, so running it again does not send an
accepted span twice. Run it after the sessions have ended: two processes sending one file would
lose lines.

### What a span has

| step       | name                   | kind     | main attributes                                                                                                                                                                                                |
| ---------- | ---------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| session    | `invoke_agent <agent>` | internal | `gen_ai.operation.name`, `gen_ai.agent.name` (the session name, else `session-<id>`), `gen_ai.conversation.id`, `pi_meter.cwd`                                                                                 |
| agent run  | `agent run`            | internal | `pi_meter.step=agent`                                                                                                                                                                                          |
| turn       | `turn <n>`             | internal | `pi_meter.turn_index`                                                                                                                                                                                          |
| model call | `chat <model>`         | client   | `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.*` tokens, `gen_ai.response.finish_reasons`, `pi_meter.cost_usd`; on error `error.type=provider_error` and status ERROR |
| tool call  | `execute_tool <tool>`  | internal | `gen_ai.tool.name`, `gen_ai.tool.call.id`, `pi_meter.parent_tool_call_id`; on error `error.type=tool_error` and status ERROR                                                                                   |

When pi compacts (summarizes older context), its summary call is a model call too, marked
`pi_meter.compaction=true`, so it counts in the run totals. It carries the usage pi saved in
the session's `compaction` entry and the session's model. These have no span, and so are
not in the run totals: a compaction that failed or was aborted (pi saves no usage for it), one
an extension wrote without reporting usage, and a `compaction` entry an extension returns from
a turn hook, which pi saves without announcing a compaction. A compaction that needed two
requests is one span with their combined usage.

Every span also has `pi_meter.step` (`session`, `agent`, `turn`, `llm` or `tool`). Steps still
open when a session shuts down are written with `pi_meter.closed_at_shutdown=true`.
`gen_ai.usage.input_tokens` counts cached tokens too (pi's own `input` does not).

### Labels and run totals

Every request says who sent it, in its OpenTelemetry resource. Two things go there besides the
service name:

- **Your labels**, from the standard `OTEL_RESOURCE_ATTRIBUTES` variable: `key=value` pairs
  separated by commas, with `%2C` for a comma inside a value.
- **What the whole run used so far**, over every session in the trace:

  | attribute                        | meaning                                                             |
  | -------------------------------- | ------------------------------------------------------------------- |
  | `pi_meter.run.sessions`          | sessions in the run                                                 |
  | `pi_meter.run.cost_usd`          | dollars, all sessions                                               |
  | `pi_meter.run.input_tokens`      | prompt tokens, including cache reads and writes                     |
  | `pi_meter.run.output_tokens`     | completion tokens                                                   |
  | `pi_meter.run.cache_read_tokens` | prompt tokens read from cache                                       |
  | `pi_meter.run.model_calls`       | finished model calls                                                |
  | `pi_meter.run.tool_errors`       | tool calls that failed                                              |
  | `pi_meter.run.waiting_s`         | seconds in `bash` calls longer than 15 s: sleeps, polls, long tests |

```bash
export OTEL_RESOURCE_ATTRIBUTES="arm=harness,task=add-json-flag"
```

MLflow (3.18) shows each of these as a column in its trace list. Later requests replace earlier
values, so a running trace is up to date and the last session to close leaves the final totals.

Each session keeps its own totals in `<folder>/*.totals.json`, rewritten after every message,
turn, compaction, session-tree change, settle and shutdown, and adds up all of them when it
sends. Cost and tokens come from the session's entries, less what the session already had when
it started, so a resumed or forked session never counts old work twice; model calls, tool errors
and waiting seconds come from its finished spans. Only when every session of the trace has token
fields do the token attributes appear. A session that is killed still counts, up to its last
finished call. Span files saved without an endpoint hold the labels but not the totals:
`pi-meter flush` adds those when it sends them.

### Joining a trace

One folder is one trial, and its `trace-context` file holds the trial's trace context (a W3C
traceparent). Every pi-meter writing into the folder joins that trace, and no other program
needs to know about pi-meter. The folder's `trace-context` wins. Without one, the first session
writes one naming its own session span, so every later session in the folder joins its trace as
a child of that session.

A program that opens a trial, such as an eval runner, can write the file first with its own
root span, so every session hangs under it. Import the helper rather than copying it, so the
runner claims the folder exactly as pi-meter does:

```js
import { openTrial } from "pi-meter/trial";

// false when the folder already holds a trial: give each trial its own folder.
openTrial(spansFolder, `00-${traceId}-${rootSpanId}-01`);
```

A runner in another language uses the command instead, which does the same:

```bash
npx pi-meter trial open "$PI_METER_SPANS_DIR" "00-$TRACE_ID-$ROOT_SPAN_ID-01"   # exit 1: folder already holds a trial
```

After the trial, `pi-meter flush` (above) sends whatever the sessions could not.

### Settings for sessions that don't inherit your environment

Environment variables only reach processes that inherit them. A pi started in another terminal
pane, or by a tool inside a container, sees none of them. For those, a runner writes the same
settings once to `pi-meter.json`, and every session reads it when it starts:

```json
{
	"PI_METER_SPANS_DIR": "/logs/agent/spans",
	"TRACEPARENT": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
	"OTEL_EXPORTER_OTLP_ENDPOINT": "http://host.docker.internal:5000",
	"OTEL_EXPORTER_OTLP_HEADERS": "x-mlflow-experiment-id=1"
}
```

The keys are the environment variables above, with the same meaning: `PI_METER_SPANS_DIR`,
`TRACEPARENT`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`,
`OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_OTLP_TRACES_HEADERS`, `OTEL_SERVICE_NAME` and
`OTEL_RESOURCE_ATTRIBUTES`.
Other keys are ignored. Values in the file win over the environment.

pi-meter looks for the file in pi's agent dir (`$PI_CODING_AGENT_DIR`), then in
`~/.pi/agent/`, which is where a session without `PI_CODING_AGENT_DIR` looks. `PI_METER_CONFIG`
names a file to read instead of both. `pi-meter flush` reads it too, so inside a container it
needs no arguments.

A `TRACEPARENT` in the file is the trial: every session hangs directly under that span, and the
folder is not claimed. That is what a runner with its own root span wants, without
`trial open`.

These are pi-meter's interface for runners and follow semantic versioning: the file name
`trace-context` holding one W3C traceparent line, the `pi-meter.json` settings file and its
keys, the `*.otlp.jsonl` span files, the `pi-meter trial open` and `pi-meter flush` commands,
`pi-meter/trial` (`openTrial`, `createComplete`, `TRIAL_CONTEXT`) and `pi-meter/flush`
(`flushDir`).

A valid `TRACEPARENT` in the environment is used only when the folder has no `trace-context`
yet: the session takes its trace id and becomes a child of the given span id, and the file it
then writes carries that trace id.

Each session claims the folder before it reads it: it writes its own `trace-context` to a
temporary file and hard-links it into place, which fails if the name is taken. So when two
sessions start at the same instant, exactly one claim succeeds and the other joins it, and no
session ever reads a half-written file.

This only assumes that every session of a trial sees the same folder, not how they were
started. Sessions in terminal panes, child processes (which inherit `PI_METER_SPANS_DIR`) and
containers with the folder mounted all join one trace. A session that cannot see the folder,
on another machine for example, starts its own trace unless whoever starts it passes a
`TRACEPARENT`.

Spans only observe. They add no tool, no message and no prompt change, they limit nothing,
and a failure recording them turns spans off for that session and never reaches it. The
extension sets `PI_METER_SPANS_DIR` for its own process, so helpers and subprocesses write
into the same folder; each pi process has its own file. One folder is one trial: move it away
between trials, or they merge.

## Develop

No runtime dependencies and no build step. With Node 22.19 or newer:

```bash
npm install   # dev tools and git hooks
npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for hooks, commit rules and releases.

## License

[MIT](LICENSE)
