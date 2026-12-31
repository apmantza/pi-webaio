// aio-webfetch's page step, driven through the registered tool. Only the
// network, the page fetch and Google's AI are replaced; the cache, the saved
// files and the stored results are the real ones, in a directory of their own.

import { strict as assert } from "node:assert";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, mock, test } from "node:test";

const cacheRoot = mkdtempSync(join(tmpdir(), "webaio-page-"));
process.env.PI_WEBAIO_CACHE_DIR = cacheRoot;
after(() => rmSync(cacheRoot, { recursive: true, force: true }));

const src = (path) => new URL(`../src/${path}`, import.meta.url).href;
const HTML =
	"<html><body><!-- secret note --><button>Press me</button><p>body</p></body></html>";
let content;
let pulls;
let summaries;
let serverSays;
let reported;
let siteDown;

const realContent = await import(src("content.ts"));
const { serveStaleIfAvailable } = realContent;
mock.module(src("content.ts"), {
	namedExports: {
		...realContent,
		pullPageEnhanced: async (url) => {
			pulls.push(url);
			if (siteDown) return serveStaleIfAvailable(url, { code: "timeout" });
			return { ok: true, url: reported ?? url, title: "Page", content, rawHtml: HTML };
		},
	},
});
mock.module(src("fetch.ts"), {
	namedExports: {
		...(await import(src("fetch.ts"))),
		smartFetch: async () => ({
			status: serverSays,
			headers: new Headers(),
			text: "",
		}),
	},
});
mock.module(src("google-ai.ts"), {
	namedExports: {
		...(await import(src("google-ai.ts"))),
		aiSummaryAvailable: () => true,
		ensureChrome: async () => {},
		summarizeUrl: async (url) => {
			summaries.push(url);
			return "AI summary";
		},
	},
});
const { attachValidators } = await import(src("http-validators.ts"));
const {
	BASE_TEMP,
	cleanupSessionCache,
	getStoredContent,
	getStoredContentAnyAge,
	loadContentCacheFromDisk,
	sessionStore,
} = await import(src("session-store.ts"));
const { registerWebfetchTool } = await import(src("tools/webfetch.ts"));

const { registerWebpullTool } = await import(src("tools/webpull.ts"));
const { triggerPrefetch } = await import(src("prefetch.ts"));

let pullTool;
registerWebpullTool({ registerTool: (registered) => (pullTool = registered) });
let tool;
registerWebfetchTool({ registerTool: (registered) => (tool = registered) });
const run = async (params) => {
	const result = await tool.execute("id", params, undefined, undefined, {});
	return { ...result, text: result.content[0].text };
};

const realNow = Date.now;
let testNumber = 0;
let url;
beforeEach(() => {
	Date.now = realNow;
	content = "# Page\n\nfirst version";
	pulls = [];
	summaries = [];
	serverSays = 304;
	reported = undefined;
	siteDown = false;
	url = `https://site${++testNumber}.example/page`;
});
after(() => (Date.now = realNow));

function expire(address = url) {
	attachValidators(address, { etag: '"v1"' });
	const later = Date.now() + 40 * 60_000;
	Date.now = () => later;
	pulls = [];
}

/** Fetch the page once, then let its cached copy expire. */
async function withExpiredCopy() {
	await run({ url });
	expire();
}

// Recurrence: the reply to an unchanged page said "saved to undefined".
test("an unchanged page is not reported as saved to a file", async () => {
	await withExpiredCopy();
	const { text } = await run({ url });
	assert.deepEqual(pulls, [], "the server confirmed the copy; nothing to fetch");
	assert.match(text, /first version/);
	assert.doesNotMatch(text, /undefined/);
	assert.match(text, /^✓ Unchanged on the server/);
});

