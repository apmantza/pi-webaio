import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setConfigDir } from "../src/config.ts";
import { registerWebsearchTool } from "../src/tools/websearch.ts";
import { buildEngineStatusMap } from "../src/search-status.ts";

// A developer's own Brave key would add an engine to these searches.
delete process.env.BRAVE_API_KEY;
const configDir = mkdtempSync(join(tmpdir(), "piwebaio-google-flag-"));
setConfigDir(configDir);
after(() => rmSync(configDir, { recursive: true, force: true }));

// Recurrence prevented: FireCrawl needs no key, so these tests asked it for real and its answers
// changed which results came last.
const noFirecrawl = async () => ({ results: [], latencyMs: 0, status: "skipped" });

test("websearch google:false skips Google; Reddit only runs when requested", async () => {
	let googleCalls = 0;
	let redditCalls = 0;
	const registered = [];

	registerWebsearchTool(
		{
			registerTool(tool) {
				registered.push(tool);
			},
		},
		{
			searchFirecrawl: noFirecrawl,
			loadGoggles: async () => ({ name: "test", rules: [] }),
			searchWeb: async () => ({
				results: [
					{
						title: "HTTP result",
						url: "https://example.com/http",
						snippet: "http",
						domain: "example.com",
					},
				],
				ddgCount: 1,
				braveCount: 0,
				yahooCount: 0,
				bingCount: 0,
				redditCount: 0,
			}),
			ensureChrome: async () => ({ running: true, ready: true }),
			googleSearch: async () => {
				googleCalls++;
				throw new Error("Google should not run when google:false");
			},
			searchReddit: async () => {
				redditCalls++;
				return {
					ok: true,
					elapsed: 1,
					results: [
						{
							title: "Reddit result",
							url: "https://www.reddit.com/r/test/comments/1",
							subreddit: "test",
							score: 1,
							comments: 2,
						},
					],
				};
			},
			cdpAvailable: () => true,
			providerAvailable: () => true,
		},
	);

	const tool = registered[0];
	assert.ok(tool, "websearch tool must be registered");
	const result = await tool.execute("test-call", {
		query: "google-flag-regression",
		google: false,
		max: 10,
	});

	assert.equal(googleCalls, 0);
	// v1.0.1: Reddit is opt-in — without reddit:true the companion must not run.
	assert.equal(redditCalls, 0);
	assert.equal(result.details.googleCount, 0);
	assert.equal(result.details.redditCount, 0);
	assert.doesNotMatch(result.content[0].text, /Google:/);
	assert.doesNotMatch(result.content[0].text, /Reddit:1/);

	// Opting in via reddit:true runs the Reddit lane even with google:false.
	const result2 = await tool.execute("test-call-2", {
		query: "google-flag-regression",
		google: false,
		reddit: true,
		max: 10,
	});
	assert.equal(redditCalls, 1);
	assert.equal(result2.details.redditCount, 1);
	assert.match(result2.content[0].text, /Reddit:1/);
});

test("websearch returns at the response target and marks late Reddit as timeout", async () => {
	let redditStarted = false;
	let observedEngineDeadline = 0;
	const registered = [];

	registerWebsearchTool(
		{
			registerTool(tool) {
				registered.push(tool);
			},
		},
		{
			searchFirecrawl: noFirecrawl,
			loadGoggles: async () => ({ name: "test", rules: [] }),
			searchWeb: async (_query, _goggles, options) => {
				observedEngineDeadline = options?.engineDeadlineMs ?? 0;
				return {
					results: [
						{
							title: "HTTP result",
							url: "https://example.com/http",
							snippet: "http",
							domain: "example.com",
						},
					],
					ddgCount: 1,
					braveCount: 0,
					yahooCount: 0,
					bingCount: 0,
					redditCount: 0,
					engineStatus: buildEngineStatusMap([
						{ id: "ddg", httpStatus: 200, count: 1, latencyMs: 5 },
					]),
				};
			},
			ensureChrome: async () => ({ running: true, ready: true }),
			googleSearch: async () => ({
				results: [
					{
						title: "Google result",
						url: "https://example.com/google",
						snippet: "google",
					},
				],
			}),
			searchReddit: async () => {
				redditStarted = true;
				return new Promise(() => {});
			},
			cdpAvailable: () => true,
			providerAvailable: () => true,
			searchDeadlineMs: 500,
			responseTargetMs: 50,
			httpEngineDeadlineMs: 40,
			googleLaneMaxMs: 50,
		},
	);

	const started = Date.now();
	const result = await registered[0].execute("test-call", {
		query: "response-target-reddit-timeout",
		reddit: true,
		google: true,
		max: 10,
	});
	const elapsed = Date.now() - started;

	assert.ok(
		elapsed < 250,
		`response target should return promptly, took ${elapsed}ms`,
	);
	assert.equal(observedEngineDeadline, 40);
	assert.equal(redditStarted, true);
	assert.equal(result.details.timedOut, true);
	assert.equal(result.details.responseBudgetMs, 50);
	assert.equal(result.details.googleCount, 1);
	assert.equal(result.details.redditCount, 0);
	assert.match(result.details.redditStatus, /response budget 50ms/);
	assert.equal(result.details.engineStatus.reddit.status, "timeout");
	assert.equal(result.details.engineStatus.reddit.latencyMs, 50);
	assert.match(result.content[0].text, /Google:1/);
	assert.match(result.content[0].text, /Reddit: timed out after/);
});

