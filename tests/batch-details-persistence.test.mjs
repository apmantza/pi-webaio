// ─── Batch details persistence (production call path) ────────────────
//
// Recurrence prevented: the batch path persisted every worker result
// verbatim into tool `details` — full markdown bodies, RAG chunks and the
// multi-answer `RankedChunk[]` — so one batch fetch added megabytes to the
// session file. The fix persists metadata-only summaries. This test drives
// the REAL registered `aio-webfetch` tool with the pipeline stubbed, and
// asserts on the details object the tool actually returns — not on the
// helper alone (a revert of either details site must red this suite).
//
// Fully offline: mock.module stubs `pullPageEnhanced` from src/content.ts;
// the session store and the markdown file writes run under a pinned cache root.

import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test, after } from "node:test";

const _testCacheRoot = mkdtempSync(join(tmpdir(), "webaio-batch-details-"));
process.env.PI_WEBAIO_CACHE_DIR = _testCacheRoot;

const _realContentPath = new URL("../src/content.ts", import.meta.url).href;
mock.module(_realContentPath, {
	namedExports: {
		MAX_PREVIEW_CHARS: 1800,
		pullPageEnhanced: async (url) => ({
			ok: true,
			url,
			title: "Fake Article",
			content: `# Fake Article\n\nWidgets are a useful running thing to document for the reviewers and the maintainers.\n\n## Second Section\n\nMore specific detail about the widget layer that belongs in the fetched body.`,
		}),
	},
});

const { registerWebfetchTool } = await import("../src/tools/webfetch.ts");

after(() => {
	rmSync(_testCacheRoot, { recursive: true, force: true });
	delete process.env.PI_WEBAIO_CACHE_DIR;
});

function captureTool() {
	let tool;
	registerWebfetchTool({
		registerTool(t) {
			tool = t;
		},
	});
	return tool;
}

const URL_A = "https://a.example.com/widgets";
const URL_B = "https://b.example.com/widgets";

test("batch details persist metadata-only summaries — never full bodies, chunks, or ranked chunks", async () => {
	const tool = captureTool();
	const result = await tool.execute(
		"test-batch-details",
		{ urls: [URL_A, URL_B] },
		undefined,
		undefined,
		{},
	);
	const d = result.details;

	assert.ok(
		Array.isArray(d.resultSummaries) && d.resultSummaries.length === 2,
		`expected 2 summaries, got: ${JSON.stringify(d.resultSummaries)}`,
	);
	const urls = d.resultSummaries.map((s) => s.url).sort();
	assert.deepEqual(urls, [URL_A, URL_B].sort());
	for (const s of d.resultSummaries) {
		assert.equal(s.ok, true);
		assert.equal(s.format, "markdown");
		assert.ok(s.charCount > 0, "a summary must carry a char count");
		// The durable record lives in the saved file + content cache, not the
		// session payload: no full body, chunks, outline, or diff text.
		assert.ok(!("body" in s), "a summary must never carry the body");
		assert.ok(!("content" in s), "a summary must never carry content");
		assert.ok(!("chunks" in s), "a summary must never carry chunks");
		assert.ok(!("outline" in s), "a summary must never carry outline");
		assert.ok(!("diffResult" in s), "a summary must never carry diff text");
	}
	// The persistence surface itself must not be reachable again.
	assert.ok(!("results" in d), "details.results must not exist (would carry full bodies)");
	assert.ok(!("chunks" in d), "details.chunks must not exist");
	assert.ok(!("multiAnswer" in d), "details.multiAnswer (RankedChunk[]) must not exist");
});

test("multi-answer details carry the bounded summary, not the ranked chunk pool", async () => {
	const tool = captureTool();
	const result = await tool.execute(
		"test-multi-answer-details",
		{ urls: [URL_A, URL_B], query: "widgets" },
		undefined,
		undefined,
		{},
	);
	const d = result.details;

	assert.ok(
		Array.isArray(d.resultSummaries) && d.resultSummaries.length === 2,
		`expected 2 summaries, got: ${JSON.stringify(d.resultSummaries)}`,
	);
	assert.ok(!("multiAnswer" in d), "details.multiAnswer (RankedChunk[]) must not persist");
	assert.ok(!("results" in d), "details.results must not exist");
	assert.ok(!("chunks" in d), "details.chunks must not exist");
});
