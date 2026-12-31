/**
 * Unit tests for:
 *   1. Request Queue
 *   2. Browser Pool  (light — skips Playwright-dependent tests)
 *   3. Session Router
 */

import assert from "node:assert";
import test from "node:test";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// ─── Import new modules (Node 24 strips .ts types natively) ─────────

import { RequestQueue, hasQueueFile } from "../src/request-queue.ts";
import { SessionRouter, parseRoutes } from "../src/session-router.ts";

// ═════════════════════════════════════════════════════════════════════
// 1. REQUEST QUEUE
// ═════════════════════════════════════════════════════════════════════

test("RequestQueue.create creates empty queue", async () => {
	const dir = join(tmpdir(), `rq-test-create-${Date.now()}`);
	const q = await RequestQueue.create(dir);
	assert.ok(q);
	// `duplicates` was added with path-based identity (issue #165 F14): the pull
	// must be able to report "6 URLs, 4 pages" honestly. This is the only strict
	// deep-equal consumer of stats(); webpull reads named fields only.
	assert.deepStrictEqual(q.stats(), {
		queued: 0,
		inProgress: 0,
		completed: 0,
		failed: 0,
		total: 0,
		duplicates: 0,
	});
	assert.strictEqual(q.isDone(), true);
	await q.close();
	await rm(dir, { recursive: true, force: true });
});

test("RequestQueue.add and next", async () => {
	const dir = join(tmpdir(), `rq-test-add-${Date.now()}`);
	const q = await RequestQueue.create(dir);
	await q.add(["https://a.com", "https://b.com", "https://c.com"]);

	const stats = q.stats();
	assert.strictEqual(stats.queued, 3);
	assert.strictEqual(stats.total, 3);
	assert.strictEqual(q.isDone(), false);

	// Dequeue one
	const url1 = await q.next();
	assert.strictEqual(url1, "https://a.com");
	assert.strictEqual(q.stats().inProgress, 1);

	// Dequeue remaining
	const url2 = await q.next();
	const url3 = await q.next();
	assert.strictEqual(url2, "https://b.com");
	assert.strictEqual(url3, "https://c.com");

	// All dequeued
	assert.strictEqual(await q.next(), null);

	await q.close();
	await rm(dir, { recursive: true, force: true });
});

test("RequestQueue.complete and fail transitions", async () => {
	const dir = join(tmpdir(), `rq-test-trans-${Date.now()}`);
	const q = await RequestQueue.create(dir);
	await q.add(["https://a.com", "https://b.com"]);

	const a = await q.next();
	assert.strictEqual(a, "https://a.com");
	await q.complete("https://a.com");

	const b = await q.next();
	assert.strictEqual(b, "https://b.com");
	const willRetry = await q.fail("https://b.com", "404 Not Found");

	// First failure → retry (queued again)
	assert.strictEqual(willRetry, true);
	assert.strictEqual(q.stats().queued, 1);
	assert.strictEqual(q.stats().failed, 0);

	// Consume it again, then fail 3 times to exhaust retries
	await q.next(); // b back to in_progress
	await q.fail("https://b.com", "404"); // retry 2
	await q.next(); // b again
	await q.fail("https://b.com", "404"); // retry 3 — exhausted
	assert.strictEqual(q.stats().failed, 1);
	assert.strictEqual(q.stats().completed, 1);
	assert.strictEqual(q.isDone(), true);

	await q.close();
	await rm(dir, { recursive: true, force: true });
});

test("RequestQueue persistence and resume", async () => {
	const dir = join(tmpdir(), `rq-test-persist-${Date.now()}`);
	const q = await RequestQueue.create(dir);
	await q.add(["https://a.com", "https://b.com", "https://c.com"]);

	// Simulate partial progress
	await q.next(); // a → in_progress
	await q.complete("https://a.com");
	await q.next(); // b → in_progress

	await q.close(); // flush to disk

	// Resume
	const resumed = await RequestQueue.resume(dir);
	assert.ok(resumed);
	const stats = resumed.stats();
	assert.strictEqual(stats.completed, 1); // a is done
	// b was in_progress → reset to queued
	assert.strictEqual(stats.queued + stats.inProgress, 2);
	assert.strictEqual(stats.total, 3);

	// Scan for .md files — none yet, so no extra completed
	const nextUrl = await resumed.next();
	assert.ok(nextUrl); // b or c

	await resumed.close();
	await rm(dir, { recursive: true, force: true });
});

