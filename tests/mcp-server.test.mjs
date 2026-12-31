/**
 * MCP server integration tests — drives a real stdio handshake.
 *
 * Tests:
 *  1. Spawn the built MCP server (dist/src/mcp-server.js via bin entry).
 *  2. Run initialize → notifications/initialized → tools/list.
 *  3. Assert all 8 aio-* tools are listed with valid object inputSchema.
 *  4. tools/call aio-webquery against a fixture corpus built with buildIndex.
 *     No live network is used.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const ROOT = join(__dirname, "..");

// ─── MCP stdio client helper ──────────────────────────────────────────────

/**
 * Spawn the MCP server and provide:
 *   request(method, params) → Promise<result>   (sets id, waits for response)
 *   notify(method, params)                       (no id, fire-and-forget)
 *   kill()
 */
function spawnMcpServer(env = {}) {
	const binPath = join(ROOT, "bin", "pi-webaio-mcp.mjs");
	const proc = spawn(process.execPath, [binPath], {
		stdio: ["pipe", "pipe", "inherit"],
		env: { ...process.env, ...env },
	});

	let buffer = "";
	let nextId = 1;
	/** Map<id, {resolve, reject}> */
	const pending = new Map();
	/** What the server sent without being asked. */
	const notifications = [];

	proc.stdout.on("data", (chunk) => {
		buffer += chunk.toString("utf8");
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			let msg;
			try {
				msg = JSON.parse(trimmed);
			} catch {
				continue;
			}
			if (msg.id === undefined) notifications.push(msg);
			// Only handle responses (messages with an id).
			if (msg.id !== undefined && pending.has(msg.id)) {
				const { resolve, reject } = pending.get(msg.id);
				pending.delete(msg.id);
				if (msg.error) reject(new Error(JSON.stringify(msg.error)));
				else resolve(msg);
			}
		}
	});

	function request(method, params = {}) {
		const id = nextId++;
		request.lastId = id;
		return new Promise((resolve, reject) => {
			pending.set(id, { resolve, reject });
			proc.stdin.write(
				JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
			);
		});
	}

	function notify(method, params = {}) {
		proc.stdin.write(
			JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n",
		);
	}

	function kill() {
		try { proc.stdin.end(); } catch { /* ignore */ }
		try { proc.kill(); } catch { /* ignore */ }
	}

	return { proc, request, notify, notifications, kill };
}

// ─── Shared handshake ─────────────────────────────────────────────────────

async function doHandshake(client) {
	const initResp = await client.request("initialize", {
		protocolVersion: "2024-11-05",
		clientInfo: { name: "test-client", version: "0.0.0" },
		capabilities: {},
	});
	assert.equal(initResp.jsonrpc, "2.0", "initialize is JSON-RPC 2.0");
	assert.ok(initResp.result, "initialize has result");
	client.notify("notifications/initialized");
	// Small delay to let the server process the notification.
	await new Promise((r) => setTimeout(r, 30));
}

// ─── Test 1: tools/list ───────────────────────────────────────────────────

test("MCP server lists all 8 aio-* tools with valid object inputSchema", async () => {
	const client = spawnMcpServer();
	try {
		await doHandshake(client);

		const listResp = await client.request("tools/list");
		assert.equal(listResp.jsonrpc, "2.0", "tools/list is JSON-RPC 2.0");
		assert.ok(listResp.result, "tools/list has result");
		assert.ok(Array.isArray(listResp.result.tools), "result.tools is array");

		const expected = [
			"aio-websearch",
			"aio-webfetch",
			"aio-webcontent",
			"aio-webresult",
			"aio-webmap",
			"aio-webpull",
			"aio-webquery",
			"aio-webresearch",
		];

		const names = listResp.result.tools.map((t) => t.name);
		assert.equal(listResp.result.tools.length, 8, "Exactly 8 tools listed");
		for (const name of expected) {
			assert.ok(names.includes(name), `Tool ${name} is present`);
		}

		for (const tool of listResp.result.tools) {
			assert.ok(tool.name, "Tool has name");
			// Without the hint a client asks before every search.
			assert.equal(
				tool.annotations.readOnlyHint,
				!["aio-webpull", "aio-webresearch"].includes(tool.name),
				tool.name,
			);
			assert.ok(
				typeof tool.description === "string" && tool.description.length > 0,
				`Tool ${tool.name} has description`,
			);
			assert.ok(
				tool.inputSchema && typeof tool.inputSchema === "object",
				`Tool ${tool.name} has inputSchema`,
			);
			assert.equal(
				tool.inputSchema.type,
				"object",
				`Tool ${tool.name} inputSchema.type === "object"`,
			);
			assert.ok(
				tool.inputSchema.properties && typeof tool.inputSchema.properties === "object",
				`Tool ${tool.name} inputSchema has properties`,
			);

			// Regression (sanitizeJsonSchema): `type: "object"` must not be
			// injected into non-schema nodes. A `properties` map is a plain
			// dictionary of property-name → schema; a `type` key inside it means
			// the sanitizer treated it as a schema and corrupted it.
			assert.ok(
				typeof tool.inputSchema.properties.type !== "string",
				`Tool ${tool.name} properties map must not contain an injected "type" key`,
			);
			// Union params (anyOf) must not get a conflicting sibling type.
			for (const [prop, schema] of Object.entries(tool.inputSchema.properties)) {
				if (schema && typeof schema === "object" && Array.isArray(schema.anyOf)) {
					assert.ok(
						!("type" in schema),
						`Tool ${tool.name} param ${prop}: anyOf schema must not have injected sibling "type"`,
					);
				}
			}
		}
	} finally {
		client.kill();
	}
});

