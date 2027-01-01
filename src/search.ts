// One search on the plain HTTP engines (DDG, Brave, Yahoo, Bing): ask them all,
// each within the deadline, and merge what they found into one ranked list.

import { raceAbort, throwIfAborted } from "./call-context.ts";
import { debug } from "./debug.ts";
import { smartFetch } from "./fetch.ts";
import type { GogglesProfile } from "./goggles.ts";
import {
	BING_NONE,
	braveAvailable,
	braveEngine,
	type fetchBraveThroughHost,
	parseBingResults,
	parseDuckDuckGoResults,
	parseYahooResults,
} from "./search-engines.ts";
import {
	isEngineAvailable,
	isQuotaError,
	recordEngineFailure,
	recordEngineSuccess,
} from "./search-health.ts";
import { ENGINE_WEIGHTS, scoreAndRankResults } from "./search-ranking.ts";
import {
	buildEngineStatusMap,
	type EngineOutcome,
	type EngineStatusMap,
} from "./search-status.ts";
import { storeSearchResults, getCachedSearch } from "./session-store.ts";
import {
	recordEngineSearchSuccess,
	recordEngineSearchFailure,
	rankEngines,
} from "./strategy-memory.ts";
import type { EngineSource, SearchResult } from "./types.ts";

/**
 * Per-engine deadline — tightened 4.5s→3.5s after HTTP tier proved
 * healthy at ~1.3s p50 (Yahoo ~1.5s). Saves ~1s tail when one engine
 * 429s, still well under 7s cap.
 */
export const ENGINE_DEADLINE_MS = 3500;

