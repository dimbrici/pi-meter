// Rule tests for the opt-in proxy (docs/SPEC.md R6 to R19).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";

import factory from "../extensions/meter.ts";
import { proxyEnabled, readProxyLog, startProxy } from "../lib/proxy.mjs";

const ROOT = mkdtempSync(join(tmpdir(), "pi-meter-proxy-"));
after(() => rmSync(ROOT, { recursive: true, force: true }));

let caseNumber = 0;
function tempDir(label) {
	const dir = join(ROOT, `${label}-${caseNumber++}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

function isolate(label = "env") {
	const dir = tempDir(label);
	process.env.HOME = join(dir, "home");
	process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
	mkdirSync(process.env.HOME, { recursive: true });
	mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
	for (const key of [
		"PI_METER_CONFIG",
		"PI_METER_DIR",
		"PI_METER_SPANS_DIR",
		"PI_METER_PROXY",
		"PI_METER_PROXY_UPSTREAM",
		"PI_METER_PROXY_BASE",
		"PI_METER_PROXY_ORIGINAL_BASE",
		"PI_METER_PROXY_LOG",
		"COMMANDCODE_API_BASE",
		"HTTP_PROXY",
		"HTTPS_PROXY",
		"http_proxy",
		"https_proxy",
	]) {
		delete process.env[key];
	}
	return dir;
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

function changedEnv(before) {
	const keys = new Set([...Object.keys(before), ...Object.keys(process.env)]);
	return [...keys].filter((key) => before[key] !== process.env[key]).sort();
}

async function listen(server, host = "127.0.0.1") {
	await new Promise((resolve, reject) => {
		const onError = (error) => {
			server.off("listening", onListening);
			reject(error);
		};
		const onListening = () => {
			server.off("error", onError);
			resolve();
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(0, host);
	});
	const address = server.address();
	return `http://${host}:${address.port}`;
}

async function serve(handler) {
	const sockets = new Set();
	const server = http.createServer(handler);
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	const url = await listen(server);
	return {
		server,
		url,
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
					statusMessage: res.statusMessage,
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

async function loadExtension() {
	const handlers = {};
	const tools = [];
	const pi = {
		on(name, handler) {
			handlers[name] = handler;
		},
		registerTool(tool) {
			tools.push(tool);
		},
	};
	const ready = factory(pi);
	if (ready && typeof ready.then === "function") await ready;
	return { handlers, tools };
}

function ctxOf({ id = "session-1", cwd, entries = [], model, modelRegistry, notify, name } = {}) {
	return {
		cwd: cwd ?? tempDir("cwd"),
		model,
		modelRegistry,
		ui: notify ? { notify } : undefined,
		sessionManager: {
			getSessionId: () => id,
			getEntries: () => entries,
			getSessionName: () => name ?? `session-${id}`,
		},
	};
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

test("R6 with the proxy on only the proxy variables change while it runs", async () => {
	await withEnv(async () => {
		const dir = isolate("r6");
		process.env.PI_METER_DIR = dir;
		const paths = [];
		const upstream = await serve((req, res) => {
			paths.push(req.url);
			res.setHeader("content-type", "text/plain");
			res.end("upstream-ok");
		});
		try {
			process.env.PI_METER_PROXY = "1";
			process.env.COMMANDCODE_API_BASE = `${upstream.url}/provider/v1`;
			process.env.OTHER_PROVIDER_BASE = "keep-me";
			const before = { ...process.env };
			const ext = await loadExtension();
			const proxyBase = process.env.COMMANDCODE_API_BASE;
			assert.notEqual(proxyBase, before.COMMANDCODE_API_BASE);
			assert.equal(new URL(proxyBase).hostname, "127.0.0.1");
			assert.equal(process.env.PI_METER_PROXY_UPSTREAM, before.COMMANDCODE_API_BASE);
			assert.equal(process.env.PI_METER_PROXY_BASE, proxyBase);
			assert.equal(process.env.PI_METER_PROXY_ORIGINAL_BASE, before.COMMANDCODE_API_BASE);
			assert.deepEqual(changedEnv(before), [
				"COMMANDCODE_API_BASE",
				"PI_METER_PROXY_BASE",
				"PI_METER_PROXY_ORIGINAL_BASE",
				"PI_METER_PROXY_UPSTREAM",
			]);

			const response = await request(`${proxyBase}/hello`);
			assert.equal(response.body.toString(), "upstream-ok");
			assert.deepEqual(paths, ["/provider/v1/hello"]);

			await ext.handlers.session_shutdown({}, ctxOf({ cwd: dir }));
			assert.equal(process.env.COMMANDCODE_API_BASE, before.COMMANDCODE_API_BASE);
			assert.equal(process.env.PI_METER_PROXY_UPSTREAM, undefined);
			assert.equal(process.env.PI_METER_PROXY_BASE, undefined);
			assert.equal(process.env.PI_METER_PROXY_ORIGINAL_BASE, undefined);
		} finally {
			await upstream.close();
		}
	});
});

test("R7 proxy is off unless PI_METER_PROXY is 1", async () => {
	for (const value of [undefined, "", "0", "true"]) {
		await withEnv(async () => {
			const dir = isolate(`r7-${value ?? "unset"}`);
			process.env.PI_METER_DIR = dir;
			process.env.COMMANDCODE_API_BASE = "http://127.0.0.1:1/direct/v1";
			if (value !== undefined) process.env.PI_METER_PROXY = value;
			const before = { ...process.env };
			const ext = await loadExtension();
			assert.deepEqual(changedEnv(before), []);
			assert.equal(process.env.PI_METER_PROXY_UPSTREAM, undefined);
			assert.equal(existsSync(join(dir, "proxy.jsonl")), false);
			assert.equal(proxyEnabled({}), false);
			assert.equal(proxyEnabled({ PI_METER_PROXY: "1" }), true);
			assert.ok(ext.handlers.session_start);
		});
	}
});

test("R8 a proxy server that cannot start leaves COMMANDCODE_API_BASE on the direct path", async () => {
	await withEnv(async () => {
		const blocker = await serve(() => {});
		const env = { COMMANDCODE_API_BASE: "http://127.0.0.1:1/real/v1" };
		const port = Number(new URL(blocker.url).port);
		try {
			await assert.rejects(() => startProxy({ env, port, logFile: join(tempDir("r8"), "proxy.jsonl") }));
			assert.equal(env.COMMANDCODE_API_BASE, "http://127.0.0.1:1/real/v1");
			assert.equal("PI_METER_PROXY_UPSTREAM" in env, false);
		} finally {
			await blocker.close();
		}

		const dir = isolate("r8-ext");
		process.env.PI_METER_DIR = dir;
		process.env.PI_METER_PROXY = "1";
		process.env.PI_METER_PROXY_UPSTREAM = "not a url";
		const beforeBase = process.env.COMMANDCODE_API_BASE;
		const ext = await loadExtension();
		assert.equal(process.env.COMMANDCODE_API_BASE, beforeBase);
		assert.equal(process.env.PI_METER_PROXY_UPSTREAM, "not a url");
		assert.ok(ext.handlers.session_start);
		await ext.handlers.session_shutdown({}, undefined);
	});
});

test("R9 requests and replies pass through unchanged and arrive as they are sent", async () => {
	await withEnv(async () => {
		const dir = isolate("r9");
		const received = [];
		let slowEndedAt = 0;
		const upstream = await serve((req, res) => {
			const chunks = [];
			req.on("data", (chunk) => chunks.push(chunk));
			req.on("end", () => {
				received.push({
					method: req.method,
					url: req.url,
					headers: { ...req.headers },
					body: Buffer.concat(chunks),
				});
				if (req.url === "/slow") {
					res.writeHead(200, { "content-type": "text/plain" });
					res.write("first-chunk");
					setTimeout(() => {
						slowEndedAt = Date.now();
						res.end("second-chunk");
					}, 150);
				} else {
					res.setHeader("x-upstream", "kept");
					res.setHeader("set-cookie", ["a=1", "b=2"]);
					res.setHeader("content-type", "application/octet-stream");
					res.writeHead(207, "Multi-Status");
					res.end(Buffer.from([0, 1, 2, 254, 255]));
				}
			});
		});
		const env = { COMMANDCODE_API_BASE: upstream.url };
		const proxy = await startProxy({ env, logFile: join(dir, "proxy.jsonl"), sessionId: "s9" });
		try {
			const body = Buffer.from([9, 8, 7, 0, 255]);
			const response = await request(`${proxy.origin}/alpha/beta?q=1`, {
				method: "PATCH",
				headers: { "x-custom": "value-1", "x-second": "value-2", authorization: "Bearer secret-key" },
				body,
			});
			assert.equal(received.length, 1);
			assert.equal(received[0].method, "PATCH");
			assert.equal(received[0].url, "/alpha/beta?q=1");
			assert.equal(received[0].headers["x-custom"], "value-1");
			assert.equal(received[0].headers["x-second"], "value-2");
			assert.equal(received[0].headers.host, new URL(upstream.url).host);
			assert.equal(received[0].headers.authorization, "Bearer secret-key");
			assert.deepEqual(received[0].body, body);
			assert.equal(response.status, 207);
			assert.equal(response.headers["x-upstream"], "kept");
			assert.deepEqual(response.headers["set-cookie"], ["a=1", "b=2"]);
			assert.deepEqual(response.body, Buffer.from([0, 1, 2, 254, 255]));

			let firstChunkAt = 0;
			const chunks = [];
			await new Promise((resolve, reject) => {
				const req = http.request(`${proxy.origin}/slow`, { agent: false }, (res) => {
					res.on("data", (chunk) => {
						if (!firstChunkAt) firstChunkAt = Date.now();
						chunks.push(chunk);
					});
					res.on("end", resolve);
				});
				req.on("error", reject);
				req.end();
			});
			assert.equal(Buffer.concat(chunks).toString(), "first-chunksecond-chunk");
			assert.ok(firstChunkAt > 0 && slowEndedAt > 0);
			assert.ok(firstChunkAt < slowEndedAt, "first chunk must arrive before the upstream finishes");
		} finally {
			await proxy.close();
			await upstream.close();
		}
	});
});

test("R9 when the caller gives up the proxy cancels the upstream request", async () => {
	await withEnv(async () => {
		const dir = isolate("r9-abort");
		let started = false;
		let cancelled = false;
		const upstream = await serve((req, res) => {
			res.writeHead(200, { "content-type": "text/plain" });
			res.write("started");
			started = true;
			res.on("close", () => {
				if (!res.writableEnded) cancelled = true;
			});
			req.on("aborted", () => {
				cancelled = true;
			});
		});
		const env = { COMMANDCODE_API_BASE: upstream.url };
		const proxy = await startProxy({ env, logFile: join(dir, "proxy.jsonl"), sessionId: "s-abort" });
		try {
			await new Promise((resolve) => {
				const req = http.request(`${proxy.origin}/v1/chat/completions`, { agent: false }, (res) => {
					res.once("data", () => {
						req.destroy();
						resolve();
					});
				});
				req.on("error", () => {});
				req.end();
			});
			await waitFor(() => started);
			await waitFor(() => cancelled);
		} finally {
			await proxy.close();
			await upstream.close();
		}
	});
});

test("R10 logging or parsing failures never break a call", async () => {
	await withEnv(async () => {
		const dir = isolate("r10");
		const upstream = await serve((req, res) => {
			req.resume();
			req.on("end", () => {
				res.setHeader("x-kept", "yes");
				res.writeHead(418, "Teapot");
				res.end("not a json reply");
			});
		});
		// The log path is a directory, so writing the log fails; the request and reply are also
		// not JSON, so parsing for metering fails.
		const proxy = await startProxy({
			env: { COMMANDCODE_API_BASE: upstream.url },
			logFile: dir,
			sessionId: "s10",
		});
		try {
			const response = await request(`${proxy.origin}/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "not json request",
			});
			assert.equal(response.status, 418);
			assert.equal(response.statusMessage, "Teapot");
			assert.equal(response.headers["x-kept"], "yes");
			assert.equal(response.body.toString(), "not a json reply");
		} finally {
			await proxy.close();
			await upstream.close();
		}
	});
});

test("R12 a child process gets its own proxy and a reload never proxies the proxy", async () => {
	await withEnv(async () => {
		const dir = isolate("r12");
		const realPaths = [];
		const real = await serve((req, res) => {
			realPaths.push(req.url);
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ via: "real", url: req.url }));
		});
		let parentHits = 0;
		const parentProxy = await serve((_req, res) => {
			parentHits += 1;
			res.end("parent");
		});
		try {
			const extensionUrl = pathToFileURL(join(process.cwd(), "extensions/meter.ts")).href;
			const script = `
				import factory from ${JSON.stringify(extensionUrl)};
				import http from "node:http";
				const handlers = {};
				await factory({ on(name, fn) { handlers[name] = fn; } });
				const ctx = {
					cwd: ${JSON.stringify(dir)},
					model: { provider: "other", id: "m", baseUrl: "http://example.test" },
					sessionManager: {
						getSessionId: () => "child-session",
						getEntries: () => [],
						getSessionName: () => "child",
					},
				};
				await handlers.session_start({}, ctx);
				const base = process.env.COMMANDCODE_API_BASE;
				const body = await new Promise((resolve, reject) => {
					const req = http.request(base + "/child/chat/completions", { agent: false }, (res) => {
						let text = "";
						res.on("data", (chunk) => { text += chunk; });
						res.on("end", () => resolve(text));
					});
					req.on("error", reject);
					req.end();
				});
				const upstream = process.env.PI_METER_PROXY_UPSTREAM;
				await handlers.session_shutdown({}, ctx);
				console.log(JSON.stringify({ base, body, upstream }));
			`;
			const child = await runChild(process.execPath, ["--input-type=module", "-e", script], {
				...process.env,
				PI_METER_PROXY: "1",
				PI_METER_PROXY_UPSTREAM: real.url,
				COMMANDCODE_API_BASE: parentProxy.url,
				PI_METER_DIR: join(dir, "child-meter"),
			});
			assert.equal(child.code, 0, child.stderr);
			const line = child.stdout.trim().split("\n").at(-1);
			const result = JSON.parse(line);
			assert.equal(result.upstream, real.url);
			assert.notEqual(result.base, parentProxy.url);
			assert.notEqual(result.base, real.url);
			assert.equal(JSON.parse(result.body).via, "real");
			assert.ok(realPaths.includes("/child/chat/completions"));
			assert.equal(parentHits, 0);
		} finally {
			await real.close();
			await parentProxy.close();
		}

		// Reload in the same process: the first load sets PI_METER_PROXY_UPSTREAM and points
		// COMMANDCODE_API_BASE at its own proxy. The second load must use the kept real upstream.
		const logFile = join(dir, "reload-proxy.jsonl");
		const real2Paths = [];
		const real2 = await serve((req, res) => {
			real2Paths.push(req.url);
			res.end("real2");
		});
		let ext1;
		let ext2;
		try {
			process.env.PI_METER_PROXY = "1";
			process.env.PI_METER_PROXY_LOG = logFile;
			process.env.COMMANDCODE_API_BASE = real2.url;
			const before = process.env.COMMANDCODE_API_BASE;
			ext1 = await loadExtension();
			const base1 = process.env.COMMANDCODE_API_BASE;
			assert.notEqual(base1, before);
			assert.equal(process.env.PI_METER_PROXY_UPSTREAM, before);
			await request(`${base1}/first/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model: "m" }),
			});
			const linesAfterFirst = readProxyLog(logFile).length;
			assert.equal(linesAfterFirst, 1);

			ext2 = await loadExtension();
			const base2 = process.env.COMMANDCODE_API_BASE;
			assert.notEqual(base2, base1);
			assert.equal(process.env.PI_METER_PROXY_UPSTREAM, before);
			await request(`${base2}/second/messages`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model: "m" }),
			});
			assert.equal(readProxyLog(logFile).length, linesAfterFirst + 1);
			assert.deepEqual(real2Paths, ["/first/chat/completions", "/second/messages"]);

			await ext2.handlers.session_shutdown({}, undefined);
			await ext1.handlers.session_shutdown({}, undefined);
			assert.equal(process.env.COMMANDCODE_API_BASE, before);
			assert.equal(process.env.PI_METER_PROXY_UPSTREAM, undefined);
		} finally {
			if (ext2) await ext2.handlers.session_shutdown({}, undefined);
			if (ext1) await ext1.handlers.session_shutdown({}, undefined);
			await real2.close();
		}
	});
});

