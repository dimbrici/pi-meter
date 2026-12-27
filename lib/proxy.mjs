/**
 * Opt-in local HTTP proxy for Command Code requests.
 *
 * pi stores only the model calls it makes itself in a session, so calls that extensions make
 * in the background never reach the meter. With PI_METER_PROXY=1 the meter starts this proxy
 * and points COMMANDCODE_API_BASE at it; the real provider address stays in
 * PI_METER_PROXY_UPSTREAM while the server runs.
 *
 * The proxy passes every request and reply through unchanged, writes at most one compact log
 * line per finished call (no keys, headers or message text), and records token counts and cost
 * with pi's meaning. A call with no usage has an unknown cost (null), never zero.
 */

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { dirname } from "node:path";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { calculateCost } from "@earendil-works/pi-ai/models";

export const COMMANDCODE_PROVIDER = "commandcode";
export const DEFAULT_COMMANDCODE_API_BASE = "https://api.commandcode.ai/provider/v1";

const MAX_BODY = 8 * 1024 * 1024;

/** Whether the opt-in proxy was requested. */
export function proxyEnabled(env = process.env) {
	return env?.PI_METER_PROXY === "1";
}

/** Parse a proxy log file, skipping malformed lines or a missing file. */
export function readProxyLog(file) {
	if (!file) return [];
	try {
		const text = readFileSync(file, "utf8");
		const lines = [];
		for (const raw of text.split(/\r?\n/)) {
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
	const sockets = new Set();
	const upstreamRequests = new Set();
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

	const logCall = (requestChunks, responseChunks, responseHeaders, callSessionId, callModelRegistry) => {
		try {
			const model = parseModel(Buffer.concat(requestChunks).toString("utf8"));
			const text = decodeBody(Buffer.concat(responseChunks), responseHeaders);
			const tokens = parseResponseUsage(text, responseHeaders?.["content-type"]);
			const cost = tokens ? costOf(callModelRegistry, model, tokens) : null;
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
				cost,
				usageKnown: Boolean(tokens),
			});
		} catch {
			// Reading or parsing for metering must never break a call (R10).
		}
	};

	const handle = http.createServer((req, res) => {
		const callSessionId = sessionId;
		const callModelRegistry = modelRegistry;
		const requestChunks = [];
		let requestSize = 0;
		const collectRequest = (chunk) => {
			if (requestSize >= MAX_BODY) return;
			const part = chunk.subarray(0, MAX_BODY - requestSize);
			requestChunks.push(part);
			requestSize += part.length;
		};
		req.on("data", collectRequest);
		req.on("error", () => {});

		const responseChunks = [];
		let responseSize = 0;
		const collectResponse = (chunk) => {
			if (responseSize >= MAX_BODY) return;
			const part = chunk.subarray(0, MAX_BODY - responseSize);
			responseChunks.push(part);
			responseSize += part.length;
		};

		const transport = upstreamUrl.protocol === "https:" ? https : http;
		const upstreamReq = transport.request(
			{
				protocol: upstreamUrl.protocol,
				hostname: upstreamUrl.hostname,
				port: upstreamUrl.port || undefined,
				method: req.method,
				path: req.url,
				headers: { ...req.headers },
			},
			(upstreamRes) => {
				try {
					res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, upstreamRes.rawHeaders);
				} catch {
					res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
				}
				upstreamRes.on("data", (chunk) => {
					collectResponse(chunk);
					if (!res.destroyed && !res.writableEnded) res.write(chunk);
				});
				upstreamRes.on("end", () => {
					if (!res.destroyed && !res.writableEnded) res.end();
					upstreamRequests.delete(upstreamReq);
					logCall(requestChunks, responseChunks, upstreamRes.headers, callSessionId, callModelRegistry);
				});
				upstreamRes.on("error", () => {
					upstreamRequests.delete(upstreamReq);
					if (!res.destroyed) res.destroy();
				});
			},
		);
		upstreamRequests.add(upstreamReq);
		upstreamReq.on("error", () => {
			upstreamRequests.delete(upstreamReq);
			if (!res.headersSent) {
				try {
					res.writeHead(502);
					res.end();
				} catch {}
			} else if (!res.destroyed) {
				res.destroy();
			}
		});
		upstreamReq.on("close", () => upstreamRequests.delete(upstreamReq));

		req.on("aborted", () => upstreamReq.destroy());
		res.on("close", () => {
			if (!res.writableEnded) upstreamReq.destroy();
		});
		req.on("end", () => {
			if (!upstreamReq.destroyed) upstreamReq.end();
		});
		req.on("data", (chunk) => {
			if (!upstreamReq.destroyed) upstreamReq.write(chunk);
		});
		// Avoid an unbounded error event on the response.
		res.on("error", () => {});
	});

	handle.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	handle.on("clientError", (_error, socket) => {
		try {
			socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
		} catch {}
	});

	await new Promise((resolve, reject) => {
		const onError = (error) => {
			handle.off("listening", onListening);
			reject(error);
		};
		const onListening = () => {
			handle.off("error", onError);
			resolve();
		};
		handle.once("error", onError);
		handle.once("listening", onListening);
		try {
			handle.listen(port, host);
		} catch (error) {
			handle.off("error", onError);
			handle.off("listening", onListening);
			reject(error);
		}
	});

	handle.on("error", () => {});

	const address = handle.address();
	const localOrigin = `http://${host}:${typeof address === "object" && address ? address.port : port}`;
	const basePath = upstreamUrl.pathname.replace(/\/+$/, "");
	const proxyBase = `${localOrigin}${basePath}`;

	let group = activeGroups.get(env);
	if (!group) {
		group = {
			originalBase: env.COMMANDCODE_API_BASE,
			originalUpstream: env.PI_METER_PROXY_UPSTREAM,
			handles: [],
		};
		activeGroups.set(env, group);
	}
	group.handles.push({ proxyBase });
	try {
		env.PI_METER_PROXY_UPSTREAM = upstreamText;
		env.COMMANDCODE_API_BASE = proxyBase;
	} catch (error) {
		group.handles.pop();
		if (group.handles.length === 0) activeGroups.delete(env);
		try {
			handle.close();
		} catch {}
		throw error;
	}

	const result = {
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
				for (const socket of sockets) {
					try {
						socket.destroy();
					} catch {}
				}
				for (const request of upstreamRequests) {
					try {
						request.destroy();
					} catch {}
				}
				try {
					handle.closeAllConnections?.();
				} catch {}
				await new Promise((resolve) => {
					try {
						handle.close(() => resolve());
					} catch {
						resolve();
					}
				});
				const current = activeGroups.get(env);
				const entry = current?.handles.find((item) => item.proxyBase === proxyBase);
				if (current && entry) {
					current.handles = current.handles.filter((item) => item !== entry);
					const remaining = current.handles;
					if (remaining.length === 0) {
						activeGroups.delete(env);
						restore(env, "COMMANDCODE_API_BASE", current.originalBase, proxyBase);
						restore(env, "PI_METER_PROXY_UPSTREAM", current.originalUpstream, upstreamText);
					} else if (env.COMMANDCODE_API_BASE === proxyBase) {
						env.COMMANDCODE_API_BASE = remaining[remaining.length - 1].proxyBase;
					}
				}
			})();
			return closing;
		},
	};
	return result;
}

