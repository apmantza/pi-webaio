/**
 * Offline tests for the vertical search providers (GitHub / Reddit / X).
 *
 * Two of the three lanes are live network calls, so every test here stubs the
 * seam that performs the request: `globalThis.fetch` for the GitHub REST lane
 * and the injected web-search function for X. Reddit is injected too, so a
 * developer machine with a running Chrome CDP lane cannot turn these green by
 * accident.
 *
 * Recurrences pinned:
 *   - X being presented as native search: coverage must stay "partial" and the
 *     caveat must survive rendering.
 *   - An absent CDP lane reported as "no results": unavailable != empty.
 *   - Unauthenticated code search surfacing as a bare 401 instead of an
 *     actionable message.
 *   - The Arctic Shift archive presented as Reddit's live index: fallback
 *     only on CDP failure, never on a successful empty answer, always
 *     `partial` coverage with the CDP failure kept in the caveat.
 */

import { strict as assert } from "node:assert";
import { test } from "node:test";

// Pin the token before importing: `ghFetch` resolves auth on first use, and
// without this the module would spawn `gh auth token` on a developer machine.
process.env.GITHUB_TOKEN = "test-token";

const {
	searchGitHub,
	searchX,
	searchRedditSource,
	searchRedditArctic,
	runVerticalSearch,
	renderVerticalSearchResults,
} = await import("../src/verticals/search-providers.ts");

// ─── Helpers ───────────────────────────────────────────────────────

