import { createBM25Scorer } from "./bm25.ts";
import { extractDomain, stripWww } from "./domain.ts";
import { computeGogglesBonus, type GogglesProfile } from "./goggles.ts";
import { canonicalizeUrl, withoutTracking } from "./search-dedup.ts";
import {
	classifySourceType,
	domainMatchesPreferred,
	inferPreferredDomains,
	PREFERRED_DOMAIN_BONUS,
	sourceTypePriority,
} from "./source-type.ts";
import type { EngineSource, SearchResult } from "./types.ts";

// ─── Cross-engine result scoring ───────────────────────────────────

export const ENGINE_WEIGHTS: Record<string, number> = {
	google: 10, // first-class citizen — double weight, life-depends priority
	// TinyFish is a high-quality API-based search; weight it just below Google.
	tinyfish: 4,
	// Parallel is a high-quality API-based search (objective + keyword queries,
	// LLM-optimized excerpts); weight it on par with TinyFish.
	parallel: 4,
	// Firecrawl Keyless is a general-purpose web search; weight it on par with
	// Bing as a secondary search engine.
	firecrawl: 3,
	// Reddit is an automatic synthetic/community companion, not a primary
	// general-web authority; keep it below Bing in cross-engine ranking.
	reddit: 2,
	bing: 3,
	ddg: 2,
	brave: 2,
	yahoo: 1,
};

/** Multiplier applied to `sourceTypePriority` when composing the score. */
const SOURCE_TYPE_WEIGHT = 2;

/**
 * Multiplier applied to the BM25 query-relevance score (over title+snippet)
 * when composing the rank score (F5). Deliberately small so it strengthens
 * relevance ordering among similarly-scored results without overturning the
 * stronger engine-consensus / sourceType / preferred-domain / goggles signals.
 */
const RELEVANCE_WEIGHT = 1;

/**
 * Per-domain diversity cap (F5, inspired by Hound's max-2-per-domain): no
 * single domain may occupy more than this many slots in the top slice of the
 * ranked list. Excess same-domain results are demoted below the cap rather
 * than dropped, so recall is preserved. Applies as a final reordering pass
 * after all scoring composes.
 */
export const DOMAIN_DIVERSITY_CAP = 2;

/**
 * Merge cross-engine buckets into a ranked result list. Score composes:
 *   engine weight sum + consensus bonus (existing) +
 *   sourceType priority * SOURCE_TYPE_WEIGHT (#61) +
 *   PREFERRED_DOMAIN_BONUS when the domain matches a query-inferred
 *   canonical official domain (#63) +
 *   goggles bonus when an optional named/custom rerank profile is active
 *   (#72) +
 *   BM25 query-relevance bonus * RELEVANCE_WEIGHT over title+snippet (F5).
 *
 * After scoring, a final per-domain diversity cap (F5) reorders the list so
 * no single domain occupies more than `DOMAIN_DIVERSITY_CAP` top slots;
 * excess same-domain results are demoted below the cap, never dropped.
 *
 * `query` is optional so existing callers that don't have one (or don't
 * care about preferred-domain boosting) keep working unchanged. `goggles`
 * is likewise optional and purely additive — omitting it leaves scoring
 * byte-for-byte identical to before #72. `options.domainCap` overrides the
 * diversity cap (set to 0 to disable the cap entirely).
 */
