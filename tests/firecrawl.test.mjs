import { test } from "node:test";
import assert from "node:assert/strict";

import {
	searchFirecrawl,
	fetchFirecrawl,
	isFirecrawlRateLimited,
	resetFirecrawlRateLimit,
} from "../src/firecrawl.ts";
import { isolateApiClient, jsonResponse, mockFetch } from "./helpers.mjs";

// ─── Test scaffolding ───────────────────────────────────────────────

isolateApiClient({
	name: "firecrawl",
	envKey: "FIRECRAWL_API_KEY",
	resetRateLimit: resetFirecrawlRateLimit,
});

// ─── Search API (v2) ─────────────────────────────────────────────────

test("searchFirecrawl posts to the v2 search endpoint with query, limit, and the bearer key", async () => {
	process.env.FIRECRAWL_API_KEY = "fc-key-value-1";
	let captured;
	mockFetch(async (url, init) => {
		captured = {
			url: String(url),
			method: init.method,
			headers: init.headers,
			body: JSON.parse(init.body),
		};
		return jsonResponse(200, { success: true, data: { web: [] } });
	});
	await searchFirecrawl("rust serde", { maxResults: 5 });
	assert.equal(captured.url, "https://api.firecrawl.dev/v2/search");
	assert.equal(captured.method, "POST");
	assert.equal(captured.headers["Authorization"], "Bearer fc-key-value-1");
	assert.equal(captured.body.query, "rust serde");
	assert.equal(captured.body.limit, 5);
});

test("searchFirecrawl omits Authorization when no key is configured (keyless)", async () => {
	let captured;
	mockFetch(async (_url, init) => {
		captured = init;
		return jsonResponse(200, { success: true, data: { web: [] } });
	});
	await searchFirecrawl("q");
	assert.equal(captured.headers["Authorization"], undefined);
});

test("searchFirecrawl maps v2 data.web entries and strips www from domains", async () => {
	process.env.FIRECRAWL_API_KEY = "fc-key-value-1";
	mockFetch(() =>
		jsonResponse(200, {
			success: true,
			data: {
				web: [
					{
						url: "https://www.example.com/docs",
						title: "  Example Docs  ",
						description: "A short description",
					},
				],
			},
		}),
	);
	const r = await searchFirecrawl("q");
	assert.equal(r.results.length, 1);
	assert.equal(r.results[0].title, "Example Docs");
	assert.equal(r.results[0].url, "https://www.example.com/docs");
	assert.equal(r.results[0].snippet, "A short description");
	assert.equal(r.results[0].domain, "example.com");
});

test("searchFirecrawl truncates the snippet to 300 chars", async () => {
	process.env.FIRECRAWL_API_KEY = "fc-key-value-1";
	mockFetch(() =>
		jsonResponse(200, {
			success: true,
			data: {
				web: [
					{
						url: "https://a.example/",
						title: "A",
						description: "x".repeat(500),
					},
				],
			},
		}),
	);
	const r = await searchFirecrawl("q");
	assert.equal(r.results[0].snippet.length, 300);
});

test("searchFirecrawl filters results without title or url", async () => {
	process.env.FIRECRAWL_API_KEY = "fc-key-value-1";
	mockFetch(() =>
		jsonResponse(200, {
			success: true,
			data: {
				web: [
					{ url: "https://a.example/", title: "A" },
					{ url: "", title: "no url" },
					{ url: "https://b.example/", title: "" },
					{},
				],
			},
		}),
	);
	const r = await searchFirecrawl("q");
	assert.equal(r.results.length, 1);
	assert.equal(r.results[0].url, "https://a.example/");
});

test("searchFirecrawl treats a non-ok response as empty results", async () => {
	process.env.FIRECRAWL_API_KEY = "fc-key-value-1";
	mockFetch(() => jsonResponse(410, { success: false, code: "ENDPOINT_REMOVED" }));
	const r = await searchFirecrawl("q");
	assert.deepEqual(r.results, []);
	assert.equal(typeof r.latencyMs, "number");
});

