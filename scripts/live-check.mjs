#!/usr/bin/env node
// Runs real searches and exits 1 when a search engine stopped working for us.
//
//   npm run check:live
//
// Run weekly by .github/workflows/bench.yml. Offline tests use saved pages, so
// they stay green when an engine changes its page: Yahoo's layout and
// Firecrawl's removed v1 API both gave no results until someone looked.
//
// A runner sits in a data centre, where engines often refuse to answer. That
// says nothing about our code, so it is reported and does not fail the run,
// unless no engine answers at all: then nothing was checked.
//
// The headless Chrome it uses for Google and Reddit stays up, as after any search.

import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Common questions, each with a site a working search finds. */
const WEB = [
	{ query: "postgresql vacuum documentation", site: "postgresql.org" },
	{ query: "python asyncio gather documentation", site: "python.org" },
	{ query: "mdn array flatMap", site: "mozilla.org" },
];
/** One may miss: which pages come first changes from hour to hour. */
const MIN_SITES = 2;
const ENGINES = ["ddg", "brave", "yahoo", "bing", "google"];

const PLATFORMS = [
	{ source: "github", query: "mcp server" },
	{ source: "grep.app", query: "useEffect(" },
	{ source: "reddit", query: "sourdough starter" },
];

/** The engine did not answer us. Any status not listed here or "ok" is a fault. */
const REFUSED = new Set([
	"blocked",
	"cooled_down",
	"http_403",
	"http_429",
	"quota",
	"timeout",
]);

/** One engine's verdict from its status in each search. */
export function judgeEngine(entries) {
	if (entries.some((one) => one?.status === "ok" && one.count > 0)) {
		return { verdict: "works" };
	}
	const seen = [...new Set(entries.map((one) => one?.status ?? "missing"))];
	// After a refusal the next searches skip the engine. Skipped every time, it never ran.
	const answers = seen.filter((status) => status !== "skipped");
	const refused = answers.length > 0 && answers.every((status) => REFUSED.has(status));
	const said = [...new Set(entries.map((one) => one?.detail || one?.status || "missing"))];
	return { verdict: refused ? "refused" : "broken", why: said.join(", ") };
}

/** How our own error messages name a refusal. */
const REFUSALS = ["HTTP 403", "HTTP 429", "Reddit returned a verification/block page"];

/** A platform search's verdict. */
export function judgePlatform(result) {
	if (result.ok && result.results.length > 0) return { verdict: "works" };
	if (result.ok) return { verdict: "broken", why: "no results" };
	const why = result.error?.message ?? "no reason given";
	const refused = REFUSALS.some((one) => why.includes(one));
	return { verdict: refused ? "refused" : "broken", why };
}

const onSite = (url, site) => {
	const host = URL.parse(url)?.hostname ?? "";
	return host === site || host.endsWith(`.${site}`);
};

/** Every row of the report. `search` is one aio-websearch call's typed result. */
export async function check(search) {
	const answers = [];
	const missed = [];
	for (const { query, site } of WEB) {
		const result = await search({ query });
		answers.push(result);
		// A search without any result says nothing here: the engines' rows say why.
		if (result.results?.length && !result.results.some((one) => onSite(one.url, site))) {
			missed.push(site);
		}
	}
	// Brave needs a key, which the weekly run does not have: skipped every time, it is not judged.
	const asked = ENGINES.filter(
		(id) => id !== "brave" || answers.some((one) => one.engines?.brave?.status !== "skipped"),
	);
	const engines = asked.map((id) => ({
		name: id,
		...judgeEngine(answers.map((one) => one.engines?.[id])),
	}));
	const working = engines.filter((one) => one.verdict === "works").length;
	const rows = [
		...engines,
		{
			name: "an engine answers",
			verdict: working > 0 ? "works" : "broken",
			why: `${working} of ${asked.length}`,
		},
		{
			name: "well-known sites are found",
			verdict: WEB.length - missed.length >= MIN_SITES ? "works" : "broken",
			why: missed.length > 0 ? `not found: ${missed.join(", ")}` : "",
		},
	];
	for (const { source, query } of PLATFORMS) {
		rows.push({
			name: `source: ${source}`,
			...judgePlatform(await search({ query, source })),
		});
	}
	return rows;
}

const cell = (text) => String(text ?? "").replaceAll("|", "\\|").replaceAll("\n", " ");

export function report(rows) {
	return [
		"| Check | Verdict | Why |",
		"| --- | --- | --- |",
		...rows.map((row) => `| ${cell(row.name)} | ${row.verdict} | ${cell(row.why)} |`),
		"",
	].join("\n");
}

async function main() {
	// An answer kept from an earlier run asks no engine. The SDK reads this once, as it loads.
	const cache = await mkdtemp(join(tmpdir(), "live-check-"));
	process.env.PI_WEBAIO_CACHE_DIR = cache;
	const { callTool, closeBrowser } = await import("../src/sdk.ts");
	const { ensureChrome } = await import("../src/google-ai.ts");
	try {
		// A small machine starts Chrome slower than a search waits for it. We judge Google, not that.
		await ensureChrome().catch((error) => console.error("Chrome did not start:", error));
		const rows = await check(async (args) => {
			const { result, details } = await callTool("aio-websearch", args);
			const google = result.engines?.google;
			// Only Google says more than a status, and only here.
			if (google && google.status !== "ok") google.detail = details?.googleStatus;
			return result;
		});
		const table = report(rows);
		process.stdout.write(table);
		if (process.env.GITHUB_STEP_SUMMARY) {
			await appendFile(process.env.GITHUB_STEP_SUMMARY, table);
		}
		if (rows.some((row) => row.verdict === "broken")) process.exitCode = 1;
	} finally {
		await closeBrowser();
		await rm(cache, { recursive: true, force: true });
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	main()
		.catch((error) => {
			console.error(error);
			process.exitCode = 1;
		})
		.finally(() => process.exit());
}