const activeGroups = new WeakMap();

function restore(env, key, original, ours) {
	if (env[key] !== ours) return;
	if (original === undefined) delete env[key];
	else env[key] = original;
}

function resolveUpstream(env) {
	const kept = typeof env.PI_METER_PROXY_UPSTREAM === "string" ? env.PI_METER_PROXY_UPSTREAM.trim() : "";
	if (kept) return kept;
	const base = typeof env.COMMANDCODE_API_BASE === "string" ? env.COMMANDCODE_API_BASE.trim() : "";
	return base || DEFAULT_COMMANDCODE_API_BASE;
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
	const encoding = String(headers?.["content-encoding"] ?? "").toLowerCase();
	let raw = buffer;
	if (encoding.includes("gzip")) raw = gunzipSync(buffer);
	else if (encoding.includes("br")) raw = brotliDecompressSync(buffer);
	else if (encoding.includes("deflate")) raw = inflateSync(buffer);
	return raw.toString("utf8");
}

function parseResponseUsage(text, contentType) {
	if (!text) return null;
	const looksSse =
		String(contentType ?? "")
			.toLowerCase()
			.includes("text/event-stream") || /^data:/m.test(text);
	if (looksSse) {
		let found = null;
		for (const line of text.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed.startsWith("data:")) continue;
			const payload = trimmed.slice(5).trim();
			if (!payload || payload === "[DONE]") continue;
			try {
				const value = JSON.parse(payload);
				found = findUsage(value) ?? found;
			} catch {}
		}
		return found;
	}
	try {
		return findUsage(JSON.parse(text));
	} catch {
		return null;
	}
}

