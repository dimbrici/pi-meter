// Property tests for the proxy rules R9, R11, R14, R15 and R16 in docs/SPEC.md.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import factory from "../extensions/meter.ts";
import { meterOf, recordMeter } from "../lib/meter.mjs";
import { DEFAULT_COMMANDCODE_API_BASE, readProxyLog, startProxy } from "../lib/proxy.mjs";
import { forAllAsync, gen } from "./property.mjs";

const ROOT = mkdtempSync(join(tmpdir(), "pi-meter-proxy-property-"));
after(() => rmSync(ROOT, { recursive: true, force: true }));

let caseNumber = 0;
function tempDir(label) {
	const dir = join(ROOT, `${label}-${caseNumber++}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

async function serve(handler) {
	const sockets = new Set();
	const server = http.createServer(handler);
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});
	const address = server.address();
	return {
		url: `http://127.0.0.1:${address.port}`,
		async close() {
			for (const socket of sockets) socket.destroy();
			await new Promise((resolve) => server.close(() => resolve()));
		},
	};
}

function request(url, { method = "GET", headers = {}, body } = {}) {
	return new Promise((resolve, reject) => {
		const req = http.request(url, { method, headers, agent: false }, (res) => {
			const chunks = [];
			res.on("data", (chunk) => chunks.push(chunk));
			res.on("end", () =>
				resolve({
					status: res.statusCode,
					headers: res.headers,
					body: Buffer.concat(chunks),
				}),
			);
		});
		req.on("error", reject);
		if (body !== undefined) req.write(body);
		req.end();
	});
}

async function waitFor(check, timeout = 2000) {
	const end = Date.now() + timeout;
	while (Date.now() < end) {
		const value = await check();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("condition did not become true");
}

async function withEnv(fn) {
	const saved = { ...process.env };
	try {
		return await fn();
	} finally {
		for (const key of Object.keys(process.env)) {
			if (!(key in saved)) delete process.env[key];
		}
		for (const [key, value] of Object.entries(saved)) process.env[key] = value;
	}
}

function applyEnv(env) {
	for (const key of Object.keys(process.env)) {
		if (!(key in env)) delete process.env[key];
	}
	for (const [key, value] of Object.entries(env)) process.env[key] = value;
}

function changedEnv(before) {
	const keys = new Set([...Object.keys(before), ...Object.keys(process.env)]);
	return [...keys].filter((key) => before[key] !== process.env[key]).sort();
}

function ctxOf(cwd) {
	return {
		cwd,
		sessionManager: { getSessionId: () => "r12-property", getEntries: () => [], getSessionName: () => "r12" },
	};
}

const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";
const wordGen =
	(min = 8, max = 32) =>
	(rand) => {
		const length = min + Math.floor(rand() * (max - min + 1));
		let value = "";
		for (let i = 0; i < length; i += 1) value += alphabet[Math.floor(rand() * alphabet.length)];
		return value;
	};

const pairsGen = gen.array(gen.pick(["a", "b", "c", "d", "e"]), 8);

test("R9 property: method, path, headers, body, status, reply headers and reply bytes pass through unchanged", async () => {
	const seen = [];
	let current = null;
	const upstream = await serve((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			seen.push({
				method: req.method,
				path: req.url,
				headers: { ...req.headers },
				body: Buffer.concat(chunks),
			});
			res.setHeader("x-reply", current.replyHeader);
			res.setHeader("content-type", "application/octet-stream");
			res.writeHead(current.status);
			res.end(Buffer.from(current.replyBytes.map((item) => item.charCodeAt(0))));
		});
	});
	const dir = tempDir("r9");
	const proxy = await startProxy({
		env: { COMMANDCODE_API_BASE: upstream.url },
		logFile: join(dir, "proxy.jsonl"),
		sessionId: "s-r9",
	});
	try {
		const caseGen = gen.record({
			method: gen.pick(["POST", "PUT", "PATCH"]),
			pathWord: wordGen(3, 12),
			queryWord: wordGen(3, 12),
			headerName: wordGen(3, 12),
			headerValue: wordGen(3, 20),
			reqBytes: pairsGen,
			status: gen.pick([200, 201, 400, 404, 418, 500]),
			replyHeader: wordGen(3, 20),
			replyBytes: pairsGen,
		});
		await forAllAsync(
			caseGen,
			async (value) => {
				const path = `/${value.pathWord}/${value.headerName}?q=${value.queryWord}`;
				const requestBody = Buffer.from(value.reqBytes.map((item) => item.charCodeAt(0)));
				const before = seen.length;
				current = value;
				const response = await request(`${proxy.origin}${path}`, {
					method: value.method,
					headers: { [value.headerName]: value.headerValue },
					body: requestBody,
				});
				assert.equal(seen.length, before + 1);
				const got = seen.at(-1);
				assert.equal(got.method, value.method);
				assert.equal(got.path, path);
				assert.equal(got.headers[value.headerName.toLowerCase()], value.headerValue);
				assert.equal(got.headers.host, new URL(upstream.url).host);
				assert.deepEqual(got.body, requestBody);
				assert.equal(response.status, value.status);
				assert.equal(response.headers["x-reply"], value.replyHeader);
				assert.deepEqual(response.body, Buffer.from(value.replyBytes.map((item) => item.charCodeAt(0))));
			},
			{ runs: 12 },
		);
	} finally {
		await proxy.close();
		await upstream.close();
	}
});

