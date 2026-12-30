# pi-meter rules

Each rule below is one sentence that a test can prove false. Property tests for R1–R6 live in `test/spec.property.test.mjs`, while the proxy rules name their test files below, and property tests use `test/property.mjs`.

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

## R6: Measuring never throws into the session and changes what pi sees only through the opt-in proxy

Every pi event handler returns no value, resolves without throwing or changing its event, context, session entries or registered tools, even when the context or disk state is malformed; with the proxy off measuring changes nothing else pi sees except that at load time it restores `COMMANDCODE_API_BASE` when it equals the parent proxy address recorded in `PI_METER_PROXY_BASE`, setting it to the real value recorded in `PI_METER_PROXY_ORIGINAL_BASE` or deleting it when that recorded value is empty (the parent recorded that the variable was unset), and never touches an address the user set themselves, even a loopback one; with the proxy on the only changes to what pi sees are that `COMMANDCODE_API_BASE` points at the local proxy, the real address is kept in `PI_METER_PROXY_UPSTREAM`, the proxy address it set is recorded in `PI_METER_PROXY_BASE` and the real value, or empty when it was unset, is recorded in `PI_METER_PROXY_ORIGINAL_BASE` while the server runs.

Kept in: `extensions/meter.ts`
Test: `test/spec.property.test.mjs`, `test/proxy.test.mjs`

## R7: The proxy is off by default

With `PI_METER_PROXY` not set to `1`, measuring starts no proxy server and changes no environment variable except the `COMMANDCODE_API_BASE` restoration in R6.

Kept in: `extensions/meter.ts`, `lib/proxy.mjs`
Test: `test/proxy.test.mjs`

## R8: A proxy that cannot start leaves pi on the direct provider path

If the proxy server cannot start, or `HTTP_PROXY` or `HTTPS_PROXY` (in either case) is set, `COMMANDCODE_API_BASE` stays at the real provider address (or unset, as it was) so pi talks to the provider directly, and the user is told why.

Kept in: `lib/proxy.mjs`, `extensions/meter.ts`
Test: `test/proxy.test.mjs`

## R9: Requests and replies pass through unchanged as they arrive

With the proxy on, each request's method, path, headers and body and each reply's status, headers and body bytes reach the other side unchanged, every chunk is forwarded as it arrives, and when the caller gives up the proxy cancels the upstream request.

Kept in: `lib/proxy.mjs`
Test: `test/proxy.property.test.mjs`, `test/proxy.test.mjs`

## R10: A logging or parsing failure never breaks a call

If reading a request or reply for metering fails, or writing the proxy log fails, the caller still receives the provider's full status, headers and body.

Kept in: `lib/proxy.mjs`
Test: `test/proxy.test.mjs`

## R11: The proxy log holds no keys, headers or message text

The proxy log contains no keys, headers or message text — no API key, header value, prompt, message or reply text is written.

Kept in: `lib/proxy.mjs`
Test: `test/proxy.property.test.mjs`

## R12: A parent records its proxy and real address; a child restores or gets its own; a reload never proxies the proxy

When a parent turns the proxy on it records in `PI_METER_PROXY_BASE` the proxy address it set in `COMMANDCODE_API_BASE` and in `PI_METER_PROXY_ORIGINAL_BASE` the real value that was there, or the empty value when `COMMANDCODE_API_BASE` was unset. A child pi process with `PI_METER_PROXY=1` starts its own proxy to the real address kept in `PI_METER_PROXY_UPSTREAM`, records the same two values for its own proxy, and never depends on its parent's proxy. A child pi process with the proxy off whose `COMMANDCODE_API_BASE` equals a recorded parent proxy address restores the real value from `PI_METER_PROXY_ORIGINAL_BASE` at load time, before the provider loads, deleting `COMMANDCODE_API_BASE` when that recorded real value is empty, and never touches an address the user set themselves, even a loopback one. Loading the extension again in the same process keeps that real upstream instead of proxying the proxy. Still uncovered: a child that does not load pi-meter, or loads it after the Command Code provider, still sends through the parent's proxy.

Kept in: `lib/proxy.mjs`, `extensions/meter.ts`
Test: `test/proxy.test.mjs`

## R13: Every proxy log line carries a session id

Every line the proxy appends to its log carries the id of the pi session that made the call.

Kept in: `lib/proxy.mjs`
Test: `test/proxy.test.mjs`

## R14: Proxy token counts follow pi's meaning and cost uses pi's price table

The proxy records token counts with pi's meaning — an OpenAI-style input count that includes cached tokens has those cached tokens subtracted so input, cache read and cache write match pi's fields — and computes each call's cost from pi's model price table for the requested model, doubled for the DeepSeek V4 models that Command Code charges twice for on weekdays 01:00-04:00 and 06:00-10:00 UTC, judged when the request starts.

Kept in: `lib/proxy.mjs`
Test: `test/proxy.property.test.mjs`

## R15: A call with no usage is recorded as unknown cost, never zero

A call whose reply carries no usage is recorded with an unknown cost, never as cost zero.

Kept in: `lib/proxy.mjs`
Test: `test/proxy.property.test.mjs`

## R16: The report keeps pi's recorded total separate from what pi did not record

The report shows pi's recorded total unchanged and, for the same provider only, adds a separate "not recorded by pi" figure for proxy-seen calls whose four token counts match no stored usage entry, matched one to one, and never adds the two figures together.

Kept in: `lib/meter.mjs`
Test: `test/proxy.property.test.mjs`

## R17: A session whose selected model does not use the proxy says so once

If the selected model does not point at the proxy at session start, the user is told once and the report never claims that nothing was missed.

Kept in: `extensions/meter.ts`, `lib/meter.mjs`
Test: `test/proxy.test.mjs`

## R18: The proxy server never keeps pi from exiting

When pi shuts down, the proxy server closes and does not hold the process open, whether or not a call is in flight.

Kept in: `lib/proxy.mjs`, `extensions/meter.ts`
Test: `test/proxy.test.mjs`

## R19: Only the Command Code provider is proxied in this version

Only Command Code requests are proxied in this version: only `COMMANDCODE_API_BASE` is changed and no other provider is metered.

Kept in: `lib/proxy.mjs`
Test: `test/proxy.test.mjs`