test("R12 parent records its proxy address and real original, including was unset, and restores on close", async () => {
	await withEnv(async () => {
		for (const real of [undefined, "http://127.0.0.1:18123/provider/v1"]) {
			const dir = isolate(`r12-record-${real ? "set" : "unset"}`);
			process.env.PI_METER_DIR = dir;
			process.env.PI_METER_PROXY = "1";
			if (real !== undefined) process.env.COMMANDCODE_API_BASE = real;
			const ext = await loadExtension();
			const proxyBase = process.env.COMMANDCODE_API_BASE;
			assert.notEqual(proxyBase, real);
			assert.equal(process.env.PI_METER_PROXY_BASE, proxyBase);
			assert.equal(process.env.PI_METER_PROXY_ORIGINAL_BASE, real ?? "");
			await ext.handlers.session_shutdown({}, ctxOf({ cwd: dir }));
			assert.equal(process.env.PI_METER_PROXY_BASE, undefined);
			assert.equal(process.env.PI_METER_PROXY_ORIGINAL_BASE, undefined);
			assert.equal("COMMANDCODE_API_BASE" in process.env, real !== undefined);
			assert.equal(process.env.COMMANDCODE_API_BASE, real);
		}
	});
});

test("R12 proxy off restores a recorded parent proxy address at load time and never touches a user address", async () => {
	await withEnv(async () => {
		const parentBase = "http://127.0.0.1:19101/provider/v1";
		const real = "https://real.example/provider/v1";

		const loadSync = (env) => {
			for (const key of Object.keys(process.env)) {
				if (!(key in env)) delete process.env[key];
			}
			for (const [key, value] of Object.entries(env)) process.env[key] = value;
			const handlers = {};
			const ready = factory({
				on(name, handler) {
					handlers[name] = handler;
				},
			});
			return { ready, handlers };
		};

		const childEnv = {
			...process.env,
			PI_METER_PROXY: "0",
			PI_METER_PROXY_BASE: parentBase,
			PI_METER_PROXY_ORIGINAL_BASE: real,
			PI_METER_PROXY_UPSTREAM: real,
			COMMANDCODE_API_BASE: parentBase,
		};
		const beforeChild = { ...childEnv };
		const child = loadSync(childEnv);
		assert.equal(process.env.COMMANDCODE_API_BASE, real, "restored before the factory returns");
		assert.deepEqual(changedEnv(beforeChild), ["COMMANDCODE_API_BASE"]);
		await child.ready;

		const unsetChildEnv = {
			...process.env,
			PI_METER_PROXY: "0",
			PI_METER_PROXY_BASE: parentBase,
			PI_METER_PROXY_ORIGINAL_BASE: "",
			PI_METER_PROXY_UPSTREAM: real,
			COMMANDCODE_API_BASE: parentBase,
		};
		const beforeUnsetChild = { ...unsetChildEnv };
		const unsetChild = loadSync(unsetChildEnv);
		assert.equal("COMMANDCODE_API_BASE" in process.env, false, "deleted before the factory returns");
		assert.deepEqual(changedEnv(beforeUnsetChild), ["COMMANDCODE_API_BASE"]);
		await unsetChild.ready;

		const userLoopback = "http://127.0.0.1:19999/provider/v1";
		for (const extra of [
			{},
			{
				PI_METER_PROXY_BASE: parentBase,
				PI_METER_PROXY_ORIGINAL_BASE: real,
				PI_METER_PROXY_UPSTREAM: real,
			},
		]) {
			const userEnv = {
				...process.env,
				PI_METER_PROXY: "0",
				COMMANDCODE_API_BASE: userLoopback,
				...extra,
			};
			const beforeUser = { ...userEnv };
			const user = loadSync(userEnv);
			assert.equal(process.env.COMMANDCODE_API_BASE, userLoopback);
			assert.deepEqual(changedEnv(beforeUser), []);
			await user.ready;
		}
	});
});