// ─── Test 2: aio-webquery offline ─────────────────────────────────────────

test("MCP server calls aio-webquery against fixture corpus (offline)", async () => {
	// Create a fixture corpus.
	const corpusDir = await mkdtemp(join(tmpdir(), "pi-webaio-mcp-test-"));
	await writeFile(
		join(corpusDir, "intro.md"),
		`---\ntitle: "Introduction"\nurl: "https://example.com/intro"\n---\n# Introduction\n\nThis is the introduction page covering basic concepts.\n`,
		"utf8",
	);
	await writeFile(
		join(corpusDir, "api.md"),
		`---\ntitle: "API Reference"\nurl: "https://example.com/api"\n---\n# API Reference\n\nThe API provides endpoints for querying and updating data resources.\n`,
		"utf8",
	);

	// Build the BM25 index using the same logic webpull uses.
	const { buildIndex } = await import(
		pathToFileURL(join(ROOT, "dist", "src", "webquery-index.js")).href
	);
	await buildIndex(corpusDir);

	const client = spawnMcpServer();
	try {
		await doHandshake(client);

		const callResp = await client.request("tools/call", {
			name: "aio-webquery",
			arguments: { query: "API endpoints data", dir: corpusDir, topK: 3 },
		});

		assert.equal(callResp.jsonrpc, "2.0", "tools/call is JSON-RPC 2.0");
		assert.ok(callResp.result, "tools/call has result");
		assert.ok(!callResp.result.isError, "no tool error");

		const content = callResp.result.content;
		assert.ok(Array.isArray(content) && content.length > 0, "result has content");
		assert.equal(content[0].type, "text", "content[0] is text");
		assert.ok(
			typeof content[0].text === "string" && content[0].text.length > 0,
			"text is non-empty",
		);

		// Should mention the API content since we searched for "API endpoints data"
		const text = content[0].text;
		assert.ok(
			text.toLowerCase().includes("api") || text.toLowerCase().includes("endpoint"),
			`Result references API content (got: ${text.slice(0, 300)})`,
		);
	} finally {
		client.kill();
	}
});

// ─── Parity with pi and the SDK ───────────────────────────────────────────
// Recurrence prevented (audit, 2026-12): this adapter passed on `content` alone, so
// a failed fetch read as a success, a cancelled call kept its connection, and a
// search without a query searched the web for "undefined".

const PRIVATE = "https://10.0.0.1/";

async function withServer(env, run) {
	const client = spawnMcpServer(env);
	try {
		await doHandshake(client);
		return await run(client);
	} finally {
		client.kill();
	}
}

test("MCP server flags a failed tool call as an error", () =>
	withServer({}, async (client) => {
		const { result } = await client.request("tools/call", {
			name: "aio-webfetch",
			arguments: { url: PRIVATE },
		});
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /blocked_ssrf/);
	}));

test("MCP server refuses arguments that do not fit the tool's schema", () =>
	withServer({}, async (client) => {
		for (const [name, args, says] of [
			["aio-websearch", {}, /query/],
			["aio-webquery", { query: "x", topK: "many" }, /topK/],
			["aio-websearch", { query: "x", source: "nowhere" }, /source/],
		]) {
			const { result } = await client.request("tools/call", { name, arguments: args });
			assert.equal(result.isError, true, `${name} ${JSON.stringify(args)}`);
			assert.match(result.content[0].text, /Invalid arguments/);
			assert.match(result.content[0].text, says);
		}
	}));

test("MCP server stops the work of a cancelled call", async () => {
	// Accepts connections and never answers, so only a cancel closes them.
	const closed = Promise.withResolvers();
	const opened = Promise.withResolvers();
	const hanging = createServer((socket) => {
		opened.resolve();
		socket.on("error", () => {});
		socket.on("data", () => {});
		socket.on("close", () => closed.resolve(Date.now()));
	});
	await new Promise((done) => hanging.listen(0, "127.0.0.1", done));
	try {
		await withServer({ WEBAIO_SSRF_ALLOW_RANGES: "127.0.0.0/8" }, async (client) => {
			void client.request("tools/call", {
				name: "aio-webfetch",
				arguments: { url: `https://127.0.0.1:${hanging.address().port}/`, mode: "fast" },
			});
			const requestId = client.request.lastId;
			await opened.promise;
			const at = Date.now();
			client.notify("notifications/cancelled", { requestId });
			const timer = setTimeout(() => closed.reject(new Error("still connected 3 s after the cancel")), 3000);
			await closed.promise;
			clearTimeout(timer);
			assert.ok(Date.now() - at < 3000);
		});
	} finally {
		hanging.close();
	}
});