function findUsage(value, depth = 0) {
	if (!value || typeof value !== "object" || depth > 4) return null;
	if (!Array.isArray(value)) {
		if (value.usage) {
			const direct = tokensFromUsage(value.usage);
			if (direct) return direct;
		}
		const direct = tokensFromUsage(value);
		if (direct) return direct;
		for (const key of ["response", "message", "result", "data"]) {
			const nested = findUsage(value[key], depth + 1);
			if (nested) return nested;
		}
		return null;
	}
	for (const item of value) {
		const nested = findUsage(item, depth + 1);
		if (nested) return nested;
	}
	return null;
}

function numberAt(value) {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function tokensFromUsage(value) {
	if (!value || typeof value !== "object") return null;
	const prompt = numberAt(value.prompt_tokens);
	const rawInput = numberAt(value.input_tokens);
	const output = numberAt(value.completion_tokens) ?? numberAt(value.output_tokens);
	let input;
	let cacheRead = 0;
	let cacheWrite = 0;

	if (prompt !== undefined) {
		cacheRead =
			numberAt(value.prompt_tokens_details?.cached_tokens) ??
			numberAt(value.prompt_cache_hit_tokens) ??
			numberAt(value.cached_tokens) ??
			0;
		cacheWrite = numberAt(value.prompt_tokens_details?.cache_write_tokens) ?? 0;
		input = Math.max(0, prompt - cacheRead - cacheWrite);
	} else if (rawInput !== undefined) {
		const anthropic = value.cache_read_input_tokens !== undefined || value.cache_creation_input_tokens !== undefined;
		if (anthropic) {
			cacheRead = numberAt(value.cache_read_input_tokens) ?? 0;
			cacheWrite = numberAt(value.cache_creation_input_tokens) ?? 0;
			input = rawInput;
		} else {
			cacheRead = numberAt(value.input_tokens_details?.cached_tokens) ?? numberAt(value.cached_tokens) ?? 0;
			cacheWrite = numberAt(value.input_tokens_details?.cache_write_tokens) ?? 0;
			input = Math.max(0, rawInput - cacheRead - cacheWrite);
		}
	}

	const anyCache = cacheRead !== 0 || cacheWrite !== 0;
	if (input === undefined && output === undefined && !anyCache) return null;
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

function costOf(registry, modelId, tokens) {
	if (!modelId || !registry) return null;
	let model = null;
	try {
		if (typeof registry.find === "function") model = registry.find(COMMANDCODE_PROVIDER, modelId);
		else if (typeof registry.getModel === "function") model = registry.getModel(COMMANDCODE_PROVIDER, modelId);
	} catch {
		return null;
	}
	if (!model?.cost) return null;
	try {
		const usage = {
			...tokens,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		calculateCost(model, usage);
		const cost = Number(usage.cost.total);
		return Number.isFinite(cost) ? Math.round(cost * 1e6) / 1e6 : null;
	} catch {
		return null;
	}
}
