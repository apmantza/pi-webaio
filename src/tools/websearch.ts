import { TOOL_METADATA } from "./lazy.ts";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "./tui-compat.ts";
import { setSearchContext } from "../session-store.ts";
import { runDetached } from "../call-context.ts";
import { failed, succeeded } from "./tool-result.ts";
import type { ToolOutputs } from "./output-schemas.ts";
import { searchTinyfish, tinyfishAvailable } from "../tinyfish.ts";
import { searchFirecrawl } from "../firecrawl.ts";
import { parallelAvailable, searchParallel } from "../parallel.ts";
import {
	searchWeb,
	domainFromGoogleCite,
	ENGINE_WEIGHTS,
	recordProviderNetworkFailure,
	isProviderAvailable,
	extractDomain,
	scoreAndRankResults,
	dropGoogleRedirectDuplicates,
	buildResultBuckets,
	canonicalizeUrl,
	buildEngineStatusMap,
	engineStatusNotes,
	formatEngineLatency,
	renderSearchResults,
	type EngineOutcome,
	type EngineStatus,
	type EngineStatusMap,
} from "../search.ts";
import { loadGoggles, type GogglesInput } from "../goggles.ts";
import {
	ensureChrome,
	googleSearch,
	cdpAvailable as cdpAvailableGA,
} from "../google-ai.ts";
import { searchReddit } from "../verticals/reddit_search.ts";
import {
	runVerticalSearch,
	renderVerticalSearchResults,
	type VerticalSearchSource,
	type VerticalSearchType,
} from "../verticals/search-providers.ts";
import type { SearchResult } from "../types.ts";
import { triggerPrefetch, DEFAULT_PREFETCH_COUNT } from "../prefetch.ts";
import {
	collectProviderResults,
	shouldRunGoogle,
	shouldRunReddit,
} from "../search-orchestration.ts";
import {
	createSearchProgressComponent,
	createSearchResultComponent,
	providerFromEngineStatus,
	SPINNER_INTERVAL_MS,
	type SearchProviderProgress,
	type SearchProviderStatus,
} from "./search-render.ts";

// Google result cache — same query+max → same 5 results for 90s
// Life-depends: repeat "Svelte 5 runes" hits 0ms Google, p50 <2.0s
const _googleCache = new Map<string, { at: number; results: SearchResult[] }>();
const _GOOGLE_CACHE_TTL_MS = 90_000;
const _GOOGLE_CACHE_MAX = 64;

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

type WebsearchDependencies = {
	loadGoggles?: typeof loadGoggles;
	searchWeb?: typeof searchWeb;
	ensureChrome?: typeof ensureChrome;
	googleSearch?: typeof googleSearch;
	searchReddit?: typeof searchReddit;
	cdpAvailable?: typeof cdpAvailableGA;
	providerAvailable?: typeof isProviderAvailable;
	/**
	 * Bonus API lanes. These are dependencies because they are NETWORK calls that
	 * a benchmark or test cannot opt out of otherwise: `firecrawlEnabled` was
	 * `true` unconditionally, so every supposedly-offline sample issued a real
	 * FireCrawl request and waited for it, which is what made an "instant" bench
	 * row measure ~300ms and made the same number appear for a 0ms lane and a
	 * 120ms lane. TinyFish and Parallel default to "no key configured" so they
	 * were only latent; they get the same seam so the whole fan-out is injectable.
	 */
	searchFirecrawl?: typeof searchFirecrawl;
	searchTinyfish?: typeof searchTinyfish;
	searchParallel?: typeof searchParallel;
	/**
	 * Vertical search providers (github/reddit/x). Injectable because two of the
	 * three lanes are NETWORK calls: without this seam a test exercising
	 * `source` would issue real GitHub/X requests.
	 */
	runVerticalSearch?: typeof runVerticalSearch;
	/** Test/benchmark seam for the hard safety ceiling. Defaults to 3.5 s. */
	searchDeadlineMs?: number;
	/** Test/benchmark seam for the public response target. Defaults to 3s. */
	responseTargetMs?: number;
	/** Test/benchmark seam for the HTTP engine deadline used by this tool path. */
	httpEngineDeadlineMs?: number;
	/** Test/benchmark seam for the Google lane cap. Defaults to 3s. */
	googleLaneMaxMs?: number;
};

/** Render an error without a doubled `Error:` prefix (`String(err)` on an
 *  Error already reads `Error: …`, so `error (${String(err)})` stutters). */
function shortError(err: unknown): string {
	return String(err)
		.replace(/^Error:\s*/, "")
		.slice(0, 120);
}

function classifyRedditStatus(status: string, count: number): EngineStatus {
	if (count > 0 || status === "ok") return "ok";
	if (status.startsWith("timeout")) return "timeout";
	// `disabled` is the one token whose rendered meaning is already exactly right here:
	// `describeEngineStatus("disabled")` says "not attempted". Without this branch both the
	// user-disabled case and the google-gated case fell through to `empty`, i.e. "Reddit
	// returned nothing" — a second mislabel of the same kind (#201).
	if (status.startsWith("disabled")) return "disabled";
	if (status.startsWith("error") || status.startsWith("unavailable"))
		return "error";
	return "empty";
}

/**
 * Coarse status for a key-gated bonus provider (FireCrawl / TinyFish /
 * Parallel): "timeout" when the lane missed the response budget, otherwise
 * "ok"/"empty" by result count. Shared so the per-engine status blocks
 * cannot drift apart.
 */
