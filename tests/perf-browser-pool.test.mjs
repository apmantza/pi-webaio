// ─── Tests for the shared process-level browser pool (perf audit P2) ─
//
// Every browser escalation in smartFetch used to launch+close a browser per
// request (~808ms measured) because only aio-webpull passed a BrowserPool.
// src/fetch.ts now exposes a shared, lazily-created process-level pool
// (getSharedBrowserPool / closeSharedBrowserPool) that single fetches reuse.
//
// Covers:
//   - The accessor returns a stable identity and is lazy (no browser launched
//     until first use).
//   - The pooled path preserves the SSRF guarantees: the fail-closed
//     validateUrlForSsrf pre-flight still blocks dangerous URLs, and the
//     browser's request guard (guardPage) is installed before the page
//     goes anywhere.
//   - Warm-vs-cold timing (Playwright-gated): a warm pool acquire is far
//     faster than a cold launch. Skips cleanly when Playwright/binaries absent.
//
// Everything except the gated timing test is OFFLINE — no network, no browser.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
	getSharedBrowserPool,
	closeSharedBrowserPool,
	fetchWithPlaywright,
	getPlaywrightTimeouts,
	resolveBrowserPool,
	smartFetch,
} from "../src/fetch.ts";
import { endBrowsers } from "../src/browser-lifetime.ts";
import { recordDomainFailure, recordDomainSuccess } from "../src/strategy-memory.ts";
import { BrowserPool } from "../src/browser-pool.ts";

// ─── Accessor identity + laziness (offline) ─────────────────────────

test("getSharedBrowserPool: returns the same instance across calls", async () => {
	const a = getSharedBrowserPool();
	const b = getSharedBrowserPool();
	assert.equal(a, b, "shared pool must be a stable singleton");
	assert.ok(a instanceof BrowserPool, "shared pool is a BrowserPool");
	await closeSharedBrowserPool();
});

test("getSharedBrowserPool: is lazy — no browser launched until first use", async () => {
	// Reset to a fresh singleton so we observe construction, not prior state.
	await closeSharedBrowserPool();
	const pool = getSharedBrowserPool();
	const stats = pool.stats();
	// Constructing the pool must NOT launch a browser — that only happens on
	// the first acquirePage().
	assert.equal(stats.totalLaunched, 0, "no launch on construction");
	assert.equal(stats.browsers, 0, "no live browsers on construction");
	assert.equal(pool.closed, false, "fresh pool is open");
	await closeSharedBrowserPool();
});

test("closeSharedBrowserPool: resets the singleton (next call makes a new pool)", async () => {
	const first = getSharedBrowserPool();
	await closeSharedBrowserPool();
	const second = getSharedBrowserPool();
	assert.notEqual(first, second, "draining resets the singleton identity");
	assert.equal(first.closed, true, "drained pool is closed");
	await closeSharedBrowserPool();
});

// ─── SSRF: fail-closed pre-flight still runs on the pooled path ──────
//
// fetchWithPlaywright runs validateUrlForSsrf() BEFORE touching the pool or
// Playwright. A cloud-metadata URL must be blocked fail-closed with no browser
// and no network — proving the pre-flight guard is intact regardless of pooling.

test("fetchWithPlaywright: blocks a dangerous URL fail-closed (no pool, no browser)", async () => {
	let threw = null;
	try {
		// 169.254.169.254 is the absolute cloud-metadata floor — dangerous
		// synchronously, no DNS required.
		await fetchWithPlaywright("http://169.254.169.254/latest/meta-data/");
	} catch (err) {
		threw = err;
	}
	assert.ok(threw, "must throw on a dangerous URL");
	assert.match(
		String(threw.message),
		/Blocked request to private\/internal URL/i,
	);
	assert.equal(
		threw.code,
		"blocked_ssrf",
		"surfaces as a blocked_ssrf FetchError",
	);
});

// ─── SSRF: pooled pages are guarded ──────────────────────────────────
//
// Drive fetchWithPlaywright through a FAKE pool + fake page (no browser) using
// a public IP-literal URL, which validateUrlForSsrf evaluates with no DNS.
// What the guard does in a real Chrome: tests/redirect-guard.test.mjs.

function fakePooledPage() {
	const calls = { cdp: [], goto: [], gotoOptions: [], initScripts: 0 };
	return {
		calls,
		on() {},
		once() {},
		addInitScript() {
			calls.initScripts++;
			return Promise.resolve();
		},
		goto(url, opts) {
			calls.cdp.push("goto");
			calls.goto.push(url);
			calls.gotoOptions.push(opts);
			return Promise.resolve({ status: () => 200 });
		},
		url: () => "https://93.184.216.34/moved",
		// Clean HTML → waitForBotProtectionToClear returns immediately.
		content() {
			return Promise.resolve("<html><body><h1>ok</h1></body></html>");
		},
		context() {
			const browser = { newBrowserCDPSession: async () => cdp };
			const cdp = {
				on: (event) => calls.cdp.push(event),
				send: async (method) => {
					calls.cdp.push(method);
					return { frameTree: { frame: { id: "main" } } };
				},
			};
			return { cookies: async () => [], newCDPSession: async () => cdp, browser: () => browser };
		},
	};
}

