// What aio-websearch answers with: the lanes' results merged and ranked, the
// status of every engine, and the text and typed result made from both.

import type { loadGoggles } from "../goggles.ts";
import { isGoogleRedirectUrl } from "../client-redirect.ts";
import {
	canonicalizeUrl,
	dropGoogleRedirectDuplicates,
} from "../search-dedup.ts";
import {
	buildResultBuckets,
	ENGINE_WEIGHTS,
	scoreAndRankResults,
} from "../search-ranking.ts";
import {
	engineStatusNotes,
	formatEngineLatency,
	type EngineStatusMap,
} from "../search-status.ts";
import { renderSearchResults, tidySnippet } from "../search-text.ts";
import type { SearchResult } from "../types.ts";
import type { ToolOutputs } from "./output-schemas.ts";
import type { SearchProviderProgress } from "./search-render.ts";
import { failed, succeeded, type ToolOutcome } from "./tool-result.ts";
import {
	BONUS_LANES,
	bonusEngineStatus,
	classifyRedditStatus,
	failedHttpEngines,
	type BrowserLane,
	type LaneResults,
	type SearchRun,
} from "./websearch-lanes.ts";

type Goggles = Awaited<ReturnType<typeof loadGoggles>>;

/** The most results one search returns, whatever `max` asks for. */
const MAX_TOTAL = 25;

export type SearchRow = NonNullable<ToolOutputs["aio-websearch"]["results"]>[number];

/**
 * The typed result of a web search. No hits is a result when an engine said so
 * and a failure when none could answer: a script must be able to tell them
 * apart.
 */
export function webOutput(
	query: string,
	results: SearchResult[],
	providers: SearchProviderProgress[],
	engineStatus: EngineStatusMap | undefined,
): ToolOutcome {
	const engines: NonNullable<ToolOutputs["aio-websearch"]["engines"]> = {};
	for (const { id, status, count, latencyMs } of providers) {
		const entry = engineStatus?.[id as keyof EngineStatusMap];
		// "disabled" is that map's filler for a lane it was not told about.
		const precise = entry?.status === "disabled" ? undefined : entry;
		engines[id] = {
			status:
				status === "skipped" || status === "timeout" || !precise
					? status
					: precise.status,
			count: precise?.count || count,
			latencyMs: precise?.latencyMs || latencyMs,
		};
	}
	const fields = {
		query,
		engines,
		results: results.map(
			(r): SearchRow => ({
				title: r.title,
				url: r.url,
				snippet: r.snippet ?? "",
				domain: r.domain ?? hostnameOf(r.url),
				sourceType: r.sourceType,
				sources: r.sources,
			}),
		),
	};
	const answered = Object.values(engines).some(
		({ status }) => status === "ok" || status === "empty",
	);
	return results.length > 0 || answered
		? succeeded("aio-websearch", fields)
		: failed(
				"aio-websearch",
				{
					code: "search_unavailable",
					message: "No search engine could answer.",
					retryable: true,
				},
				fields,
			);
}

/** Best-effort hostname for TUI rows; "" when the URL does not parse. */
export function hostnameOf(url: string): string {
	try {
		return new URL(url).hostname;
	} catch {
		return "";
	}
}

/**
 * Give the lanes that missed the deadline their status, and put every lane's
 * count and status in one engine map: the source of truth for the notes, the
 * terminal view and the typed result.
 */
export function settleEngineStatus(
	run: SearchRun,
	google: BrowserLane,
	reddit: BrowserLane,
	results: LaneResults,
	timedOut: boolean,
): EngineStatusMap | undefined {
	const { responseTargetMs, searchDeadlineMs } = run.budget;
	const missed = `timeout (response budget ${responseTargetMs}ms; hard deadline ${searchDeadlineMs}ms)`;
	let engineStatus = results.http?.engineStatus;
	// Google has its own wait, so it can be late when no other lane is.
	if (google.enabled && !results.google) google.status = missed;
	if (timedOut) {
		if (reddit.enabled && !results.reddit)
			// Only a lane that actually made a request can time out. On a loaded CI
			// runner the gated lane's own return loses the race to this aggregation, so
			// stamping `timeout` unconditionally re-introduced the #201 mislabel here
			// even after the lane branches were fixed.
			reddit.status = reddit.requested
				? missed
				: "disabled (not attempted: Chrome not ready in budget)";
		if (!results.http) {
			engineStatus = failedHttpEngines(run, "timeout", responseTargetMs);
		}
	}
	if (!engineStatus) return undefined;

	engineStatus = { ...engineStatus };
	if (reddit.enabled) {
		const count = results.reddit?.results.length ?? 0;
		engineStatus.reddit = {
			count,
			status: results.reddit
				? classifyRedditStatus(reddit.status, count)
				: // Same rule as the string above: no request means no timeout.
					reddit.requested
					? "timeout"
					: "disabled",
			latencyMs: results.reddit?.latencyMs ?? responseTargetMs,
		};
	}
	for (const id of BONUS_LANES) {
		if (!run.has[id]) continue;
		const lane = results[id];
		const count = lane?.results.length ?? 0;
		engineStatus[id] = {
			count,
			status: lane?.status ?? bonusEngineStatus(count, lane !== undefined),
			latencyMs: 0,
		};
	}
	return engineStatus;
}