test("R13 every proxy log line carries the session id", async () => {
	await withEnv(async () => {
		const dir = isolate("r13");
		process.env.PI_METER_DIR = dir;
		const upstream = await serve((req, res) => {
			req.resume();
			req.on("end", () => {
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ usage: { prompt_tokens: 5, completion_tokens: 2 } }));
			});
		});
		try {
			process.env.PI_METER_PROXY = "1";
			process.env.COMMANDCODE_API_BASE = `${upstream.url}/v1`;
			const ext = await loadExtension();
			const calls = [];
			const notify = (message, type) => calls.push({ message, type });
			const ctx = ctxOf({
				id: "session-r13",
				cwd: dir,
				notify,
				modelRegistry: { find: () => ({ cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }) },
			});
			await ext.handlers.session_start({}, ctx);
			const base = process.env.COMMANDCODE_API_BASE;
			await request(`${base}/v1/one/chat/completions`, { method: "POST", body: JSON.stringify({ model: "m" }) });
			await request(`${base}/v1/two/messages`, { method: "POST", body: JSON.stringify({ model: "m" }) });
			const logFile = join(dir, "proxy.jsonl");
			await waitFor(() => readProxyLog(logFile).length === 2);
			const lines = readProxyLog(logFile);
			assert.equal(lines.length, 2);
			for (const line of lines) assert.equal(line.sessionId, "session-r13");
			await ext.handlers.session_shutdown({}, ctx);
		} finally {
			await upstream.close();
		}
	});
});