test("R11 property: the proxy log holds no keys, headers or message text", async () => {
	const dir = tempDir("r11");
	const logFile = join(dir, "proxy.jsonl");
	const upstream = await serve((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			const text = Buffer.concat(chunks).toString("utf8");
			let reply = "";
			try {
				reply = JSON.parse(text)?.reply ?? "";
			} catch {}
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ message: reply, usage: { prompt_tokens: 3, completion_tokens: 2 } }));
		});
	});
	const proxy = await startProxy({
		env: { COMMANDCODE_API_BASE: upstream.url },
		logFile,
		sessionId: "s-r11",
	});
	try {
		const caseGen = gen.record({
			apiKey: wordGen(12, 32),
			headerName: wordGen(3, 12),
			headerValue: wordGen(12, 32),
			prompt: wordGen(12, 40),
			reply: wordGen(12, 40),
			model: wordGen(4, 12),
		});
		let run = 0;
		await forAllAsync(
			caseGen,
			async (value) => {
				const sessionId = `r11-${run++}`;
				proxy.setSessionId(sessionId);
				const before = readProxyLog(logFile).length;
				await request(`${proxy.origin}/v1/chat/completions`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${value.apiKey}`,
						"x-api-key": value.apiKey,
						[`x-${value.headerName}`]: value.headerValue,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						model: value.model,
						messages: [{ role: "user", content: value.prompt }],
						reply: value.reply,
					}),
				});
				await waitFor(() => readProxyLog(logFile).length === before + 1);
				const text = readFileSync(logFile, "utf8");
				for (const secret of [value.apiKey, value.headerName, value.headerValue, value.prompt, value.reply]) {
					assert.equal(text.includes(secret), false, `log leaked ${secret}`);
				}
				const line = readProxyLog(logFile).at(-1);
				assert.equal(line.sessionId, sessionId);
				assert.equal(line.provider, "commandcode");
				assert.equal(line.model, value.model);
			},
			{ runs: 20 },
		);
	} finally {
		await proxy.close();
		await upstream.close();
	}
});

test("R14 property: token counts follow pi's meaning and cost uses pi's price table", async () => {
	const dir = tempDir("r14");
	const logFile = join(dir, "proxy.jsonl");
	let current = null;
	const upstream = await serve((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			res.setHeader("content-type", current.contentType);
			res.end(current.body);
		});
	});
	const proxy = await startProxy({
		env: { COMMANDCODE_API_BASE: upstream.url },
		logFile,
		sessionId: "s-r14",
	});
	try {
		const caseGen = (rand) => {
			const input = Math.floor(rand() * 2000);
			const output = Math.floor(rand() * 1000);
			const cacheRead = Math.floor(rand() * 800);
			const cacheWrite = Math.floor(rand() * 400);
			const rates = {
				input: 1 + Math.floor(rand() * 50000),
				output: 1 + Math.floor(rand() * 50000),
				cacheRead: 1 + Math.floor(rand() * 50000),
				cacheWrite: 1 + Math.floor(rand() * 50000),
			};
			const style = ["chat", "responses", "anthropic", "anthropic-stream"][Math.floor(rand() * 4)];
			const model = `model-${Math.floor(rand() * 100000)}`;
			return { input, output, cacheRead, cacheWrite, rates, style, model };
		};
		let run = 0;
		await forAllAsync(
			caseGen,
			async (value) => {
				const sessionId = `r14-${run++}`;
				proxy.setSessionId(sessionId);
				let usage;
				if (value.style === "anthropic-stream") {
					current = {
						contentType: "text/event-stream",
						body:
							`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: value.input, output_tokens: 1, cache_read_input_tokens: value.cacheRead, cache_creation_input_tokens: value.cacheWrite } } })}\n\n` +
							`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: value.output } })}\n\n`,
					};
				} else {
					if (value.style === "chat") {
						usage = {
							prompt_tokens: value.input + value.cacheRead + value.cacheWrite,
							completion_tokens: value.output,
							prompt_tokens_details: {
								cached_tokens: value.cacheRead,
								cache_write_tokens: value.cacheWrite,
							},
						};
					} else if (value.style === "responses") {
						usage = {
							input_tokens: value.input + value.cacheRead + value.cacheWrite,
							output_tokens: value.output,
							input_tokens_details: {
								cached_tokens: value.cacheRead,
								cache_write_tokens: value.cacheWrite,
							},
						};
					} else {
						usage = {
							input_tokens: value.input,
							output_tokens: value.output,
							cache_read_input_tokens: value.cacheRead,
							cache_creation_input_tokens: value.cacheWrite,
						};
					}
					current = { contentType: "application/json", body: JSON.stringify({ usage }) };
				}
				proxy.setModelRegistry({
					find(provider, modelId) {
						assert.equal(provider, "commandcode");
						if (modelId !== value.model) return undefined;
						return { provider, id: modelId, cost: value.rates };
					},
				});
				const before = readProxyLog(logFile).length;
				await request(`${proxy.origin}/v1/messages`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ model: value.model }),
				});
				await waitFor(() => readProxyLog(logFile).length === before + 1);
				const line = readProxyLog(logFile).at(-1);
				assert.equal(line.model, value.model);
				assert.equal(line.input, value.input);
				assert.equal(line.output, value.output);
				assert.equal(line.cacheRead, value.cacheRead);
				assert.equal(line.cacheWrite, value.cacheWrite);
				assert.equal(line.totalTokens, value.input + value.output + value.cacheRead + value.cacheWrite);
				const expected =
					(value.input * value.rates.input +
						value.output * value.rates.output +
						value.cacheRead * value.rates.cacheRead +
						value.cacheWrite * value.rates.cacheWrite) /
					1e6;
				assert.equal(line.cost, Math.round(expected * 1e6) / 1e6);
			},
			{ runs: 30 },
		);
	} finally {
		await proxy.close();
		await upstream.close();
	}
});

test("R15 property: a call with no usage has unknown cost, never zero", async () => {
	const dir = tempDir("r15");
	const logFile = join(dir, "proxy.jsonl");
	let current = null;
	const upstream = await serve((req, res) => {
		req.resume();
		req.on("end", () => {
			res.setHeader("content-type", current.contentType);
			res.end(current.body);
		});
	});
	const proxy = await startProxy({
		env: { COMMANDCODE_API_BASE: upstream.url },
		logFile,
		sessionId: "s-r15",
	});
	try {
		const bodyGen = gen.pick([
			() => ({ contentType: "application/json", body: JSON.stringify({ id: "x", choices: [] }) }),
			() => ({ contentType: "application/json", body: JSON.stringify({ usage: {} }) }),
			() => ({ contentType: "text/plain", body: "no usage here" }),
			() => ({
				contentType: "text/event-stream",
				body: 'data: {"delta":"hello"}\n\ndata: {"done":true}\n\n',
			}),
		]);
		proxy.setModelRegistry({
			find(provider, modelId) {
				return { provider, id: modelId, cost: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 } };
			},
		});
		let run = 0;
		await forAllAsync(
			bodyGen,
			async (value) => {
				current = value();
				proxy.setSessionId(`r15-${run++}`);
				const before = readProxyLog(logFile).length;
				await request(`${proxy.origin}/v1/chat/completions`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ model: "m" }),
				});
				await waitFor(() => readProxyLog(logFile).length === before + 1);
				const line = readProxyLog(logFile).at(-1);
				assert.equal(line.cost, null);
				assert.notEqual(line.cost, 0);
				assert.equal(line.usageKnown, false);
			},
			{ runs: 24 },
		);
	} finally {
		await proxy.close();
		await upstream.close();
	}
});

test("R16 stored entries without a provider match proxy calls one to one", async () => {
	const dir = tempDir("r16-no-provider");
	const usage = (input, output, cacheRead = 0, cacheWrite = 0) => ({
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { total: 0 },
	});
	const entries = [
		{ type: "message", message: { role: "assistant", provider: "commandcode", model: "m", usage: usage(10, 2) } },
		{ type: "message", message: { role: "toolResult", toolCallId: "t1", usage: usage(5, 1) } },
		{ type: "compaction", timestamp: 1, usage: usage(7, 3, 2, 1) },
		{ type: "branch_summary", id: "b1", timestamp: 2, usage: usage(8, 4) },
		{ type: "usage", timestamp: 3, usage: usage(6, 2) },
	];
	const call = (input, output, cacheRead = 0, cacheWrite = 0) => ({
		provider: "commandcode",
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: null,
		usageKnown: true,
	});
	const record = recordMeter({
		file: join(dir, "records.jsonl"),
		entries,
		session: "s-r16-no-provider",
		agent: "a",
		cwd: dir,
		proxyCalls: [call(10, 2), call(5, 1), call(7, 3, 2, 1), call(8, 4), call(6, 2), call(99, 9, 9, 9)],
	});
	assert.equal(record.proxy.calls, 6);
	assert.equal(record.proxy.notRecordedByPi.calls, 1);
	assert.equal(record.proxy.notRecordedByPi.input, 99);
	assert.equal(record.proxy.notRecordedByPi.output, 9);
});

test("R12 property: parent records its proxy and original, child off restores, child on uses its own proxy, across a child of a child", async () => {
	const real = "https://real.example/provider/v1";
	const settingsGen = (rand) => ({
		parentBase: rand() < 0.5 ? null : real,
		childProxy: rand() < 0.5 ? "1" : "0",
		grandchildProxy: rand() < 0.5 ? "1" : "0",
	});
	let run = 0;
	await withEnv(async () => {
		await forAllAsync(
			settingsGen,
			async (value) => {
				const dir = tempDir(`r12-prop-${run++}`);
				const ctx = ctxOf(dir);
				const expectedOriginal = value.parentBase ?? "";
				const expectedUpstream = value.parentBase ?? DEFAULT_COMMANDCODE_API_BASE;
				const loadSync = () => {
					const handlers = {};
					const ready = factory({
						on(name, handler) {
							handlers[name] = handler;
						},
					});
					return { ready, handlers };
				};

				for (const key of [
					"PI_METER_CONFIG",
					"PI_METER_SPANS_DIR",
					"PI_METER_PROXY",
					"PI_METER_PROXY_UPSTREAM",
					"PI_METER_PROXY_BASE",
					"PI_METER_PROXY_ORIGINAL_BASE",
					"COMMANDCODE_API_BASE",
				]) {
					delete process.env[key];
				}
				process.env.PI_METER_DIR = dir;
				process.env.HOME = dir;
				if (value.parentBase !== null) process.env.COMMANDCODE_API_BASE = value.parentBase;
				process.env.PI_METER_PROXY = "1";

				let parent;
				let childEnv;
				let parentProxy;
				try {
					parent = loadSync();
					await parent.ready;
					parentProxy = process.env.COMMANDCODE_API_BASE;
					assert.notEqual(parentProxy, value.parentBase);
					assert.equal(process.env.PI_METER_PROXY_BASE, parentProxy);
					assert.equal(process.env.PI_METER_PROXY_ORIGINAL_BASE, expectedOriginal);
					assert.equal(process.env.PI_METER_PROXY_UPSTREAM, expectedUpstream);
					childEnv = { ...process.env };
				} finally {
					if (parent?.ready) await parent.ready;
					if (parent?.handlers.session_shutdown) await parent.handlers.session_shutdown({}, ctx);
				}

				applyEnv({ ...childEnv, PI_METER_PROXY: value.childProxy });
				const beforeChild = { ...process.env };
				let child;
				let childProxy;
				let grandchildEnv;
				try {
					child = loadSync();
					if (value.childProxy === "0") {
						assert.equal("COMMANDCODE_API_BASE" in process.env, value.parentBase !== null);
						assert.equal(process.env.COMMANDCODE_API_BASE, value.parentBase ?? undefined);
						assert.deepEqual(changedEnv(beforeChild), ["COMMANDCODE_API_BASE"]);
					}
					await child.ready;
					childProxy = process.env.COMMANDCODE_API_BASE;
					if (value.childProxy === "1") {
						assert.notEqual(childProxy, parentProxy);
						assert.notEqual(childProxy, value.parentBase);
						assert.equal(process.env.PI_METER_PROXY_BASE, childProxy);
						assert.equal(process.env.PI_METER_PROXY_ORIGINAL_BASE, expectedOriginal);
						assert.equal(process.env.PI_METER_PROXY_UPSTREAM, expectedUpstream);
					}
					grandchildEnv = { ...process.env };
				} finally {
					if (child?.ready) await child.ready;
					if (value.childProxy === "1" && child?.handlers.session_shutdown) {
						await child.handlers.session_shutdown({}, ctx);
					}
				}

				applyEnv({ ...grandchildEnv, PI_METER_PROXY: value.grandchildProxy });
				const beforeGrand = { ...process.env };
				let grand;
				try {
					grand = loadSync();
					if (value.grandchildProxy === "0") {
						assert.equal("COMMANDCODE_API_BASE" in process.env, value.parentBase !== null);
						assert.equal(process.env.COMMANDCODE_API_BASE, value.parentBase ?? undefined);
						assert.deepEqual(changedEnv(beforeGrand), value.childProxy === "1" ? ["COMMANDCODE_API_BASE"] : []);
					}
					await grand.ready;
					if (value.grandchildProxy === "1") {
						const grandProxy = process.env.COMMANDCODE_API_BASE;
						assert.notEqual(grandProxy, parentProxy);
						if (value.childProxy === "1") assert.notEqual(grandProxy, childProxy);
						assert.equal(process.env.PI_METER_PROXY_BASE, grandProxy);
						assert.equal(process.env.PI_METER_PROXY_ORIGINAL_BASE, expectedOriginal);
						assert.equal(process.env.PI_METER_PROXY_UPSTREAM, expectedUpstream);
					}
				} finally {
					if (grand?.ready) await grand.ready;
					if (value.grandchildProxy === "1" && grand?.handlers.session_shutdown) {
						await grand.handlers.session_shutdown({}, ctx);
					}
				}
			},
			{ runs: 24 },
		);
	});
});

test("R16 property: recorded totals stay unchanged and not-recorded proxy calls match one to one by provider", async () => {
	const dir = tempDir("r16");
	const file = join(dir, "records.jsonl");
	const countsGen = gen.record({
		input: gen.int(0, 4),
		output: gen.int(0, 4),
		cacheRead: gen.int(0, 3),
		cacheWrite: gen.int(0, 3),
	});
	const storedGen = gen.array(
		gen.record({
			provider: gen.pick(["commandcode", "commandcode", "other"]),
			kind: gen.pick(["assistant", "toolResult", "usage", "compaction", "branch_summary"]),
			counts: countsGen,
			cost: gen.int(0, 500_000),
		}),
		6,
	);
	const callGen = gen.record({
		provider: gen.pick(["commandcode", "commandcode", "other"]),
		counts: countsGen,
		usageKnown: gen.pick([true, true, false]),
		cost: gen.pick([0, 0.001, 0.25, null]),
	});
	const callsGen = gen.array(callGen, 6);
	const caseGen = gen.record({ stored: storedGen, calls: callsGen });

	function entryOf(stored, index) {
		const usage = {
			input: stored.counts.input,
			output: stored.counts.output,
			cacheRead: stored.counts.cacheRead,
			cacheWrite: stored.counts.cacheWrite,
			totalTokens: stored.counts.input + stored.counts.output + stored.counts.cacheRead + stored.counts.cacheWrite,
			cost: { total: stored.cost / 1e6 },
		};
		const timestamp = Date.parse("2026-01-01T00:00:00.000Z") + index * 1000;
		if (stored.kind === "assistant") {
			return {
				type: "message",
				timestamp,
				message: { role: stored.kind, provider: stored.provider, model: "m", usage },
			};
		}
		if (stored.kind === "toolResult") {
			return { type: "message", timestamp, message: { role: stored.kind, toolCallId: "t1", usage } };
		}
		return { type: stored.kind, timestamp, usage };
	}

	function storedProvider(stored) {
		return stored.kind === "assistant" ? stored.provider : null;
	}

	function callOf(call) {
		if (!call.usageKnown) {
			return {
				provider: call.provider,
				input: null,
				output: null,
				cacheRead: null,
				cacheWrite: null,
				totalTokens: null,
				cost: null,
				usageKnown: false,
			};
		}
		return {
			provider: call.provider,
			input: call.counts.input,
			output: call.counts.output,
			cacheRead: call.counts.cacheRead,
			cacheWrite: call.counts.cacheWrite,
			totalTokens: call.counts.input + call.counts.output + call.counts.cacheRead + call.counts.cacheWrite,
			cost: call.cost,
			usageKnown: true,
		};
	}

	function summarize(calls) {
		const result = {
			calls: calls.length,
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: 0,
			unknownCost: 0,
		};
		for (const call of calls) {
			result.input += typeof call.input === "number" ? call.input : 0;
			result.output += typeof call.output === "number" ? call.output : 0;
			result.cacheRead += typeof call.cacheRead === "number" ? call.cacheRead : 0;
			result.cacheWrite += typeof call.cacheWrite === "number" ? call.cacheWrite : 0;
			result.totalTokens += typeof call.totalTokens === "number" ? call.totalTokens : 0;
			if (typeof call.cost === "number") result.cost += call.cost;
			else result.unknownCost += 1;
		}
		result.cost = Math.round(result.cost * 1e6) / 1e6;
		return result;
	}

	let run = 0;
	await forAllAsync(
		caseGen,
		async (value) => {
			const entries = value.stored.map(entryOf);
			const calls = value.calls.map(callOf);
			const available = new Map();
			const wildcard = new Map();
			for (const item of value.stored) {
				const key = `${item.counts.input}:${item.counts.output}:${item.counts.cacheRead}:${item.counts.cacheWrite}`;
				const provider = storedProvider(item);
				const target = provider === null ? wildcard : (available.get(provider) ?? new Map());
				target.set(key, (target.get(key) ?? 0) + 1);
				if (provider !== null) available.set(provider, target);
			}
			const expectedMissing = [];
			for (const call of calls) {
				if (!call.usageKnown) {
					expectedMissing.push(call);
					continue;
				}
				const key = `${call.input}:${call.output}:${call.cacheRead}:${call.cacheWrite}`;
				const bucket = available.get(call.provider);
				let left = bucket?.get(key) ?? 0;
				if (left > 0) bucket.set(key, left - 1);
				else {
					left = wildcard.get(key) ?? 0;
					if (left > 0) wildcard.set(key, left - 1);
					else expectedMissing.push(call);
				}
			}
			const session = `r16-${run++}`;
			const record = recordMeter({
				file,
				entries,
				session,
				agent: session,
				cwd: dir,
				now: new Date(Date.parse("2026-06-01T00:00:00.000Z")),
				proxyCalls: calls,
			});
			const base = meterOf(entries);
			const baseFigures = ["calls", "input", "output", "cacheRead", "cacheWrite", "totalTokens", "cost"];
			if (calls.length === 0 && baseFigures.every((key) => base[key] === 0)) {
				assert.equal(record, null);
				return;
			}
			assert.ok(record);
			assert.equal(record.calls, base.calls);
			assert.equal(record.input, base.input);
			assert.equal(record.output, base.output);
			assert.equal(record.cacheRead, base.cacheRead);
			assert.equal(record.cacheWrite, base.cacheWrite);
			assert.equal(record.totalTokens, base.totalTokens);
			assert.equal(record.cost, base.cost);
			if (calls.length === 0) {
				assert.equal(record.proxy, undefined);
			} else {
				assert.deepEqual(record.proxy, {
					...summarize(calls),
					notRecordedByPi: summarize(expectedMissing),
				});
			}
		},
		{ runs: 50 },
	);
});
