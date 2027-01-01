import assert from "node:assert/strict";
import { test } from "node:test";
import { registerWebsearchTool } from "../src/tools/websearch.ts";
import { googleSearchWithDependencies } from "../src/google-ai.ts";

function setup(overrides = {}) {
	const registered = [];
	registerWebsearchTool(
		{
			registerTool(tool) {
				registered.push(tool);
			},
		},
		{
			// FireCrawl needs no key: without this the test asks it for real.
			searchFirecrawl: async () => ({ results: [], latencyMs: 0, status: "skipped" }),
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
			googleSearch: async (_query, options) => {
				if (overrides.googleSearch) return overrides.googleSearch(_query, options);
				return {
					results: Array.from({ length: 8 }, (_, i) => ({
						title: `g${i}`,
						url: `https://example.com/g${i}`,
						snippet: "g",
					})),
					timings: {},
				};
			},
			searchReddit: async () => null,
			cdpAvailable: () => true,
			providerAvailable: () => true,
			...overrides.deps,
		},
	);
	return registered[0];
}

test("websearch max defaults to 8 (no broker SERP pagination on the default path)", async () => {
	let observedMax;
	const tool = setup({
		googleSearch: async (_query, options) => {
			observedMax = options?.maxResults;
			return {
				results: [{ title: "g", url: "https://example.com/g", snippet: "g" }],
				timings: {},
			};
		},
	});
	const result = await tool.execute("t-default", { query: "default max probe" });
	assert.equal(
		observedMax,
		8,
		"googleSearch receives maxResults=8 when max is omitted",
	);
	assert.equal(result.details.googleCount, 1);
});

test("websearch maps captcha_blocked to a blocked googleStatus with count 0", async () => {
	const tool = setup({
		googleSearch: async () => {
			const error = new Error(
				"Google redirected the search to a CAPTCHA page (/sorry/)",
			);
			error.code = "captcha_blocked";
			throw error;
		},
	});
	const result = await tool.execute("t-captcha", {
		query: "captcha status probe",
	});
	assert.equal(result.details.googleCount, 0);
	assert.match(result.details.googleStatus ?? "", /blocked/i);
});

// The wait for a late Google used to rewrite the lane's own status: a timeout read
// "empty (Google returned 0 results)", and a lane that never answered stayed "pending".
test("websearch reports a Google timeout as a timeout, not as empty", async () => {
	const tool = setup({
		googleSearch: async () => {
			throw Object.assign(new Error("late"), { code: "deadline_expired" });
		},
	});
	const result = await tool.execute("t-timeout", { query: "google timeout probe" });
	assert.match(result.details.googleStatus, /^timeout/);
	assert.match(result.content[0].text, /Google: requested but returned nothing — timeout/);
});

test("websearch reports a Google that never answers as a timeout, not as pending", async () => {
	const tool = setup({
		googleSearch: () => new Promise(() => {}),
		deps: { searchDeadlineMs: 120, responseTargetMs: 60 },
	});
	const result = await tool.execute("t-never", { query: "google never probe" });
	assert.match(result.details.googleStatus, /^timeout/);
	assert.equal(result.structuredContent.engines.google.status, "timeout");
});

// With no time left to wait, an answer that was already there was thrown away.
test("websearch keeps Google's answer when slow goggles used up the time", async () => {
	const tool = setup({
		deps: {
			searchDeadlineMs: 40,
			responseTargetMs: 30,
			loadGoggles: () =>
				new Promise((r) => setTimeout(r, 80, { name: "test", rules: [] })),
		},
	});
	const result = await tool.execute("t-goggles", { query: "slow goggles probe" });
	assert.equal(result.details.googleCount, 8);
	assert.equal(result.details.googleStatus, "ok");
});

test("websearch keeps the note that Google's pages are incomplete", async () => {
	const tool = setup({
		googleSearch: async () => ({
			results: [{ title: "g", url: "https://example.com/g", snippet: "g" }],
			degraded: true,
		}),
	});
	const result = await tool.execute("t-degraded", { query: "google degraded probe" });
	assert.match(result.details.googleStatus, /^ok \(an extra SERP page failed/);
});

// That wait's timer was left running, which held the CLI open after its answer.
test("websearch leaves no timer running once it has answered", async () => {
	const timers = () =>
		process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
	const before = timers();
	await setup().execute("t-timer", { query: "google grace timer probe" });
	assert.ok(timers() <= before);
});

// The first update was the only unguarded one: when it threw, the search failed
// and the spinner kept calling the host for as long as the process lived.
test("websearch survives a host whose updates throw, and stops calling it", async () => {
	let calls = 0;
	const result = await setup().execute(
		"t-host",
		{ query: "throwing host probe" },
		undefined,
		() => {
			calls += 1;
			throw new Error("host");
		},
	);
	assert.equal(result.details.googleCount, 8);
	const after = calls;
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.equal(calls, after);
});

test("captcha_blocked error propagates without legacy fallback (googleSearchWithDependencies)", async () => {
	let legacyCalls = 0;
	await assert.rejects(
		googleSearchWithDependencies(
			"captcha gate tool-level",
			{ maxResults: 8, timeoutMs: 15_000 },
			{
				ensureChrome: async () => ({ running: true, ready: true }),
				connectBroker: async () => ({
					connected: true,
					async search() {
						const error = new Error("captcha page (/sorry/)");
						error.code = "captcha_blocked";
						throw error;
					},
					async close() {},
				}),
				legacySearch: async () => {
					legacyCalls++;
					throw new Error("legacy must not run for captcha_blocked");
				},
				cleanupBroker: async () => {},
			},
		),
		(error) => error?.code === "captcha_blocked",
	);
	assert.equal(legacyCalls, 0);
});