function bonusEngineStatus(count: number, settled: boolean): EngineStatus {
	if (!settled) return "timeout";
	return count > 0 ? "ok" : "empty";
}

type BonusLaneSource = "tinyfish" | "firecrawl" | "parallel";

interface BonusLaneResult {
	title: string;
	url: string;
	snippet: string;
	domain: string;
}

interface BonusLaneOutcome {
	source: BonusLaneSource;
	results: SearchResult[];
	status?: EngineStatus;
}

/**
 * Run one bonus search lane (TinyFish / FireCrawl / Parallel) and mirror its
 * outcome into the live TUI provider row. All three lanes share this shape:
 * call the client, map results into SearchResult, degrade to an empty result
 * set on error, and report the outcome to the TUI once settled: the client's
 * own `status` when it gives one, otherwise ok/empty by count.
 */
function runBonusSearchLane(
	source: BonusLaneSource,
	search: () => Promise<{
		results: BonusLaneResult[];
		latencyMs: number;
		status?: EngineStatus;
	} | null>,
	setProvider: (id: string, update: Partial<SearchProviderProgress>) => void,
): Promise<BonusLaneOutcome> {
	const promise = (async (): Promise<BonusLaneOutcome> => {
		try {
			const r = await search();
			return {
				source,
				results: (r?.results ?? []).map((item) => ({
					title: item.title,
					url: item.url,
					snippet: item.snippet,
					domain: item.domain,
				})),
				status: r?.status,
			};
		} catch {
			return { source, results: [], status: "error" };
		}
	})();
	void promise.then((res) => {
		const count = res.results.length;
		const row = providerFromEngineStatus(source, source, {
			count,
			status: res.status ?? bonusEngineStatus(count, true),
			latencyMs: 0,
		});
		setProvider(source, {
			status: row.status,
			count,
			latencyMs: 0,
			detail: row.status === "empty" ? "0 results" : row.detail,
		});
	});
	return promise;
}

function waitForPromiseOrDeadline(
	promise: Promise<unknown>,
	deadlineAt: number,
): Promise<void> {
	return new Promise((resolve) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = () => {
			if (timer) clearTimeout(timer);
			resolve();
		};
		timer = setTimeout(finish, Math.max(deadlineAt - Date.now(), 1));
		timer.unref?.();
		void promise.then(finish, finish);
	});
}

/**
 * Execute `aio-websearch` in vertical-search mode (`source` set).
 *
 * Extracted so the main execute path gains a call rather than another branch,
 * and so the provider injection seam stays an explicit argument.
 */
async function runVerticalSearchMode(
	impl: typeof runVerticalSearch,
	source: VerticalSearchSource,
	query: string,
	options: {
		max: number;
		type?: VerticalSearchType;
		subreddit?: string;
		compact: boolean;
		signal?: AbortSignal;
	},
) {
	const vertical = await impl(source, query, {
		max: options.max,
		type: options.type,
		subreddit: options.subreddit,
		signal: options.signal,
	});
	const text = renderVerticalSearchResults(vertical, {
		compact: options.compact,
		query,
	});
	return {
		content: [{ type: "text" as const, text }],
		details: {
			query,
			source,
			type: options.type,
			subreddit: options.subreddit,
			ok: vertical.ok,
			coverage: vertical.coverage,
			backend: vertical.backend,
			itemCount: vertical.items.length,
			// The TUI renderer counts/renders `details.results` (same shape
			// as the cross-engine path). Omitting it made every vertical
			// search display "0 results" in the TUI while the markdown
			// content listed real items (2026-12-14).
			results: vertical.items.map((item) => ({
				title: item.title,
				url: item.url,
				snippet: item.snippet,
				domain:
					typeof item.meta?.domain === "string"
						? item.meta.domain
						: hostnameOf(item.url),
			})),
			caveat: vertical.caveat,
			error: vertical.error,
		},
		...verticalOutput(query, source, vertical),
	};
}

type SearchRow = NonNullable<ToolOutputs["aio-websearch"]["results"]>[number];

function verticalOutput(
	query: string,
	source: VerticalSearchSource,
	vertical: Awaited<ReturnType<typeof runVerticalSearch>>,
) {
	const fields = {
		query,
		source,
		coverage: vertical.coverage,
		backend: vertical.backend,
		caveat: vertical.caveat,
		results: vertical.items.map(
			(item): SearchRow => ({
				title: item.title,
				url: item.url,
				snippet: item.snippet ?? "",
				domain: hostnameOf(item.url),
				metadata: item.meta,
			}),
		),
	};
	return vertical.ok || vertical.empty
		? succeeded("aio-websearch", fields)
		: failed(
				"aio-websearch",
				{
					code: "search_unavailable",
					message: vertical.error ?? `${source} search failed`,
					retryable: true,
				},
				fields,
			);
}

/**
 * The typed result of a web search. No hits is a result when an engine said so
 * and a failure when none could answer: a script must be able to tell them
 * apart.
 */
