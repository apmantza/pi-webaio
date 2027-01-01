// The sources one web search asks at the same time, each a "lane": the HTTP
// engines, Google and Reddit in Chrome, and the TinyFish, FireCrawl and Parallel
// APIs. A lane that fails does not reject: it settles without results and with a
// status that says why.

import type { loadGoggles } from "../goggles.ts";
import {
	CHROME_LAUNCH_FAILED,
	type cdpAvailable,
	type ensureChrome,
	type googleSearch,
} from "../google-ai.ts";
import { parallelAvailable, type searchParallel } from "../parallel.ts";
import { isGoogleRedirectUrl } from "../client-redirect.ts";
import { domainFromGoogleCite, extractDomain } from "../domain.ts";
import { braveAvailable } from "../search-engines.ts";
import {
	recordProviderNetworkFailure,
	type isProviderAvailable,
} from "../search-health.ts";
import {
	buildEngineStatusMap,
	type EngineOutcome,
	type EngineStatus,
	type EngineStatusMap,
} from "../search-status.ts";
import { type searchWeb } from "../search.ts";
import { shouldRunGoogle, shouldRunReddit } from "../search-orchestration.ts";
import type { searchFirecrawl } from "../firecrawl.ts";
import { tinyfishAvailable, type searchTinyfish } from "../tinyfish.ts";
import type { SearchResult } from "../types.ts";
import { redditPostLine, type searchReddit } from "../verticals/reddit_search.ts";
import {
	providerFromEngineStatus,
	type SearchProviderStatus,
} from "./search-render.ts";
import type { SearchProgress } from "./websearch-progress.ts";

// Google result cache — same query+max → same 5 results for 90s
// Life-depends: repeat "Svelte 5 runes" hits 0ms Google, p50 <2.0s
const _googleCache = new Map<string, { at: number; results: SearchResult[] }>();
const _GOOGLE_CACHE_TTL_MS = 90_000;
const _GOOGLE_CACHE_MAX = 64;

/** What the lanes call. Tests and benchmarks replace them: most are network calls. */
export interface LaneCalls {
	searchWeb: typeof searchWeb;
	ensureChrome: typeof ensureChrome;
	googleSearch: typeof googleSearch;
	searchReddit: typeof searchReddit;
	cdpAvailable: typeof cdpAvailable;
	providerAvailable: typeof isProviderAvailable;
	searchFirecrawl: typeof searchFirecrawl;
	searchTinyfish: typeof searchTinyfish;
	searchParallel: typeof searchParallel;
}

/** How long a search and its parts may take, in milliseconds. */
export interface SearchBudget {
	/** Hard ceiling of the whole search. */
	searchDeadlineMs: number;
	/** When the answer should be out; only Google may use the time after it. */
	responseTargetMs: number;
	httpEngineDeadlineMs: number;
	googleLaneMaxMs: number;
}

/** One search: what is asked, until when, and with what. */
export interface SearchRun {
	query: string;
	max: number;
	signal: AbortSignal | undefined;
	startedAt: number;
	searchDeadlineAt: number;
	responseDeadlineAt: number;
	budget: SearchBudget;
	/** Which services can be asked: all but FireCrawl need a key. */
	has: Record<"brave" | BonusLaneSource, boolean>;
	calls: LaneCalls;
}

export function createSearchRun(
	request: Pick<SearchRun, "query" | "max" | "signal">,
	budget: SearchBudget,
	calls: LaneCalls,
): SearchRun {
	const startedAt = Date.now();
	return {
		...request,
		startedAt,
		searchDeadlineAt: startedAt + budget.searchDeadlineMs,
		responseDeadlineAt: startedAt + budget.responseTargetMs,
		budget,
		has: {
			brave: braveAvailable(),
			tinyfish: tinyfishAvailable(),
			firecrawl: true,
			parallel: parallelAvailable(),
		},
		calls,
	};
}

/** What each lane had when the time was up; a lane that had not settled, or Google when it is off, is missing. */
export interface LaneResults {
	http?: HttpLaneOutcome;
	google?: { results: SearchResult[] };
	reddit?: { results: SearchResult[]; latencyMs: number };
	tinyfish?: BonusLaneOutcome;
	firecrawl?: BonusLaneOutcome;
	parallel?: BonusLaneOutcome;
}

// ─── HTTP engines ──────────────────────────────────────────────────