test("R16 a session record counts only proxy calls with its own session id", async () => {
	await withEnv(async () => {
		const dir = isolate("r16-session");
		process.env.PI_METER_DIR = dir;
		const logFile = join(dir, "proxy.jsonl");
		const upstream = await serve((req, res) => {
			req.resume();
			res.end("ok");
		});
		let ext;
		const ctxA = ctxOf({ id: "a", name: "session-a", cwd: dir });
		const ctxB = ctxOf({ id: "b", name: "session-b", cwd: dir });
		try {
			process.env.PI_METER_PROXY = "1";
			process.env.PI_METER_PROXY_LOG = logFile;
			process.env.COMMANDCODE_API_BASE = upstream.url;
			ext = await loadExtension();
			mkdirSync(dir, { recursive: true });
			writeFileSync(
				logFile,
				`${JSON.stringify({ sessionId: "a", provider: "commandcode", input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: 0.01, usageKnown: true })}\n${JSON.stringify({ sessionId: "b", provider: "commandcode", input: 20, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 22, cost: 0.02, usageKnown: true })}\n`,
			);
			await ext.handlers.session_start({}, ctxA);
			await ext.handlers.agent_settled({}, ctxA);
			const recordA = JSON.parse(readFileSync(join(dir, "session-a.jsonl"), "utf8").trim().split("\n").at(-1));
			assert.equal(recordA.proxy.calls, 1);
			assert.equal(recordA.proxy.input, 10);
			assert.equal(recordA.proxy.notRecordedByPi.calls, 1);

			await ext.handlers.session_start({}, ctxB);
			await ext.handlers.agent_settled({}, ctxB);
			const recordB = JSON.parse(readFileSync(join(dir, "session-b.jsonl"), "utf8").trim().split("\n").at(-1));
			assert.equal(recordB.proxy.calls, 1);
			assert.equal(recordB.proxy.input, 20);
		} finally {
			if (ext) await ext.handlers.session_shutdown({}, ctxB);
			await upstream.close();
		}
	});
});

