/**
 * Opt-in local HTTP proxy for Command Code requests.
 *
 * pi stores only the model calls it makes itself in a session, so calls that extensions make
 * in the background never reach the meter. With PI_METER_PROXY=1 the meter starts this proxy
 * and points COMMANDCODE_API_BASE at it; the real provider address stays in
 * PI_METER_PROXY_UPSTREAM while the server runs.
 *
 * The proxy passes every request and reply through unchanged, writes at most one compact log
 * line per finished model call (no keys, headers or message text), and records token counts
 * and cost with pi's meaning. A call with no usage or a cut-off call has an unknown cost
 * (null), never zero.
 */

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { dirname } from "node:path";
import { gunzipSync } from "node:zlib";
import { calculateCost } from "@earendil-works/pi-ai/models";

export const COMMANDCODE_PROVIDER = "commandcode";
export const DEFAULT_COMMANDCODE_API_BASE = "https://api.commandcode.ai/provider/v1";

const MODEL_PATHS = ["/responses", "/chat/completions", "/messages"];
const HTTP_PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"];
/**
 * Command Code charges twice for these models on weekdays 01:00-04:00 and 06:00-10:00 UTC.
 * Its provider applies this at request time, so pi's price table holds only the off-peak rate.
 * Copied from pi-commandcode-provider src/cost.ts: keep the two the same.
 */
const PEAK_PRICED_MODELS = new Set([
	"deepseek/deepseek-v4-pro",
	"deepseek/deepseek-v4-flash",
	"deepseek/deepseek-v4-flash-vision-exp",
	"deepseek/deepseek-v4.1-flash",
	"deepseek/deepseek-v4.1-flash-fast",
]);
const TOKEN_FIELDS = [
	"prompt_tokens",
	"input_tokens",
	"completion_tokens",
	"output_tokens",
	"cache_read_input_tokens",
	"cache_creation_input_tokens",
];

/** Whether the opt-in proxy was requested. */
export function proxyEnabled(env = process.env) {
	return env?.PI_METER_PROXY === "1";
}

/**
 * With the proxy off, restore COMMANDCODE_API_BASE when it equals the parent proxy address
 * recorded in PI_METER_PROXY_BASE. An empty PI_METER_PROXY_ORIGINAL_BASE means the parent
 * recorded that the real value was unset, so the variable is deleted. Any other address,
 * including a loopback one, is left alone.
 */
export function restoreParentProxyBase(env = process.env) {
	if (proxyEnabled(env)) return false;
	const parentProxy = env.PI_METER_PROXY_BASE;
	if (!parentProxy || env.COMMANDCODE_API_BASE !== parentProxy) return false;
	const real = env.PI_METER_PROXY_ORIGINAL_BASE;
	if (typeof real === "string" && real !== "") env.COMMANDCODE_API_BASE = real;
	else delete env.COMMANDCODE_API_BASE;
	return true;
}

/** Parse a proxy log file, skipping malformed lines or a missing file. */
export function readProxyLog(file) {
	if (!file) return [];
	try {
		const lines = [];
		for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
			if (!raw.trim()) continue;
			try {
				const value = JSON.parse(raw);
				if (value && typeof value === "object") lines.push(value);
			} catch {}
		}
		return lines;
	} catch {
		return [];
	}
}

/**
 * Start the proxy. Environment variables are changed only after the server is listening, so a
 * server that cannot start leaves pi on the direct provider path.
 */