// Recurrence: reading the expired copy deleted it before the diff looked.
test("a diff compares with the expired copy", async () => {
	await withExpiredCopy();
	serverSays = 200;
	content = "# Page\n\nsecond version";
	const { text } = await run({ url, diff: true });
	assert.doesNotMatch(text, /No baseline cached/);
	assert.match(text, /Changes vs cached version from/);
	assert.match(text, /# Page/);
});

// Recurrence: saving any page, or the sweep every five minutes, dropped the
// expired copies of all others. More pages than are fetched at once.
test("expired copies survive other pages and the sweep", async () => {
	const urls = [1, 2, 3, 4, 5, 6].map((n) => `${url}/${n}`);
	await run({ urls });
	expire(urls[0]);
	await run({ url: `${url}/other` });
	cleanupSessionCache();
	serverSays = 200;
	content = "# Page\n\nsecond version";
	const { structuredContent } = await run({ urls, diff: true });
	for (const page of structuredContent.pages) {
		assert.match(page.content, /^Changes vs cached version from/, page.url);
	}
});

// Recurrence: a slice or an actions list became the page for later readers.
test("a call for part of a page does not change the kept page", async () => {
	const plain = (await run({ url })).structuredContent.pages[0].content;
	for (const part of [
		{ start_index: 2, max_length: 4 },
		{ start_index: 999 },
		{ interactive: true },
	]) {
		expire();
		const { details } = await run({ url, ...part });
		assert.deepEqual(pulls, [url]);
		assert.match(readFileSync(details.outPath, "utf8"), /first version/);
		expire();
		const { structuredContent } = await run({ url });
		assert.deepEqual(pulls, [], "answered from the kept page");
		assert.equal(structuredContent.pages[0].content, plain);
	}
});

// Recurrence: the copy shown for a page that is down was saved as a new page, so
// each failure wrapped the last one and moved its date.
test("a page that stays down keeps its last good copy", async () => {
	const first = await run({ url });
	const day = new Date().toISOString().slice(0, 10);
	const file = readFileSync(first.details.outPath, "utf8");
	siteDown = true;
	serverSays = 500;
	for (let failure = 1; failure <= 3; failure++) {
		const later = Date.now() + 24 * 3600_000;
		Date.now = () => later;
		const { structuredContent, details } = await run({
			url,
			diff: failure === 3,
		});
		const [page] = structuredContent.pages;
		assert.match(page.content, new RegExp(`^> 📼 STALE cache from ${day}`));
		assert.equal(page.content.match(/STALE|^title:/gm).length, 2);
		assert.equal(page.title, "Page");
		assert.equal(details.outPath, undefined);
		assert.equal(readFileSync(first.details.outPath, "utf8"), file);
	}
	siteDown = false;
	const back = (await run({ url, diff: true })).structuredContent.pages[0];
	assert.match(back.content, /^Unchanged since/);
});

// Recurrence: every view but the short page said "Unchanged on the server" or
// "saved to" for a page that is down, and most dropped the notice.
test("every view says when a page is an older copy", async () => {
	content = Array.from(
		{ length: 30 },
		(_, i) => `## Part ${i}\n\n${"walrus words here. ".repeat(30)}`,
	).join("\n\n");
	const day = new Date().toISOString().slice(0, 10);
	const other = `${url}/other`;
	await run({ urls: [url, other] });
	expire();
	siteDown = true;
	serverSays = 500;
	const warning = `Could not load the page now (timeout); this is the copy from ${day}`;
	for (const params of [
		{},
		{ outline: true },
		{ summarize: true },
		{ budgetTokens: 300 },
		{ prune: 300 },
		{ query: "walrus" },
		{ format: "text" },
		{ diff: true },
	]) {
		const { text, structuredContent } = await run({ url, ...params });
		const view = JSON.stringify(params);
		assert.ok(text.includes(warning), view);
		assert.doesNotMatch(text, /Unchanged|saved to/, view);
		assert.equal(structuredContent.pages[0].staleSince, day, view);
	}
	for (const params of [{}, { query: "walrus" }]) {
		const { text } = await run({ urls: [url, other], ...params });
		assert.equal(text.split(warning).length, 3, JSON.stringify(params));
	}
});

// Recurrence: these two saved the older copy as a page fetched just now.
test("prefetch and pull do not save an older copy as a new page", async () => {
	await run({ url });
	const kept = { ...getStoredContentAnyAge(url) };
	expire();
	siteDown = true;
	await triggerPrefetch([url]);
	assert.equal(pulls.length, 1);
	const pulled = await pullTool.execute(
		"id",
		{ url, max: 1, out: "stale-pull" },
		undefined,
		undefined,
		{},
	);
	assert.ok(pulls.length > 1);
	assert.match(JSON.stringify(pulled), /could not load the page \(timeout\)/);
	const now = getStoredContentAnyAge(url);
	assert.equal(now.content, kept.content);
	assert.equal(now.timestamp, kept.timestamp);
});

// Recurrence: the disk scan took a stored result, which holds what one call
// showed, for the page; and the header the scan drops counted as a change.
test("after a restart the cached copy is still the whole page", async () => {
	await run({ url, start_index: 2, max_length: 4 });
	await run({ url, reveal: true });
	sessionStore.clear();
	await loadContentCacheFromDisk();
	assert.equal(getStoredContent(url).content, content);
	const page = (await run({ url, diff: true })).structuredContent.pages[0];
	assert.match(page.content, /^Unchanged since/);
});

test("a named file is written although the page is unchanged", async () => {
	await withExpiredCopy();
	const { details } = await run({ url, out: "named/page.md" });
	assert.ok(existsSync(details.outPath));
});

// Recurrence: the package held "Unchanged since …" in place of the page.
test("a compiled package holds whole pages, whatever the call shows", async () => {
	await withExpiredCopy();
	const { details } = await run({
		urls: [url, `${url}/new`],
		diff: true,
		compile: true,
	});
	assert.deepEqual(pulls, [`${url}/new`]);
	const text = readFileSync(details.packagePath, "utf8");
	assert.equal(text.match(/first version/g).length, 2);
	assert.doesNotMatch(text, /Unchanged since|No baseline/);
});

// Recurrence: an unchanged page ignored these options and came back as markdown.
for (const [name, options, expected] of [
	["format", { format: "json" }, /"rawHtml"/],
	["a slice", { start_index: 2, max_length: 4 }, /chars 3-6 of/],
	["interactive", { interactive: true }, /Press me/],
	["reveal", { reveal: true }, /secret note/],
	["browser mode", { mode: "browser" }, /saved to/],
]) {
	test(`the cached copy does not answer a call that asks for ${name}`, async () => {
		await withExpiredCopy();
		const { text } = await run({ url, ...options });
		assert.deepEqual(pulls, [url]);
		assert.match(text, expected);
	});
}

// The same rule for every option on its own, services included.
test("only a call for the plain markdown page is served from the cached copy", async () => {
	const { canServeCachedCopy } = await import(src("tools/webfetch-page.ts"));
	for (const options of [
		{},
		{ format: "markdown", mode: "auto" },
		{ mode: "fast" },
		{ query: "x", budgetTokens: 5, diff: true, reveal: false },
	]) {
		assert.equal(canServeCachedCopy(options), true, JSON.stringify(options));
	}
	for (const options of [
		{ format: "text" },
		{ out: "page.md" },
		{ bypass: true },
		{ mode: "browser" },
		{ start_index: 0 },
		{ max_length: 9 },
		{ reveal: true },
		{ interactive: true },
		{ firecrawl: true },
		{ tinyfish: true },
		{ parallel: true },
	]) {
		assert.equal(canServeCachedCopy(options), false, JSON.stringify(options));
	}
});

// Recurrence: a page that could not be saved took the whole batch with it.
test("one page that cannot be saved leaves the others alone", async () => {
	const blocked = "https://blocked.example/page";
	await run({ url }); // creates the directory
	writeFileSync(join(BASE_TEMP, "blocked.example"), "a file, not a directory");
	const { text, structuredContent } = await run({ urls: [blocked, url] });
	assert.match(text, /^Fetched 1\/2 URLs/);
	assert.match(text, new RegExp(`✓ Page — ${url}`));
	assert.match(text, new RegExp(`✗ ${blocked}: `));
	assert.equal(structuredContent.ok, true);
	assert.deepEqual(
		structuredContent.pages.map((page) => page.ok),
		[false, true],
	);
});

// Recurrence: the summary took up to 15 s of Chrome and was then thrown away.
test("a call with a query does not also make an AI summary", async () => {
	content = `# Page\n\n${"Retry waits longer each time. ".repeat(200)}`;
	const { text } = await run({ url, query: "retry", summarize: true });
	assert.match(text, /Answer mode/);
	assert.deepEqual(summaries, []);
	await run({ url, summarize: true });
	assert.deepEqual(summaries, [url], "without a query it still does");
});

test("a page that reports an incomplete address can still be summarized", async () => {
	content = `# Page\n\n${"Retry waits longer each time. ".repeat(200)}`;
	reported = "example.com/page";
	assert.match((await run({ url, summarize: true })).text, /AI summary/);
});

// Recurrence: what one caller asked to have revealed reached later readers.
test("hidden content is shown but not kept", async () => {
	const { text, details } = await run({ url, reveal: true });
	assert.match(text, /secret note/);
	assert.doesNotMatch(readFileSync(details.outPath, "utf8"), /secret note/);
	assert.doesNotMatch(getStoredContent(url).content, /secret note/);
});