test("R14 Anthropic streaming keeps input and cache counts from message_start and output from message_delta", async () => {
	await withEnv(async () => {
		const dir = isolate("r14-stream");
		const logFile = join(dir, "proxy.jsonl");
		const upstream = await serve((req, res) => {
			req.resume();
			req.on("end", () => {
				res.setHeader("content-type", "text/event-stream");
				res.end(
					`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 25, output_tokens: 1, cache_read_input_tokens: 5, cache_creation_input_tokens: 3 } } })}\n\n` +
						`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 9 } })}\n\n`,
				);
			});
		});
		const proxy = await startProxy({
			env: { COMMANDCODE_API_BASE: upstream.url },
			logFile,
			sessionId: "s-r14-stream",
		});
		try {
			proxy.setModelRegistry({
				find: (provider, model) => ({
					provider,
					id: model,
					cost: { input: 1_000_000, output: 2_000_000, cacheRead: 3_000_000, cacheWrite: 4_000_000 },
				}),
			});
			await request(`${proxy.origin}/v1/messages`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model: "claude" }),
			});
			const line = readProxyLog(logFile).at(-1);
			assert.equal(line.input, 25);
			assert.equal(line.output, 9);
			assert.equal(line.cacheRead, 5);
			assert.equal(line.cacheWrite, 3);
			assert.equal(line.totalTokens, 42);
			assert.equal(line.cost, 70);
			assert.equal(line.usageKnown, true);
		} finally {
			await proxy.close();
			await upstream.close();
		}
	});
});

test("only POST model paths ending in /responses, /chat/completions or /messages are logged", async () => {
	await withEnv(async () => {
		const dir = isolate("model-paths");
		const logFile = join(dir, "proxy.jsonl");
		const seen = [];
		const upstream = await serve((req, res) => {
			const chunks = [];
			req.on("data", (chunk) => chunks.push(chunk));
			req.on("end", () => {
				seen.push(`${req.method} ${req.url}`);
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ usage: { prompt_tokens: 2, completion_tokens: 1 } }));
			});
		});
		const proxy = await startProxy({
			env: { COMMANDCODE_API_BASE: upstream.url },
			logFile,
			sessionId: "s-model-paths",
		});
		try {
			const cases = [
				["POST", "/v1/responses", "m-responses", true],
				["POST", "/v1/chat/completions?x=1", "m-chat", true],
				["POST", "/v1/messages", "m-messages", true],
				["POST", "/v1/quota", "no-quota", false],
				["POST", "/v1/whoami", "no-whoami", false],
				["POST", "/v1/login", "no-login", false],
				["GET", "/v1/chat/completions", "no-get", false],
				["POST", "/v1/chat/completions/extra", "no-extra", false],
			];
			for (const [method, path, model] of cases) {
				await request(`${proxy.origin}${path}`, {
					method,
					headers: { "content-type": "application/json" },
					body: method === "POST" ? JSON.stringify({ model }) : undefined,
				});
			}
			await waitFor(() => readProxyLog(logFile).length === 3);
			await new Promise((resolve) => setTimeout(resolve, 40));
			const lines = readProxyLog(logFile);
			assert.equal(lines.length, 3);
			assert.deepEqual(lines.map((line) => line.model).sort(), ["m-chat", "m-messages", "m-responses"]);
			assert.equal(seen.length, cases.length);
		} finally {
			await proxy.close();
			await upstream.close();
		}
	});
});

