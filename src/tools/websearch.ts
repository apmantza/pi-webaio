// aio-websearch: asks every source at once and answers within a fixed time.
// This file is the order of the steps and the deadline. The sources are in
// websearch-lanes.ts, the merged answer in websearch-output.ts, the live view in
// websearch-progress.ts and `source:` in websearch-vertical.ts.

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { runDetached } from "../call-context.ts";
import { searchFirecrawl } from "../firecrawl.ts";
import { loadGoggles, type GogglesInput } from "../goggles.ts";
import { cdpAvailable, ensureChrome, googleSearch } from "../google-ai.ts";
import { searchParallel } from "../parallel.ts";
import { triggerPrefetch, DEFAULT_PREFETCH_COUNT } from "../prefetch.ts";
import { isProviderAvailable } from "../search-health.ts";
import { engineStatusNotes } from "../search-status.ts";
import { searchWeb } from "../search.ts";
import { collectProviderResults } from "../search-orchestration.ts";
import { setSearchContext } from "../session-store.ts";
import { searchTinyfish } from "../tinyfish.ts";
import { searchReddit } from "../verticals/reddit_search.ts";
import {
	runVerticalSearch,
	type VerticalSearchSource,
	type VerticalSearchType,
} from "../verticals/search-providers.ts";
import { TOOL_METADATA } from "./lazy.ts";
import {
	createSearchProgressComponent,
	createSearchResultComponent,
} from "./search-render.ts";
import { Text } from "./tui-compat.ts";
import {
	createSearchRun,
	planBrowserLane,
	startBonusLane,
	startChrome,
	startGoogleLane,
	startHttpLane,
	startRedditLane,
	type BrowserLane,
	type LaneCalls,
	type LaneResults,
	type SearchBudget,
	type SearchRun,
} from "./websearch-lanes.ts";
import {
	rankResults,
	searchText,
	settleEngineStatus,
	webOutput,
} from "./websearch-output.ts";
import { startSearchProgress } from "./websearch-progress.ts";
import { runVerticalSearchMode } from "./websearch-vertical.ts";

// Exported because `scripts/bench-full-search.mjs` measures THIS budget. It
// used to keep its own copies, production moved the hard cap 7000 -> 3500, and
// the harness went on reporting "FULL aio-websearch benchmark" tables against a
// contract that no longer existed. A benchmark may not own the number it
// measures; `tests/search-bench-constants.test.mjs` fails the shape.
export const SEARCH_DEADLINE_MS = 3500; // life-depends: hard cap 3.5s (was 7s)
// Public response target — 2.9s budget keeps p50 <3.0s even with scheduling
// overhead. With 3.5s hard deadline, 600ms grace remains for Google beyond
// response target.
export const SEARCH_RESPONSE_TARGET_MS = 2900;
// HTTP engines get a small cushion before response target so timeout statuses
// are parsed instead of racing the provider collector at same ms.
export const HTTP_ENGINE_RESPONSE_DEADLINE_MS = 2700;
// Google is first-class citizen — hard upper bound for Google lane itself
// (measured after chromeReady). 3000ms fits inside 3.5s hard deadline while
// still covering broker pagination (2s floor + 2.5s page). Tight p95, life-depends.
export const GOOGLE_LANE_MAX_MS = 3000;

/** Replacements for tests and benchmarks. */
type WebsearchDependencies = Partial<LaneCalls & SearchBudget> & {
	loadGoggles?: typeof loadGoggles;
	runVerticalSearch?: typeof runVerticalSearch;
};

/** The time limits, each within the one that contains it. */
function searchBudget(asked: Partial<SearchBudget>): SearchBudget {
	const within = (ms: number, limit: number) => Math.max(1, Math.min(ms, limit));
	const searchDeadlineMs = Math.max(1, asked.searchDeadlineMs ?? SEARCH_DEADLINE_MS);
	const responseTargetMs = within(
		asked.responseTargetMs ?? SEARCH_RESPONSE_TARGET_MS,
		searchDeadlineMs,
	);
	return {
		searchDeadlineMs,
		responseTargetMs,
		httpEngineDeadlineMs: within(
			asked.httpEngineDeadlineMs ?? HTTP_ENGINE_RESPONSE_DEADLINE_MS,
			responseTargetMs,
		),
		googleLaneMaxMs: within(
			asked.googleLaneMaxMs ?? GOOGLE_LANE_MAX_MS,
			searchDeadlineMs,
		),
	};
}