export async function searchWeb(
	query: string,
	goggles?: GogglesProfile,
	options: {
		/**
		 * Per-engine fetch implementation. Defaults to `smartFetch`; injectable
		 * so tests can mock engine responses/delays offline. Same contract as
		 * `smartFetch` (resolves to a result or null, throws on hard failure).
		 */
		fetchFn?: typeof smartFetch;
		/** Override the per-engine deadline (P3). Defaults to ENGINE_DEADLINE_MS. */
		engineDeadlineMs?: number;
	} = {},
): Promise<{
	results: SearchResult[];
	ddgCount: number;
	braveCount: number;
	yahooCount: number;
	bingCount: number;
	redditCount: number;
	engineStatus: EngineStatusMap;
}> {
	const cached = getCachedSearch(query);
	if (cached)
		return {
			results: cached,
			ddgCount: cached.length,
			braveCount: 0,
			yahooCount: 0,
			bingCount: 0,
			redditCount: 0,
			// Served from cache: no engines actually ran this round. Attribute
			// the cached results to DDG (mirroring ddgCount above) and mark the
			// rest as not-attempted so no misleading notes are rendered.
			engineStatus: buildEngineStatusMap([
				{ id: "ddg", httpStatus: 200, count: cached.length, latencyMs: 0 },
			]),
		};

	const encoded = encodeURIComponent(query);

	const commonHeaders = {
		Accept: "text/html",
		"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
	};

	const enginesBase: Array<{
		id: "ddg" | "brave" | "yahoo" | "bing";
		url: string;
		headers?: Record<string, string>;
		parser: (body: string) => SearchResult[];
		/** Replaces the search fetcher when the host holds this engine's key. */
		fetch?: typeof fetchBraveThroughHost;
	}> = [
		{
			id: "ddg" as const,
			url: `https://html.duckduckgo.com/html/?q=${encoded}`,
			parser: parseDuckDuckGoResults,
		},
		...(braveAvailable() ? [braveEngine(encoded)] : []),
		{
			id: "yahoo" as const,
			url: `https://search.yahoo.com/search?p=${encoded}&region=us&lang=en`,
			parser: parseYahooResults,
		},
		{
			id: "bing" as const,
			url: `https://www.bing.com/search?q=${encoded}`,
			parser: parseBingResults,
		},
	];

	// Reorder engines by persistent reliability stats (best first); engines
	// with no history stay at their original relative position (score 0.5).
	const engines = rankEngines(enginesBase);

	const fetchFn = options.fetchFn ?? smartFetch;
	const deadlineMs = options.engineDeadlineMs ?? ENGINE_DEADLINE_MS;

	const promises = engines.map((engine) => {
		if (!isEngineAvailable(engine.id)) {
			debug("search", `${engine.id} skipped: cooled down after recent failures`);
			return Promise.resolve({
				id: engine.id,
				res: null,
				latencyMs: 0,
				skipReason: "cooled_down" as const,
			});
		}
		const start = Date.now();
		// P3: race the fetch against a per-engine deadline so a stalled or
		// rate-limited engine (e.g. a 429 stuck in fetchWithRetry's backoff)
		// resolves to empty with status `timeout` instead of holding the merge.
		// This subsumes a search-specific fail-fast: a 429 retry cycle is cut
		// off at the deadline rather than running to its full ~8s.
		let deadlineHandle: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<true>((resolve) => {
			deadlineHandle = setTimeout(() => resolve(true), deadlineMs);
			deadlineHandle.unref?.();
		});
		const ask = (timeoutMs: number) => (engine.fetch ?? fetchFn)(engine.url, {
			headers: { ...commonHeaders, ...engine.headers },
			// Search probes favor freshness and bounded orchestration over transport
			// persistence: a 429/5xx should surface as that engine's status within the
			// response budget, not keep retrying after the public tool has returned.
			maxRetries: 0,
			timeoutMs,
			// No cookie-warm retries / Playwright / bot-ladder escalation: the
			// per-engine deadline must be a real upper bound, not a race whose loser
			// keeps a browser job running after aio-websearch has returned.
			disableFallbacks: true,
		});
		// Bing now and then answers "There are no results" to a query it has ten
		// for, and has them when asked again. The first answer stands when the
		// second one fails or comes too late.
		let first: Awaited<ReturnType<typeof ask>> = null;
		const attempt = ask(deadlineMs)
			.then(async (res) => {
				if (engine.id !== "bing" || !res?.text.includes(BING_NONE)) return res;
				first = res;
				const left = deadlineMs - (Date.now() - start);
				const second = left > 0 ? await ask(left).catch(() => null) : null;
				return second?.status === 200 ? second : first;
			})
			.then((res) => ({
				res,
				timedOut: false as const,
				err: undefined as unknown,
			}))
			.catch((err) => ({ res: null, timedOut: false as const, err }));
		return Promise.race([
			attempt,
			deadline.then(() => ({
				res: first,
				timedOut: first === null,
				err: undefined as unknown,
			})),
		]).then((outcome) => {
			clearTimeout(deadlineHandle);
			const latencyMs = Date.now() - start;
			if (outcome.timedOut) {
				recordEngineFailure(engine.id, `timed out after ${deadlineMs}ms`);
				debug(
					"search",
					`${engine.id} timed out after ${deadlineMs}ms (deadline cutoff)`,
				);
				return {
					id: engine.id,
					res: null,
					latencyMs,
					skipReason: "timeout" as const,
				};
			}
			if (outcome.err !== undefined) {
				recordEngineFailure(engine.id, String(outcome.err));
				debug(
					"search",
					`${engine.id} fetch error: ${String(outcome.err).slice(0, 160)}`,
				);
				return {
					id: engine.id,
					res: null,
					latencyMs,
					skipReason: "error" as const,
				};
			}
			return {
				id: engine.id,
				res: outcome.res,
				latencyMs,
				skipReason: undefined,
			};
		});
	});

	const settled = await raceAbort(Promise.all(promises));
	throwIfAborted();

	const counts: Record<string, number> = {
		ddg: 0,
		brave: 0,
		yahoo: 0,
		bing: 0,
		reddit: 0,
	};
	const engineResults = new Map<string, EngineSource[]>();
	const outcomes: EngineOutcome[] = [];

	for (const s of settled) {
		const engine = engines.find((e) => e.id === s.id);
		if (!engine || !s.res || s.res.status >= 400) {
			let quota = false;
			if (s.res && isQuotaError(s.res.status, s.res.text)) {
				quota = true;
				recordEngineFailure(s.id, `HTTP ${s.res.status}`);
				recordEngineSearchFailure(s.id);
				debug("search", `${s.id} quota/rate-limit (HTTP ${s.res.status})`);
			} else if (s.res) {
				debug("search", `${s.id} failed with HTTP ${s.res.status}`);
			}
			outcomes.push({
				id: s.id,
				httpStatus: s.res ? s.res.status : null,
				count: 0,
				latencyMs: s.latencyMs,
				quota,
				skipReason: s.skipReason,
			});
			continue;
		}

		const parsed = engine.parser(s.res.text);
		if (parsed.length > 0) {
			recordEngineSuccess(s.id, s.latencyMs);
			recordEngineSearchSuccess(s.id, s.latencyMs);
		} else {
			recordEngineFailure(s.id, "no results parsed");
			recordEngineSearchFailure(s.id);
			debug("search", `${s.id} parsed 0 results (HTTP ${s.res.status})`);
		}
		counts[s.id] = parsed.length;
		outcomes.push({
			id: s.id,
			httpStatus: s.res.status,
			count: parsed.length,
			latencyMs: s.latencyMs,
		});

		for (const r of parsed) {
			const list = engineResults.get(r.url) || [];
			list.push({
				result: r,
				engine: s.id,
				weight: ENGINE_WEIGHTS[s.id] || 1,
			});
			engineResults.set(r.url, list);
		}
	}

	const scored = scoreAndRankResults(engineResults, query, goggles);
	const merged = scored.map((s) => s.result);

	if (merged.length > 0) {
		storeSearchResults(query, merged);
	}
	return {
		results: merged,
		ddgCount: counts.ddg ?? 0,
		braveCount: counts.brave ?? 0,
		yahooCount: counts.yahoo ?? 0,
		bingCount: counts.bing ?? 0,
		redditCount: counts.reddit ?? 0,
		engineStatus: buildEngineStatusMap(outcomes),
	};
}
