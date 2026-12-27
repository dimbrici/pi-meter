// "What has this pi session cost?" -- counted from the session's own entries.
//
// pi writes token usage and dollar cost into every assistant message (and into usage,
// compaction and branch_summary entries, and tool results that did nested model work). Summing them gives a session's cost without
// asking the model anything. The figures are for analysis and for comparing trial runs
// only: they are appended to a record file and never shown to the model, never used to
// stop or limit anything.
//
// Node built-ins only, no pi import: the counting is tested without pi.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const count = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

function entryTime(entry) {
	const iso = Date.parse(entry?.timestamp);
	if (Number.isFinite(iso)) return iso;
	const ms = entry?.message?.timestamp;
	return typeof ms === "number" && Number.isFinite(ms) ? ms : NaN;
}

/**
 * What the whole session has cost, summed from its entries (the objects pi's
 * `getEntries()` returns): `{ calls, input, output, cacheRead, cacheWrite, totalTokens,
 * cost, context, models, firstAt, lastAt }`. Counted are assistant messages that carry
 * `message.usage` (each is one call), tool results whose `message.usage` reports nested
 * model work, `usage` entries of any kind, and `compaction` / `branch_summary` entries
 * that carry `usage`. `context` is the size of the prompt at
 * the newest counted assistant message (input + cacheRead + cacheWrite), 0 when there
 * is none. Missing or non-numeric figures count as 0, `cost` is rounded to a millionth
 * of a dollar so float noise such as 0.30000000000000004 never shows. Never throws.
 */
export function meterOf(entries) {
	const meter = {
		calls: 0,
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: 0,
		context: 0,
		models: [],
		firstAt: null,
		lastAt: null,
	};
	if (!Array.isArray(entries)) return meter;
	const models = new Set();
	let contextAt = -Infinity;
	for (const entry of entries) {
		try {
			if (!entry || typeof entry !== "object") continue;
			let usage;
			let source = entry;
			if (entry.type === "message") {
				if (entry.message?.role !== "assistant" && entry.message?.role !== "toolResult") continue;
				usage = entry.message.usage;
				source = entry.message;
			} else if (["usage", "compaction", "branch_summary"].includes(entry.type)) {
				usage = entry.usage;
			}
			if (!usage || typeof usage !== "object") continue;
			const at = entryTime(entry);
			const assistantCall = entry.type === "message" && entry.message.role === "assistant";
			if (assistantCall) meter.calls += 1;
			meter.input += count(usage.input);
			meter.output += count(usage.output);
			meter.cacheRead += count(usage.cacheRead);
			meter.cacheWrite += count(usage.cacheWrite);
			meter.totalTokens += count(usage.totalTokens);
			meter.cost += count(usage.cost?.total);
			if (assistantCall && !(at < contextAt)) {
				if (Number.isFinite(at)) contextAt = at;
				meter.context = count(usage.input) + count(usage.cacheRead) + count(usage.cacheWrite);
			}
			if (source.provider && source.model) models.add(`${source.provider}/${source.model}`);
			if (Number.isFinite(at)) {
				if (meter.firstAt === null || at < meter.firstAt) meter.firstAt = at;
				if (meter.lastAt === null || at > meter.lastAt) meter.lastAt = at;
			}
		} catch {
			// A strange entry is skipped; the meter never throws.
		}
	}
	meter.cost = Math.round(meter.cost * 1e6) / 1e6;
	meter.models = [...models].sort();
	return meter;
}

const GIT_ENV_KEYS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"];
const GIT_LOOKUP_TIMEOUT_MS = 3000;
const mainBaseByCwd = new Map();

/**
 * For a session in a linked git worktree, the same relative folder in the main checkout;
 * null for anything else (no repo, no git, submodule, bare repo, main worktree, or a git
 * call that fails or times out). Asks git rev-parse once per cwd with
 * GIT_DIR/GIT_WORK_TREE/GIT_COMMON_DIR removed from the child environment. Never throws.
 */
function linkedMainBase(cwd) {
	if (mainBaseByCwd.has(cwd)) return mainBaseByCwd.get(cwd);
	let base = null;
	try {
		const real = realpathSync(cwd);
		const env = { ...process.env };
		for (const key of GIT_ENV_KEYS) delete env[key];
		const result = spawnSync("git", ["rev-parse", "--git-dir", "--git-common-dir", "--show-prefix"], {
			cwd: real,
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: GIT_LOOKUP_TIMEOUT_MS,
		});
		if (result.status === 0 && typeof result.stdout === "string") {
			const [gitDirLine, commonDirLine, prefixLine = ""] = result.stdout.split(/\r?\n/);
			const gitDir = resolve(real, gitDirLine ?? "");
			const commonDir = resolve(real, commonDirLine ?? "");
			// A linked worktree has a per-worktree git dir beside a shared .git directory.
			if (gitDir !== commonDir && basename(commonDir) === ".git") {
				base = resolve(dirname(commonDir), prefixLine);
			}
		}
	} catch {
		base = null;
	}
	mainBaseByCwd.set(cwd, base);
	return base;
}

/**
 * Where a session's records go: `$PI_METER_DIR/<name>.jsonl` when that is set, else
 * `<cwd>/.planning/meter/<name>.jsonl` in a project that has `.planning/` (a harness
 * project), else `~/.pi/agent/meter/<name>.jsonl`, so a plain pi project never gets a
 * new folder. In a linked git worktree the project is the matching folder in the main
 * checkout, so the record lives there even after the worktree is removed. Anything but
 * [A-Za-z0-9._-] in the name becomes "-".
 */
