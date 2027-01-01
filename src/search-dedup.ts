import { isGoogleRedirectUrl } from "./client-redirect.ts";
import { stripWww } from "./domain.ts";
import type { SearchResult } from "./types.ts";

// ─── URL canonicalization (dedup key only) ─────────────────────────
//
// Cross-engine corroboration is counted per bucket key. Keying on the raw
// URL string diluted that signal: `example.com/a?utm_source=x` from DDG and
// `example.com/a` from Brave scored as two results. canonicalizeUrl strips
// what tracking injects (utm_*/click ids), fragments, host case, default
// ports and trailing slashes, and re-serializes params in sorted order so
// two engines' variants of one page share a bucket. Display and fetch
// always use the ORIGINAL url — this function is only ever a dedup key.

/** Query params injected by trackers — dropped from the canonical form. */
const TRACKING_PARAM_PREFIXES = ["utm_"];
const TRACKING_PARAM_NAMES = new Set([
	"fbclid",
	"gclid",
	"dclid",
	"msclkid",
	"twclid",
	"mc_eid",
	"igshid",
	"_hsenc",
	"_hsmi",
	"vero_id",
	"wbraid",
	"gbraid",
	"yclid",
	"srsltid",
]);

function isTrackingParam(name: string): boolean {
	const key = name.toLowerCase();
	return (
		TRACKING_PARAM_NAMES.has(key) ||
		TRACKING_PARAM_PREFIXES.some((p) => key.startsWith(p))
	);
}

/** The address without its tracking parameters; otherwise exactly as given. */
export function withoutTracking(url: string): string {
	try {
		const u = new URL(url);
		const params = u.search.slice(1).split("&");
		const kept = params.filter((p) => !isTrackingParam(p.split("=", 1)[0]!));
		if (kept.length === params.length) return url;
		u.search = kept.join("&");
		return u.href;
	} catch {
		return url;
	}
}

export function canonicalizeUrl(url: string): string {
	const trimmed = url.trim();
	let u: URL;
	try {
		u = new URL(trimmed);
	} catch {
		// Fail open: an unparseable URL becomes its own key, same as before.
		return trimmed;
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") return trimmed;
	// Drop tracking params, then sort the rest so order is irrelevant.
	const params = [...u.searchParams.entries()].filter(
		([name]) =>
			!isTrackingParam(name),
	);
	params.sort(([a], [b]) => {
		if (a === b) return 0;
		if (a < b) return -1;
		return 1;
	});
	const search = params.length
		? `?${new URLSearchParams(params).toString()}`
		: "";
	// Collapse trailing slashes off the path (keep the root "/" itself).
	const path = u.pathname.replace(/\/+$/, "") || "/";
	// The `www.` label is a spelling, not a different page, and it is the single
	// most common way two engines disagree on the same URL — so it must share a
	// bucket or cross-engine corroboration is diluted (issue #165 F1). Only the
	// literal leading `www.` label collapses: docs.example.com and
	// example.com stay separate buckets. This is a KEY change only; results
	// keep their own spelling (see withoutTracking).
	const host = stripWww(u.hostname.toLowerCase());
	return `${u.protocol}//${host}${path}${search}`;
}

// ─── Google SERP redirect duplicates ───────────────────────────────
//
// Since ~2025 Google wraps result links in opaque `/goto?url=CAES…`
// redirects whose target cannot be recovered locally (the payload is a
// server-side protobuf token, not a URL — verified by decoding a live
// sample). `canonicalizeUrl` therefore keys the goto result on its own
// opaque URL, so the same page can also arrive as a direct URL from
// another engine and survive as a duplicate. The SERP `<cite>` often
// elides the path (`https://docs.python.org › ...`), so the redirect cannot
// be rewritten to a real URL either — only the domain is reliable.
//
// Confirmed live: query "Python pathlib Path read_text official
// documentation" returned both
//   google.com/goto?url=CAES…  title "pathlib — Object-oriented filesystem paths"
//   docs.python.org/3/library/pathlib.html  title "pathlib — Object-oriented
//   filesystem paths — Python 3.15.1 documentation"
// The tighter of the two candidates: drop a redirect ONLY when another
// (non-redirect) result shares the same domain AND one normalised title is
// a whole-word prefix of the other. Never rewrites the survivor, never
// merges distinct pages on different domains.

/** Lowercase, punctuation-free title used only for duplicate matching. */
function normalizeTitleForDedup(title: string | undefined): string {
	return (title ?? "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
}

/** Whole-word prefix test (both directions), never a bare substring. */
function titlesOverlap(a: string, b: string): boolean {
	if (!a || !b) return false;
	if (a === b) return true;
	return a.startsWith(`${b} `) || b.startsWith(`${a} `);
}

/**
 * Drop a Google SERP redirect result when the same page is already present
 * via a direct URL from any engine. Order of the survivors is preserved.
 *
 * @internal Exported for unit tests only.
 */
export function dropGoogleRedirectDuplicates<T extends SearchResult>(
	results: T[],
): T[] {
	if (!results.some((r) => isGoogleRedirectUrl(r.url))) return results;

	const direct = results.filter((r) => !isGoogleRedirectUrl(r.url));
	if (direct.length === 0) return results;

	return results.filter((r) => {
		if (!isGoogleRedirectUrl(r.url)) return true;
		// Only the `<cite>`-derived domain is trustworthy on a goto URL.
		// Engines disagree on the `www` label (Google's `<cite>` keeps it, other
		// providers report the apex), so both sides of this comparison go through
		// the same `stripWww` the dedup key uses — otherwise a pair differing only
		// by that label survives as two results (issue #165 F1, sibling seam).
		const host = stripWww((r.domain ?? "").toLowerCase());
		const title = normalizeTitleForDedup(r.title);
		if (!host || !title) return true;
		return !direct.some(
			(d) =>
				stripWww((d.domain ?? "").toLowerCase()) === host &&
				titlesOverlap(title, normalizeTitleForDedup(d.title)),
		);
	});
}
