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

## Develop

No runtime dependencies and no build step. With Node 22.19 or newer:

```bash
npm install   # dev tools and git hooks
npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for hooks, commit rules and releases.

## License

[MIT](LICENSE)