test("MCP server reports progress when the client asks for it, always forwards", () =>
	withServer({}, async (client) => {
		const urls = [1, 2, 3].map((n) => `https://10.0.0.${n}/`);
		await client.request("tools/call", { name: "aio-webfetch", arguments: { urls } });
		const progress = () => client.notifications.filter((n) => n.method === "notifications/progress");
		assert.equal(progress().length, 0, "none without a progress token");
		await client.request("tools/call", {
			name: "aio-webfetch",
			arguments: { urls },
			_meta: { progressToken: "p1" },
		});
		const seen = progress().map(({ params }) => params);
		assert.ok(seen.length > 0, "progress was sent");
		assert.ok(seen.every((p) => p.progressToken === "p1" && p.total === 3), JSON.stringify(seen));
		assert.deepEqual(
			seen.map((p) => p.progress),
			[...new Set(seen.map((p) => p.progress))].sort((a, b) => a - b),
			"each is more than the last",
		);
	}));

test("MCP server hands the client each tool's guidelines", () =>
	withServer({}, async (client) => {
		const { result } = await client.request("initialize", {
			protocolVersion: "2024-11-05",
			clientInfo: { name: "test-client", version: "0.0.0" },
			capabilities: {},
		});
		for (const name of ["aio-websearch", "aio-webfetch", "aio-webresearch"]) {
			assert.ok(result.instructions?.includes(name), name);
		}
		// Claude Code cuts a server's instructions at 2 KB.
		assert.ok(result.instructions.length <= 2048, `${result.instructions.length} characters`);
	}));

test("MCP server sends typed results only when asked to", async () => {
	// Several clients show the model a typed result INSTEAD of the text, which would
	// swap a trimmed answer for whole pages.
	const call = (env) =>
		withServer(env, async (client) => ({
			tools: (await client.request("tools/list")).result.tools,
			ok: (await client.request("tools/call", { name: "aio-webresult", arguments: { id: "none" } })).result,
		}));
	const plain = await call({});
	assert.ok(plain.tools.every((tool) => !("outputSchema" in tool)));
	assert.ok(!("structuredContent" in plain.ok));
	const typed = await call({ PI_WEBAIO_MCP_STRUCTURED: "1" });
	assert.ok(typed.tools.every((tool) => tool.outputSchema?.type === "object"));
	assert.equal(typed.ok.structuredContent.ok, false);
	assert.equal(typeof typed.ok.structuredContent.error.code, "string");
});

// Recurrence prevented: a server whose client had left kept running (43 s and counting) behind a warm browser.
test("MCP server exits when its client leaves, even with a warm browser", async () => {
	const proc = spawn(
		process.execPath,
		[
			"--import",
			pathToFileURL(join(ROOT, "tests/fixtures/warm-browser.mjs")).href,
			join(ROOT, "bin", "pi-webaio-mcp.mjs"),
		],
		{ stdio: ["pipe", "pipe", "inherit"], timeout: 20_000 },
	);
	const exited = new Promise((resolve) =>
		proc.on("exit", (code, signal) => resolve({ code, signal })),
	);
	proc.stdin.write(
		`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`,
	);
	await new Promise((resolve) => proc.stdout.once("data", resolve));
	proc.stdin.end();
	assert.deepEqual(await exited, { code: 0, signal: null });
});

// Recurrence prevented: a refused address read "[object Object]".
test("MCP server says why an address was refused", () =>
	withServer({}, async (server) => {
		const response = await server.request("tools/call", {
			name: "aio-webpull",
			arguments: { url: "http://127.0.0.1:9/", mode: "fast" },
		});
		assert.equal(response.result.isError, true);
		assert.doesNotMatch(response.result.content[0].text, /\[object/);
		assert.match(response.result.content[0].text, /127\.0\.0\.1|private|internal|blocked/i);
	}));

// Recurrence prevented: a call in progress went on working for a client that had left.
test("MCP server stops a running call and exits when its client leaves", async () => {
	const opened = Promise.withResolvers();
	const hanging = createServer((socket) => {
		opened.resolve();
		socket.on("error", () => {});
		socket.on("data", () => {});
	});
	await new Promise((done) => hanging.listen(0, "127.0.0.1", done));
	const client = spawnMcpServer({ WEBAIO_SSRF_ALLOW_RANGES: "127.0.0.0/8" });
	try {
		await doHandshake(client);
		client
			.request("tools/call", {
				name: "aio-webfetch",
				arguments: { url: `https://127.0.0.1:${hanging.address().port}/`, mode: "fast" },
			})
			.catch(() => {});
		await opened.promise;
		const at = Date.now();
		const exited = new Promise((resolve) => client.proc.on("exit", resolve));
		client.proc.stdin.end();
		assert.equal(await exited, 0);
		assert.ok(Date.now() - at < 5000, `took ${Date.now() - at} ms`);
	} finally {
		client.kill();
		hanging.close();
	}
});