/** Replace globalThis.fetch; returns { requests, restore }. */
function stubFetch(handler) {
	const original = globalThis.fetch;
	const requests = [];
	globalThis.fetch = async (url, init = {}) => {
		requests.push({ url: String(url), headers: init.headers ?? {} });
		return handler(String(url), init);
	};
	return {
		requests,
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

function jsonResponse(payload, status = 200) {
	return new Response(JSON.stringify(payload), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function withFetch(handler, fn) {
	const stub = stubFetch(handler);
	return Promise.resolve()
		.then(() => fn(stub))
		.finally(() => stub.restore());
}

// ─── GitHub ────────────────────────────────────────────────────────

test("searchGitHub: repositories map to structured items", async () => {
	const payload = {
		total_count: 4213,
		items: [
			{
				full_name: "apmantza/pi-webaio",
				html_url: "https://github.com/apmantza/pi-webaio",
				description: "All-in-one web tools extension for pi",
				stargazers_count: 1234,
				language: "TypeScript",
				updated_at: "2026-12-01T00:00:00Z",
				open_issues_count: 12,
				archived: false,
				fork: false,
			},
		],
	};

	await withFetch(
		() => jsonResponse(payload),
		async (stub) => {
			const result = await searchGitHub("pi webaio");
			assert.equal(result.ok, true);
			assert.equal(result.source, "github");
			assert.equal(result.backend, "github-rest");
			assert.equal(result.coverage, "full");
			assert.equal(result.items.length, 1);

			const [item] = result.items;
			assert.equal(item.title, "apmantza/pi-webaio");
			assert.equal(item.url, "https://github.com/apmantza/pi-webaio");
			assert.equal(item.meta.stars, 1234);
			assert.equal(item.meta.language, "TypeScript");

			// The total/returned gap must be stated, not silently dropped.
			assert.match(result.caveat, /bounded to top 1 of 4,213/);

			// Auth came from the pinned token, and the query was encoded.
			assert.match(stub.requests[0].url, /\/search\/repositories\?q=pi%20webaio/);
			assert.match(stub.requests[0].url, /sort=stars/);
			assert.equal(stub.requests[0].headers.Authorization, "Bearer test-token");
		},
	);
});

test("searchGitHub: type=issues hits the issues endpoint and marks pull requests", async () => {
	const payload = {
		total_count: 2,
		items: [
			{
				title: "Fix stalled stream",
				html_url: "https://github.com/o/r/issues/1",
				body: "The stream stopped emitting tokens.",
				state: "open",
				comments: 7,
				created_at: "2026-11-01T00:00:00Z",
				repository_url: "https://api.github.com/repos/o/r",
			},
			{
				title: "Patch for it",
				html_url: "https://github.com/o/r/pull/2",
				body: null,
				state: "closed",
				comments: 1,
				created_at: "2026-11-02T00:00:00Z",
				repository_url: "https://api.github.com/repos/o/r",
				pull_request: { url: "x" },
			},
		],
	};

	await withFetch(
		() => jsonResponse(payload),
		async (stub) => {
			const result = await searchGitHub("stalled stream", { type: "issues" });
			assert.equal(result.ok, true);
			assert.match(stub.requests[0].url, /\/search\/issues\?/);
			assert.equal(result.items[0].meta.kind, "issue");
			assert.equal(result.items[0].meta.repo, "o/r");
			assert.equal(result.items[0].meta.comments, 7);
			assert.equal(result.items[1].meta.kind, "pr");
			// A null body must not become the string "null".
			assert.equal(result.items[1].snippet, "");
		},
	);
});

test("searchGitHub: unauthenticated code search reports the credential requirement", async () => {
	await withFetch(
		() => jsonResponse({ message: "Requires authentication" }, 403),
		async () => {
			const result = await searchGitHub("needle", { type: "code" });
			assert.equal(result.ok, false);
			assert.equal(result.items.length, 0);
			assert.match(result.error, /code search requires authentication/i);
			assert.match(result.error, /GITHUB_TOKEN/);
		},
	);
});

test("searchGitHub: empty query never reaches the network", async () => {
	await withFetch(
		() => {
			throw new Error("fetch must not be called");
		},
		async (stub) => {
			const result = await searchGitHub("   ");
			assert.equal(result.ok, false);
			assert.equal(stub.requests.length, 0);
			assert.match(result.error, /empty/);
		},
	);
});

test("searchGitHub: max is clamped and passed to per_page", async () => {
	await withFetch(
		() => jsonResponse({ total_count: 0, items: [] }),
		async (stub) => {
			await searchGitHub("q", { max: 5000 });
			assert.match(stub.requests[0].url, /per_page=50/);
		},
	);
});

// ─── X ─────────────────────────────────────────────────────────────

test("searchX: declares partial coverage and filters non-X hosts", async () => {
	const webSearch = async () => ({
		results: [
			{
				title: "A post",
				url: "https://x.com/someone/status/1",
				snippet: "hello world",
				domain: "x.com",
				sources: ["ddg"],
			},
			{
				title: "Another post",
				url: "https://twitter.com/someone/status/2",
				snippet: "second",
				domain: "twitter.com",
			},
			{
				// Must be dropped: a `site:` hint the engine ignored.
				title: "Off-topic blog",
				url: "https://example.com/blog",
				snippet: "not a post",
				domain: "example.com",
			},
			{
				// Must be dropped: right host, but a profile page, not a post
				// (observed live ranking in source:"x" results — host-only
				// filtering is not enough).
				title: "Some One (@someone) / X",
				url: "https://x.com/someone",
				snippet: "profile bio",
				domain: "x.com",
			},
		],
	});

	const result = await searchX("pi agent", { webSearch });
	assert.equal(result.source, "x");
	assert.equal(result.backend, "web-index");
	assert.equal(result.coverage, "partial");
	assert.match(result.caveat, /indexed public posts only/i);
	assert.equal(result.items.length, 2);
	assert.deepEqual(
		result.items.map((item) => item.url),
		[
			"https://x.com/someone/status/1",
			"https://twitter.com/someone/status/2",
		],
	);
});

test("searchX: an engine failure is reported, not swallowed into zero results", async () => {
	const result = await searchX("q", {
		webSearch: async () => {
			throw new Error("all engines offline");
		},
	});
	assert.equal(result.ok, false);
	assert.match(result.error, /all engines offline/);
	assert.equal(result.coverage, "partial");
});

// ─── Reddit ────────────────────────────────────────────────────────

test("searchRedditSource: an absent CDP lane is unavailable, not empty", async () => {
	const result = await searchRedditSource("q", {
		redditSearch: async () => null,
	});
	assert.equal(result.ok, false);
	assert.equal(result.items.length, 0);
	assert.match(result.error, /Chrome CDP lane/);
	// "no results" and "cannot run" are different answers.
	assert.doesNotMatch(result.error, /no reddit results/i);
	// And the remedy is named: the archive fallback needs a subreddit scope.
	assert.match(result.error, /pass subreddit/i);
});

test("searchRedditSource: CDP results are reshaped into the shared envelope", async () => {
	const result = await searchRedditSource("q", {
		redditSearch: async () => ({
			ok: true,
			query: "q",
			count: 1,
			elapsed: 5,
			results: [
				{
					title: "A thread",
					url: "https://www.reddit.com/r/typescript/comments/x/",
					subreddit: "typescript",
					score: 99,
					comments: 4,
					author: "someone",
				},
			],
		}),
	});
	assert.equal(result.ok, true);
	assert.equal(result.coverage, "full");
	assert.equal(result.backend, "reddit-cdp");
	assert.equal(result.items[0].meta.subreddit, "typescript");
	assert.equal(result.items[0].meta.score, 99);
	assert.match(result.items[0].snippet, /99 points/);
});

// ─── Reddit archive (Arctic Shift) ───────────────────────────────

const ARCTIC_PAYLOAD = {
	data: [
		{
			id: "abc123",
			title: "Is strict mode worth it?",
			subreddit: "typescript",
			score: 42,
			num_comments: 7,
			author: "someone",
			created_utc: 1700000000,
			selftext: "Body text here",
		},
	],
};

test("searchRedditArctic: maps archive posts and declares partial coverage", async () => {
	await withFetch(
		() => jsonResponse(ARCTIC_PAYLOAD),
		async (stub) => {
			const result = await searchRedditArctic("strict mode", {
				subreddit: "r/typescript",
			});
			assert.equal(result.ok, true);
			assert.equal(result.backend, "reddit-arctic-shift");
			assert.equal(result.coverage, "partial");
			assert.match(result.caveat, /archive/i);
			const [item] = result.items;
			assert.equal(item.title, "Is strict mode worth it?");
			assert.equal(
				item.url,
				"https://www.reddit.com/r/typescript/comments/abc123/",
			);
			assert.equal(item.publishedAt, "2023-11-14T22:13:20.000Z");
			assert.equal(item.meta.score, 42);
			assert.match(item.snippet, /Body text/);
			// r/ prefix sanitized; query scoped and bounded.
			assert.match(stub.requests[0].url, /subreddit=typescript/);
			assert.match(stub.requests[0].url, /query=strict\+mode/);
			assert.match(stub.requests[0].url, /limit=10/);
		},
	);
});

test("searchRedditArctic: no subreddit scope means no request at all", async () => {
	await withFetch(
		() => {
			throw new Error("fetch must not be called");
		},
		async (stub) => {
			const result = await searchRedditArctic("typescript");
			assert.equal(result.ok, false);
			assert.equal(stub.requests.length, 0);
			assert.match(result.error, /subreddit-scoped/);
		},
	);
});

test("searchRedditArctic: an upstream error payload is reported, not emptied", async () => {
	await withFetch(
		() => jsonResponse({ data: null, error: "Timeout. Maybe slow down a bit" }, 422),
		async () => {
			const result = await searchRedditArctic("strict", {
				subreddit: "typescript",
			});
			assert.equal(result.ok, false);
			assert.match(result.error, /Timeout/);
		},
	);
});

test("searchRedditSource: CDP failure with a subreddit falls back to the archive", async () => {
	const result = await searchRedditSource("strict mode", {
		subreddit: "typescript",
		redditSearch: async () => null,
		arcticSearch: async () => ({
			source: "reddit",
			ok: true,
			coverage: "partial",
			backend: "reddit-arctic-shift",
			caveat: "Arctic Shift public archive (subreddit-scoped) — may lag live Reddit.",
			items: [
				{
					title: "Archived thread",
					url: "https://www.reddit.com/r/typescript/comments/abc123/",
					snippet: "",
				},
			],
		}),
	});
	assert.equal(result.ok, true);
	assert.equal(result.backend, "reddit-arctic-shift");
	assert.equal(result.coverage, "partial");
	// The swap must not be silent: the CDP failure stays in the caveat.
	assert.match(result.caveat, /CDP lane, which is not running/);
	assert.match(result.caveat, /answered from the archive/);
});

test("searchRedditSource: a successful empty CDP answer never falls back", async () => {
	let arcticCalled = false;
	const result = await searchRedditSource("obscure query xyz", {
		subreddit: "typescript",
		redditSearch: async () => ({
			ok: true,
			query: "obscure query xyz",
			count: 0,
			elapsed: 5,
			results: [],
		}),
		arcticSearch: async () => {
			arcticCalled = true;
			throw new Error("archive must not be consulted for a clean empty answer");
		},
	});
	assert.equal(arcticCalled, false);
	assert.equal(result.ok, false);
	assert.match(result.error, /no Reddit results/);
});

test("searchRedditSource: when CDP and archive both fail, both errors survive", async () => {
	const result = await searchRedditSource("strict", {
		subreddit: "typescript",
		redditSearch: async () => ({
			ok: false,
			query: "strict",
			count: 0,
			elapsed: 5,
			results: [],
			error: "Reddit returned a verification/block page (network-security)",
		}),
		arcticSearch: async () => ({
			source: "reddit",
			ok: false,
			coverage: "partial",
			backend: "reddit-arctic-shift",
			items: [],
			error: "Timeout. Maybe slow down a bit",
		}),
	});
	assert.equal(result.ok, false);
	assert.match(result.error, /network-security/);
	assert.match(result.error, /Arctic Shift archive fallback also failed: Timeout/);
});

// ─── Dispatch ──────────────────────────────────────────────────────

test("runVerticalSearch: routes each source and fails closed on an unknown one", async () => {
	await withFetch(
		() => jsonResponse({ total_count: 0, items: [] }),
		async () => {
			assert.equal((await runVerticalSearch("github", "q")).backend, "github-rest");
		},
	);
	assert.equal(
		(
			await runVerticalSearch("x", "q", {
				webSearch: async () => ({ results: [] }),
			})
		).backend,
		"web-index",
	);
	assert.equal(
		(
			await runVerticalSearch("reddit", "q", {
				redditSearch: async () => null,
			})
		).backend,
		"reddit-cdp",
	);

	const unknown = await runVerticalSearch("bing", "q");
	assert.equal(unknown.ok, false);
	assert.match(unknown.error, /unknown source/);
});

// ─── Rendering ─────────────────────────────────────────────────────

test("renderVerticalSearchResults: keeps coverage, backend and caveat visible", () => {
	const text = renderVerticalSearchResults(
		{
			source: "x",
			ok: true,
			coverage: "partial",
			backend: "web-index",
			caveat: "Indexed public posts only — not native search.",
			items: [
				{
					title: "A post",
					url: "https://x.com/a/status/1",
					snippet: "body",
					meta: { domain: "x.com" },
				},
			],
		},
		{ query: "pi" },
	);

	assert.match(text, /partial coverage/);
	assert.match(text, /web-index/);
	assert.match(text, /Indexed public posts only/);
	assert.match(text, /https:\/\/x\.com\/a\/status\/1/);
});

test("renderVerticalSearchResults: a failure with no items shows the error", () => {
	const text = renderVerticalSearchResults({
		source: "reddit",
		ok: false,
		coverage: "full",
		backend: "reddit-cdp",
		items: [],
		error: "Reddit search needs the Chrome CDP lane",
	});
	assert.match(text, /Chrome CDP lane/);
	assert.doesNotMatch(text, /^\s*1\./m);
});

test("renderVerticalSearchResults: compact mode is one line per item", () => {
	const text = renderVerticalSearchResults(
		{
			source: "github",
			ok: true,
			coverage: "full",
			backend: "github-rest",
			items: [
				{ title: "o/r", url: "https://github.com/o/r", snippet: "desc" },
				{ title: "o/s", url: "https://github.com/o/s", snippet: "desc2" },
			],
		},
		{ compact: true },
	);
	assert.match(text, /1\. o\/r — https:\/\/github\.com\/o\/r/);
	assert.match(text, /2\. o\/s — https:\/\/github\.com\/o\/s/);
	// Compact mode drops snippets entirely.
	assert.doesNotMatch(text, /desc2/);
});

test("renderVerticalSearchResults: stars render as a compact meta line", () => {
	const text = renderVerticalSearchResults({
		source: "github",
		ok: true,
		coverage: "full",
		backend: "github-rest",
		items: [
			{
				title: "o/r",
				url: "https://github.com/o/r",
				snippet: "s",
				meta: { stars: 1234, language: "TypeScript" },
			},
		],
	});
	assert.match(text, /★ 1,234 · TypeScript/);
});