export async function startProxy(options = {}) {
	const env = options.env ?? process.env;
	// pi would send its calls to the local proxy through that HTTP proxy, and they would fail.
	const httpProxy = HTTP_PROXY_KEYS.find((key) => env[key]);
	if (httpProxy) throw new Error(`${httpProxy} is set, and the metering proxy does not work behind an HTTP proxy`);
	const clock = options.now ?? Date.now;
	const host = options.host ?? "127.0.0.1";
	const port = options.port ?? 0;
	const upstreamText = resolveUpstream(env);
	const upstreamUrl = new URL(upstreamText);
	if (upstreamUrl.protocol !== "http:" && upstreamUrl.protocol !== "https:") {
		throw new Error("proxy upstream must be an http or https URL");
	}

	let logFile = options.logFile ?? null;
	let sessionId = options.sessionId ?? null;
	let modelRegistry = options.modelRegistry ?? null;
	const requests = new Set();
	const inflight = new Set();
	let closing = null;

	const writeLine = (line) => {
		if (!logFile) return;
		try {
			mkdirSync(dirname(logFile), { recursive: true });
			appendFileSync(logFile, `${JSON.stringify(line)}\n`);
		} catch {
			// Writing the log must never break the call (R10).
		}
	};

	const logCall = (method, url, reqChunks, resChunks, resHeaders, callSessionId, callRegistry, startedAt, cutoff) => {
		if (!isModelRequest(method, url)) return;
		try {
			const model = parseModel(Buffer.concat(reqChunks).toString("utf8"));
			const tokens = cutoff
				? null
				: parseResponseUsage(decodeBody(Buffer.concat(resChunks), resHeaders), resHeaders?.["content-type"]);
			writeLine({
				time: Date.now(),
				sessionId: callSessionId ?? null,
				provider: COMMANDCODE_PROVIDER,
				model: model ?? null,
				input: tokens?.input ?? null,
				output: tokens?.output ?? null,
				cacheRead: tokens?.cacheRead ?? null,
				cacheWrite: tokens?.cacheWrite ?? null,
				totalTokens: tokens?.totalTokens ?? null,
				cost: tokens ? costOf(callRegistry, model, tokens, startedAt) : null,
				usageKnown: Boolean(tokens),
			});
		} catch {
			// Reading or parsing for metering must never break a call (R10).
		}
	};

	const server = http.createServer((req, res) => {
		const callSessionId = sessionId;
		const callRegistry = modelRegistry;
		const startedAt = clock();
		const reqChunks = [];
		const resChunks = [];
		let logged = false;
		let upstreamEnded = false;
		let upstreamRes = null;
		let cutoffCall;
		const finish = (cutoff) => {
			if (logged) return;
			logged = true;
			inflight.delete(cutoffCall);
			logCall(
				req.method,
				req.url,
				reqChunks,
				resChunks,
				upstreamRes?.headers,
				callSessionId,
				callRegistry,
				startedAt,
				cutoff,
			);
		};
		cutoffCall = () => finish(true);
		inflight.add(cutoffCall);

		const transport = upstreamUrl.protocol === "https:" ? https : http;
		const upstreamReq = transport.request(
			{
				protocol: upstreamUrl.protocol,
				hostname: upstreamUrl.hostname,
				port: upstreamUrl.port || undefined,
				method: req.method,
				path: req.url,
				headers: { ...req.headers, host: upstreamUrl.host },
			},
			(response) => {
				upstreamRes = response;
				res.writeHead(response.statusCode ?? 502, response.statusMessage, response.rawHeaders);
				response.on("data", (chunk) => resChunks.push(chunk));
				response.on("end", () => {
					upstreamEnded = true;
					finish(false);
				});
				response.on("error", () => {
					finish(true);
					if (!res.destroyed) res.destroy();
				});
				response.on("aborted", () => finish(true));
				response.on("close", () => {
					if (!upstreamEnded) {
						finish(true);
						if (!res.destroyed && !res.writableEnded) res.destroy();
					}
				});
				response.pipe(res);
			},
		);
		requests.add(upstreamReq);
		upstreamReq.on("error", () => {
			finish(true);
			if (!res.headersSent) {
				try {
					res.writeHead(502);
					res.end();
				} catch {}
			} else if (!res.destroyed) {
				res.destroy();
			}
		});
		upstreamReq.on("close", () => requests.delete(upstreamReq));
		req.on("data", (chunk) => reqChunks.push(chunk));
		req.on("aborted", () => {
			finish(true);
			upstreamReq.destroy();
		});
		req.on("error", () => {
			finish(true);
			upstreamReq.destroy();
		});
		req.pipe(upstreamReq);
		res.on("close", () => {
			if (!res.writableEnded && !upstreamEnded) {
				finish(true);
				upstreamReq.destroy();
			}
		});
		res.on("error", () => {});
	});

	await new Promise((resolve, reject) => {
		const onError = (error) => reject(error);
		server.once("error", onError);
		server.listen(port, host, () => {
			server.off("error", onError);
			resolve();
		});
	});

	// A load that never gets session_shutdown must still let the process exit (R18).
	server.unref();

	const address = server.address();
	const localOrigin = `http://${host}:${typeof address === "object" && address ? address.port : port}`;
	const basePath = upstreamUrl.pathname.replace(/\/+$/, "");
	const proxyBase = `${localOrigin}${basePath}`;

	const baseBefore = env.COMMANDCODE_API_BASE;
	const upstreamBefore = env.PI_METER_PROXY_UPSTREAM;
	const baseRecordBefore = env.PI_METER_PROXY_BASE;
	const originalRecordBefore = env.PI_METER_PROXY_ORIGINAL_BASE;
	const inherited =
		typeof baseRecordBefore === "string" &&
		baseRecordBefore !== "" &&
		baseBefore === baseRecordBefore &&
		typeof originalRecordBefore === "string";
	const originalRecord = inherited ? originalRecordBefore : baseBefore === undefined ? "" : baseBefore;
	env.PI_METER_PROXY_UPSTREAM = upstreamText;
	env.PI_METER_PROXY_BASE = proxyBase;
	env.PI_METER_PROXY_ORIGINAL_BASE = originalRecord;
	env.COMMANDCODE_API_BASE = proxyBase;

	return {
		proxyBase,
		origin: localOrigin,
		upstream: upstreamText,
		port: typeof address === "object" && address ? address.port : port,
		setSessionId(id) {
			sessionId = id === undefined || id === null ? null : String(id);
		},
		setLogFile(file) {
			logFile = file ?? null;
		},
		setModelRegistry(registry) {
			modelRegistry = registry ?? null;
		},
		close() {
			if (closing) return closing;
			closing = (async () => {
				const stopped = new Promise((resolve) => server.close(() => resolve()));
				for (const cutoff of [...inflight]) cutoff();
				for (const request of requests) {
					try {
						request.destroy();
					} catch {}
				}
				try {
					server.closeAllConnections?.();
				} catch {}
				await stopped;
				restore(env, "COMMANDCODE_API_BASE", baseBefore, proxyBase);
				restore(env, "PI_METER_PROXY_UPSTREAM", upstreamBefore, upstreamText);
				restore(env, "PI_METER_PROXY_BASE", baseRecordBefore, proxyBase);
				restore(env, "PI_METER_PROXY_ORIGINAL_BASE", originalRecordBefore, originalRecord);
			})();
			return closing;
		},
	};
}