export function scoreAndRankResults(
	buckets: Map<string, EngineSource[]>,
	query = "",
	goggles?: GogglesProfile,
	options: { domainCap?: number } = {},
): { result: SearchResult; score: number; sources: string[] }[] {
	const preferredDomains = inferPreferredDomains(query);
	const scored: { result: SearchResult; score: number; sources: string[] }[] =
		[];
	for (const [url, entries] of buckets) {
		const sources = entries.map((e) => e.engine);
		const weightSum = entries.reduce((sum, e) => sum + e.weight, 0);
		const consensusBonus = Math.max(0, sources.length - 1) * 2;

		entries.sort((a, b) => b.weight - a.weight);
		const best = entries[0]!.result;

		const domain = best.domain || extractDomain(url) || "";
		const sourceType = classifySourceType(domain, best.title, url);
		const typeBonus = sourceTypePriority(sourceType) * SOURCE_TYPE_WEIGHT;
		const preferredBonus = domainMatchesPreferred(domain, preferredDomains)
			? PREFERRED_DOMAIN_BONUS
			: 0;
		const gogglesResult = goggles
			? computeGogglesBonus(goggles, domain, best.title, url)
			: undefined;
		const gogglesBonus = gogglesResult?.bonus ?? 0;

		const score =
			weightSum + consensusBonus + typeBonus + preferredBonus + gogglesBonus;

		// `best.url`, not the key: the key drops `www.`, and some sites have no
		// address without it.
		const result: SearchResult = {
			...best,
			url: withoutTracking(best.url),
			sources,
			sourceType,
		};
		if (goggles && gogglesResult) {
			result.goggles = {
				profile: goggles.name,
				bonus: gogglesResult.bonus,
				matches: gogglesResult.matches,
			};
		}

		scored.push({ result, score, sources });
	}

	// F5: BM25 query-relevance over title+snippet — life-depends: top-K
	// scoring for 60 buckets. BM25 tokenization + IDF is ~50% of scoring
	// cost; bottom 30 by engine weight rarely make final top 25, so score
	// only top 30 and leave tail at engine-weight score.
	if (query && scored.length > 0) {
		const BM25_TOP_K = 30;
		let bm25Targets = scored;
		let bm25IndexMap: number[] | null = null;
		if (scored.length > BM25_TOP_K) {
			// Partial sort by interim score to pick top-K for BM25
			const topK = [...scored]
				.sort((a, b) => b.score - a.score)
				.slice(0, BM25_TOP_K);
			bm25Targets = topK;
			bm25IndexMap = topK.map((t) => scored.indexOf(t));
		}
		const scorer = createBM25Scorer(query);
		const relevance = scorer.scoreAll(
			bm25Targets.map((s) => `${s.result.title} ${s.result.snippet}`),
		);
		if (bm25IndexMap) {
			for (let i = 0; i < bm25Targets.length; i++) {
				const idx = bm25IndexMap[i]!;
				scored[idx]!.score += RELEVANCE_WEIGHT * (relevance[i] ?? 0);
			}
		} else {
			for (let i = 0; i < scored.length; i++) {
				scored[i]!.score += RELEVANCE_WEIGHT * (relevance[i] ?? 0);
			}
		}
	}

	scored.sort((a, b) => b.score - a.score);

	const domainCap = options.domainCap ?? DOMAIN_DIVERSITY_CAP;
	return applyDomainDiversityCap(scored, domainCap);
}

/**
 * Per-domain diversity cap (F5). Walks the score-sorted list in order, keeping
 * the first `cap` results per domain in place and deferring any excess
 * same-domain results to the end (in their original score order). Nothing is
 * dropped — recall is preserved — but the top slice is diversified so one
 * domain cannot dominate it. A `cap` <= 0 disables the cap (returns as-is).
 */
export function applyDomainDiversityCap<T extends { result: SearchResult }>(
	scored: T[],
	cap: number = DOMAIN_DIVERSITY_CAP,
): T[] {
	if (cap <= 0) return scored;
	const kept: T[] = [];
	const deferred: T[] = [];
	const counts = new Map<string, number>();
	for (const entry of scored) {
		const domain = stripWww(
			(entry.result.domain || extractDomain(entry.result.url) || "").toLowerCase(),
		);
		const seen = counts.get(domain) || 0;
		if (seen < cap) {
			counts.set(domain, seen + 1);
			kept.push(entry);
		} else {
			deferred.push(entry);
		}
	}
	return [...kept, ...deferred];
}

export function buildResultBuckets(
	results: SearchResult[],
	engine: string,
): Map<string, EngineSource[]> {
	const buckets = new Map<string, EngineSource[]>();
	const weight = ENGINE_WEIGHTS[engine] || 1;
	for (const r of results) {
		const key = canonicalizeUrl(r.url);
		const list = buckets.get(key) || [];
		list.push({ result: r, engine, weight });
		buckets.set(key, list);
	}
	return buckets;
}
