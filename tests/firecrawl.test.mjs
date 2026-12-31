import { test } from "node:test";
import assert from "node:assert/strict";

import {
	searchFirecrawl,
	fetchFirecrawl,
	isFirecrawlRateLimited,
	resetFirecrawlRateLimit,
} from "../src/firecrawl.ts";
import { registerWebfetchTool } from "../src/tools/webfetch.ts";
import { makeFakes, tool as websearchTool } from "../scripts/bench-search.mjs";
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

test("searchFirecrawl reports the HTTP status of a non-ok response", async () => {
	process.env.FIRECRAWL_API_KEY = "fc-key-value-1";
	mockFetch(() => jsonResponse(410, { success: false, code: "ENDPOINT_REMOVED" }));
	const r = await searchFirecrawl("q");
	assert.deepEqual(r.results, []);
	assert.equal(r.status, "http_410");
	assert.equal(typeof r.latencyMs, "number");
});

test("searchFirecrawl reports a body without a web array as an error, not as empty", async () => {
	process.env.FIRECRAWL_API_KEY = "fc-key-value-1";
	mockFetch(() => jsonResponse(200, { success: true, data: { news: [] } }));
	const r = await searchFirecrawl("q");
	assert.deepEqual(r.results, []);
	assert.equal(r.status, "error");
});

test("searchFirecrawl degrades to empty results on a network error", async () => {
	process.env.FIRECRAWL_API_KEY = "fc-key-value-1";
	mockFetch(() => {
		throw new Error("connection reset");
	});
	const r = await searchFirecrawl("q");
	assert.deepEqual(r.results, []);
	assert.equal(r.status, "error");
});

test("searchFirecrawl separates ok from a genuinely empty result", async () => {
	const web = [{ url: "https://a.example/", title: "A" }];
	mockFetch(() => jsonResponse(200, { success: true, data: { web } }));
	assert.equal((await searchFirecrawl("q")).status, "ok");
	mockFetch(() => jsonResponse(200, { success: true, data: { web: [] } }));
	assert.equal((await searchFirecrawl("q")).status, "empty");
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
	assert.equal(first.status, "quota");
	assert.equal(isFirecrawlRateLimited(), true);
	const second = await searchFirecrawl("q");
	assert.deepEqual(second.results, []);
	assert.equal(calls, 1, "second search must be skipped during cooldown");
	assert.equal(second.latencyMs, 0);
	assert.equal(second.status, "cooled_down");
	resetFirecrawlRateLimit();
	assert.equal(isFirecrawlRateLimited(), false);
});

/** Seconds of cooldown after one 429 with the given hints. */
async function cooldownAfter429(t, headers, body = {}) {
	t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
	mockFetch(() => jsonResponse(429, body, headers));
	await searchFirecrawl("q");
	let seconds = 0;
	while (isFirecrawlRateLimited()) {
		t.mock.timers.tick(1000);
		seconds += 1;
	}
	return seconds;
}

test("a 429 cooldown honours Retry-After seconds over the body field", async (t) => {
	const headers = { "Retry-After": "30" };
	assert.equal(await cooldownAfter429(t, headers, { retry_after_seconds: 300 }), 30);
});

test("a 429 cooldown honours a Retry-After HTTP date", async (t) => {
	const headers = { "Retry-After": new Date(1_800_000_045_000).toUTCString() };
	assert.equal(await cooldownAfter429(t, headers), 45);
});

test("a 429 cooldown falls back to the body field, then to 10 minutes", async (t) => {
	await t.test("body field", async (t2) => {
		assert.equal(await cooldownAfter429(t2, {}, { retry_after_seconds: 90 }), 90);
	});
	await t.test("unusable header", async (t2) => {
		resetFirecrawlRateLimit();
		assert.equal(await cooldownAfter429(t2, { "Retry-After": "soon" }), 600);
	});
});

test("a 429 cooldown ignores malformed hints and caps absurd ones", async (t) => {
	for (const [headers, body, expected] of [
		[{}, { retry_after_seconds: "soon" }, 600],
		[{}, { retry_after_seconds: -5 }, 600],
		[{ "Retry-After": "1e308" }, {}, 86_400],
	]) {
		await t.test(JSON.stringify([headers, body]), async (t2) => {
			resetFirecrawlRateLimit();
			assert.equal(await cooldownAfter429(t2, headers, body), expected);
		});
	}
});

