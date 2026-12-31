import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { check, judgeEngine, judgePlatform, report } from "../scripts/live-check.mjs";

const SITES = {
	"postgresql vacuum documentation": "https://www.postgresql.org/docs/",
	"python asyncio gather documentation": "https://docs.python.org/3/",
	"mdn array flatMap": "https://developer.mozilla.org/en-US/",
};
const ok = { status: "ok", count: 5 };

/** A search where every engine answers, changed by `engines` and `url`. */
const search =
	({ engines = {}, url = (query) => SITES[query] } = {}) =>
	async ({ query, source }) => ({
		ok: true,
		results: [{ url: source ? "https://github.com/a/b" : url(query) }],
		engines: { ddg: ok, brave: { status: "skipped" }, yahoo: ok, bing: ok, google: ok, ...engines },
	});
const broken = (rows) => rows.filter((row) => row.verdict === "broken").map((row) => row.name);

test("all well: nothing is broken", async () => {
	assert.deepEqual(broken(await check(search())), []);
});

// Recurrence prevented: Brave without a key would fail every weekly run; with one, a new API format would pass.
test("Brave is judged only when it has a key", async () => {
	const named = async (brave) => (await check(search({ engines: { brave } }))).find((row) => row.name === "brave");
	assert.equal(await named({ status: "skipped" }), undefined);
	assert.equal((await named({ status: "empty", count: 0 })).verdict, "broken");
	assert.equal((await named(ok)).verdict, "works");
});

// Recurrence prevented: Yahoo changed its layout and gave no results, unnoticed until someone looked.
test("an engine that answers with nothing is broken, one that refuses is not", async () => {
	const rows = await check(
		search({ engines: { yahoo: { status: "empty", count: 0 }, bing: { status: "quota" } } }),
	);
	assert.deepEqual(broken(rows), ["yahoo"]);
	assert.equal(rows.find((row) => row.name === "bing").verdict, "refused");
});

test("an engine is refused only when every answer was a refusal", () => {
	const verdict = (...statuses) => judgeEngine(statuses.map((status) => ({ status }))).verdict;
	assert.equal(verdict("quota", "skipped", "skipped"), "refused");
	assert.equal(verdict("skipped", "skipped"), "broken", "it never ran, as Google without Chrome");
	assert.equal(verdict("timeout", "empty"), "broken");
	assert.equal(verdict("http_410"), "broken", "Firecrawl's removed API answered this");
	assert.equal(verdict("some_new_status"), "broken");
	assert.equal(judgeEngine([undefined]).verdict, "broken");
	assert.equal(judgeEngine([{ status: "ok", count: 0 }]).verdict, "broken");
	assert.equal(judgeEngine([{ status: "empty" }, ok]).verdict, "works");
});

test("refusals fail the run only when no engine answered: nothing was checked then", async () => {
	const no = { status: "timeout" };
	const all = { ddg: no, brave: { status: "skipped" }, yahoo: no, google: no };
	assert.deepEqual(broken(await check(search({ engines: all }))), []);
	const none = async ({ source }) =>
		source
			? { ok: true, results: [{ url: "https://github.com/a/b" }] }
			: { ok: false, results: [], engines: { ...all, bing: no } };
	assert.deepEqual(broken(await check(none)), ["an engine answers"]);
});

test("one well-known site may be missing from the results, two may not", async () => {
	const without = (...sites) =>
		search({
			url: (query) =>
				sites.some((site) => SITES[query].includes(site)) ? "https://notpostgresql.org/x" : SITES[query],
		});
	assert.deepEqual(broken(await check(without("postgresql.org"))), []);
	assert.deepEqual(broken(await check(without("postgresql.org", "python.org"))), [
		"well-known sites are found",
	]);
});

test("a platform's refusal is told from our own failure", () => {
	const failed = (message) => judgePlatform({ ok: false, results: [], error: { message } }).verdict;
	assert.equal(failed("grep.app returned HTTP 429"), "refused");
	assert.equal(failed("Reddit returned a verification/block page (network-security)"), "refused");
	assert.equal(failed("Reddit search failed: CDP connection closed"), "broken");
	assert.equal(failed("HTTP 500"), "broken");
	assert.equal(judgePlatform({ ok: true, results: [] }).verdict, "broken");
});

test("an engine's own words are the reason, when it gives them", () => {
	const row = judgeEngine([{ status: "error", detail: "error (no Chrome)" }, { status: "timeout" }]);
	assert.deepEqual(row, { verdict: "broken", why: "error (no Chrome), timeout" });
});

test("the report stays one table when an error has a bar or a line break", () => {
	const lines = report([{ name: "a|b", verdict: "broken", why: "x\ny" }]).trim().split("\n");
	assert.equal(lines.length, 3);
	assert.equal(lines[2], "| a\\|b | broken | x y |");
});

// Recurrence prevented: the weekly scorecard began with progress lines, so nothing could read it.
test("the benchmark prints only JSON with --json", () => {
	const script = fileURLToPath(new URL("../scripts/bench-extraction.mjs", import.meta.url));
	const corpus = fileURLToPath(new URL("fixtures/bench-refused.json", import.meta.url));
	const run = spawnSync(
		process.execPath,
		["--experimental-strip-types", script, "--corpus", corpus, "--json"],
		{ encoding: "utf8", timeout: 60_000 },
	);
	assert.equal(run.status, 0, `it did not end by itself, or failed: ${run.stderr}`);
	assert.equal(JSON.parse(run.stdout).scorecard.results.length, 1);
});

// Recurrence prevented: a browser left open held the weekly run until GitHub's 6 h limit, for months.
test("every weekly job has a time limit", async () => {
	const file = await readFile(new URL("../.github/workflows/bench.yml", import.meta.url), "utf8");
	const jobs = file.match(/^ {4}runs-on:/gm).length;
	assert.equal(file.match(/^ {4}timeout-minutes: \d+$/gm)?.length, jobs);
});
