# pi-meter rules

Each rule below is one sentence that a test can prove false. Property tests live in `test/spec.property.test.mjs` and use `test/property.mjs`.

## R1: Every stored usage entry is counted once in the session record

Every stored entry that carries usage — an assistant message, a tool result, a compaction, a branch summary or a usage entry — adds its cost and tokens to the session record exactly once, except that entries with no calls, tokens or cost write no record, and two kinds of calls are not counted: model calls an extension makes without recording usage in the session, and calls for which pi stores no usage, namely a request aborted mid-answer and a compaction or branch summary that fails.

Kept in: `lib/meter.mjs`
Test: `test/spec.property.test.mjs`

## R2: Run totals add every session's own work once

For a trace with at least one session, the run totals' cost and token figures equal the sum of every session's own new cost and tokens — its entries less the entries it started with — across sessions that are fresh, split, resumed or forked, with each entry counted once and sessions of other traces left out.

Kept in: `lib/totals.mjs`
Test: `test/spec.property.test.mjs`

## R3: Session records and totals files use the same counting and agree

For a session that started with no entries, its latest session record and its totals file show the same cost and tokens (input_tokens = input + cacheRead + cacheWrite, output_tokens = output, cache_read_tokens = cacheRead), while a resumed session's record also includes the inherited entries its totals file leaves out.

Kept in: `lib/meter.mjs`
Test: `test/spec.property.test.mjs`

## R4: Totals and records never go down, and a stopped session keeps every finished call

The cost, token and call figures in a session's totals file and record never decrease, and at every handler event — including message_end before pi stores the message — the files already hold every model call finished by then, except work pi stores without firing an event before the process stops.

Kept in: `extensions/meter.ts`
Test: `test/spec.property.test.mjs`

## R5: A linked worktree records into the main checkout

A session in a linked git worktree writes its record in the matching folder of the main checkout when that folder has .planning, else in the home meter folder, unless PI_METER_DIR is set.

Kept in: `lib/meter.mjs`
Test: `test/spec.property.test.mjs`

## R6: Measuring never throws into the session or changes what pi sees

Every pi event handler returns no value, resolves without throwing or changing its event, context, session entries or registered tools, even when the context or disk state is malformed.

Kept in: `extensions/meter.ts`
Test: `test/spec.property.test.mjs`