/** false/undefined → 0, true → default, number → clamp ≥ 0. */
function prefetchCountOf(asked: unknown): number {
	if (asked === true) return DEFAULT_PREFETCH_COUNT;
	return typeof asked === "number" && asked > 0 ? Math.floor(asked) : 0;
}

/**
 * What the lanes have when the time is up. This is a hard response deadline:
 * lanes are observed as they settle, and late ones are left behind. Do not
 * replace this with allSettled: Reddit can spend 30s navigating plus 25s
 * hydrating after the response is due.
 */
async function collectLanes(
	run: SearchRun,
	google: BrowserLane,
	googleLane: Promise<NonNullable<LaneResults["google"]>>,
	lanes: { [K in Exclude<keyof LaneResults, "google">]-?: Promise<NonNullable<LaneResults[K]>> },
): Promise<{ results: LaneResults; timedOut: boolean }> {
	const collected = await collectProviderResults<string, unknown>(
		Object.entries(lanes),
		Math.max(Math.min(run.responseDeadlineAt, run.searchDeadlineAt) - Date.now(), 1),
	);
	const results = collected.values as LaneResults;

	// Give Google a grace window beyond the response target — the broker
	// is fast (~1.5s) but Chrome cold-start can push past the 2.8s
	// response deadline. Await it separately up to its lane max so we
	// don't lose Google results when they're just slightly delayed.
	const graceDeadlineAt = Math.min(
		run.searchDeadlineAt,
		Math.max(Date.now(), run.responseDeadlineAt + run.budget.googleLaneMaxMs),
	);
	const graceMs = graceDeadlineAt - Date.now();
	if (graceMs > 0 && google.enabled) {
		const late = await Promise.race([
			googleLane,
			new Promise<null>((r) => setTimeout(r, graceMs, null)),
		]);
		if (late) {
			results.google = late;
			if (late.results.length > 0) {
				google.status = "ok";
			} else if (
				!google.status.startsWith("error") &&
				!google.status.startsWith("blocked")
			) {
				google.status = "empty (Google returned 0 results)";
			}
		}
	}
	return { results, timedOut: collected.timedOut };
}