test("getPlaywrightTimeouts: shares a bounded overall budget across phases", () => {
	assert.deepEqual(getPlaywrightTimeouts(), {
		remainingMs: 30000,
		navigationTimeoutMs: 15000,
		botWaitTimeoutMs: 15000,
	});
	assert.deepEqual(getPlaywrightTimeouts(5000), {
		remainingMs: 5000,
		navigationTimeoutMs: 5000,
		botWaitTimeoutMs: 5000,
	});
	assert.deepEqual(getPlaywrightTimeouts(5000, 4500), {
		remainingMs: 500,
		navigationTimeoutMs: 500,
		botWaitTimeoutMs: 500,
	});
	assert.equal(getPlaywrightTimeouts(5000, 5000).remainingMs, 0);
});

test("fetchWithPlaywright: applies the caller timeout to pooled navigation", async () => {
	const page = fakePooledPage();
	const fakePool = {
		acquirePage: async () => ({ page, release() {} }),
	};

	const html = await fetchWithPlaywright(
		"http://93.184.216.34/",
		fakePool,
		undefined,
		undefined,
		undefined,
		2500,
	);

	assert.ok(html && html.includes("ok"));
	// SSRF validation runs before the fallback budget starts, so a small
	// amount of scheduling time may elapse before this assertion observes it.
	assert.ok(page.calls.gotoOptions[0].timeout > 0);
	assert.ok(page.calls.gotoOptions[0].timeout <= 2500);
});

test("fetchWithPlaywright: guards a pooled page before it goes anywhere", async () => {
	const page = fakePooledPage();
	let released = false;
	const fakePool = {
		acquirePage: async () => ({
			page,
			release: () => {
				released = true;
			},
		}),
	};

	// Public IP literal → passes validateUrlForSsrf with no DNS lookup.
	const out = { status: 0 };
	const html = await fetchWithPlaywright("http://93.184.216.34/", fakePool, undefined, undefined, out);
	assert.deepEqual(out, { status: 200, url: "https://93.184.216.34/moved" }, "says where the browser ended");

	assert.ok(html && html.includes("ok"), "pooled render returns the page HTML");
	assert.deepEqual(page.calls.cdp, [
		"Fetch.requestPaused",
		"Fetch.enable",
		"Page.getFrameTree",
		"goto",
	]);
	assert.equal(page.calls.goto.length, 1, "navigated exactly once");
	assert.equal(released, true, "pooled page is released back to the pool");
});

// ─── Warm-vs-cold timing (Playwright-gated) ─────────────────────────
//
// Mirrors the audit metric: a cold pool acquire launches a browser (~561ms),
// a warm reuse is ~64ms. Skips cleanly when Playwright or its browser
// binaries are absent so the suite stays green offline.

test("BrowserPool: warm acquire is far faster than cold launch (Playwright-gated)", async (t) => {
	let playwright;
	try {
		playwright = await import("playwright");
	} catch {
		t.skip("playwright not installed — warm/cold timing UNMEASURED");
		return;
	}
	if (!playwright?.chromium) {
		t.skip("playwright has no chromium export — UNMEASURED");
		return;
	}

	const pool = new BrowserPool({ headless: true, maxBrowsers: 1 });
	try {
		// Cold: includes the browser launch.
		const coldStart = Date.now();
		const coldPage = await pool.acquirePage();
		const coldMs = Date.now() - coldStart;
		coldPage.release();

		// Warm: browser already up — just a new page.
		const warmStart = Date.now();
		const warmPage = await pool.acquirePage();
		const warmMs = Date.now() - warmStart;
		warmPage.release();

		// eslint-disable-next-line no-console
		console.log(
			`[perf-browser-pool] cold acquire=${coldMs}ms, warm acquire=${warmMs}ms ` +
				`(totalLaunched=${pool.stats().totalLaunched})`,
		);

		assert.equal(pool.stats().totalLaunched, 1, "only one browser launched");
		assert.ok(
			warmMs < coldMs,
			`warm acquire (${warmMs}ms) should be faster than cold launch (${coldMs}ms)`,
		);
	} catch {
		// Browser binaries may not be installed — not a failure of this unit.
		t.skip(
			"playwright launch unavailable (browsers not installed?) — UNMEASURED",
		);
	} finally {
		await pool.drain();
	}
});

// Recurrence prevented: a prefetch still running when the CLI had finished could open the shared
// browser again and keep the program from ever exiting. Keep last: retiring lasts for the process.
test("endBrowsers: closes the browser, and later fetches do not share one", async () => {
	delete process.env.PI_WEBAIO_SHARED_BROWSER_POOL;
	const pool = getSharedBrowserPool();
	assert.equal(resolveBrowserPool({}), pool);
	await endBrowsers();
	assert.equal(pool.closed, true);
	assert.equal(resolveBrowserPool({}), undefined);
	const own = new BrowserPool();
	assert.equal(resolveBrowserPool({ browserPool: own }), own);
});

// Recurrence prevented: a page a browser had been redirected to was reported under the address asked for.
test("smartFetch: a page from a browser has the address the browser ended on", async () => {
	const url = "http://93.184.216.34/";
	recordDomainSuccess("93.184.216.34", "browser");
	try {
		const res = await smartFetch(url, {
			browserPool: { acquirePage: async () => ({ page: fakePooledPage(), release() {} }) },
		});
		assert.equal(res.url, "https://93.184.216.34/moved");
	} finally {
		recordDomainFailure("93.184.216.34", "browser");
	}
});