test("R15 a cut-off model call is logged once with unknown cost", async () => {
	await withEnv(async () => {
		for (const kind of ["caller", "reset", "error"]) {
			const dir = isolate(`r15-${kind}`);
			const logFile = join(dir, "proxy.jsonl");
			let upstream;
			let upstreamUrl;
			if (kind === "error") {
				const blocker = await serve(() => {});
				upstreamUrl = blocker.url;
				await blocker.close();
			} else {
				upstream = await serve((req, res) => {
					req.resume();
					req.on("end", () => {
						res.writeHead(200, { "content-type": "application/json" });
						res.write('{"usage":');
						if (kind === "reset") setTimeout(() => res.destroy(), 20);
					});
				});
				upstreamUrl = upstream.url;
			}
			const proxy = await startProxy({
				env: { COMMANDCODE_API_BASE: upstreamUrl },
				logFile,
				sessionId: `s-r15-${kind}`,
			});
			try {
				await new Promise((resolve) => {
					const req = http.request(
						`${proxy.origin}/v1/chat/completions`,
						{ method: "POST", headers: { "content-type": "application/json" }, agent: false },
						(res) => {
							res.on("error", resolve);
							res.on("close", resolve);
							res.on("end", resolve);
							if (kind === "caller") {
								res.once("data", () => {
									req.destroy();
									resolve();
								});
							} else {
								res.resume();
							}
						},
					);
					req.on("error", resolve);
					req.end(JSON.stringify({ model: "m" }));
					setTimeout(resolve, 500);
				});
				await waitFor(() => readProxyLog(logFile).length === 1);
				await new Promise((resolve) => setTimeout(resolve, 40));
				const lines = readProxyLog(logFile);
				assert.equal(lines.length, 1);
				assert.equal(lines[0].cost, null);
				assert.equal(lines[0].usageKnown, false);
				assert.equal(lines[0].sessionId, `s-r15-${kind}`);
			} finally {
				await proxy.close();
				await upstream?.close();
			}
		}
	});
});

test("R17 a session whose selected model does not use the proxy says so once and claims no coverage", async () => {
	await withEnv(async () => {
		const dir = isolate("r17");
		process.env.PI_METER_DIR = dir;
		const upstream = await serve((req, res) => {
			req.resume();
			res.end("ok");
		});
		try {
			process.env.PI_METER_PROXY = "1";
			process.env.COMMANDCODE_API_BASE = `${upstream.url}/provider/v1`;
			const ext = await loadExtension();
			const notices = [];
			const notify = (message, type) => notices.push({ message, type });
			const stored = [
				{
					type: "message",
					message: {
						role: "assistant",
						provider: "commandcode",
						model: "m",
						usage: {
							input: 10,
							output: 4,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 14,
							cost: { total: 0.01 },
						},
					},
				},
			];
			const ctx = ctxOf({
				id: "session-r17-a",
				name: "session-r17-a",
				cwd: dir,
				entries: [],
				notify,
				model: { provider: "commandcode", id: "m", baseUrl: upstream.url },
				modelRegistry: { find: () => undefined },
			});
			await ext.handlers.session_start({}, ctx);
			try {
				assert.equal(notices.length, 1);
				assert.match(notices[0].message, /pi-meter must be listed before pi-commandcode-provider/);
				await ext.handlers.session_start({}, ctx);
				assert.equal(notices.length, 1);

				await ext.handlers.message_end({ message: stored[0].message }, ctx);
				const recordFile = join(dir, "session-r17-a.jsonl");
				assert.ok(existsSync(recordFile));
				const record = JSON.parse(readFileSync(recordFile, "utf8").trim().split("\n").at(-1));
				assert.equal(record.calls, 1);
				assert.equal(record.proxy, undefined);
			} finally {
				await ext.handlers.session_shutdown({}, ctx);
			}
			assert.equal(notices.length, 1);
		} finally {
			await upstream.close();
		}

		// A selected model that points at the proxy gets no notice.
		const dir2 = isolate("r17-ok");
		process.env.PI_METER_DIR = dir2;
		const upstream2 = await serve((req, res) => {
			req.resume();
			res.end("ok");
		});
		try {
			process.env.PI_METER_PROXY = "1";
			process.env.COMMANDCODE_API_BASE = `${upstream2.url}/provider/v1`;
			const ext = await loadExtension();
			const notices = [];
			const ctx = ctxOf({
				id: "session-r17-b",
				cwd: dir2,
				notify: (message, type) => notices.push({ message, type }),
				model: { provider: "commandcode", id: "m", baseUrl: process.env.COMMANDCODE_API_BASE },
			});
			await ext.handlers.session_start({}, ctx);
			assert.equal(notices.length, 0);
			await ext.handlers.session_shutdown({}, ctx);
		} finally {
			await upstream2.close();
		}
	});
});