test("websearch synthesizes HTTP engine timeouts when HTTP misses the response target", async () => {
	const registered = [];

	registerWebsearchTool(
		{
			registerTool(tool) {
				registered.push(tool);
			},
		},
		{
			searchFirecrawl: noFirecrawl,
			loadGoggles: async () => ({ name: "test", rules: [] }),
			searchWeb: async () => new Promise(() => {}),
			ensureChrome: async () => ({ running: true, ready: true }),
			googleSearch: async () => ({
				results: [
					{
						title: "Google only",
						url: "https://example.com/google-only",
						snippet: "google",
					},
				],
			}),
			searchReddit: async () => ({ ok: true, elapsed: 1, results: [] }),
			cdpAvailable: () => true,
			providerAvailable: (provider) => provider !== "reddit",
			searchDeadlineMs: 500,
			responseTargetMs: 40,
			httpEngineDeadlineMs: 35,
			googleLaneMaxMs: 40,
		},
	);

	const started = Date.now();
	const result = await registered[0].execute("test-call", {
		query: "response-target-http-timeout",
		google: true,
		max: 10,
	});
	const elapsed = Date.now() - started;

	assert.ok(
		elapsed < 250,
		`response target should return promptly, took ${elapsed}ms`,
	);
	assert.equal(result.details.timedOut, true);
	assert.equal(result.details.googleCount, 1);
	for (const id of ["ddg", "yahoo", "bing"]) {
		assert.equal(result.details.engineStatus[id].status, "timeout");
		assert.equal(result.details.engineStatus[id].latencyMs, 40);
	}
	assert.match(result.content[0].text, /Google:1/);
	assert.match(result.content[0].text, /DDG: timed out after/);
	// Recurrence prevented: an engine without a key, never asked, was reported as timed out.
	assert.doesNotMatch(result.content[0].text, /Brave/);
	const brave = result.details.providers.find(({ id }) => id === "brave");
	assert.deepEqual([brave.status, brave.detail], ["skipped", "no API key"]);
	assert.equal(result.structuredContent.engines.brave.status, "skipped");
});