interface HttpLaneOutcome {
	results: SearchResult[];
	httpCounts: Record<"ddg" | "brave" | "yahoo" | "bing" | "reddit", number>;
	engineStatus: EngineStatusMap | undefined;
}

/** The status map for a round in which no HTTP engine answered. */
export function failedHttpEngines(
	run: SearchRun,
	skipReason: "error" | "timeout",
	latencyMs: number,
): EngineStatusMap {
	const asked: EngineOutcome["id"][] = run.has.brave
		? ["ddg", "brave", "yahoo", "bing"]
		: ["ddg", "yahoo", "bing"];
	return buildEngineStatusMap(
		asked.map((id) => ({ id, httpStatus: null, count: 0, latencyMs, skipReason })),
	);
}

export function startHttpLane(
	run: SearchRun,
	goggles: Awaited<ReturnType<typeof loadGoggles>>,
	progress: SearchProgress,
): Promise<HttpLaneOutcome> {
	const startedAt = Date.now();
	return run.calls
		.searchWeb(run.query, goggles, {
			engineDeadlineMs: run.budget.httpEngineDeadlineMs,
		})
		.then(
			(r) => {
				progress.setHttpEngines(r.engineStatus);
				return {
					results: r.results.slice(0, run.max),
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
			() => ({
				results: [],
				httpCounts: { ddg: 0, brave: 0, yahoo: 0, bing: 0, reddit: 0 },
				engineStatus: failedHttpEngines(run, "error", Date.now() - startedAt),
			}),
		);
}

// ─── Chrome: Google and Reddit ─────────────────────────────────────

/** A lane that needs Chrome. */
export interface BrowserLane {
	/** The caller asked for it. */
	wanted: boolean;
	/** It runs: asked for, Chrome is there and the site is not cooling down. */
	enabled: boolean;
	/** How it went, so that a silent zero does not look like it was never tried (B4). */
	status: string;
	/** Reddit only: set before the first real request, as a lane that made none cannot time out (#201). */
	requested: boolean;
}

export function planBrowserLane(
	site: "google" | "reddit",
	wanted: boolean,
	{ calls }: SearchRun,
): BrowserLane {
	const chrome = calls.cdpAvailable();
	const available = calls.providerAvailable(site);
	const shouldRun = site === "google" ? shouldRunGoogle : shouldRunReddit;
	const status = !wanted
		? site === "google"
			? "disabled (google: false)"
			: "disabled (reddit not requested)"
		: !chrome
			? "unavailable (Chrome CDP not present)"
			: available
				? "pending"
				: "unavailable (provider cooled down after recent failures)";
	return {
		wanted,
		enabled: shouldRun(wanted, chrome, available),
		status,
		requested: false,
	};
}

interface ChromeStart {
	/** Settles when Chrome is up or has failed; never rejects. */
	ready: Promise<void>;
	error?: unknown;
}

/**
 * Chrome cold-start can take up to 30s; it runs next to the other lanes and
 * never extends the documented response deadline.
 */
export function startChrome(run: SearchRun): ChromeStart {
	const chrome: ChromeStart = {
		ready: run.calls
			.ensureChrome(undefined, {
				deadlineAt: run.searchDeadlineAt,
				signal: run.signal,
			})
			.then(
				() => {},
				(error: unknown) => {
					chrome.error = error;
				},
			),
	};
	return chrome;
}

/** Render an error without a doubled `Error:` prefix (`String(err)` on an
 *  Error already reads `Error: …`, so `error (${String(err)})` stutters). */
function shortError(err: unknown): string {
	return String(err)
		.replace(/^Error:\s*/, "")
		.slice(0, 120);
}

export function startGoogleLane(
	run: SearchRun,
	lane: BrowserLane,
	chrome: ChromeStart | undefined,
	progress: SearchProgress,
): Promise<{ results: SearchResult[] }> {
	if (!lane.enabled) return Promise.resolve({ results: [] });
	const cacheKey = `${run.query}\x00${run.max}`;
	const hit = _googleCache.get(cacheKey);
	let answer: Promise<{ results: SearchResult[] }>;
	if (hit && Date.now() - hit.at < _GOOGLE_CACHE_TTL_MS) {
		lane.status = "ok (cached)";
		answer = Promise.resolve({ results: hit.results });
	} else {
		answer = askGoogle(run, lane, chrome);
		// Cache successful Google results for 90s (life-depends p50 <2.0s on repeat)
		void answer.then((r) => {
			if (r.results.length === 0) return;
			if (_googleCache.size >= _GOOGLE_CACHE_MAX) {
				const oldest = _googleCache.keys().next().value as string | undefined;
				if (oldest !== undefined) _googleCache.delete(oldest);
			}
			_googleCache.set(cacheKey, { at: Date.now(), results: r.results });
		});
	}
	void answer.then(({ results }) => {
		progress.setProvider("google", {
			status: results.length > 0 ? "ok" : googleRowStatus(lane.status),
			count: results.length,
			latencyMs: Date.now() - run.startedAt,
			detail: results.length > 0 ? undefined : lane.status.slice(0, 60),
		});
	});
	return answer;
}

/** The row for a Google lane without results. */
function googleRowStatus(status: string): SearchProviderStatus {
	if (status.startsWith("empty")) return "empty";
	if (status.startsWith("timeout")) return "timeout";
	if (status.startsWith("blocked")) return "blocked";
	return "error";
}

async function askGoogle(
	run: SearchRun,
	lane: BrowserLane,
	chrome: ChromeStart | undefined,
): Promise<{ results: SearchResult[] }> {
	const { googleLaneMaxMs, searchDeadlineMs } = run.budget;
	try {
		await chrome?.ready;
		// Searching without Chrome only runs into the time limit, which
		// would hide why. Other failures here are that limit itself.
		if ((chrome?.error as { code?: unknown })?.code === CHROME_LAUNCH_FAILED) {
			throw chrome?.error;
		}
		// Cap the lane at GOOGLE_LANE_MAX_MS measured from when the
		// search actually starts (after Chrome is up), never exceeding
		// the overall tool deadline.
		const googleDeadlineAt = Math.min(
			run.searchDeadlineAt,
			Date.now() + googleLaneMaxMs,
		);
		const g = await run.calls.googleSearch(run.query, {
			timeoutMs: Math.min(searchDeadlineMs, googleLaneMaxMs),
			maxResults: run.max,
			signal: run.signal,
			deadlineAt: googleDeadlineAt,
		});
		const results = g.results.map((r) => ({
			title: r.title,
			url: r.url,
			snippet: r.snippet,
			// Google hrefs are usually opaque /goto?url=CAES… redirects;
			// prefer the SERP <cite> origin so ranking sees the real domain.
			domain: domainFromGoogleCite(r.cite) ??
				(isGoogleRedirectUrl(r.url) ? "" : extractDomain(r.url)),
		}));
		lane.status = results.length
			? g.degraded
				? "ok (an extra SERP page failed; results degraded to the pages collected)"
				: "ok"
			: "empty (Google returned 0 results)";
		return { results };
	} catch (err) {
		recordProviderNetworkFailure("google", String(err));
		const errorCode =
			err && typeof err === "object" && "code" in err
				? (err as { code?: unknown }).code
				: undefined;
		if (errorCode === "captcha_blocked") {
			lane.status =
				"blocked (Google CAPTCHA /sorry/ — failing fast, other providers unaffected)";
		} else if (errorCode === "deadline_expired") {
			lane.status = `timeout (Google lane cap ${googleLaneMaxMs}ms; hard deadline ${searchDeadlineMs}ms)`;
		} else {
			lane.status = `error (${shortError(err)})`;
		}
		return { results: [] };
	}
}

export function classifyRedditStatus(
	status: string,
	count: number,
): "ok" | "timeout" | "disabled" | "error" | "empty" {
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

type RedditLaneOutcome = NonNullable<LaneResults["reddit"]>;

export function startRedditLane(
	run: SearchRun,
	lane: BrowserLane,
	chrome: ChromeStart | undefined,
	progress: SearchProgress,
): Promise<RedditLaneOutcome> {
	// Without this the "skipped/disabled" row would be overwritten with a
	// misleading "error" derived from the unavailable-status string.
	if (!lane.enabled) return Promise.resolve({ results: [], latencyMs: 0 });
	const answer = askReddit(run, lane, chrome);
	void answer.then(({ results, latencyMs }) => {
		const status = classifyRedditStatus(lane.status, results.length);
		progress.setProvider("reddit", {
			// The provider surface already has a word for a lane that did not run
			// (`skipped`, used for "no data" / "no API key"); routing the
			// not-attempted case to `empty` would claim Reddit answered with
			// nothing (#201).
			status: status === "disabled" ? "skipped" : status,
			count: results.length,
			latencyMs,
			detail: results.length > 0 ? undefined : lane.status.slice(0, 60),
		});
	});
	return answer;
}

/** Reddit's own search in Chrome (synthetic engine — no external APIs). */
async function askReddit(
	run: SearchRun,
	lane: BrowserLane,
	chrome: ChromeStart | undefined,
): Promise<RedditLaneOutcome> {
	const startedAt = Date.now();
	const { responseDeadlineAt } = run;
	const { responseTargetMs, searchDeadlineMs } = run.budget;
	try {
		if (chrome) await waitForPromiseOrDeadline(chrome.ready, responseDeadlineAt);
		if (Date.now() >= responseDeadlineAt) {
			// Not a Reddit timeout: no request was made, so there is no Reddit
			// latency to report either (#201).
			lane.status = "disabled (not attempted: Chrome not ready in budget)";
			return { results: [], latencyMs: 0 };
		}
		lane.requested = true;
		const r = await run.calls.searchReddit(run.query, {
			deadlineAt: responseDeadlineAt,
			signal: run.signal,
		});
		if (!r) {
			lane.status = "unavailable (CDP search returned null)";
			return { results: [], latencyMs: Date.now() - startedAt };
		}
		if (!r.ok) {
			// A deadline miss inside searchReddit is a response-budget
			// timeout, not a provider error — classify it as such so
			// engineStatus/notes stay truthful (#97).
			lane.status = r.error?.includes("response budget")
				? `timeout (response budget ${responseTargetMs}ms; hard deadline ${searchDeadlineMs}ms)`
				: `error (${r.error})`;
			return { results: [], latencyMs: r.elapsed };
		}
		const results = r.results.map((item) => ({
			title: item.title,
			url: item.url,
			snippet: redditPostLine(item),
			domain: extractDomain(item.url),
		}));
		lane.status = results.length ? "ok" : "empty (Reddit returned 0 results)";
		return { results, latencyMs: r.elapsed };
	} catch (err) {
		recordProviderNetworkFailure("reddit", String(err));
		lane.status = `error (${shortError(err)})`;
		return { results: [], latencyMs: Date.now() - startedAt };
	}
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

// ─── TinyFish, FireCrawl and Parallel ──────────────────────────────

/**
 * Coarse status for a key-gated bonus provider (FireCrawl / TinyFish /
 * Parallel): "timeout" when the lane missed the response budget, otherwise
 * "ok"/"empty" by result count. Shared so the per-engine status blocks
 * cannot drift apart.
 */
export function bonusEngineStatus(count: number, settled: boolean): EngineStatus {
	if (!settled) return "timeout";
	return count > 0 ? "ok" : "empty";
}

type BonusLaneSource = "tinyfish" | "firecrawl" | "parallel";

/** In the order their status is reported. */
export const BONUS_LANES = ["firecrawl", "tinyfish", "parallel"] as const;

interface BonusLaneOutcome {
	results: SearchResult[];
	status?: EngineStatus;
}

/**
 * Run one bonus search lane and show its outcome in the terminal once settled:
 * the client's own `status` when it gives one, otherwise ok/empty by count.
 */
export function startBonusLane(
	run: SearchRun,
	source: BonusLaneSource,
	progress: SearchProgress,
): Promise<BonusLaneOutcome> {
	if (!run.has[source]) return Promise.resolve({ results: [] });
	const answer = askBonusLane(run, source);
	void answer.then((res) => {
		const count = res.results.length;
		const row = providerFromEngineStatus(source, source, {
			count,
			status: res.status ?? bonusEngineStatus(count, true),
			latencyMs: 0,
		});
		progress.setProvider(source, {
			status: row.status,
			count,
			latencyMs: 0,
			detail: row.status === "empty" ? "0 results" : row.detail,
		});
	});
	return answer;
}

async function askBonusLane(
	{ query, calls }: SearchRun,
	source: BonusLaneSource,
): Promise<BonusLaneOutcome> {
	const search = {
		tinyfish: calls.searchTinyfish,
		firecrawl: calls.searchFirecrawl,
		parallel: calls.searchParallel,
	}[source];
	try {
		const r = await search(query, { maxResults: 15 });
		return {
			results: (r?.results ?? []).map((item) => ({
				title: item.title,
				url: item.url,
				snippet: item.snippet,
				domain: item.domain,
			})),
			status: r?.status,
		};
	} catch {
		return { results: [], status: "error" };
	}
}