export function registerWebsearchTool(
	pi: ExtensionAPI,
	dependencies: WebsearchDependencies = {},
): void {
	const calls: LaneCalls = {
		searchWeb: dependencies.searchWeb ?? searchWeb,
		ensureChrome: dependencies.ensureChrome ?? ensureChrome,
		googleSearch: dependencies.googleSearch ?? googleSearch,
		searchReddit: dependencies.searchReddit ?? searchReddit,
		cdpAvailable: dependencies.cdpAvailable ?? cdpAvailable,
		providerAvailable: dependencies.providerAvailable ?? isProviderAvailable,
		searchFirecrawl: dependencies.searchFirecrawl ?? searchFirecrawl,
		searchTinyfish: dependencies.searchTinyfish ?? searchTinyfish,
		searchParallel: dependencies.searchParallel ?? searchParallel,
	};
	const budget = searchBudget(dependencies);

	pi.registerTool({
		...TOOL_METADATA["aio-websearch"],
		async execute(_toolCallId, params, signal, onUpdate) {
			const query = params.query;
			setSearchContext(query);
			// Default 8 (issue #111): the largest default that avoids the broker's
			// SERP pagination whenever Google renders a full first page (~8–10
			// organics; requesting more always paginates). Halves Google-side
			// request volume per search; sparse SERPs may still fetch one extra
			// page. Callers can pass an explicit larger max.
			const max = params.max ?? 8;
			const compact = params.compact === true;

			// Vertical search: a platform's own index instead of the open web.
			// Returns before any Chrome/bonus-lane setup so `source` cannot inherit
			// a browser dependency or budget it does not need.
			if (params.source) {
				return runVerticalSearchMode(
					dependencies.runVerticalSearch ?? runVerticalSearch,
					params.source as VerticalSearchSource,
					query,
					{
						max,
						type: params.type as VerticalSearchType | undefined,
						subreddit:
							typeof params.subreddit === "string"
								? params.subreddit
								: undefined,
						compact,
						signal,
					},
				);
			}

			const run = createSearchRun({ query, max, signal }, budget, calls);
			const goggles = await (dependencies.loadGoggles ?? loadGoggles)(
				params.goggles as GogglesInput,
			);

			const reddit = planBrowserLane("reddit", params.reddit === true, run);
			const google = planBrowserLane("google", params.google ?? true, run);
			const chrome = google.enabled || reddit.enabled ? startChrome(run) : undefined;
			const progress = startSearchProgress(run, google, reddit, onUpdate);

			const httpLane = startHttpLane(run, goggles, progress);
			const googleLane = startGoogleLane(run, google, chrome, progress);
			const { results, timedOut } = await collectLanes(run, google, googleLane, {
				http: httpLane,
				reddit: startRedditLane(run, reddit, chrome, progress),
				firecrawl: startBonusLane(run, "firecrawl", progress),
				tinyfish: startBonusLane(run, "tinyfish", progress),
				parallel: startBonusLane(run, "parallel", progress),
			});
			// The answer is now determined: stop the live view at once, so that a
			// throw below cannot leave its timer running forever.
			progress.stop();

			const engineStatus = settleEngineStatus(run, google, reddit, results, timedOut);
			const merged = rankResults(run, results, goggles);
			progress.markUnsettled(results);

			const count = (lane: keyof LaneResults) => results[lane]?.results.length ?? 0;
			const details = {
				query,
				results: merged,
				...(results.http?.httpCounts ?? { ddg: 0, brave: 0, yahoo: 0, bing: 0, reddit: 0 }),
				engineStatus,
				googleCount: count("google"),
				googleStatus: google.status,
				redditCount: count("reddit"),
				redditStatus: reddit.status,
				tinyfishCount: count("tinyfish"),
				firecrawlCount: count("firecrawl"),
				parallelCount: count("parallel"),
				durationMs: Date.now() - run.startedAt,
				deadlineMs: budget.searchDeadlineMs,
				responseBudgetMs: budget.responseTargetMs,
				timedOut,
				providers: progress.rows.map((p) => ({ ...p })),
			};
			const output = webOutput(query, merged, progress.rows, engineStatus);

			if (!merged.length) {
				const text = `No search results found for "${query}".`;
				return { content: [{ type: "text", text }], details, ...output };
			}

			// Fetch the top results ahead, in the background. It outlives this call,
			// so cancelling the call must not stop it. Failures are swallowed inside.
			const prefetchCount = prefetchCountOf(params.prefetch);
			const prefetchUrls = merged.slice(0, prefetchCount).map((r) => r.url);
			if (prefetchUrls.length > 0) {
				void runDetached(() => triggerPrefetch(prefetchUrls, prefetchCount));
			}

			const text = searchText(
				run,
				{ merged, results, engineStatus, google, reddit },
				{ goggles, compact, prefetching: prefetchUrls.length },
			);
			return {
				content: [{ type: "text", text }],
				details: {
					...details,
					prefetchCount: prefetchUrls.length,
					goggles: goggles?.name,
					compact,
				},
				...output,
			};
		},
		renderCall(args, theme: Theme) {
			// Single styled run (pi-lens-style) — multi-segment headers lose
			// content in some terminal environments.
			return new Text(
				theme.fg(
					"toolTitle",
					`aio-websearch "${args.query.slice(0, 90)}${args.query.length > 90 ? "…" : ""}"`,
				),
				0,
				0,
			);
		},
		renderResult(result, options, theme: Theme) {
			const details = result.details as any;

			// In-flight: animated per-provider progress rows with an
			// elapsed-vs-response-target bar (#97 UX).
			if (options.isPartial) {
				return createSearchProgressComponent(details, theme);
			}

			return createSearchResultComponent(
				{
					query: details.query,
					providers: details.providers,
					resultCount: details.results?.length ?? 0,
					durationMs: details.durationMs,
					responseTargetMs: details.responseBudgetMs,
					timedOut: details.timedOut === true,
					engineNotes: details.engineStatus
						? engineStatusNotes(details.engineStatus)
						: [details.caveat, details.error].filter(
								(x): x is string => typeof x === "string" && x.length > 0,
							),
					results: details.results,
				},
				options.expanded === true,
				theme,
			);
		},
	});
}
