import { runInCallContext } from "../src/call-context.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { setConfigDir } from "../src/config.ts";
import { parseBraveApiResults } from "../src/search-engines.ts";
import { sessionEngineHealth } from "../src/search-health.ts";
import {
	buildEngineStatusMap,
	classifyEngineStatus,
	engineStatusNotes,
	describeEngineStatus,
	formatEngineLatency,
} from "../src/search-status.ts";
import { searchWeb } from "../src/search.ts";
import { storeSearchResults } from "../src/session-store.ts";

// ─── classifyEngineStatus — one test per outcome (P2) ──────────────
// The classifier is the pure core of the per-engine status map, so each
// mocked engine outcome is asserted here in isolation. Everything is offline:
// outcomes are plain objects shaped like `searchWeb`'s internal records.

test("classifyEngineStatus: ok when results parsed (HTTP 200, count > 0)", () => {
	assert.strictEqual(
		classifyEngineStatus({
			id: "ddg",
			httpStatus: 200,
			count: 10,
			latencyMs: 800,
		}),
		"ok",
	);
});

test("classifyEngineStatus: empty when HTTP 200 but 0 results parsed", () => {
	assert.strictEqual(
		classifyEngineStatus({
			id: "yahoo",
			httpStatus: 200,
			count: 0,
			latencyMs: 500,
		}),
		"empty",
	);
});

test("classifyEngineStatus: cooled_down skip reason takes precedence", () => {
	assert.strictEqual(
		classifyEngineStatus({
			id: "brave",
			httpStatus: null,
			count: 0,
			latencyMs: 0,
			skipReason: "cooled_down",
		}),
		"cooled_down",
	);
});

test("classifyEngineStatus: quota when the response is flagged as rate-limit", () => {
	assert.strictEqual(
		classifyEngineStatus({
			id: "brave",
			httpStatus: 429,
			count: 0,
			latencyMs: 300,
			quota: true,
		}),
		"quota",
	);
});

test("classifyEngineStatus: http_<code> for non-quota HTTP >= 400", () => {
	assert.strictEqual(
		classifyEngineStatus({
			id: "bing",
			httpStatus: 429,
			count: 0,
			latencyMs: 300,
		}),
		"http_429",
	);
	assert.strictEqual(
		classifyEngineStatus({
			id: "bing",
			httpStatus: 503,
			count: 0,
			latencyMs: 300,
		}),
		"http_503",
	);
});

test("classifyEngineStatus: error when the request threw", () => {
	assert.strictEqual(
		classifyEngineStatus({
			id: "ddg",
			httpStatus: null,
			count: 0,
			latencyMs: 120,
			skipReason: "error",
		}),
		"error",
	);
});

// ─── buildEngineStatusMap — shape, counts, latency (P2 + P5) ───────

test("buildEngineStatusMap: records status, count, and a numeric latencyMs per engine", () => {
	const map = buildEngineStatusMap([
		{ id: "ddg", httpStatus: 200, count: 10, latencyMs: 1200 },
		{
			id: "brave",
			httpStatus: null,
			count: 0,
			latencyMs: 0,
			skipReason: "cooled_down",
		},
		{ id: "yahoo", httpStatus: 429, count: 0, latencyMs: 350 },
		{ id: "bing", httpStatus: 200, count: 0, latencyMs: 480 },
	]);

	assert.strictEqual(map.ddg.status, "ok");
	assert.strictEqual(map.ddg.count, 10);
	assert.strictEqual(typeof map.ddg.latencyMs, "number");
	assert.strictEqual(map.ddg.latencyMs, 1200);

	assert.strictEqual(map.brave.status, "cooled_down");
	assert.strictEqual(map.brave.count, 0);
	assert.strictEqual(typeof map.brave.latencyMs, "number");

	assert.strictEqual(map.yahoo.status, "http_429");
	assert.strictEqual(map.yahoo.count, 0);
	assert.strictEqual(typeof map.yahoo.latencyMs, "number");
	assert.strictEqual(map.yahoo.latencyMs, 350);

	assert.strictEqual(map.bing.status, "empty");
	assert.strictEqual(map.bing.count, 0);
	assert.strictEqual(typeof map.bing.latencyMs, "number");
});