test("R18 closing the proxy ends in-flight calls and does not hold a process open", async () => {
	await withEnv(async () => {
		const dir = isolate("r18");
		let upstreamReq;
		let upstreamClosed = false;
		const upstream = await serve((req, _res) => {
			upstreamReq = req;
			req.on("close", () => {
				upstreamClosed = true;
			});
			req.resume();
		});
		const env = { COMMANDCODE_API_BASE: upstream.url };
		const proxy = await startProxy({ env, logFile: join(dir, "proxy.jsonl"), sessionId: "s18" });
		try {
			const client = new Promise((resolve) => {
				const req = http.request(`${proxy.origin}/hang`, { method: "POST", agent: false }, () => resolve("response"));
				req.on("error", () => resolve("error"));
				req.on("close", () => resolve("close"));
				req.end("{}");
				setTimeout(() => resolve("timeout"), 1000);
			});
			await waitFor(() => upstreamReq);
			const closePromise = proxy.close();
			await Promise.race([
				closePromise,
				new Promise((_, reject) => setTimeout(() => reject(new Error("close did not resolve")), 1500)),
			]);
			await waitFor(() => upstreamClosed);
			assert.notEqual(await client, "timeout");
			await assert.rejects(() => request(`${proxy.origin}/after-close`));
		} finally {
			await upstream.close();
		}

		// A child process that starts a proxy, leaves a call in flight, and closes it must exit.
		const hanging = await serve((req, _res) => {
			req.resume();
		});
		try {
			const proxyUrl = pathToFileURL(join(process.cwd(), "lib/proxy.mjs")).href;
			const script = `
				import http from "node:http";
				import { startProxy } from ${JSON.stringify(proxyUrl)};
				const handle = await startProxy({ env: process.env, logFile: null, sessionId: "child" });
				const req = http.request(handle.origin + "/hang", { method: "POST", agent: false });
				req.on("error", () => {});
				req.end("{}");
				await new Promise((resolve) => setTimeout(resolve, 150));
				await handle.close();
				console.log("closed");
			`;
			const child = await runChild(
				process.execPath,
				["--input-type=module", "-e", script],
				{ ...process.env, COMMANDCODE_API_BASE: hanging.url },
				4000,
			);
			assert.equal(child.code, 0, child.stderr);
			assert.match(child.stdout, /closed/);
		} finally {
			await hanging.close();
		}
	});
});

test("R18 session_shutdown closes the extension proxy and restores the environment", async () => {
	await withEnv(async () => {
		const dir = isolate("r18-ext");
		process.env.PI_METER_DIR = dir;
		const upstream = await serve((req, res) => {
			req.resume();
			res.end("ok");
		});
		try {
			process.env.PI_METER_PROXY = "1";
			process.env.COMMANDCODE_API_BASE = upstream.url;
			const ext = await loadExtension();
			const proxyBase = process.env.COMMANDCODE_API_BASE;
			const ctx = ctxOf({ cwd: dir });
			await ext.handlers.session_start({}, ctx);
			await ext.handlers.session_shutdown({}, ctx);
			assert.equal(process.env.COMMANDCODE_API_BASE, upstream.url);
			assert.equal(process.env.PI_METER_PROXY_UPSTREAM, undefined);
			await assert.rejects(() => request(`${proxyBase}/after-close`));
		} finally {
			await upstream.close();
		}
	});
});

test("R18 session_shutdown logs a cut-off in-flight call and records it without waiting on the call", async () => {
	await withEnv(async () => {
		const dir = isolate("shutdown-cutoff");
		process.env.PI_METER_DIR = dir;
		const logFile = join(dir, "proxy.jsonl");
		let hangSeen;
		const hangArrived = new Promise((resolve) => {
			hangSeen = resolve;
		});
		const upstream = await serve((req, res) => {
			req.resume();
			req.on("end", () => {
				if (req.url.endsWith("/complete/messages")) {
					res.setHeader("content-type", "application/json");
					res.end(JSON.stringify({ usage: { prompt_tokens: 4, completion_tokens: 2 } }));
				} else {
					hangSeen();
				}
			});
		});
		let ext;
		const ctx = ctxOf({
			id: "session-cutoff",
			name: "session-cutoff",
			cwd: dir,
			entries: [],
			modelRegistry: {
				find: (provider, id) => ({
					provider,
					id,
					cost: { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 },
				}),
			},
		});
		let hangClient;
		try {
			process.env.PI_METER_PROXY = "1";
			process.env.PI_METER_PROXY_LOG = logFile;
			process.env.COMMANDCODE_API_BASE = upstream.url;
			ext = await loadExtension();
			await ext.handlers.session_start({}, ctx);
			const base = process.env.COMMANDCODE_API_BASE;
			await request(`${base}/complete/messages`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model: "m" }),
			});
			await waitFor(() => readProxyLog(logFile).length === 1);
			await ext.handlers.agent_settled({}, ctx);
			const earlier = JSON.parse(readFileSync(join(dir, "session-cutoff.jsonl"), "utf8").trim().split("\n").at(-1));
			assert.equal(earlier.proxy.calls, 1);
			assert.equal(earlier.proxy.unknownCost, 0);

			hangClient = http.request(
				`${base}/hang/messages`,
				{ method: "POST", headers: { "content-type": "application/json" }, agent: false },
				() => {},
			);
			hangClient.on("error", () => {});
			hangClient.end(JSON.stringify({ model: "m" }));
			await hangArrived;

			const started = Date.now();
			await ext.handlers.session_shutdown({}, ctx);
			assert.ok(Date.now() - started < 1000, "shutdown must not wait for the in-flight call");
			const lines = readProxyLog(logFile);
			assert.equal(lines.length, 2);
			assert.equal(lines[1].sessionId, "session-cutoff");
			assert.equal(lines[1].usageKnown, false);
			assert.equal(lines[1].cost, null);
			const finalRecord = JSON.parse(readFileSync(join(dir, "session-cutoff.jsonl"), "utf8").trim().split("\n").at(-1));
			assert.equal(finalRecord.proxy.calls, 2);
			assert.equal(finalRecord.proxy.unknownCost, 1);
		} finally {
			hangClient?.destroy();
			if (ext) await ext.handlers.session_shutdown({}, ctx);
			await upstream.close();
		}
	});
});

