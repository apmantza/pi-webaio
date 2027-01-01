// ─── Host names: reading them, and the canonical rule to compare them ──
//
// A leaf module on purpose. `stripWww` originally lived in `src/search.ts`, but
// what is now `search-ranking.ts` imports `goggles.ts`, so having `goggles.ts` import the rule back
// would have been a cycle. The same shape as `src/http-text.ts` and
// `src/client-redirect.ts`: pipeline-independent helpers live in a leaf so the
// consumers cannot drift. See issue #167.
//
// `stripWww` is a MATCHING rule, not a display rule: it exists so two hostnames that
// mean the same site compare equal. Whatever compares or keys on a domain must
// apply it on both sides, or a pair that differs only by `www.` counts as two
// sites (issue #165 F1). It is deliberately not used to rewrite what
// the user sees.

/**
 * Lower-case a hostname and drop a leading `www.` label.
 *
 * Case folding belongs here rather than at each call site: several callers take
 * a hostname straight out of `new URL(...)` and one previously spelled the rule
 * as `.hostname.toLowerCase().replace(/^www\./, "")`. Repeating the
 * pre-normalisation six times is exactly the drift hazard this seam removes.
 *
 * Only a leading label is stripped — `a.www.example.com` and `notwww.example.com`
 * are untouched.
 */
export function stripWww(domain: string): string {
	return domain.toLowerCase().replace(/^www\./, "");
}

const _domainCache = new Map<string, string | undefined>();
const _DOMAIN_CACHE_MAX = 512;

export function extractDomain(url: string): string | undefined {
	const cached = _domainCache.get(url);
	if (cached !== undefined || _domainCache.has(url)) return cached;
	let domain: string | undefined;
	try {
		domain = new URL(url).hostname;
	} catch {
		domain = undefined;
	}
	if (_domainCache.size >= _DOMAIN_CACHE_MAX) {
		const oldest = _domainCache.keys().next().value as string | undefined;
		if (oldest !== undefined) _domainCache.delete(oldest);
	}
	_domainCache.set(url, domain);
	return domain;
}

/**
 * Derive a Google result's real domain from its SERP `<cite>` breadcrumb
 * (e.g. `"https://docs.deno.com › ..."` or `"https://usefresh.dev"`).
 *
 * Since ~2025 Google wraps result links in opaque `/goto?url=CAES…`
 * redirects, so `extractDomain(url)` yields `google.com` for every Google
 * result — collapsing source-type classification, preferred-domain boosts,
 * and per-domain diversity. The cite element carries the publisher's own
 * origin, which recovers the ranking signal at zero network cost. The
 * redirect href itself is untouched (fetch follows it), so only ranking
 * metadata changes. Returns undefined when the cite is missing or
 * unparseable; callers fall back to `extractDomain(url)`.
 */
export function domainFromGoogleCite(
	cite: string | undefined | null,
): string | undefined {
	if (!cite) return undefined;
	const token = cite.trim().split(/\s+/)[0];
	if (!token) return undefined;
	for (const candidate of [token, `https://${token}`]) {
		try {
			const host = new URL(candidate).hostname.toLowerCase();
			// A cite can also be "10 comments", which parses as the address 0.0.0.10.
			if (/\.(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(host)) return host;
		} catch {
			/* try next candidate */
		}
	}
	return undefined;
}