test("buildEngineStatusMap: always completes the map, defaulting unattempted engines to disabled", () => {
	const map = buildEngineStatusMap([
		{ id: "ddg", httpStatus: 200, count: 5, latencyMs: 0 },
	]);
	assert.strictEqual(map.ddg.status, "ok");
	for (const id of ["brave", "yahoo", "bing", "reddit"]) {
		assert.strictEqual(map[id].status, "disabled");
		assert.strictEqual(map[id].count, 0);
		assert.strictEqual(map[id].latencyMs, 0);
	}
});

// ─── engineStatusNotes — the rendered note string (P2) ─────────────

test("engineStatusNotes: emits a note per non-ok engine, skips ok and disabled", () => {
	const map = buildEngineStatusMap([
		{ id: "ddg", httpStatus: 200, count: 10, latencyMs: 900 },
		{
			id: "brave",
			httpStatus: null,
			count: 0,
			latencyMs: 0,
			skipReason: "cooled_down",
		},
		{ id: "yahoo", httpStatus: 429, count: 0, latencyMs: 300 },
		// bing absent → disabled → no note
	]);
	const notes = engineStatusNotes(map);
	assert.ok(
		notes.some((n) => n === "_(Brave: cooled down after recent failures)_"),
		`expected a Brave cooled-down note, got: ${JSON.stringify(notes)}`,
	);
	assert.ok(
		notes.some((n) => n === "_(Yahoo: HTTP 429)_"),
		`expected a Yahoo HTTP 429 note, got: ${JSON.stringify(notes)}`,
	);
	assert.ok(
		!notes.some((n) => n.includes("DDG")),
		"ok engine must not be noted",
	);
	assert.ok(
		!notes.some((n) => n.includes("Bing")),
		"disabled engine must not be noted",
	);
});

test("engineStatusNotes: a legitimately-empty engine is distinguished from a failure", () => {
	const map = buildEngineStatusMap([
		{ id: "yahoo", httpStatus: 200, count: 0, latencyMs: 400 },
	]);
	assert.deepStrictEqual(engineStatusNotes(map), [
		"_(Yahoo: returned 0 results)_",
	]);
});

test("engineStatusNotes: all-ok map produces no notes", () => {
	const map = buildEngineStatusMap([
		{ id: "ddg", httpStatus: 200, count: 10, latencyMs: 900 },
		{ id: "brave", httpStatus: 200, count: 8, latencyMs: 700 },
	]);
	assert.deepStrictEqual(engineStatusNotes(map), []);
});

// ─── describeEngineStatus / formatEngineLatency helpers ────────────

test("describeEngineStatus: maps statuses to human-readable reasons", () => {
	assert.strictEqual(
		describeEngineStatus("quota"),
		"rate-limited / quota exhausted",
	);
	assert.strictEqual(describeEngineStatus("error"), "network error");
	assert.strictEqual(
		describeEngineStatus("cooled_down"),
		"cooled down after recent failures",
	);
	assert.strictEqual(describeEngineStatus("http_503"), "HTTP 503");
});

test("formatEngineLatency: renders ms below 1s and seconds at/above 1s", () => {
	assert.strictEqual(formatEngineLatency(340), "340ms");
	assert.strictEqual(formatEngineLatency(1200), "1.2s");
});

// ─── searchWeb backward-compat (offline, cache-served path) ────────
// Priming the search cache makes searchWeb return via its cached branch with
// no network I/O, letting us assert the return shape keeps the legacy count
// fields AND carries the new engineStatus map.

