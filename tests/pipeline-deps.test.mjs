// ─── Injected pipeline deps (offline proof) ─────────────────────────
//
// pullPageEnhanced takes an optional `deps` bag (smartFetch / fetchBuffer /
// fetchWithPlaywright) instead of always reaching the wreq-js/Playwright
// ladder. Tests pass fakes so the pipeline paths that route through it —
// verticals, bot-block detection, the secret-scan short-circuit — run
// offline. The seam covers exactly these three primitives: other network
// paths (Jina reader, GitHub pipeline, Wayback, paywall bypass) stay
// runtime-only, so the Jina transport is stubbed here (same convention as
// tests/extraction-structure.test.mjs) and the bot-block test proves the
// thin-body Jina path is reachable offline. The bot-block test uses a public
// IP literal (no DNS resolution) so the Jina-branch gate in
// runHtmlPipeline (isDangerousUrl, src/content.ts:1179) passes offline.
//
// Recurrence prevented: the pipeline's network paths being untestable offline.

import assert from "node:assert/strict";
import test, { after } from "node:test";
import { pullPageEnhanced } from "../src/content.ts";
import { __setJinaTransportForTests } from "../src/fetch-jina.ts";

const jinaCalls = [];
__setJinaTransportForTests(async (url) => {
	jinaCalls.push(url);
	return null;
});
after(() => __setJinaTransportForTests(null));

const BOT_BODY = `<!DOCTYPE html><html><head><title>Checking</title></head><body>
<h1>Just a moment...</h1>
<p>Checking your browser before accessing the site...</p>
<p>Please enable JavaScript and cookies to continue.</p>
</body></html>`;

function fakeResponse(text, url, status = 200, contentType = "text/html; charset=utf-8") {
	return {
		text,
		url,
		status,
		headers: new Headers({ "content-type": contentType }),
		downloadedBytes: text.length,
		contentLength: text.length,
		elapsedMs: 1,
	};
}

/** A fake fetchBuffer that never returns binary (HTML path continuation). */
function fakeFetchBuffer(body) {
	return async (url) => ({
		buffer: Buffer.from(body, "utf8"),
		url,
		status: 200,
	});
}

test("injected smartFetch drives the npm vertical end-to-end", async () => {
	const calls = [];
	const deps = {
		smartFetch: async (url, _options) => {
			calls.push(url);
			return fakeResponse(
				JSON.stringify({
					name: "left-pad",
					description: "Tiny string padding utility",
					"dist-tags": { latest: "1.3.0" },
					versions: { "1.3.0": { name: "left-pad", dependencies: {} } },
					homepage: "https://npmjs.com/package/left-pad",
					repository: { url: "https://github.com/node-left-pad/left-pad" },
					license: "MIT",
					keywords: ["string", "pad"],
				}),
				url,
				200,
				"application/json",
			);
		},
		fetchBuffer: fakeFetchBuffer("<html></html>"),
		fetchWithPlaywright: async () => null,
	};

	const r = await pullPageEnhanced(
		"https://www.npmjs.com/package/left-pad",
		{},
		0,
		deps,
	);

	assert.equal(calls.length, 1, "the npm vertical must call the injected smartFetch exactly once");
	assert.match(calls[0], /registry\.npmjs\.org\/left-pad/);
	assert.ok(r.ok, `expected ok result, got: ${r.error}`);
	assert.match(r.content, /via npm/);
	assert.match(r.content, /left-pad/);
});

test("injected smartFetch output drives bot-block detection (offline)", async () => {
	const deps = {
		smartFetch: async (url) => fakeResponse(BOT_BODY, url),
		fetchBuffer: fakeFetchBuffer("<html></html>"),
		fetchWithPlaywright: async () => null,
	};

	jinaCalls.length = 0;
	const r = await pullPageEnhanced(
		"https://93.184.216.34/blocked-page",
		{ mode: "fast" },
		0,
		deps,
	);

	assert.equal(r.ok, false, `expected blocked result, got: ${r.content}`);
	assert.match(String(r.error), /Blocked \(/);
	// The thin body reaches (and is stubbed by) the Jina transport: the
	// pipeline demonstrably consults it offline instead of touching the network.
	assert.deepEqual(jinaCalls, ["https://93.184.216.34/blocked-page"]);
});

// Recurrence prevented: Google's check page, in the reader's language, was returned as the page itself.
test("a Google result link that stays on Google is a refusal, not a page", async () => {
	const link = "https://www.google.com/goto?url=CAESa";
	const page = (url) =>
		pullPageEnhanced(link, { mode: "fast" }, 0, {
			smartFetch: async () =>
				fakeResponse(
					`<html><head><title>Google</title></head><body><p>${"Επαλήθευση του αιτήματός σας σε εξέλιξη. ".repeat(20)}</p></body></html>`,
					url,
				),
			fetchBuffer: fakeFetchBuffer("<html></html>"),
			fetchWithPlaywright: async () => null,
		});
	const refused = await page(link);
	assert.equal(refused.ok, false, refused.content);
	assert.equal(refused.errorInfo.code, "blocked");
	assert.match(refused.error, /Search for the page's title/);
	assert.equal((await page("https://93.184.216.34/real")).ok, true, "a link that opened is a page");
});

// Recurrence prevented: a browser's page was judged by the link it started from, so a check page
// passed as content in browser mode and an opened article was refused.
test("a Google link rendered by a browser is judged by where it ended", async () => {
	const link = "https://www.google.com/goto?url=CAESa";
	const render = (ended) =>
		pullPageEnhanced(link, { mode: "browser" }, 0, {
			smartFetch: async () => assert.fail("not used in browser mode"),
			fetchBuffer: fakeFetchBuffer("<html></html>"),
			fetchWithPlaywright: async (_url, _pool, _session, _key, out) => {
				if (ended) out.url = ended;
				return `<html><head><title>Levers</title></head><body><p>${"Long levers lift heavy loads. ".repeat(20)}</p></body></html>`;
			},
		});
	for (const ended of [undefined, link, "https://www.google.com/sorry/index?continue=x"]) {
		const refused = await render(ended);
		assert.equal(refused.ok, false, String(ended));
		assert.equal(refused.errorInfo.code, "blocked");
	}
	const opened = await render("https://93.184.216.34/levers");
	assert.equal(opened.ok, true, opened.error);
	assert.equal(opened.url, "https://93.184.216.34/levers");
});

test("secret-scan short-circuits before any injected network is touched", async () => {
	const calls = [];
	const deps = {
		smartFetch: async (url) => {
			calls.push(url);
			return fakeResponse("<html></html>", url);
		},
		fetchBuffer: fakeFetchBuffer("<html></html>"),
		fetchWithPlaywright: async () => null,
	};

	const r = await pullPageEnhanced(
		`https://example.com/?token=ghp_${"A1".repeat(18)}`,
		{},
		0,
		deps,
	);

	assert.equal(r.ok, false);
	assert.match(String(r.error), /secret/i);
	assert.equal(calls.length, 0, "the secret-scan must refuse before any injected network call");
});