test("searchFirecrawl treats a body without a web array as empty", async () => {
	process.env.FIRECRAWL_API_KEY = "fc-key-value-1";
	mockFetch(() => jsonResponse(200, { success: true, data: { news: [] } }));
	const r = await searchFirecrawl("q");
	assert.deepEqual(r.results, []);
});

test("searchFirecrawl degrades to empty results on a network error", async () => {
	process.env.FIRECRAWL_API_KEY = "fc-key-value-1";
	mockFetch(() => {
		throw new Error("connection reset");
	});
	const r = await searchFirecrawl("q");
	assert.deepEqual(r.results, []);
});

test("a 429 search response enters a cooldown and skips the next search", async () => {
	process.env.FIRECRAWL_API_KEY = "fc-key-value-1";
	let calls = 0;
	mockFetch(() => {
		calls += 1;
		return jsonResponse(429, { retry_after_seconds: 300 });
	});
	const first = await searchFirecrawl("q");
	assert.deepEqual(first.results, []);
	assert.equal(isFirecrawlRateLimited(), true);
	const second = await searchFirecrawl("q");
	assert.deepEqual(second.results, []);
	assert.equal(calls, 1, "second search must be skipped during cooldown");
	assert.equal(second.latencyMs, 0);
	resetFirecrawlRateLimit();
	assert.equal(isFirecrawlRateLimited(), false);
});

// ─── Scrape API (v2) ─────────────────────────────────────────────────

test("fetchFirecrawl posts to the v2 scrape endpoint with url, formats, and the bearer key", async () => {
	process.env.FIRECRAWL_API_KEY = "fc-key-value-1";
	let captured;
	mockFetch(async (url, init) => {
		captured = {
			url: String(url),
			method: init.method,
			headers: init.headers,
			body: JSON.parse(init.body),
		};
		return jsonResponse(200, {
			success: true,
			data: { markdown: "# Hi", metadata: { sourceURL: "https://example.com" } },
		});
	});
	await fetchFirecrawl("https://example.com");
	assert.equal(captured.url, "https://api.firecrawl.dev/v2/scrape");
	assert.equal(captured.method, "POST");
	assert.equal(captured.headers["Authorization"], "Bearer fc-key-value-1");
	assert.equal(captured.body.url, "https://example.com");
	assert.deepEqual(captured.body.formats, ["markdown"]);
});

test("fetchFirecrawl maps markdown and metadata from the v2 response", async () => {
	process.env.FIRECRAWL_API_KEY = "fc-key-value-1";
	mockFetch(() =>
		jsonResponse(200, {
			success: true,
			data: {
				markdown: "# Example Domain\n\nBody text.",
				metadata: {
					sourceURL: "https://example.com/",
					title: "Example Domain",
					description: "An example page",
					language: "en",
				},
			},
		}),
	);
	const r = await fetchFirecrawl("https://example.com");
	assert.equal(r.url, "https://example.com/");
	assert.equal(r.title, "Example Domain");
	assert.equal(r.description, "An example page");
	assert.equal(r.language, "en");
	assert.equal(r.markdown, "# Example Domain\n\nBody text.");
});

test("fetchFirecrawl takes the first text of array-valued metadata", async () => {
	const metadata = {
		title: [" ", "First", "Second"],
		description: ["One", "Two"],
		language: null,
	};
	mockFetch(() =>
		jsonResponse(200, { success: true, data: { markdown: "x", metadata } }),
	);
	const r = await fetchFirecrawl("https://example.com");
	assert.equal(r.title, "First");
	assert.equal(r.description, "One");
	assert.equal(r.language, undefined);
});

test("fetchFirecrawl treats a non-ok response as null", async () => {
	process.env.FIRECRAWL_API_KEY = "fc-key-value-1";
	mockFetch(() => jsonResponse(410, { success: false, code: "ENDPOINT_REMOVED" }));
	const r = await fetchFirecrawl("https://example.com");
	assert.equal(r, null);
});

test("fetchFirecrawl degrades to null on a network error", async () => {
	process.env.FIRECRAWL_API_KEY = "fc-key-value-1";
	mockFetch(() => {
		throw new Error("connection reset");
	});
	const r = await fetchFirecrawl("https://example.com");
	assert.equal(r, null);
});