test("searchWeb: keeps backward-compat count fields and adds a complete engineStatus map", async () => {
	const query = "engine-status-backcompat-probe";
	storeSearchResults(query, [
		{
			title: "Example",
			url: "https://example.com/",
			snippet: "s",
			domain: "example.com",
		},
	]);
	const r = await searchWeb(query);

	// Legacy per-engine count fields are still present and numeric.
	assert.strictEqual(typeof r.ddgCount, "number");
	assert.strictEqual(typeof r.braveCount, "number");
	assert.strictEqual(typeof r.yahooCount, "number");
	assert.strictEqual(typeof r.bingCount, "number");
	assert.strictEqual(typeof r.redditCount, "number");
	assert.strictEqual(r.ddgCount, 1);

	// New per-engine status map is present and complete for all five engines.
	assert.ok(r.engineStatus, "engineStatus map must be present");
	for (const id of ["ddg", "brave", "yahoo", "bing", "reddit"]) {
		const entry = r.engineStatus[id];
		assert.ok(entry, `engineStatus.${id} must be present`);
		assert.strictEqual(typeof entry.count, "number");
		assert.strictEqual(typeof entry.latencyMs, "number");
		assert.strictEqual(typeof entry.status, "string");
	}
	assert.strictEqual(r.engineStatus.ddg.status, "ok");
});

// ─── Brave lane: Search API with a key, not asked without ────────
// A failing API call must stay visible and must not fall back to the page.

// Never read the developer's own key: a real one would change which lane runs.
const configDir = mkdtempSync(join(tmpdir(), "piwebaio-brave-test-"));
const savedBraveKey = process.env.BRAVE_API_KEY;
beforeEach(() => {
	setConfigDir(configDir);
	delete process.env.BRAVE_API_KEY;
	sessionEngineHealth.clear();
});
after(() => {
	if (savedBraveKey !== undefined) process.env.BRAVE_API_KEY = savedBraveKey;
	rmSync(configDir, { recursive: true, force: true });
});

/** Brave's API and its public page. */
const BRAVE_HOSTS = ["api.search.brave.com", "search.brave.com"];

/** Run one search; every engine but Brave answers with an empty page. */
async function searchWithBrave(query, { status = 200, text = "" } = {}) {
	const calls = [];
	const result = await searchWeb(query, undefined, {
		engineDeadlineMs: 2000,
		fetchFn: async (url, options) => {
			const parsed = new URL(url);
			calls.push({ url: parsed, headers: options.headers });
			const brave = BRAVE_HOSTS.includes(parsed.hostname);
			return {
				text: brave ? text : "",
				url,
				status: brave ? status : 200,
				headers: { get: () => null },
				downloadedBytes: 0,
				contentLength: null,
				elapsedMs: 0,
			};
		},
	});
	const braveCalls = calls.filter((c) => BRAVE_HOSTS.includes(c.url.hostname));
	return { result, calls, braveCalls };
}

const API_BODY = JSON.stringify({
	web: {
		results: [
			{
				title: "Tom &amp; Jerry&#x27;s",
				url: "https://www.example.com/a",
				description: "Use Array&lt;T&gt; here",
			},
		],
	},
});

test("with a key, Brave is queried through the API and its results are merged", async () => {
	process.env.BRAVE_API_KEY = "brave-key-value-1";
	const { result, braveCalls } = await searchWithBrave("brave api & key", {
		text: API_BODY,
	});
	assert.equal(braveCalls.length, 1);
	const [{ url, headers }] = braveCalls;
	assert.equal(url.origin + url.pathname, "https://api.search.brave.com/res/v1/web/search");
	assert.equal(url.searchParams.get("q"), "brave api & key");
	assert.equal(url.searchParams.get("count"), "20");
	assert.equal(headers["X-Subscription-Token"], "brave-key-value-1");
	assert.equal(headers.Accept, "application/json");
	assert.equal(result.braveCount, 1);
	assert.equal(result.engineStatus.brave.status, "ok");
	assert.equal(result.results[0].title, "Tom & Jerry's");
	assert.equal(result.results[0].snippet, "Use Array<T> here");
});

test("the Brave key is sent to Brave only", async () => {
	process.env.BRAVE_API_KEY = "brave-key-value-1";
	const { calls } = await searchWithBrave("brave key isolation", { text: API_BODY });
	assert.equal(calls.length, 4);
	for (const { url, headers } of calls) {
		if (url.hostname === "api.search.brave.com") continue;
		assert.ok(!JSON.stringify(headers).includes("brave-key-value-1"), url.hostname);
		assert.equal(headers.Accept, "text/html");
	}
});

