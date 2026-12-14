/**
 * Tests for the Reddit CDP search vertical.
 *
 * These tests verify:
 * 1. searchReddit returns null when Chrome is unavailable (no env gate)
 * 2. The CDP path works when Chrome is running (manual smoke test)
 */

import { strict as assert } from "node:assert";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WebSocketServer } from "ws";

const {
	cdpIsAvailable,
	captureMainContext,
	clearMainContext,
	CDPClient,
	evalInMainContext,
	cdpPortFromChromeCmdline,
} = await import("../src/verticals/_cdp-shared.ts");
const { searchReddit, isRedditBlocked, redditBlockReason } = await import(
	"../src/verticals/reddit_search.ts",
);

/**
 * Pin BOTH profile variables to one directory. Post-fix resolution
 * (resolveCdpProfileDir) considers PI_WEBAIO_CHROME_PROFILE_DIR and
 * CDP_PROFILE_DIR and picks the first whose DevToolsActivePort exists, so a
 * test that pins only CDP_PROFILE_DIR leaks to the developer's live profile
 * when that variable is also set — these tests must be hermetic either way.
 */
function pinProfileEnv(dir) {
	const prevCdp = process.env.CDP_PROFILE_DIR;
	const prevProj = process.env.PI_WEBAIO_CHROME_PROFILE_DIR;
	process.env.CDP_PROFILE_DIR = dir;
	process.env.PI_WEBAIO_CHROME_PROFILE_DIR = dir;
	return () => {
		if (prevCdp === undefined) delete process.env.CDP_PROFILE_DIR;
		else process.env.CDP_PROFILE_DIR = prevCdp;
		if (prevProj === undefined) delete process.env.PI_WEBAIO_CHROME_PROFILE_DIR;
		else process.env.PI_WEBAIO_CHROME_PROFILE_DIR = prevProj;
	};
}

test("Reddit search: returns null when Chrome DevToolsActivePort is missing", async () => {
	// Point BOTH profile variables at a non-existent directory.
	const restoreEnv = pinProfileEnv("/tmp/nonexistent-reddit-cdp-profile-xyz");

	try {
		const result = await searchReddit("langchain");
		assert.strictEqual(
			result,
			null,
			"should return null when Chrome is unavailable",
		);
	} finally {
		restoreEnv();
	}
});

test("Reddit block detection uses the boolean Runtime.evaluate value", () => {
	assert.equal(isRedditBlocked(true), true);
	assert.equal(isRedditBlocked(false), false);
	assert.equal(isRedditBlocked("true"), false);
});

test("CDP discovery: only a Chrome running OUR profile dir yields its port", () => {
	const ours = "/home/x/.cache/pi-webaio/chrome-profile";
	const chrome = (dir) =>
		`/opt/google/chrome/chrome --remote-debugging-port=9222 --user-data-dir=${dir} --headless=new`;
	assert.equal(cdpPortFromChromeCmdline(chrome(ours), ours), 9222);
	// Foreign profile on the same port must never be adopted.
	assert.equal(cdpPortFromChromeCmdline(chrome("/tmp/other-profile"), ours), null);
	// Our profile but no debugging port flag.
	assert.equal(
		cdpPortFromChromeCmdline(`/usr/bin/chrome --user-data-dir=${ours}`, ours),
		null,
	);
	// NUL-separated /proc cmdline shape.
	assert.equal(
		cdpPortFromChromeCmdline(chrome(ours).replaceAll(" ", "\0"), ours),
		9222,
	);
	assert.equal(cdpPortFromChromeCmdline(null, ours), null);
	assert.equal(cdpPortFromChromeCmdline("", ours), null);
});

test("Reddit block reason normalizes the Runtime.evaluate string result", () => {
	assert.equal(redditBlockReason("network-security"), "network-security");
	assert.equal(redditBlockReason("login-required"), "login-required");
	assert.equal(redditBlockReason(""), "");
	assert.equal(redditBlockReason(true), "");
	assert.equal(redditBlockReason(undefined), "");
});

/**
 * Recurrence: the Reddit CDP lane was the only browser consumer sending no
 * stealth patches (Playwright fetch and the CDP extractors both inject the
 * shared STEALTH_SCRIPT). Registration must precede Page.navigate — a
 * new-document script registered after navigation never runs on that
 * document. Also pins the named block reason reaching the error.
 */