function webOutput(
	query: string,
	results: SearchResult[],
	providers: SearchProviderProgress[],
	engineStatus: EngineStatusMap | undefined,
) {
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
function hostnameOf(url: string): string {
	try {
		return new URL(url).hostname;
	} catch {
		return "";
	}
}

export function registerWebsearchTool(
	pi: ExtensionAPI,
	dependencies: WebsearchDependencies = {},
): void {
	const loadGogglesImpl = dependencies.loadGoggles ?? loadGoggles;
	const searchWebImpl = dependencies.searchWeb ?? searchWeb;
	const ensureChromeImpl = dependencies.ensureChrome ?? ensureChrome;
	const googleSearchImpl = dependencies.googleSearch ?? googleSearch;
	const searchRedditImpl = dependencies.searchReddit ?? searchReddit;
	const cdpAvailableImpl = dependencies.cdpAvailable ?? cdpAvailableGA;
	const providerAvailableImpl =
		dependencies.providerAvailable ?? isProviderAvailable;
	const searchFirecrawlImpl = dependencies.searchFirecrawl ?? searchFirecrawl;
	const searchTinyfishImpl = dependencies.searchTinyfish ?? searchTinyfish;
	const searchParallelImpl = dependencies.searchParallel ?? searchParallel;
	const runVerticalSearchImpl =
		dependencies.runVerticalSearch ?? runVerticalSearch;
	const searchDeadlineMs = Math.max(
		1,
		dependencies.searchDeadlineMs ?? SEARCH_DEADLINE_MS,
	);
	const responseTargetMs = Math.max(
		1,
		Math.min(
			dependencies.responseTargetMs ?? SEARCH_RESPONSE_TARGET_MS,
			searchDeadlineMs,
		),
	);
	const httpEngineDeadlineMs = Math.max(
		1,
		Math.min(
			dependencies.httpEngineDeadlineMs ?? HTTP_ENGINE_RESPONSE_DEADLINE_MS,
			responseTargetMs,
		),
	);
	const googleLaneMaxMs = Math.max(
		1,
		Math.min(
			dependencies.googleLaneMaxMs ?? GOOGLE_LANE_MAX_MS,
			searchDeadlineMs,
		),
	);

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
			const useGoogle = params.google ?? true;
			const useReddit = params.reddit === true;
			const compact = params.compact === true;

			// Vertical search: a platform's own index instead of the open web.
			// Returns before any Chrome/bonus-lane setup so `source` cannot inherit
			// a browser dependency or budget it does not need.
			if (params.source) {
				return runVerticalSearchMode(
					runVerticalSearchImpl,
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

			const startedAt = Date.now();
			const searchDeadlineAt = startedAt + searchDeadlineMs;
			const responseDeadlineAt = startedAt + responseTargetMs;
			const goggles = await loadGogglesImpl(params.goggles as GogglesInput);

			// Resolve prefetch count: false/undefined → 0, true → default, number → clamp ≥ 0.
			const prefetchParam = params.prefetch;
			const prefetchCount: number =
				prefetchParam === true
					? DEFAULT_PREFETCH_COUNT
					: typeof prefetchParam === "number" && prefetchParam > 0
						? Math.floor(prefetchParam)
						: 0;

			// Chrome cold-start can take up to 30s; fire it in parallel, but never
			// let startup or a CDP provider extend the documented response deadline.
			// Reddit is opt-in (v1.0.1): only runs when reddit:true is passed.
			const redditEnabled = shouldRunReddit(
				useReddit,
				cdpAvailableImpl(),
				providerAvailableImpl("reddit"),
			);
			// Track why Google produced no results so a silent zero is surfaced
			// instead of looking like Google was never attempted (B4).
			const googleEnabled = shouldRunGoogle(
				useGoogle,
				cdpAvailableImpl(),
				providerAvailableImpl("google"),
			);
			let googleStatus: string;
			if (!useGoogle) googleStatus = "disabled (google: false)";
			else if (!cdpAvailableImpl())
				googleStatus = "unavailable (Chrome CDP not present)";
			else if (providerAvailableImpl("google")) googleStatus = "pending";
			else
				googleStatus = "unavailable (provider cooled down after recent failures)";
			const chromeReady =
				googleEnabled || redditEnabled
					? ensureChromeImpl(undefined, {
							deadlineAt: searchDeadlineAt,
							signal,
						}).catch(() => null)
					: null;
			let redditStatus: string;
			// Set immediately before the first real Reddit request, and read by the aggregation
			// stamp far below: a lane that never made a request cannot time out (#201). Hoisted
			// to the same scope as `redditStatus` because the aggregation block that reads it is
			// outside the lane's own block.
			let redditRequested = false;
			if (!useReddit) redditStatus = "disabled (reddit not requested)";
			else if (!cdpAvailableImpl())
				redditStatus = "unavailable (Chrome CDP not present)";
			else if (providerAvailableImpl("reddit")) redditStatus = "pending";
			else
				redditStatus = "unavailable (provider cooled down after recent failures)";
			const engineNames = ["DDG", "Brave", "Yahoo", "Bing"];
			if (tinyfishAvailable()) engineNames.push("TinyFish");
			engineNames.push("FireCrawl");
			if (parallelAvailable()) engineNames.push("Parallel");
			if (useGoogle) engineNames.push("Google");
			if (redditEnabled) engineNames.push("Reddit");

			// ── Live TUI progress (#97 UX) ────────────────────────────
			// One row per provider, mutated as each lane settles and re-emitted
			// via onUpdate ticks so the partial view animates. Agent-facing text
			// output is unchanged.
			const liveProviders: SearchProviderProgress[] = [
				{ id: "ddg", label: "DDG", status: "running" },
				{ id: "brave", label: "Brave", status: "running" },
				{ id: "yahoo", label: "Yahoo", status: "running" },
				{ id: "bing", label: "Bing", status: "running" },
				{
					id: "google",
					label: "Google",
					status: googleEnabled ? "running" : "skipped",
					detail: googleEnabled ? undefined : "disabled",
				},
				{
					id: "reddit",
					label: "Reddit",
					status: redditEnabled ? "running" : "skipped",
					detail: redditEnabled ? undefined : "disabled",
				},
				{
					id: "tinyfish",
					label: "TinyFish",
					status: tinyfishAvailable() ? "running" : "skipped",
					detail: tinyfishAvailable() ? undefined : "no API key",
				},
				{
					id: "firecrawl",
					label: "FireCrawl",
					status: "running",
				},
				{
					id: "parallel",
					label: "Parallel",
					status: parallelAvailable() ? "running" : "skipped",
					detail: parallelAvailable() ? undefined : "no API key",
				},
			];
			const renderDetails = {
				query,
				providers: liveProviders,
				spinnerTick: 0,
				elapsedMs: 0,
				responseTargetMs,
			};
			let searchFinished = false;
			function pushSearchUpdate(): void {
				if (!onUpdate || searchFinished) return;
				renderDetails.elapsedMs = Date.now() - startedAt;
				try {
					onUpdate({
						content: [
							{
								type: "text",
								text: `Searching "${query}" via ${engineNames.join(", ")}...`,
							},
						],
						details: {
							...renderDetails,
							providers: liveProviders.map((p) => ({ ...p })),
						},
					});
				} catch {
					// A throwing host callback must never escape into the interval
					// tick (uncaughtException) or a lane observer (unhandled rejection).
				}
			}
			function setProvider(
				id: string,
				update: Partial<SearchProviderProgress>,
			): void {
				const row = liveProviders.find((p) => p.id === id);
				if (row) Object.assign(row, update);
				pushSearchUpdate();
			}
			let spinnerTimer: ReturnType<typeof setInterval> | null = null;
			if (onUpdate) {
				spinnerTimer = setInterval(() => {
					renderDetails.spinnerTick += 1;
					pushSearchUpdate();
				}, SPINNER_INTERVAL_MS);
				spinnerTimer.unref?.();
			}
			function finishSearchTui(): void {
				searchFinished = true;
				if (spinnerTimer) {
					clearInterval(spinnerTimer);
					spinnerTimer = null;
				}
			}

			onUpdate?.({
				content: [
					{
						type: "text",
						text: `Searching "${query}" via ${engineNames.join(", ")}...`,
					},
				],
				details: {
					...renderDetails,
					providers: liveProviders.map((p) => ({ ...p })),
				},
			});

			const httpStartedAt = Date.now();
			const httpPromise = searchWebImpl(query, goggles, {
				engineDeadlineMs: httpEngineDeadlineMs,
			}).then(
				(r) => {
					// Live TUI: populate each HTTP engine row from its measured
					// outcome as soon as the lane settles.
					for (const id of ["ddg", "brave", "yahoo", "bing"] as const) {
						const row = liveProviders.find((p) => p.id === id);
						if (row)
							Object.assign(
								row,
								providerFromEngineStatus(id, row.label, r.engineStatus?.[id]),
							);
					}
					pushSearchUpdate();
					return {
						source: "http" as const,
						results: r.results.slice(0, max),
						httpCounts: {
							ddg: r.ddgCount,
							brave: r.braveCount,
							yahoo: r.yahooCount,
							bing: r.bingCount,
							reddit: r.redditCount,
						},
						engineStatus: r.engineStatus as EngineStatusMap | undefined,
					};
				},
				() => {
					const latencyMs = Date.now() - httpStartedAt;
					const httpErrorOutcomes: EngineOutcome[] = [
						"ddg",
						"brave",
						"yahoo",
						"bing",
					].map((id) => ({
						id: id as EngineOutcome["id"],
						httpStatus: null,
						count: 0,
						latencyMs,
						skipReason: "error" as const,
					}));
					return {
						source: "http" as const,
						results: [] as SearchResult[],
						httpCounts: {
							ddg: 0,
							brave: 0,
							yahoo: 0,
							bing: 0,
							reddit: 0,
						},
						engineStatus: buildEngineStatusMap(httpErrorOutcomes),
					};
				},
			);

			let googlePromise: Promise<{
				source: "google";
				results: SearchResult[];
			}>;
			if (googleEnabled) {
				const _gCacheKey = `${query}\x00${max}`;
				const _gHit = _googleCache.get(_gCacheKey);
				if (_gHit && Date.now() - _gHit.at < _GOOGLE_CACHE_TTL_MS) {
					googleStatus = "ok (cached)";
					googlePromise = Promise.resolve({
						source: "google" as const,
						results: _gHit.results,
					});
				} else {
					googlePromise = (async () => {
						try {
							await chromeReady;
							// Cap the lane at GOOGLE_LANE_MAX_MS measured from when the
							// search actually starts (after chromeReady), never exceeding
							// the overall tool deadline.
							const googleDeadlineAt = Math.min(
								searchDeadlineAt,
								Date.now() + googleLaneMaxMs,
							);
							const g = await googleSearchImpl(query, {
								timeoutMs: Math.min(searchDeadlineMs, googleLaneMaxMs),
								maxResults: max,
								signal,
								deadlineAt: googleDeadlineAt,
							});
							const results = g.results.map((r) => ({
								title: r.title,
								url: r.url,
								snippet: r.snippet,
								// Google hrefs are usually opaque /goto?url=CAES… redirects;
								// prefer the SERP <cite> origin so ranking sees the real domain.
								domain: domainFromGoogleCite(r.cite) ?? extractDomain(r.url),
							}));
							googleStatus = results.length
								? g.degraded
									? "ok (an extra SERP page failed; results degraded to the pages collected)"
									: "ok"
								: "empty (Google returned 0 results)";
							return { source: "google" as const, results };
						} catch (err) {
							recordProviderNetworkFailure("google", String(err));
							const errorCode =
								err && typeof err === "object" && "code" in err
									? (err as { code?: unknown }).code
									: undefined;
							if (errorCode === "captcha_blocked") {
								googleStatus =
									"blocked (Google CAPTCHA /sorry/ — failing fast, other providers unaffected)";
							} else if (errorCode === "deadline_expired") {
								googleStatus = `timeout (Google lane cap ${googleLaneMaxMs}ms; hard deadline ${searchDeadlineMs}ms)`;
							} else {
								googleStatus = `error (${shortError(err)})`;
							}
							return { source: "google" as const, results: [] };
						}
					})();
					// Cache successful Google results for 90s (life-depends p50 <2.0s on repeat)
					void googlePromise.then((r) => {
						if (r.results.length > 0) {
							if (_googleCache.size >= _GOOGLE_CACHE_MAX) {
								const oldest = _googleCache.keys().next().value as string | undefined;
								if (oldest !== undefined) _googleCache.delete(oldest);
							}
							_googleCache.set(_gCacheKey, { at: Date.now(), results: r.results });
						}
					});
				}
				// Live TUI: reflect the Google row as soon as the lane settles.
				void googlePromise.then((res) => {
					const status: SearchProviderStatus =
						res.results.length > 0
							? "ok"
							: googleStatus.startsWith("empty")
								? "empty"
								: googleStatus.startsWith("timeout")
									? "timeout"
									: googleStatus.startsWith("blocked")
										? "blocked"
										: googleStatus.startsWith("disabled") ||
												googleStatus.startsWith("unavailable")
											? "skipped"
											: "error";
					setProvider("google", {
						status,
						count: res.results.length,
						latencyMs: Date.now() - startedAt,
						detail: res.results.length > 0 ? undefined : googleStatus.slice(0, 60),
					});
				});
			} else {
				googlePromise = Promise.resolve({
					source: "google" as const,
					results: [],
				});
			}

			// Reddit CDP search (synthetic engine — no external APIs)
			const redditStartedAt = Date.now();
			let redditPromise: Promise<{
				source: "reddit";
				results: SearchResult[];
				latencyMs: number;
			}>;
			if (redditEnabled) {
				redditPromise = (async () => {
					try {
						// Reddit's legacy CDP client shares Chrome with the broker.
						// Let the broker-owned Google target finish before Reddit
						// creates/navigates its own target; concurrent browser-level
						// CDP traffic can otherwise stall Google's 3s lane. Bound this
						// wait by the public response target, not the 3.5 s safety ceiling,
						// so Reddit never starts fresh CDP work after the response cut.
						if (googleEnabled) {
							await waitForPromiseOrDeadline(googlePromise, responseDeadlineAt);
						}
						if (Date.now() >= responseDeadlineAt) {
							// Not a Reddit timeout: NO request has been made at this point. The
							// budget went while waiting for the google lane above, which is a
							// scheduling decision this tool made. `latencyMs: 0` because there was no
							// Reddit latency to report — the previous value of `responseTargetMs` put
							// 60ms of measured Reddit work on a lane that made zero requests (#201).
							redditStatus =
								"disabled (not attempted: google lane took the budget)";
							return {
								source: "reddit" as const,
								results: [],
								latencyMs: 0,
							};
						}
						if (chromeReady) {
							await waitForPromiseOrDeadline(chromeReady, responseDeadlineAt);
						}
						if (Date.now() >= responseDeadlineAt) {
							// Same reasoning: still before the first `searchRedditImpl()` call.
							redditStatus =
								"disabled (not attempted: Chrome not ready in budget)";
							return {
								source: "reddit" as const,
								results: [],
								latencyMs: 0,
							};
						}
						redditRequested = true;
						const r = await searchRedditImpl(query, {
							deadlineAt: responseDeadlineAt,
							signal,
						});
						if (!r) {
							redditStatus = "unavailable (CDP search returned null)";
							return {
								source: "reddit" as const,
								results: [],
								latencyMs: Date.now() - redditStartedAt,
							};
						}
						if (!r.ok) {
							// A deadline miss inside searchReddit is a response-budget
							// timeout, not a provider error — classify it as such so
							// engineStatus/notes stay truthful (#97).
							redditStatus = r.error?.includes("response budget")
								? `timeout (response budget ${responseTargetMs}ms; hard deadline ${searchDeadlineMs}ms)`
								: `error (${r.error})`;
							return {
								source: "reddit" as const,
								results: [],
								latencyMs: r.elapsed,
							};
						}
						const results = r.results.map((item) => ({
							title: item.title,
							url: item.url,
							snippet: `r/${item.subreddit} · ${item.score} pts · ${item.comments} comments`,
							domain: extractDomain(item.url),
						}));
						redditStatus = results.length
							? "ok"
							: "empty (Reddit returned 0 results)";
						return {
							source: "reddit" as const,
							results,
							latencyMs: r.elapsed,
						};
					} catch (err) {
						recordProviderNetworkFailure("reddit", String(err));
						redditStatus = `error (${shortError(err)})`;
						return {
							source: "reddit" as const,
							results: [],
							latencyMs: Date.now() - redditStartedAt,
						};
					}
				})();
				// Live TUI: reflect the Reddit row as soon as the lane settles.
				// Attached only when the lane actually runs — otherwise the seeded
				// "skipped/disabled" row would be overwritten with a misleading
				// "error" derived from the unavailable-status string.
				void redditPromise.then((res) => {
					const engineStatus = classifyRedditStatus(
						redditStatus,
						res.results.length,
					);
						setProvider("reddit", {
							status:
								engineStatus === "timeout"
									? "timeout"
									: engineStatus === "error"
										? "error"
										: engineStatus === "ok"
											? "ok"
											: // The provider surface already has a word for a lane that did not run
													// (`skipped`, used for "no data" / "no API key"); routing the
													// not-attempted case to `empty` would claim Reddit answered with
													// nothing (#201).
													engineStatus === "disabled"
														? "skipped"
														: "empty",
						count: res.results.length,
						latencyMs: res.latencyMs,
						detail: res.results.length > 0 ? undefined : redditStatus.slice(0, 60),
					});
				});
			} else {
				redditPromise = Promise.resolve({
					source: "reddit" as const,
					results: [],
					latencyMs: 0,
				});
			}

			// Firecrawl search API (Keyless, no API key needed)
			const firecrawlEnabled = true;
			const firecrawlPromise = firecrawlEnabled
				? runBonusSearchLane(
						"firecrawl",
						() => searchFirecrawlImpl(query, { maxResults: 15 }),
						setProvider,
					)
				: Promise.resolve({
						source: "firecrawl" as const,
						results: [] as SearchResult[],
					});

			// TinyFish search API (HTTP, no browser needed)
			const tinyfishEnabled = tinyfishAvailable();
			const tinyfishPromise = tinyfishEnabled
				? runBonusSearchLane(
						"tinyfish",
						() => searchTinyfishImpl(query, { maxResults: 15 }),
						setProvider,
					)
				: Promise.resolve({
						source: "tinyfish" as const,
						results: [] as SearchResult[],
					});

			// Parallel search API (requires PARALLEL_API_KEY; objective + keyword
			// queries → LLM-optimized excerpts)
			const parallelEnabled = parallelAvailable();
			const parallelPromise = parallelEnabled
				? runBonusSearchLane(
						"parallel",
						() => searchParallelImpl(query, { maxResults: 15 }),
						setProvider,
					)
				: Promise.resolve({
						source: "parallel" as const,
						results: [] as SearchResult[],
					});

			// This is a hard response deadline. Providers are observed as they settle;
			// after timeout we use only the values already available and detach from
			// late CDP completion. Do not replace this with allSettled: Reddit can
			// spend 30s navigating plus 25s hydrating after the response is due.
			const collected = await collectProviderResults<string, unknown>(
				[
					["http", httpPromise],
					["reddit", redditPromise],
					["tinyfish", tinyfishPromise],
					["firecrawl", firecrawlPromise],
					["parallel", parallelPromise],
				],
				Math.max(Math.min(responseDeadlineAt, searchDeadlineAt) - Date.now(), 1),
			);
			const result = collected.values;

			// Give Google a grace window beyond the response target — the broker
			// is fast (~1.5s) but Chrome cold-start can push past the 2.8s
			// response deadline. Await it separately up to its lane max so we
			// don't lose Google results when they're just slightly delayed.
			const googleGracePromise = googleEnabled
				? googlePromise.catch(() => ({
						source: "google" as const,
						results: [],
					}))
				: Promise.resolve({ source: "google" as const, results: [] });
			const googleGraceDeadline = Math.min(
				searchDeadlineAt,
				Date.now() +
					Math.max(0, startedAt + responseTargetMs + googleLaneMaxMs - Date.now()),
			);
			const graceRemaining = Math.max(0, googleGraceDeadline - Date.now());
			if (graceRemaining > 0 && googleEnabled) {
				const graceResult = await Promise.race([
					googleGracePromise,
					new Promise<null>((r) => setTimeout(r, graceRemaining)).then(() => null),
				]);
				if (graceResult) {
					result.google = graceResult;
					if (graceResult.results.length > 0) {
						googleStatus = "ok";
					} else if (
						!googleStatus.startsWith("error") &&
						!googleStatus.startsWith("blocked")
					) {
						googleStatus = "empty (Google returned 0 results)";
					}
				}
			}

			// The response content is now determined: freeze the live TUI state
			// IMMEDIATELY so a throw during final rendering cannot leave the
			// spinner timer emitting forever. finishSearchTui is idempotent.
			finishSearchTui();

			let httpResults: SearchResult[] = [];
			let googleResults: SearchResult[] = [];
			let redditResults: SearchResult[] = [];
			let tinyfishResults: SearchResult[] = [];
			let firecrawlResults: SearchResult[] = [];
			let parallelResults: SearchResult[] = [];
			let httpCounts = {
				ddg: 0,
				brave: 0,
				yahoo: 0,
				bing: 0,
				reddit: 0,
			};
			let engineStatus: EngineStatusMap | undefined;

			const httpResult = result.http as
				| {
						results: SearchResult[];
						httpCounts: typeof httpCounts;
						engineStatus?: EngineStatusMap;
				  }
				| undefined;
			const googleResult = result.google as
				| BonusLaneOutcome
				| undefined;
			const redditResult = result.reddit as
				| { results: SearchResult[]; latencyMs: number }
				| undefined;
			const tinyfishResult = result.tinyfish as
				| BonusLaneOutcome
				| undefined;
			const firecrawlResult = result.firecrawl as
				| BonusLaneOutcome
				| undefined;
			const parallelResult = result.parallel as
				| BonusLaneOutcome
				| undefined;
			if (httpResult) {
				httpResults = httpResult.results;
				httpCounts = httpResult.httpCounts ?? httpCounts;
				engineStatus = httpResult.engineStatus ?? engineStatus;
			}
			if (googleResult) googleResults = googleResult.results;
			if (redditResult) redditResults = redditResult.results;
			if (tinyfishResult) tinyfishResults = tinyfishResult.results;
			if (firecrawlResult) firecrawlResults = firecrawlResult.results;
			if (parallelResult) parallelResults = parallelResult.results;

			if (collected.timedOut) {
				if (googleEnabled && !googleResult)
					googleStatus = `timeout (response budget ${responseTargetMs}ms; hard deadline ${searchDeadlineMs}ms)`;
					if (redditEnabled && !redditResult)
						// Only a lane that actually made a request can time out. On a loaded CI
						// runner the gated lane's own return loses the race to this aggregation, so
						// stamping `timeout` unconditionally re-introduced the #201 mislabel here
						// even after the lane branches were fixed.
						redditStatus = redditRequested
							? `timeout (response budget ${responseTargetMs}ms; hard deadline ${searchDeadlineMs}ms)`
							: "disabled (not attempted: google lane took the budget)";
				if (!httpResult) {
					const httpTimeoutOutcomes: EngineOutcome[] = [
						"ddg",
						"brave",
						"yahoo",
						"bing",
					].map((id) => ({
						id: id as EngineOutcome["id"],
						httpStatus: null,
						count: 0,
						latencyMs: responseTargetMs,
						skipReason: "timeout" as const,
					}));
					engineStatus = buildEngineStatusMap(httpTimeoutOutcomes);
				}
			}

			const buckets = buildResultBuckets(httpResults, "http");
			// Merge every provider's results into the same bucket keys the HTTP
			// lane used. The key is canonicalized so tracking-param variants of
			// one page corroborate across engines instead of splitting; the
			// original URLs stay on the results for display/fetch.
			const mergeIntoBuckets = (
				results: SearchResult[],
				engine: string,
				weight: number,
			): void => {
				for (const r of results) {
					const key = canonicalizeUrl(r.url);
					const list = buckets.get(key) || [];
					list.push({ result: r, engine, weight });
					buckets.set(key, list);
				}
			};
			mergeIntoBuckets(googleResults, "google", ENGINE_WEIGHTS.google);
			mergeIntoBuckets(redditResults, "reddit", ENGINE_WEIGHTS.reddit);
			mergeIntoBuckets(tinyfishResults, "tinyfish", ENGINE_WEIGHTS.tinyfish);
			mergeIntoBuckets(firecrawlResults, "firecrawl", ENGINE_WEIGHTS.firecrawl);
			mergeIntoBuckets(parallelResults, "parallel", ENGINE_WEIGHTS.parallel);

			// Keep Reddit's count/status in the same engine map as the HTTP
			// providers. This is the source of truth for notes and TUI output.
			if (engineStatus && redditEnabled) {
				engineStatus = {
					...engineStatus,
					reddit: {
						count: redditResults.length,
							status: redditResult
								? classifyRedditStatus(redditStatus, redditResults.length)
								: // Same rule as the string above: no request means no timeout.
									redditRequested
										? "timeout"
										: "disabled",
						latencyMs: redditResult?.latencyMs ?? responseTargetMs,
					},
				};
			}
			// Keep FireCrawl's count/status in the same engine map.
			if (engineStatus && firecrawlEnabled) {
				engineStatus = {
					...engineStatus,
					firecrawl: {
						count: firecrawlResults.length,
						status:
							firecrawlResult?.status ??
							bonusEngineStatus(
								firecrawlResults.length,
								firecrawlResult !== undefined,
							),
						latencyMs: 0,
					},
				};
			}

			// Keep TinyFish's count/status in the same engine map.
			if (engineStatus && tinyfishEnabled) {
				engineStatus = {
					...engineStatus,
					tinyfish: {
						count: tinyfishResults.length,
						status:
							tinyfishResult?.status ??
							bonusEngineStatus(
								tinyfishResults.length,
								tinyfishResult !== undefined,
							),
						latencyMs: 0,
					},
				};
			}

			// Keep Parallel's count/status in the same engine map.
			if (engineStatus && parallelEnabled) {
				engineStatus = {
					...engineStatus,
					parallel: {
						count: parallelResults.length,
						status:
							parallelResult?.status ??
							bonusEngineStatus(
								parallelResults.length,
								parallelResult !== undefined,
							),
						latencyMs: 0,
					},
				};
			}

			const scored = scoreAndRankResults(buckets, query, goggles);
			// Drop Google SERP redirect duplicates: the opaque /goto URL cannot
			// be canonicalised locally, so the same page arriving via a direct
			// URL from another engine used to survive as a second result.
			const merged = dropGoogleRedirectDuplicates(
				scored.map((s) => s.result),
			);

			// Freeze the final providers snapshot: lanes that missed the response
			// budget must not be captured as frozen "running" spinner frames.
			const markUnsettled = (id: string): void => {
				const row = liveProviders.find((p) => p.id === id);
				if (row && row.status === "running") {
					row.status = "timeout";
					row.detail = "missed response budget";
				}
			};
			for (const id of ["ddg", "brave", "yahoo", "bing"]) markUnsettled(id);
			if (!googleResult) markUnsettled("google");
			if (!redditResult) markUnsettled("reddit");
			if (!tinyfishResult) markUnsettled("tinyfish");
			if (!firecrawlResult) markUnsettled("firecrawl");
			if (!parallelResult) markUnsettled("parallel");
			renderDetails.elapsedMs = Date.now() - startedAt;

			const resultDetails = {
				query,
				results: merged.slice(0, 25),
				...httpCounts,
				engineStatus,
				googleCount: googleResults.length,
				googleStatus,
				redditCount: redditResults.length,
				redditStatus,
				tinyfishCount: tinyfishResults.length,
				firecrawlCount: firecrawlResults.length,
				parallelCount: parallelResults.length,
				durationMs: Date.now() - startedAt,
				deadlineMs: searchDeadlineMs,
				responseBudgetMs: responseTargetMs,
				timedOut: collected.timedOut,
				providers: liveProviders.map((p) => ({ ...p })),
			};

			if (!merged.length) {
				return {
					content: [
						{
							type: "text",
							text: `No search results found for "${query}".`,
						},
					],
					details: resultDetails,
					...webOutput(query, [], liveProviders, engineStatus),
				};
			}

			const MAX_TOTAL = 25;
			const limited = merged.slice(0, MAX_TOTAL);

			const engineLabel: string[] = [];
			const httpEngineIds = ["ddg", "brave", "yahoo", "bing"] as const;
			const httpEngineNames: Record<(typeof httpEngineIds)[number], string> = {
				ddg: "DDG",
				brave: "Brave",
				yahoo: "Yahoo",
				bing: "Bing",
			};
			for (const id of httpEngineIds) {
				const count = httpCounts[id];
				if (!count) continue;
				// Append the measured latency for ok engines so a slow engine that
				// dominated the deadline is visible (P5).
				const latencyMs = engineStatus?.[id]?.latencyMs ?? 0;
				const latency = latencyMs > 0 ? ` (${formatEngineLatency(latencyMs)})` : "";
				engineLabel.push(`${httpEngineNames[id]}:${count}${latency}`);
			}
			if (googleResults.length) engineLabel.push(`Google:${googleResults.length}`);
			if (redditResults.length) engineLabel.push(`Reddit:${redditResults.length}`);
			if (tinyfishResults.length)
				engineLabel.push(`TinyFish:${tinyfishResults.length}`);
			if (firecrawlResults.length)
				engineLabel.push(`FireCrawl:${firecrawlResults.length}`);
			if (parallelResults.length)
				engineLabel.push(`Parallel:${parallelResults.length}`);
			if (!engineLabel.length) engineLabel.push("HTTP");

			// Trigger speculative prefetch of top-N result URLs in the background.
			// This must happen before building the text so the note is included,
			// but the actual network I/O is fire-and-forget (non-blocking).
			const prefetchUrls = limited.slice(0, prefetchCount).map((r) => r.url);
			if (prefetchUrls.length > 0) {
				// triggerPrefetch returns a Promise that resolves when all prefetches
				// finish, but we intentionally do NOT await it. Failures are swallowed
				// inside the module. setImmediate inside triggerPrefetch is unref'd.
				// It outlives this call, so cancelling the call must not stop it.
				void runDetached(() => triggerPrefetch(prefetchUrls, prefetchCount));
			}

			const prefetchNote =
				prefetchUrls.length > 0
					? `\n_(prefetching top ${prefetchUrls.length} result${prefetchUrls.length === 1 ? "" : "s"} in background — follow-up aio-webfetch will be served from cache)_`
					: "";

			// Surface a requested-but-empty Google so a silent zero is visible (B4).
			const googleNote =
				useGoogle &&
				googleResults.length === 0 &&
				googleStatus !== "disabled (google: false)"
					? `\n_(Google: requested but returned nothing — ${googleStatus})_`
					: "";
			// Surface any non-ok engine (including Reddit) through the shared status
			// map so counts, notes, and TUI output cannot disagree.

			// Surface any non-ok HTTP engine (down / rate-limited / cooled-down /
			// empty) so a failed engine is distinguishable from a legitimately
			// empty one instead of silently vanishing from the header (P2).
			const engineNotes = engineStatus
				? engineStatusNotes(engineStatus)
						.map((note) => `\n${note}`)
						.join("")
				: "";

			const gogglesNote = goggles ? ` — goggles: ${goggles.name}` : "";

			const text = [
				`Search results for "${query}" (${engineLabel.join(" + ")})${gogglesNote}`,
				"",
				renderSearchResults(limited, { compact }),
				prefetchNote,
				googleNote,
				engineNotes,
			].join("\n");

			return {
				content: [{ type: "text", text }],
				details: {
					...resultDetails,
					results: limited,
					prefetchCount: prefetchUrls.length,
					goggles: goggles?.name,
					compact,
				},
				...webOutput(query, limited, liveProviders, engineStatus),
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