export function meterFile(cwd, name, { env = process.env, home = homedir() } = {}) {
	const safe = String(name ?? "").replace(/[^A-Za-z0-9._-]/g, "-") || "session";
	if (env.PI_METER_DIR) return join(env.PI_METER_DIR, `${safe}.jsonl`);
	const project = linkedMainBase(cwd) ?? cwd;
	const dir = existsSync(join(project, ".planning"))
		? join(project, ".planning", "meter")
		: join(home, ".pi", "agent", "meter");
	return join(dir, `${safe}.jsonl`);
}

const isoOrNull = (ms) => (ms === null ? null : new Date(ms).toISOString());

function storedUsageEntries(entries) {
	const found = [];
	for (const entry of entries ?? []) {
		let usage;
		let provider;
		if (entry?.type === "message") {
			const message = entry.message;
			if (message?.role !== "assistant" && message?.role !== "toolResult") continue;
			usage = message.usage;
			provider = message.provider ?? entry.provider;
		} else if (["usage", "compaction", "branch_summary"].includes(entry?.type)) {
			usage = entry.usage;
			provider = entry.provider ?? entry.message?.provider;
		}
		if (!usage || typeof usage !== "object") continue;
		found.push({
			provider: typeof provider === "string" && provider ? provider : null,
			input: numberField(usage.input),
			output: numberField(usage.output),
			cacheRead: numberField(usage.cacheRead),
			cacheWrite: numberField(usage.cacheWrite),
		});
	}
	return found;
}

function numberField(value) {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function sameCounts(call) {
	return ["input", "output", "cacheRead", "cacheWrite"].every(
		(key) => typeof call?.[key] === "number" && Number.isFinite(call[key]),
	);
}

function usageKey(item) {
	return `${numberField(item.input)}:${numberField(item.output)}:${numberField(item.cacheRead)}:${numberField(item.cacheWrite)}`;
}

/** Proxy-seen calls whose four token counts match no stored usage entry of the same provider. */
export function notRecordedByPi(entries, proxyCalls) {
	const available = new Map();
	const wildcard = new Map();
	for (const stored of storedUsageEntries(entries)) {
		const key = usageKey(stored);
		const bucket = stored.provider === null ? wildcard : (available.get(stored.provider) ?? new Map());
		bucket.set(key, (bucket.get(key) ?? 0) + 1);
		if (stored.provider !== null) available.set(stored.provider, bucket);
	}
	const unmatched = [];
	for (const call of proxyCalls ?? []) {
		if (!call || typeof call !== "object" || call.usageKnown === false || !sameCounts(call)) {
			unmatched.push(call);
			continue;
		}
		const provider = typeof call.provider === "string" ? call.provider : "";
		const key = usageKey(call);
		const bucket = available.get(provider);
		let left = bucket?.get(key) ?? 0;
		if (left > 0) bucket.set(key, left - 1);
		else {
			left = wildcard.get(key) ?? 0;
			if (left > 0) wildcard.set(key, left - 1);
			else unmatched.push(call);
		}
	}
	return unmatched;
}

function summarizeProxy(calls) {
	const summary = {
		calls: 0,
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: 0,
		unknownCost: 0,
	};
	for (const call of calls ?? []) {
		if (!call || typeof call !== "object") continue;
		summary.calls += 1;
		const input = numberField(call.input);
		const output = numberField(call.output);
		const cacheRead = numberField(call.cacheRead);
		const cacheWrite = numberField(call.cacheWrite);
		summary.input += input;
		summary.output += output;
		summary.cacheRead += cacheRead;
		summary.cacheWrite += cacheWrite;
		summary.totalTokens +=
			typeof call.totalTokens === "number" && Number.isFinite(call.totalTokens)
				? call.totalTokens
				: input + output + cacheRead + cacheWrite;
		if (typeof call.cost === "number" && Number.isFinite(call.cost)) summary.cost += call.cost;
		else summary.unknownCost += 1;
	}
	summary.cost = Math.round(summary.cost * 1e6) / 1e6;
	return summary;
}

function proxyReport(entries, proxyCalls) {
	const missing = notRecordedByPi(entries, proxyCalls);
	return {
		...summarizeProxy(proxyCalls),
		notRecordedByPi: summarizeProxy(missing),
	};
}

function sameProxy(a, b) {
	return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Append one line with the session's cumulative totals to `file` and return that record,
 * or return null and write nothing when there is nothing to record: no calls, tokens or
 * cost yet, or no change in calls, tokens or cost since `last` (the previous record, or
 * undefined). A reader takes the last line per session. Throws only on a file error; the
 * caller decides what to do.
 */
export function recordMeter({ file, entries, session, agent, cwd, now = new Date(), last, proxyCalls }) {
	const meter = meterOf(entries);
	const calls = Array.isArray(proxyCalls) ? proxyCalls : [];
	const proxy = calls.length > 0 ? proxyReport(entries, calls) : undefined;
	const figures = ["calls", "input", "output", "cacheRead", "cacheWrite", "totalTokens", "cost"];
	if (figures.every((key) => meter[key] === 0) && !proxy) return null;
	if (last && figures.every((key) => last[key] === meter[key]) && sameProxy(last.proxy, proxy)) return null;
	const record = {
		at: now.toISOString(),
		agent,
		session,
		cwd,
		calls: meter.calls,
		input: meter.input,
		output: meter.output,
		cacheRead: meter.cacheRead,
		cacheWrite: meter.cacheWrite,
		totalTokens: meter.totalTokens,
		cost: meter.cost,
		context: meter.context,
		models: meter.models,
		firstAt: isoOrNull(meter.firstAt),
		lastAt: isoOrNull(meter.lastAt),
		...(proxy ? { proxy } : {}),
	};
	mkdirSync(dirname(file), { recursive: true });
	appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
	return record;
}