test("RequestQueue resume preserves failed entries (TLA+ NoWedged recurrence)", async () => {
	// Recurrence: resume() used to reset EVERY non-completed entry (incl. failed)
	// to queued while keeping retries, wedging the queue: a queued entry with
	// retries >= MAX_RETRIES is skipped by next() forever yet keeps isDone()
	// false. Found by the tla/RequestQueue.tla model (CrashResume -> NoWedged).
	const dir = join(tmpdir(), `rq-test-failed-resume-${Date.now()}`);
	const q = await RequestQueue.create(dir);
	await q.add(["https://example.com/fail", "https://example.com/ok"]);

	// Drive the failing URL to terminal `failed` (MAX_RETRIES = 3).
	for (let i = 0; i < 3; i++) {
		const url = await q.next();
		assert.strictEqual(url, "https://example.com/fail");
		await q.fail(url, `boom ${i}`);
	}
	assert.strictEqual(q.stats().failed, 1);
	await q.close(); // flush to disk

	const resumed = await RequestQueue.resume(dir);
	assert.ok(resumed);
	// Failed must stay failed across resume, never become unretryable queued.
	assert.strictEqual(resumed.stats().failed, 1);
	for (const entry of resumed.snapshot()) {
		assert.ok(
			entry.status !== "queued" || entry.retries < 3,
			`wedged entry: ${entry.url} queued with retries=${entry.retries}`,
		);
	}

	// The remaining work must drain to done: no hang with next()=null, !isDone().
	const rest = await resumed.next();
	assert.strictEqual(rest, "https://example.com/ok");
	await resumed.complete(rest);
	assert.strictEqual(await resumed.next(), null);
	assert.strictEqual(resumed.isDone(), true);

	await resumed.close();
	await rm(dir, { recursive: true, force: true });
});

test("RequestQueue can requeue completed entries whose output is missing", async () => {
	const dir = join(tmpdir(), `rq-test-missing-output-${Date.now()}`);
	const q = await RequestQueue.create(dir);
	await q.add(["https://example.com/missing"]);
	await q.next();
	await q.complete("https://example.com/missing");
	await q.close();

	const resumed = await RequestQueue.resume(dir);
	assert.ok(resumed);
	assert.strictEqual(await resumed.requeueCompletedMissingFiles(), 1);
	assert.strictEqual(await resumed.next(), "https://example.com/missing");

	await resumed.close();
	await rm(dir, { recursive: true, force: true });
});

test("RequestQueue resume detects existing .md files", async () => {
	const dir = join(tmpdir(), `rq-test-mdscan-${Date.now()}`);
	await mkdir(dir, { recursive: true });

	// Write a fake markdown file with frontmatter URL
	await writeFile(
		join(dir, "page-a.md"),
		"---\ntitle: \"Page A\"\nurl: \"https://example.com/page-a\"\n---\n\nContent here",
		"utf8",
	);

	// Create queue with that URL
	const q = await RequestQueue.create(dir);
	await q.add(["https://example.com/page-a", "https://example.com/page-b"]);
	await q.close();

	// Resume should detect page-a.md as completed
	const resumed = await RequestQueue.resume(dir);
	assert.ok(resumed);
	assert.strictEqual(resumed.stats().completed, 1);
	assert.strictEqual(resumed.stats().queued, 1); // page-b still queued

	await resumed.close();
	await rm(dir, { recursive: true, force: true });
});

test("RequestQueue resume marks a backfilled seed completed when its file exists", async () => {
	const dir = join(tmpdir(), `rq-test-seed-resume-${Date.now()}`);
	await mkdir(dir, { recursive: true });
	await writeFile(
		join(dir, "page-seed.md"),
		"---\ntitle: \"Seed\"\nurl: \"https://example.com/seed.json\"\n---\n\nContent here",
		"utf8",
	);

	const q = await RequestQueue.create(dir);
	await q.add(["https://example.com/other"]);
	await q.close();

	const resumed = await RequestQueue.resume(dir);
	assert.ok(resumed);
	await resumed.addPreservingCompletedFiles([
		"https://example.com/seed.json?view=full#section",
	]);
	assert.strictEqual(resumed.stats().completed, 1);
	assert.strictEqual(resumed.stats().queued, 1);
	assert.strictEqual(await resumed.next(), "https://example.com/other");

	await resumed.close();
	await rm(dir, { recursive: true, force: true });
});