test("Reddit search registers stealth before navigating and names the block reason", async () => {
	const profile = await mkdtemp(join(tmpdir(), "pi-webaio-reddit-profile-"));
	const methods = [];
	let stealthSourceLength = 0;
	const server = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end('{"Browser":"test"}');
	});
	const wss = new WebSocketServer({ server });
	wss.on("connection", (socket) => {
		socket.on("message", (data) => {
			const request = JSON.parse(data.toString());
			methods.push(request.method);
			const reply = (result) =>
				socket.send(JSON.stringify({ id: request.id, result }));
			switch (request.method) {
				case "Target.getTargets":
					reply({ targetInfos: [] });
					break;
				case "Target.createTarget":
					reply({ targetId: "t-stealth" });
					break;
				case "Target.attachToTarget":
					reply({ sessionId: "s-stealth" });
					break;
				case "Page.addScriptToEvaluateOnNewDocument":
					stealthSourceLength = (request.params?.source ?? "").length;
					reply({ identifier: "stealth-1" });
					break;
				case "Page.navigate":
					reply({});
					socket.send(
						JSON.stringify({
							method: "Page.loadEventFired",
							sessionId: "s-stealth",
							params: {},
						}),
					);
					break;
				case "Runtime.evaluate": {
					const expr = request.params?.expression ?? "";
					if (expr.includes("js_challenge")) {
						reply({ result: { value: "network-security" } });
					} else if (expr.includes("sdui-post-unit")) {
						reply({ result: { value: "1" } });
					} else {
						reply({ result: { value: "" } });
					}
					break;
				}
				default:
					reply({});
			}
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = server.address().port;
	await writeFile(join(profile, "DevToolsActivePort"), `${port}\n/devtools/browser/test\n`);
	const restoreEnv = pinProfileEnv(profile);
	try {
		const result = await searchReddit("typescript strict mode");
		assert.equal(result?.ok, false);
		assert.match(result?.error ?? "", /network-security/);
		assert.ok(stealthSourceLength > 100, "stealth script source was registered");
		const stealthAt = methods.indexOf("Page.addScriptToEvaluateOnNewDocument");
		const navigateAt = methods.indexOf("Page.navigate");
		assert.ok(stealthAt !== -1, "stealth registration happened");
		assert.ok(stealthAt < navigateAt, "stealth registered before navigation");
	} finally {
		restoreEnv();
		await new Promise((resolve) => wss.close(resolve));
		await new Promise((resolve) => server.close(resolve));
	}
});

test("Reddit search closes a created target when session setup fails", async () => {
	const profile = await mkdtemp(join(tmpdir(), "pi-webaio-reddit-profile-"));
	let closeCount = 0;
	const server = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end("{}");
	});
	const wss = new WebSocketServer({ server });
	wss.on("connection", (socket) => {
		socket.on("message", (data) => {
			const request = JSON.parse(data.toString());
			if (request.method === "Target.getTargets") {
				socket.send(JSON.stringify({ id: request.id, result: { targetInfos: [] } }));
			} else if (request.method === "Target.createTarget") {
				socket.send(JSON.stringify({ id: request.id, result: { targetId: "target-91" } }));
			} else if (request.method === "Target.attachToTarget") {
				socket.send(JSON.stringify({ id: request.id, error: { message: "attach failed" } }));
			} else if (request.method === "Target.closeTarget") {
				closeCount++;
				socket.send(JSON.stringify({ id: request.id, result: {} }));
			}
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = server.address().port;
	await writeFile(join(profile, "DevToolsActivePort"), `${port}\n/devtools/browser/test\n`);
	const restoreEnv = pinProfileEnv(profile);
	try {
		const result = await searchReddit("setup failure");
		assert.equal(result?.ok, false);
		assert.match(result?.error ?? "", /attach failed/);
		assert.equal(closeCount, 1);
	} finally {
		restoreEnv();
		await new Promise((resolve) => wss.close(resolve));
		await new Promise((resolve) => server.close(resolve));
	}
});

test("Reddit search recovers a leaked target when the createTarget response is lost", async () => {
	const unhandled = [];
	const onUnhandled = (reason) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);

	const profile = await mkdtemp(join(tmpdir(), "pi-webaio-reddit-profile-"));
	const methods = [];
	const closedTargets = [];
	const preExisting = {
		targetId: "pre-1",
		type: "page",
		url: "https://example.com/",
	};
	const leaked = { targetId: "leaked-1", type: "page", url: "about:blank" };
	let createUrl;
	let getTargetsCalls = 0;
	const server = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end("{}");
	});
	const wss = new WebSocketServer({ server });
	wss.on("connection", (socket) => {
		socket.on("message", (data) => {
			const request = JSON.parse(data.toString());
			methods.push(request.method);
			if (request.method === "Target.getTargets") {
				getTargetsCalls++;
				// Snapshot call sees only the pre-existing target; the
				// recovery call also sees the orphaned target, carrying the
				// exact marker URL the client requested in createTarget.
				const orphan = createUrl ? { ...leaked, url: createUrl } : leaked;
				const targetInfos =
					getTargetsCalls === 1 ? [preExisting] : [preExisting, orphan];
				socket.send(JSON.stringify({ id: request.id, result: { targetInfos } }));
			} else if (request.method === "Target.createTarget") {
				createUrl = request.params?.url;
				// Chrome creates the target but the CDP response is lost:
				// never reply (the client times out and must recover).
			} else if (request.method === "Target.closeTarget") {
				closedTargets.push(request.params.targetId);
				socket.send(JSON.stringify({ id: request.id, result: { success: true } }));
			}
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = server.address().port;
	await writeFile(join(profile, "DevToolsActivePort"), `${port}\n/devtools/browser/test\n`);
	const restoreEnv = pinProfileEnv(profile);
	try {
		const result = await searchReddit("lost create response");
		assert.equal(result?.ok, false, "should settle with an error result");
		assert.match(result?.error ?? "", /no target id/);
		assert.equal(getTargetsCalls, 2, "snapshot + recovery getTargets calls");
		assert.ok(
			createUrl?.startsWith("data:text/plain,pi-webaio-"),
			"createTarget uses a unique marker URL",
		);
		assert.deepEqual(closedTargets, ["leaked-1"], "recovered orphan is closed");
		assert.ok(!closedTargets.includes("pre-1"), "pre-existing target untouched");
		// Give any stray promise rejections a tick to surface.
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.deepEqual(unhandled, [], "no unhandled rejections");
	} finally {
		process.off("unhandledRejection", onUnhandled);
		restoreEnv();
		await new Promise((resolve) => wss.close(resolve));
		await new Promise((resolve) => server.close(resolve));
	}
});

test("Reddit search settles cleanly and closes the socket when closeTarget fails", async () => {
	const profile = await mkdtemp(join(tmpdir(), "pi-webaio-reddit-profile-"));
	let closeAttempts = 0;
	let socketClosed = false;
	const server = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end("{}");
	});
	const wss = new WebSocketServer({ server });
	wss.on("connection", (socket) => {
		socket.on("close", () => {
			socketClosed = true;
		});
		socket.on("message", (data) => {
			const request = JSON.parse(data.toString());
			if (request.method === "Target.getTargets") {
				socket.send(JSON.stringify({ id: request.id, result: { targetInfos: [] } }));
			} else if (request.method === "Target.createTarget") {
				socket.send(JSON.stringify({ id: request.id, result: { targetId: "target-close-fail" } }));
			} else if (request.method === "Target.attachToTarget") {
				// Force a fast setup failure so teardown runs with a known
				// targetId against a still-open connection.
				socket.send(JSON.stringify({ id: request.id, error: { message: "attach denied" } }));
			} else if (request.method === "Target.closeTarget") {
				closeAttempts++;
				socket.send(JSON.stringify({ id: request.id, error: { message: "close denied" } }));
			}
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = server.address().port;
	await writeFile(join(profile, "DevToolsActivePort"), `${port}\n/devtools/browser/test\n`);
	const restoreEnv = pinProfileEnv(profile);
	try {
		const result = await searchReddit("close failure");
		assert.equal(result?.ok, false, "should settle with an error result");
		assert.match(result?.error ?? "", /attach denied/, "original error survives teardown");
		assert.equal(closeAttempts, 2, "closeTarget retried exactly once");
		// The CDP socket must be dropped even though teardown failed.
		const deadline = Date.now() + 2_000;
		while (!socketClosed && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(socketClosed, true, "CDP socket closed after failed teardown");
	} finally {
		restoreEnv();
		await new Promise((resolve) => wss.close(resolve));
		await new Promise((resolve) => server.close(resolve));
	}
});

test("CDP event timeout: an abandoned wait does not leak an unhandled rejection", async () => {
	const unhandled = [];
	const onUnhandled = (reason) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);

	try {
		// This models navigation failing before the caller can await its
		// competing Page.loadEventFired wait.
		const cdp = new CDPClient("ws://unused");
		cdp.waitForEvent("Page.loadEventFired", 10);
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.strictEqual(unhandled.length, 0);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});

test("CDPClient rejects connect failures and pre-connect sends promptly", async () => {
	const cdp = new CDPClient("ws://127.0.0.1:1");
	await assert.rejects(cdp.connect(), /WebSocket error/);
	await assert.rejects(cdp.send("Before.connect"), /closed/);
	cdp.close();
});

test("CDPClient clears response timers and closes idempotently", async () => {
	const wss = new WebSocketServer({ port: 0 });
	await new Promise((resolve) => wss.once("listening", resolve));
	wss.on("connection", (socket) => {
		socket.on("message", (data) => {
			const request = JSON.parse(data.toString());
			socket.send(JSON.stringify({ id: request.id, result: { ok: true } }));
		});
	});
	const port = wss.address().port;
	const cdp = new CDPClient(`ws://127.0.0.1:${port}`);
	try {
		await cdp.connect();
		assert.deepEqual(await cdp.send("Runtime.evaluate"), { ok: true });
		cdp.close();
		cdp.close();
	} finally {
		await new Promise((resolve) => wss.close(resolve));
	}
});

test("CDPClient.close settles pending requests without waiting for timeout", async () => {
	const wss = new WebSocketServer({ port: 0 });
	await new Promise((resolve) => wss.once("listening", resolve));
	wss.on("connection", () => {});
	const port = wss.address().port;
	const cdp = new CDPClient(`ws://127.0.0.1:${port}`);
	try {
		await cdp.connect();
		const pending = cdp.send("Never.responds");
		cdp.close();
		await assert.rejects(pending, /CDP connection closed/);
	} finally {
		await new Promise((resolve) => wss.close(resolve));
	}
});

test("CDP liveness probe consumes and closes the response", async () => {
	let requestClosed;
	const closed = new Promise((resolve) => (requestClosed = resolve));
	const server = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end('{"Browser":"test"}');
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	server.on("connection", (socket) => socket.once("close", requestClosed));
	const dir = await mkdtemp(join(tmpdir(), "pi-webaio-cdp-"));
	const port = server.address().port;
	await writeFile(
		join(dir, "DevToolsActivePort"),
		`${port}\n/devtools/browser/test\n`,
	);
	try {
		assert.equal(await cdpIsAvailable(join(dir, "DevToolsActivePort")), true);
		await Promise.race([
			closed,
			new Promise((_, reject) =>
				setTimeout(
					() => reject(new Error("response socket remained open")),
					500,
				),
			),
		]);
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
});

test("execution-context listener is removed when Runtime.enable fails", async () => {
	let removed = false;
	const failing = {
		onEvent() {
			return () => (removed = true);
		},
		async send() {
			throw new Error("session closed");
		},
	};
	await assert.rejects(
		captureMainContext(failing, "session-failed"),
		/session closed/,
	);
	assert.equal(removed, true);
});

test("execution-context listener cleanup and explicit cache cleanup", async () => {
	const calls = [];
	const listeners = new Set();
	const fake = {
		onEvent(_method, handler) {
			listeners.add(handler);
			return () => listeners.delete(handler);
		},
		async send(method) {
			calls.push(method);
			if (method === "Runtime.enable") {
				for (const handler of listeners)
					handler({
						context: {
							id: 7,
							auxData: { isDefault: true, type: "default", frameId: "root" },
						},
					});
			}
			if (method === "Page.getFrameTree")
				return { frameTree: { frame: { id: "root" } } };
			if (method === "Runtime.evaluate") return { result: { value: "ok" } };
			return {};
		},
	};
	assert.equal(await captureMainContext(fake, "session-a"), 7);
	assert.equal(listeners.size, 0);
	await evalInMainContext(fake, "session-a", "1");
	clearMainContext("session-a");
	await evalInMainContext(fake, "session-a", "1");
	assert.equal(calls.filter((method) => method === "Runtime.enable").length, 3);
});