test("R19 only the Command Code provider base is changed and metered", async () => {
	await withEnv(async () => {
		const dir = isolate("r19");
		process.env.PI_METER_DIR = dir;
		const upstream = await serve((req, res) => {
			req.resume();
			res.end("commandcode");
		});
		const other = await serve((req, res) => {
			req.resume();
			res.end("other-provider");
		});
		try {
			process.env.PI_METER_PROXY = "1";
			process.env.COMMANDCODE_API_BASE = upstream.url;
			process.env.OPENAI_API_BASE = other.url;
			process.env.ANTHROPIC_BASE_URL = other.url;
			const before = { ...process.env };
			const ext = await loadExtension();
			assert.deepEqual(changedEnv(before), [
				"COMMANDCODE_API_BASE",
				"PI_METER_PROXY_BASE",
				"PI_METER_PROXY_ORIGINAL_BASE",
				"PI_METER_PROXY_UPSTREAM",
			]);
			assert.equal(process.env.OPENAI_API_BASE, other.url);
			assert.equal(process.env.ANTHROPIC_BASE_URL, other.url);

			const direct = await request(`${process.env.OPENAI_API_BASE}/other`);
			assert.equal(direct.body.toString(), "other-provider");
			assert.equal(existsSync(join(dir, "proxy.jsonl")), false);

			await ext.handlers.session_shutdown({}, undefined);
			assert.equal(process.env.OPENAI_API_BASE, other.url);
			assert.equal(process.env.ANTHROPIC_BASE_URL, other.url);
		} finally {
			await upstream.close();
			await other.close();
		}
	});
});

function runChild(command, args, env, timeout = 6000) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`child timed out\nstdout: ${stdout}\nstderr: ${stderr}`));
		}, timeout);
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			resolve({ code, stdout, stderr });
		});
	});
}

test("R8 behind an HTTP proxy the meter proxy does not start and says why", async () => {
	for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
		const env = { COMMANDCODE_API_BASE: "http://127.0.0.1:9/provider/v1", [key]: "http://corp.invalid:3128" };
		const before = { ...env };
		await assert.rejects(startProxy({ env }), new RegExp(key));
		assert.deepEqual(env, before);
	}
	await withEnv(async () => {
		const dir = isolate("r8-http-proxy");
		process.env.PI_METER_DIR = dir;
		process.env.PI_METER_PROXY = "1";
		process.env.HTTPS_PROXY = "http://corp.invalid:3128";
		const ext = await loadExtension();
		const notices = [];
		const ctx = ctxOf({ cwd: dir, notify: (message) => notices.push(message) });
		await ext.handlers.session_start({}, ctx);
		await ext.handlers.session_shutdown({}, ctx);
		assert.equal(notices.length, 1);
		assert.match(notices[0], /HTTPS_PROXY/);
		assert.equal(process.env.COMMANDCODE_API_BASE, undefined);
	});
});

test("R14 DeepSeek V4 calls in Command Code peak hours cost twice the table rate", async () => {
	await withEnv(async () => {
		const dir = isolate("r14-peak");
		const upstream = await serve((req, res) => {
			req.resume();
			req.on("end", () => {
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 } }));
			});
		});
		let clock = 0;
		const logFile = join(dir, "proxy.jsonl");
		const proxy = await startProxy({
			env: { COMMANDCODE_API_BASE: upstream.url },
			logFile,
			sessionId: "s14",
			modelRegistry: { find: () => ({ cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }) },
			now: () => clock,
		});
		const cases = [
			["deepseek/deepseek-v4.1-flash", "2026-12-30T02:00:00Z", 6], // Wednesday, peak
			["deepseek/deepseek-v4-pro", "2026-12-30T09:59:00Z", 6], // peak
			["deepseek/deepseek-v4.1-flash", "2026-12-30T04:00:00Z", 3], // between the windows
			["deepseek/deepseek-v4.1-flash", "2026-12-30T10:00:00Z", 3], // after
			["deepseek/deepseek-v4.1-flash", "2027-01-02T02:00:00Z", 3], // Saturday
			["other/model", "2026-12-30T02:00:00Z", 3],
		];
		try {
			for (const [model, at] of cases) {
				clock = Date.parse(at);
				await request(`${proxy.origin}/chat/completions`, { method: "POST", body: JSON.stringify({ model }) });
			}
			const lines = await waitFor(() => {
				const found = readProxyLog(logFile);
				return found.length === cases.length && found;
			});
			assert.deepEqual(
				lines.map((line) => line.cost),
				cases.map(([, , cost]) => cost),
			);
		} finally {
			await proxy.close();
			await upstream.close();
		}
	});
});

test("R18 a proxy that is never closed does not keep the process alive", async () => {
	const library = pathToFileURL(join(import.meta.dirname, "..", "lib", "proxy.mjs")).href;
	const child = spawn(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`import { startProxy } from ${JSON.stringify(library)}; await startProxy({ env: {} });`,
		],
		{ stdio: "ignore" },
	);
	const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
	const code = await new Promise((resolve) => child.on("exit", (status) => resolve(status)));
	clearTimeout(timer);
	assert.equal(code, 0);
});