test("hasQueueFile detects queue", async () => {
	const dir = join(tmpdir(), `rq-test-hqf-${Date.now()}`);
	assert.strictEqual(hasQueueFile(dir), false);
	const q = await RequestQueue.create(dir);
	await q.add(["https://a.com"]);
	await q.close();
	assert.strictEqual(hasQueueFile(dir), true);
	await rm(dir, { recursive: true, force: true });
});

test("RequestQueue.getInProgress returns in-progress URLs", async () => {
	const dir = join(tmpdir(), `rq-test-ip-${Date.now()}`);
	const q = await RequestQueue.create(dir);
	await q.add(["https://a.com", "https://b.com"]);
	await q.next(); // a → in_progress
	const ip = q.getInProgress();
	assert.deepStrictEqual(ip, ["https://a.com"]);
	await q.close();
	await rm(dir, { recursive: true, force: true });
});

// ═════════════════════════════════════════════════════════════════════
// 2. SESSION ROUTER
// ═════════════════════════════════════════════════════════════════════

test("SessionRouter substring matching", () => {
	const router = new SessionRouter([
		{ pattern: "/api/", mode: "fast" },
		{ pattern: "/docs/", mode: "fingerprint" },
	]);

	let match = router.match("https://example.com/api/users");
	assert.ok(match);
	assert.strictEqual(match.mode, "fast");
	assert.strictEqual(match.extractor, undefined);

	match = router.match("https://example.com/docs/guide");
	assert.ok(match);
	assert.strictEqual(match.mode, "fingerprint");

	// No match → null
	match = router.match("https://example.com/blog");
	assert.strictEqual(match, null);
});

test("SessionRouter glob matching", () => {
	const router = new SessionRouter([
		{ pattern: "*/protected/*", mode: "browser" },
		{ pattern: "*/public/*", mode: "fast" },
	]);

	let match = router.match("https://example.com/protected/dashboard");
	assert.ok(match);
	assert.strictEqual(match.mode, "browser");

	match = router.match("https://example.com/public/landing");
	assert.ok(match);
	assert.strictEqual(match.mode, "fast");

	// No match
	match = router.match("https://example.com/other/page");
	assert.strictEqual(match, null);
});

test("SessionRouter glob wildcards cross slashes and regex chars are literal", () => {
	const router = new SessionRouter([
		{ pattern: "*/files/a.b/*", mode: "browser" },
	]);
	assert.ok(
		router.match("https://example.com/x/y/files/a.b/deep/page"),
		"router globs keep the legacy cross-slash * behavior",
	);
	assert.strictEqual(
		router.match("https://example.com/x/files/axb/page"),
		null,
		". in a route glob must match a literal dot only",
	);
	const matches = (pattern, path) =>
		new SessionRouter([{ pattern, mode: "fast" }]).match(`https://example.com${path}`) !== null;
	assert.ok(matches("/docs/**", "/docs/a/b"), "** is the same as *");
	assert.ok(matches("/a*b*c", "/a-b-c-b-c"), "the last piece is matched at the end");
	assert.ok(!matches("/a*b", "/a-b-c"), "a glob covers the whole path");
	assert.ok(!matches("/a*b*b", "/ab"), "one letter stands for one piece only");
	assert.ok(!matches("/docs*", "/x/docs"), "from its start");
	assert.ok(!matches("/ab*ba", "/aba"), "the first and last piece may not overlap");
	assert.ok(!matches("/a?*", "/ab"), "? is literal");
});

test("SessionRouter regex matching", () => {
	const router = new SessionRouter([
		{ pattern: "/^\\/api\\/v\\d+/", mode: "fast" },
	]);

	let match = router.match("https://example.com/api/v2/users");
	assert.ok(match);
	assert.strictEqual(match.mode, "fast");

	match = router.match("https://example.com/api/v1/products");
	assert.ok(match);

	// No match
	match = router.match("https://example.com/api/legacy");
	assert.strictEqual(match, null);
});

test("SessionRouter first match wins", () => {
	const router = new SessionRouter([
		{ pattern: "/api/", mode: "fast" },
		{ pattern: "/api/v2/", mode: "browser" }, // more specific but later
	]);

	// First match is /api/ (less specific but earlier)
	const match = router.match("https://example.com/api/v2/users");
	assert.ok(match);
	assert.strictEqual(match.mode, "fast");
});

test("SessionRouter route ordering", () => {
	const router = new SessionRouter();
	router.add({ pattern: "/api/v2/", mode: "browser" });
	router.add({ pattern: "/api/", mode: "fast" });

	// Now /api/v2/ is first and wins over /api/
	const match = router.match("https://example.com/api/v2/users");
	assert.ok(match);
	assert.strictEqual(match.mode, "browser");
});