test("aio-websearch shows why the FireCrawl lane failed", async () => {
	mockFetch(() => jsonResponse(410, { success: false, code: "ENDPOINT_REMOVED" }));
	const { deps } = makeFakes({ cdp: false });
	const { execute } = websearchTool({ ...deps, searchFirecrawl });
	const r = await execute("t", { query: "firecrawl-410-visible" }, undefined, () => {});
	assert.equal(r.details.engineStatus.firecrawl.status, "http_410");
	assert.match(r.content[0].text, /FireCrawl: HTTP 410/);
	const row = r.details.providers.find((p) => p.id === "firecrawl");
	assert.equal(row.status, "error");
	assert.equal(row.detail, "HTTP 410");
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
	assert.equal(r.ok, true);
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

test("fetchFirecrawl reports the HTTP status and API code of a non-ok response", async () => {
	process.env.FIRECRAWL_API_KEY = "fc-key-value-1";
	mockFetch(() => jsonResponse(410, { success: false, code: "ENDPOINT_REMOVED" }));
	const r = await fetchFirecrawl("https://example.com");
	assert.deepEqual(r, { ok: false, error: "HTTP 410 (ENDPOINT_REMOVED)", status: 410 });
});

test("fetchFirecrawl reports a 429 and the cooldown that follows", async () => {
	const calls = mockFetch(() => jsonResponse(429, {}));
	const first = await fetchFirecrawl("https://example.com");
	assert.deepEqual(first, { ok: false, error: "rate-limited (HTTP 429)", status: 429 });
	const second = await fetchFirecrawl("https://example.com");
	assert.deepEqual(second, { ok: false, error: "rate-limited (cooling down)", status: 429 });
	assert.equal(calls.length, 1);
});

test("fetchFirecrawl reports a network error", async () => {
	process.env.FIRECRAWL_API_KEY = "fc-key-value-1";
	mockFetch(() => {
		throw new Error("connection reset");
	});
	const r = await fetchFirecrawl("https://example.com");
	assert.deepEqual(r, { ok: false, error: "connection reset" });
});

// ─── aio-webfetch with `firecrawl: true` ─────────────────────────────

async function webfetchViaFirecrawl(params) {
	let execute;
	registerWebfetchTool({
		registerTool: (def) => {
			if (def.name === "aio-webfetch") execute = def.execute;
		},
	});
	const r = await execute(
		"t",
		{ url: "https://example.com/firecrawl-test", firecrawl: true, ...params },
		undefined,
		() => {},
	);
	return r.content.map((c) => c.text ?? "").join("\n");
}

test("aio-webfetch firecrawl + format html returns the page HTML", async () => {
	const calls = mockFetch(() =>
		jsonResponse(200, {
			success: true,
			data: {
				markdown: "Body text.",
				rawHtml: "<html><body><p>Body text.</p></body></html>",
				metadata: { title: "T" },
			},
		}),
	);
	const text = await webfetchViaFirecrawl({ format: "html" });
	assert.deepEqual(JSON.parse(calls[0].init.body).formats, ["markdown", "rawHtml"]);
	assert.match(text, /<p>Body text\.<\/p>/);
	assert.doesNotMatch(text, /returned no content/);
});

test("aio-webfetch firecrawl + format html never passes markdown off as HTML", async () => {
	mockFetch(() => jsonResponse(200, { success: true, data: { markdown: "Body." } }));
	const text = await webfetchViaFirecrawl({ format: "html" });
	assert.match(text, /Firecrawl returned no content/);
});

test("aio-webfetch names the reason a Firecrawl scrape failed", async () => {
	mockFetch(() => jsonResponse(410, { success: false, code: "ENDPOINT_REMOVED" }));
	const text = await webfetchViaFirecrawl({});
	assert.match(text, /Firecrawl scrape failed: HTTP 410 \(ENDPOINT_REMOVED\)/);
});