test("websearch classifies searchReddit's own response-budget miss as timeout, not error", async () => {
	const registered = [];

	registerWebsearchTool(
		{
			registerTool(tool) {
				registered.push(tool);
			},
		},
		{
			searchFirecrawl: noFirecrawl,
			loadGoggles: async () => ({ name: "test", rules: [] }),
			searchWeb: async () => ({
				results: [
					{
						title: "HTTP result",
						url: "https://example.com/http",
						snippet: "http",
						domain: "example.com",
					},
				],
				ddgCount: 1,
				braveCount: 0,
				yahooCount: 0,
				bingCount: 0,
				redditCount: 0,
				engineStatus: buildEngineStatusMap([
					{ id: "ddg", httpStatus: 200, count: 1, latencyMs: 5 },
				]),
			}),
			ensureChrome: async () => ({ running: true, ready: true }),
			googleSearch: async () => ({ results: [] }),
			// Simulate searchReddit noticing the deadline itself and returning its
			// ok:false + "response budget" error marker (#97 adversarial review).
			searchReddit: async () => ({
				ok: false,
				query: "x",
				count: 0,
				results: [],
				elapsed: 40,
				error: "Reddit search missed the aio-websearch response budget",
			}),
			cdpAvailable: () => true,
			providerAvailable: () => true,
			searchDeadlineMs: 500,
			responseTargetMs: 50,
			httpEngineDeadlineMs: 40,
			googleLaneMaxMs: 40,
		},
	);

	const result = await registered[0].execute("test-call", {
		query: "reddit-budget-miss-classification",
		reddit: true,
		google: true,
		max: 10,
	});

	assert.match(result.details.redditStatus, /^timeout \(response budget/);
	assert.equal(result.details.engineStatus.reddit.status, "timeout");
});

// Recurrence prevented: Reddit waited for Google and then had under a second left, so it timed out.
test("websearch runs Reddit beside Google, not after it", async () => {
	const events = [];
	const registered = [];

	registerWebsearchTool(
		{
			registerTool(tool) {
				registered.push(tool);
			},
		},
		{
			searchFirecrawl: noFirecrawl,
			loadGoggles: async () => ({ name: "test", rules: [] }),
			searchWeb: async () => ({
				results: [
					{
						title: "HTTP result",
						url: "https://example.com/http",
						snippet: "http",
						domain: "example.com",
					},
				],
				ddgCount: 1,
				braveCount: 0,
				yahooCount: 0,
				bingCount: 0,
				redditCount: 0,
			}),
			ensureChrome: async () => ({ running: true, ready: true }),
			googleSearch: async () => {
				events.push("google-start");
				await new Promise((resolve) => setTimeout(resolve, 20));
				events.push("google-done");
				return {
					results: [
						{
							title: "Google result",
							url: "https://example.com/google",
							snippet: "google",
						},
					],
				};
			},
			searchReddit: async () => {
				events.push("reddit-start");
				assert.deepEqual(events, ["google-start", "reddit-start"]);
				return { ok: true, elapsed: 1, results: [] };
			},
			cdpAvailable: () => true,
			providerAvailable: () => true,
		},
	);

	const result = await registered[0].execute("test-call", {
		query: "cdp-lane-ordering",
		reddit: true,
		google: true,
		max: 10,
	});

	assert.deepEqual(events, ["google-start", "reddit-start", "google-done"]);
	assert.equal(result.details.googleCount, 1);
});

/** A search whose web lane returns ten pages and whose Google lane returns `google`. */
async function searchWith(google, params, deps = {}) {
	const registered = [];
	const hit = (n) => ({
		title: `Page ${n}`,
		url: `https://site${n}.example/page`,
		snippet: "s",
		domain: `site${n}.example`,
	});
	registerWebsearchTool(
		{ registerTool: (tool) => registered.push(tool) },
		{
			searchFirecrawl: noFirecrawl,
			loadGoggles: async () => ({ name: "test", rules: [] }),
			searchWeb: async () => ({
				results: Array.from({ length: 10 }, (_, n) => hit(n)),
				ddgCount: 10,
				braveCount: 0,
				yahooCount: 0,
				bingCount: 0,
				redditCount: 0,
				engineStatus: buildEngineStatusMap([]),
			}),
			ensureChrome: async () => ({ running: true, ready: true }),
			googleSearch: async () => ({ results: google }),
			cdpAvailable: () => true,
			providerAvailable: (id) => id === "google",
			...deps,
		},
	);
	return registered[0].execute("test-call", { google: true, ...params });
}

// Recurrence prevented: `max: 8` printed 15 results, all engines' lists added up.
test("websearch returns no more results than asked for", async () => {
	const google = [{ title: "More", url: "https://more.example/a", snippet: "s", cite: "" }];
	const { details, content } = await searchWith(google, { query: "max-honoured", max: 3 });
	assert.equal(details.results.length, 3);
	assert.equal(content[0].text.match(/^\d+\. /gm).length, 3);
});

// Recurrence prevented: links only Google can open took the first places, ahead of pages with an address.
test("websearch lists results without an address of their own last, naming their site", async () => {
	const link = "https://www.google.com/goto?url=CAESa";
	const google = [
		{ title: "Hidden", url: link, snippet: "s", cite: "https://hidden.example › a" },
	];
	const { details, content } = await searchWith(google, { query: "opaque-last", max: 11 });
	assert.equal(details.results.at(-1).url, link);
	assert.match(content[0].text, /\*\*Hidden\*\* \*\(hidden\.example\)\*/);
	assert.doesNotMatch(content[0].text, /\(site1\.example\)/);
	const unnamed = [{ title: "Hidden", url: link, snippet: "s" }];
	const other = await searchWith(unnamed, { query: "opaque-unnamed", max: 11 });
	assert.doesNotMatch(other.content[0].text, /\(\S*google\.com\)/, "Google is not where the page is");
});

// Recurrence prevented: Reddit's block page was reported as "network error".
test("websearch says why Reddit gave nothing", async () => {
	const { content } = await searchWith(
		[],
		{ query: "reddit-blocked", reddit: true },
		{
			providerAvailable: () => true,
			searchReddit: async () => ({ ok: false, results: [], elapsed: 1, error: "block page (network-security)" }),
		},
	);
	assert.match(content[0].text, /Reddit: error \(block page \(network-security\)\)/);
});

// Recurrence prevented: without a key Brave was announced as searched, and reported as failed when the search broke.
test("without a key, Brave is neither announced nor reported as failed", async () => {
	const registered = [];
	registerWebsearchTool(
		{ registerTool: (tool) => registered.push(tool) },
		{
			searchFirecrawl: async () => ({
				results: [{ title: "One", url: "https://example.com/one", snippet: "s", domain: "example.com" }],
				latencyMs: 1,
				status: "ok",
			}),
			loadGoggles: async () => ({ name: "test", rules: [] }),
			searchWeb: async () => {
				throw new Error("broken");
			},
		},
	);
	const updates = [];
	const result = await registered[0].execute(
		"test-call",
		{ query: "brave-not-announced", google: false },
		undefined,
		(update) => updates.push(update.content[0].text),
	);
	assert.match(updates[0], /via DDG, Yahoo, Bing/);
	assert.match(result.content[0].text, /DDG: network error/);
	assert.doesNotMatch(result.content[0].text, /Brave/);
	assert.equal(result.details.engineStatus.brave.status, "disabled");
});