test("SessionRouter per-route overrides", () => {
	const router = new SessionRouter([
		{ pattern: "/api/", mode: "fast", browser: "firefox_147", extractor: "npm" },
	]);

	const match = router.match("https://example.com/api/packages");
	assert.ok(match);
	assert.strictEqual(match.mode, "fast");
	assert.strictEqual(match.browser, "firefox_147");
	assert.strictEqual(match.extractor, "npm");
	assert.strictEqual(match.os, undefined);
});

test("parseRoutes from Route objects", () => {
	const routes = parseRoutes([
		{ pattern: "/api/", mode: "fast" },
		{ pattern: "/docs/", mode: "browser", extractor: "wikipedia" },
	]);
	assert.strictEqual(routes.length, 2);
	assert.strictEqual(routes[0].pattern, "/api/");
	assert.strictEqual(routes[0].mode, "fast");
	assert.strictEqual(routes[1].extractor, "wikipedia");
});

test("parseRoutes from string JSON", () => {
	const routes = parseRoutes('[{"pattern":"/api/","mode":"fast"}]');
	assert.strictEqual(routes.length, 1);
	assert.strictEqual(routes[0].pattern, "/api/");
	assert.strictEqual(routes[0].mode, "fast");
});

test("parseRoutes from arrow syntax", () => {
	const routes = parseRoutes(["/api/ -> fast", "/docs/ -> browser"]);
	assert.strictEqual(routes.length, 2);
	assert.strictEqual(routes[0].pattern, "/api/");
	assert.strictEqual(routes[0].mode, "fast");
});

test("parseRoutes from whitespace syntax", () => {
	const routes = parseRoutes(["/api/ fast", "/docs/ browser"]);
	assert.strictEqual(routes.length, 2);
	assert.strictEqual(routes[0].pattern, "/api/");
	assert.strictEqual(routes[0].mode, "fast");
});

test("parseRoutes handles empty/null/undefined", () => {
	assert.deepStrictEqual(parseRoutes(null), []);
	assert.deepStrictEqual(parseRoutes(undefined), []);
	assert.deepStrictEqual(parseRoutes([]), []);
	assert.deepStrictEqual(parseRoutes(""), []);
});

// ═════════════════════════════════════════════════════════════════════
// 3. BROWSER POOL — light tests only (no Playwright in CI)
// ═════════════════════════════════════════════════════════════════════

test("BrowserPool constructor and stats", async () => {
	const { BrowserPool } = await import("../src/browser-pool.ts");
	const pool = new BrowserPool({ maxBrowsers: 2, maxPagesPerBrowser: 10 });
	assert.ok(pool);
	assert.strictEqual(pool.closed, false);
	const stats = pool.stats();
	assert.strictEqual(stats.browsers, 0);
	assert.strictEqual(stats.totalLaunched, 0);
	assert.strictEqual(stats.crashes, 0);
	await pool.drain();
	assert.strictEqual(pool.closed, true);
});

test("BrowserPool drain on empty pool", async () => {
	const { BrowserPool } = await import("../src/browser-pool.ts");
	const pool = new BrowserPool();
	await pool.drain(); // should not throw
	assert.strictEqual(pool.closed, true);
});

test("BrowserPool closed flag behavior", async () => {
	const { BrowserPool } = await import("../src/browser-pool.ts");
	const pool = new BrowserPool();
	await pool.drain();
	try {
		await pool.acquirePage();
		assert.fail("Should have thrown");
	} catch (err) {
		assert.ok(err.message.includes("closed"));
	}
});