/** Merge the lanes' results, best first, each page once. */
export function rankResults(
	{ query, max }: SearchRun,
	results: LaneResults,
	goggles: Goggles,
): SearchResult[] {
	const buckets = buildResultBuckets(results.http?.results ?? [], "http");
	// Merge every provider's results into the same bucket keys the HTTP
	// lane used. The key is canonicalized so tracking-param variants of
	// one page corroborate across engines instead of splitting; the
	// original URLs stay on the results for display/fetch.
	for (const engine of ["google", "reddit", "tinyfish", "firecrawl", "parallel"] as const) {
		for (const result of results[engine]?.results ?? []) {
			const key = canonicalizeUrl(result.url);
			const list = buckets.get(key) || [];
			list.push({ result, engine, weight: ENGINE_WEIGHTS[engine] });
			buckets.set(key, list);
		}
	}
	const scored = scoreAndRankResults(buckets, query, goggles);
	// Drop Google SERP redirect duplicates: the opaque /goto URL cannot
	// be canonicalised locally, so the same page arriving via a direct
	// URL from another engine used to survive as a second result.
	// Google opens few of its wrapped links to a program, so a result with a
	// real address goes before one without.
	const distinct = dropGoogleRedirectDuplicates(
		scored.map((s) => s.result),
	);
	return [
		...distinct.filter((r) => !isGoogleRedirectUrl(r.url)),
		...distinct.filter((r) => isGoogleRedirectUrl(r.url)),
	]
		.slice(0, Math.min(max, MAX_TOTAL))
		.map((r) => ({ ...r, snippet: tidySnippet(r.snippet) }));
}

/** The engines that gave results, for the first line: "DDG:10 (693ms) + Google:8". */
function engineLabels(results: LaneResults, engineStatus: EngineStatusMap | undefined): string {
	const labels: string[] = [];
	const httpEngines = { ddg: "DDG", brave: "Brave", yahoo: "Yahoo", bing: "Bing" };
	for (const [id, name] of Object.entries(httpEngines)) {
		const engine = id as keyof typeof httpEngines;
		const count = results.http?.httpCounts[engine];
		if (!count) continue;
		// Append the measured latency for ok engines so a slow engine that
		// dominated the deadline is visible (P5).
		const latencyMs = engineStatus?.[engine]?.latencyMs ?? 0;
		const latency = latencyMs > 0 ? ` (${formatEngineLatency(latencyMs)})` : "";
		labels.push(`${name}:${count}${latency}`);
	}
	const others = {
		google: "Google",
		reddit: "Reddit",
		tinyfish: "TinyFish",
		firecrawl: "FireCrawl",
		parallel: "Parallel",
	};
	for (const [id, name] of Object.entries(others)) {
		const count = results[id as keyof typeof others]?.results.length;
		if (count) labels.push(`${name}:${count}`);
	}
	return labels.join(" + ") || "HTTP";
}

/** The answer as text, for the agent. */
export function searchText(
	run: SearchRun,
	found: {
		merged: SearchResult[];
		results: LaneResults;
		engineStatus: EngineStatusMap | undefined;
		google: BrowserLane;
		reddit: BrowserLane;
	},
	shown: { goggles: Goggles; compact: boolean; prefetching: number },
): string {
	const { merged, results, engineStatus, google, reddit } = found;
	const { goggles, compact, prefetching } = shown;
	const prefetchNote =
		prefetching > 0
			? `\n_(prefetching top ${prefetching} result${prefetching === 1 ? "" : "s"} in background — follow-up aio-webfetch will be served from cache)_`
			: "";

	// Surface a requested-but-empty Google so a silent zero is visible (B4).
	const googleNote =
		google.wanted && !results.google?.results.length
			? `\n_(Google: requested but returned nothing — ${google.status})_`
			: "";

	// Surface any non-ok engine (down / rate-limited / cooled-down / empty,
	// Reddit included) so a failed engine is distinguishable from a legitimately
	// empty one instead of silently vanishing from the header (P2).
	const engineNotes = engineStatus
		? engineStatusNotes(engineStatus, {
				reddit: reddit.status.startsWith("error") ? reddit.status : undefined,
			})
				.map((note) => `\n${note}`)
				.join("")
		: "";

	const gogglesNote = goggles ? ` — goggles: ${goggles.name}` : "";

	return [
		`Search results for "${run.query}" (${engineLabels(results, engineStatus)})${gogglesNote}`,
		"",
		renderSearchResults(merged, { compact }),
		prefetchNote + googleNote + engineNotes,
	]
		.join("\n")
		.trimEnd();
}