function restore(env, key, original, ours) {
	if (env[key] !== ours) return;
	if (original === undefined) delete env[key];
	else env[key] = original;
}

function resolveUpstream(env) {
	const kept = typeof env.PI_METER_PROXY_UPSTREAM === "string" ? env.PI_METER_PROXY_UPSTREAM.trim() : "";
	if (kept) return kept;
	const base = typeof env.COMMANDCODE_API_BASE === "string" ? env.COMMANDCODE_API_BASE.trim() : "";
	const parentProxy = env.PI_METER_PROXY_BASE;
	if (parentProxy && env.COMMANDCODE_API_BASE === parentProxy) {
		const real = typeof env.PI_METER_PROXY_ORIGINAL_BASE === "string" ? env.PI_METER_PROXY_ORIGINAL_BASE.trim() : "";
		if (real) return real;
		if (typeof env.PI_METER_PROXY_ORIGINAL_BASE === "string") return DEFAULT_COMMANDCODE_API_BASE;
	}
	return base || DEFAULT_COMMANDCODE_API_BASE;
}

function isModelRequest(method, url) {
	if (method !== "POST" || typeof url !== "string") return false;
	const path = url.split(/[?#]/)[0];
	return MODEL_PATHS.some((ending) => path.endsWith(ending));
}

function parseModel(text) {
	if (!text) return null;
	try {
		const value = JSON.parse(text);
		return typeof value?.model === "string" ? value.model : null;
	} catch {
		return null;
	}
}

function decodeBody(buffer, headers) {
	if (buffer.length === 0) return "";
	try {
		if (
			String(headers?.["content-encoding"] ?? "")
				.toLowerCase()
				.includes("gzip")
		)
			buffer = gunzipSync(buffer);
	} catch {
		return "";
	}
	return buffer.toString("utf8");
}

function parseResponseUsage(text, contentType) {
	if (!text) return null;
	const merged = {};
	const add = (value) => {
		const found = usageOf(value);
		if (found) mergeUsage(merged, found);
	};
	const sse =
		String(contentType ?? "")
			.toLowerCase()
			.includes("text/event-stream") || /^data:/m.test(text);
	if (!sse) {
		try {
			add(JSON.parse(text));
		} catch {
			return null;
		}
	} else {
		for (const line of text.split(/\r?\n/)) {
			const payload = line.trim().replace(/^data:\s*/, "");
			if (payload === line.trim() || !payload || payload === "[DONE]") continue;
			try {
				add(JSON.parse(payload));
			} catch {}
		}
	}
	return Object.keys(merged).length > 0 ? tokensFromUsage(merged) : null;
}

function usageOf(value) {
	if (!value || typeof value !== "object") return null;
	if (value.usage && typeof value.usage === "object") return value.usage;
	if (TOKEN_FIELDS.some((field) => typeof value[field] === "number")) return value;
	for (const key of ["response", "message", "result", "data"]) {
		const found = usageOf(value[key]);
		if (found) return found;
	}
	return null;
}

function mergeUsage(target, source) {
	for (const [key, value] of Object.entries(source)) {
		if (value === undefined || value === null) continue;
		if (value && typeof value === "object" && !Array.isArray(value) && target[key]) {
			mergeUsage(target[key], value);
		} else target[key] = value;
	}
}

const numberAt = (value) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

function tokensFromUsage(usage) {
	const prompt = numberAt(usage.prompt_tokens);
	const rawInput = numberAt(usage.input_tokens);
	const output = numberAt(usage.completion_tokens) ?? numberAt(usage.output_tokens);
	let input;
	let cacheRead = 0;
	let cacheWrite = 0;
	if (prompt !== undefined) {
		cacheRead =
			numberAt(usage.prompt_tokens_details?.cached_tokens) ??
			numberAt(usage.prompt_cache_hit_tokens) ??
			numberAt(usage.cached_tokens) ??
			0;
		cacheWrite = numberAt(usage.prompt_tokens_details?.cache_write_tokens) ?? 0;
		input = Math.max(0, prompt - cacheRead - cacheWrite);
	} else if (rawInput !== undefined) {
		const anthropic = usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined;
		cacheRead = anthropic
			? (numberAt(usage.cache_read_input_tokens) ?? 0)
			: (numberAt(usage.input_tokens_details?.cached_tokens) ?? numberAt(usage.cached_tokens) ?? 0);
		cacheWrite = anthropic
			? (numberAt(usage.cache_creation_input_tokens) ?? 0)
			: (numberAt(usage.input_tokens_details?.cache_write_tokens) ?? 0);
		input = anthropic ? rawInput : Math.max(0, rawInput - cacheRead - cacheWrite);
	}
	if (input === undefined && output === undefined && cacheRead === 0 && cacheWrite === 0) return null;
	const safeInput = Math.max(0, input ?? 0);
	const safeOutput = Math.max(0, output ?? 0);
	const safeCacheRead = Math.max(0, cacheRead);
	const safeCacheWrite = Math.max(0, cacheWrite);
	return {
		input: safeInput,
		output: safeOutput,
		cacheRead: safeCacheRead,
		cacheWrite: safeCacheWrite,
		totalTokens: safeInput + safeOutput + safeCacheRead + safeCacheWrite,
	};
}

function isPeak(atMs) {
	const at = new Date(atMs);
	const day = at.getUTCDay();
	const hour = at.getUTCHours();
	return day !== 0 && day !== 6 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
}

function costOf(registry, modelId, tokens, atMs) {
	if (!modelId || typeof registry?.find !== "function") return null;
	let model;
	try {
		model = registry.find(COMMANDCODE_PROVIDER, modelId);
	} catch {
		return null;
	}
	if (!model?.cost) return null;
	try {
		const usage = { ...tokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
		calculateCost(model, usage);
		const rate = PEAK_PRICED_MODELS.has(modelId) && isPeak(atMs) ? 2 : 1;
		const cost = Number(usage.cost.total) * rate;
		return Number.isFinite(cost) ? Math.round(cost * 1e6) / 1e6 : null;
	} catch {
		return null;
	}
}