// Recurrence prevented: every keyless search asked Brave's results page, which answers programs
// with 429 and a captcha, and reported that as a used-up quota.
for (const [name, key] of [["no", undefined], ["an empty", ""]]) {
	test(`with ${name} key, Brave is not asked and not reported as failing`, async () => {
		if (key !== undefined) process.env.BRAVE_API_KEY = key;
		const { result, calls, braveCalls } = await searchWithBrave(`brave keyless ${name}`);
		assert.deepEqual(braveCalls, []);
		assert.equal(calls.length, 3, "the other engines are still asked");
		assert.equal(result.engineStatus.brave.status, "disabled");
		assert.doesNotMatch(engineStatusNotes(result.engineStatus).join(), /Brave/);
	});
}

/** A host that holds the keys of `held` and answers as Brave's API. */
const hostHolding = (sent, ...held) => ({
	has: (provider) => held.includes(provider),
	fetch: async (provider, request) => {
		sent.push({ provider, request });
		return { status: 200, body: API_BODY };
	},
});

// Recurrence prevented: asking Brave past the host sends a request without a key, or bills the machine's owner.
test("a host that holds the Brave key makes the request itself", async () => {
	const sent = [];
	const { result, braveCalls } = await runInCallContext({ providers: hostHolding(sent, "brave") }, () =>
		searchWithBrave("brave host key"),
	);
	assert.deepEqual(braveCalls, []);
	assert.deepEqual(sent.map(({ provider }) => provider), ["brave"]);
	assert.equal(new URL(sent[0].request.url).hostname, "api.search.brave.com");
	assert.equal(result.braveCount, 1);
});

test("under a host without a Brave key, the machine's own key is not used", async () => {
	process.env.BRAVE_API_KEY = "brave-key-value-1";
	const sent = [];
	const { result, braveCalls } = await runInCallContext({ providers: hostHolding(sent, "tinyfish") }, () =>
		searchWithBrave("brave host without key"),
	);
	assert.deepEqual([...braveCalls, ...sent], []);
	assert.equal(result.engineStatus.brave.status, "disabled");
});

test("a rejected key shows as an HTTP error, with no scrape behind it", async () => {
	process.env.BRAVE_API_KEY = "brave-key-value-1";
	const { result, braveCalls } = await searchWithBrave("brave bad key", {
		status: 422,
		text: '{"error":{"code":"SUBSCRIPTION_TOKEN_INVALID"}}',
	});
	assert.equal(braveCalls.length, 1);
	assert.equal(result.engineStatus.brave.status, "http_422");
	assert.ok(engineStatusNotes(result.engineStatus).includes("_(Brave: HTTP 422)_"));
});

test("used-up credit shows as quota, with no scrape behind it", async () => {
	process.env.BRAVE_API_KEY = "brave-key-value-1";
	const { result, braveCalls } = await searchWithBrave("brave no credit", {
		status: 402,
		text: '{"error":{"code":"CREDIT_EXHAUSTED"}}',
	});
	assert.equal(braveCalls.length, 1);
	assert.equal(result.engineStatus.brave.status, "quota");
});

test("parseBraveApiResults skips malformed entries and survives odd bodies", () => {
	const good = { title: "Good", url: "https://good.example/", description: 5 };
	const results = [
		null,
		"text",
		{},
		{ title: "no url" },
		{ title: "numeric url", url: 42 },
		{ title: 123, url: "https://a.example/" },
		good,
	];
	const parsed = parseBraveApiResults(JSON.stringify({ web: { results } }));
	assert.deepEqual(parsed, [
		{ title: "Good", url: good.url, snippet: "", domain: "good.example" },
	]);
	for (const body of ["", "<html>", "null", "{}", '{"web":{}}']) {
		assert.deepEqual(parseBraveApiResults(body), [], body);
	}
});