test("BrowserPool budget recycle never kills checked-out pages (TLA+ KILL-IN-FLIGHT recurrence)", async () => {
	// Recurrence: findAvailableBrowser() recycled at-budget browsers even with
	// pages checked out, closing in-flight pages (spurious navigation failures
	// -> pages wrongly marked failed). Found by tla/BrowserPool.tla (I1).
	// Fakes stand in for Playwright (child-process boundary); no launch path
	// is reached, so no real browser ever starts. The at-budget browser's
	// close() is gated so the background recycle can never kick a relaunch.
	const { BrowserPool } = await import("../src/browser-pool.ts");
	const pool = new BrowserPool({ maxBrowsers: 2, maxPagesPerBrowser: 1 });

	let killed = 0;
	let atBudgetCloses = 0;
	let gateRelaunch = true;
	let releaseGate;
	const heldClose = () => {
		killed++;
		return Promise.resolve();
	};
	const freshPage = () => ({
		setDefaultTimeout() {},
		on() {},
		close: () => Promise.resolve(),
	});
	const freshContext = () => ({ newPage: async () => freshPage() });
	// The gate stalls the background recycle tail (which would otherwise kick
	// a real relaunch) without affecting the synchronous kill under test.
	const atBudgetBrowser = {
		contexts: () => [freshContext()],
		close: () => {
			atBudgetCloses++;
			return gateRelaunch ? new Promise((r) => (releaseGate = r)) : Promise.resolve();
		},
	};
	const freshBrowser = { contexts: () => [freshContext()], close: async () => {} };
	pool.browsers.push(
		{ browser: atBudgetBrowser, pagesInUse: new Set([{ close: heldClose }]), pagesUsed: 1, closed: false },
		{ browser: freshBrowser, pagesInUse: new Set(), pagesUsed: 0, closed: false },
	);

	try {
		const acquired = await pool.acquirePage();
		assert.strictEqual(acquired.browser, freshBrowser);
		assert.strictEqual(killed, 0); // the checked-out page must survive
		assert.strictEqual(atBudgetCloses, 0); // the busy browser is left alone
		acquired.release();
	} finally {
		gateRelaunch = false;
		releaseGate?.();
		await pool.drain();
	}
});

test("BrowserPool concurrent acquire respects maxBrowsers cap (TLA+ OVER-CAP recurrence)", async () => {
	// Recurrence: launchBrowser() dedup fall-through launched without re-checking
	// maxBrowsers, so concurrent callers exceeded maxBrowsers (tla/OVER-CAP).
	const { BrowserPool } = await import("../src/browser-pool.ts");
	const pool = new BrowserPool({ maxBrowsers: 1, maxPagesPerBrowser: 1 });

	let launchCount = 0;
	let resolveLaunch1;
	const launch1Gate = new Promise((r) => { resolveLaunch1 = r; });

	pool._launchBrowser = async () => {
		const id = ++launchCount;
		if (id === 1) await launch1Gate;
		const fakePage = { setDefaultTimeout() {}, on() {}, close: async () => {} };
		const fakeContext = { newPage: async () => fakePage };
		const fakeBrowser = { contexts: () => [fakeContext], close: async () => {} };
		const pb = {
			browser: fakeBrowser,
			pagesInUse: new Set(),
			pagesUsed: 0,
			closed: false,
		};
		pool.browsers.push(pb);
		pool.totalLaunched++;
		pool.notifyWaiters();
		return pb;
	};

	const p1 = pool.acquirePage();
	const p2 = pool.acquirePage();
	resolveLaunch1();

	const page1 = await p1;
	assert.strictEqual(launchCount, 1);
	assert.strictEqual(pool.stats().browsers, 1);

	// page2 waits until page1 is released because maxBrowsers=1 and maxPages=1
	page1.release();
	const page2 = await p2;
	assert.strictEqual(pool.stats().browsers, 1);
	page2.release();
	await pool.drain();
});

test("BrowserPool drain closes in-flight browser launches (TLA+ DRAIN-LEAK recurrence)", async () => {
	// Recurrence: drain() did not await or close launches resolving after drain(),
	// leaking orphan browser processes and adding them to drained pools.
	const { BrowserPool } = await import("../src/browser-pool.ts");
	const pool = new BrowserPool({ maxBrowsers: 1 });

	let resolveLaunch;
	const launchGate = new Promise((r) => { resolveLaunch = r; });
	let browserClosed = false;

	pool._launchBrowser = async () => {
		await launchGate;
		const fakePage = { setDefaultTimeout() {}, on() {}, close: async () => {} };
		const fakeContext = { newPage: async () => fakePage };
		const fakeBrowser = {
			contexts: () => [fakeContext],
			close: async () => { browserClosed = true; },
		};
		if (pool._closed) {
			await fakeBrowser.close();
			throw new Error("BrowserPool is closed");
		}
		const pb = {
			browser: fakeBrowser,
			pagesInUse: new Set(),
			pagesUsed: 0,
			closed: false,
		};
		pool.browsers.push(pb);
		return pb;
	};

	const p1 = pool.acquirePage();
	const drainPromise = pool.drain();
	resolveLaunch();
	await drainPromise;

	await assert.rejects(p1, /closed/);
	assert.strictEqual(pool.stats().browsers, 0);
	assert.strictEqual(browserClosed, true);
});
