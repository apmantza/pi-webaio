// ─── Jina AI reader ───────────────────────────────────────────────
// Extracted from index.ts. Uses Jina AI Reader (r.jina.ai) as a proxy
// to convert web pages to clean markdown.

import { throwIfAborted } from "./call-context.ts";
import { smartFetch } from "./fetch.ts";
import { detectBotBlock } from "./bot-detection.ts";
import type { PullResult } from "./types.ts";

// Challenge / garbage markers that indicate Jina proxied back a bot
// challenge page (e.g. a Cloudflare managed challenge) instead of real
// reader output. These are specific enough that clean markdown rarely
// contains them.
const JINA_CHALLENGE_MARKERS = [
	"just a moment",
	"performing security verification",
	"challenge-platform",
	"cf_chl",
	"cf-chl",
	"verify you are human",
	"checking your browser",
];

/**
 * Phrases that identify an interstitial only in context. `turnstile` is the name
 * of a bot-defence product and `attention required` is ordinary prose, so an
 * article ABOUT Cloudflare Turnstile matched the screen that exists to reject the
 * Turnstile interstitial — and `fetchJina` then skips the remaining pages on that
 * domain, so one article about bot defence costed the fallback for the whole site
 * (issue #165, CodeRabbit thread src/fetch-jina.ts:120).
 */
const JINA_CHALLENGE_AMBIGUOUS_MARKERS = ["turnstile", "attention required"];

/**
 * Independent signals that the page IS a challenge interstitial rather than text
 * describing one.
 *
 * These must be evidence only an interstitial produces. The first version of this
 * list included `access denied` and `blocked because`, which reproduced the defect
 * the list was written to fix: "Turnstile returns access denied when the sitekey
 * is wrong" is ordinary troubleshooting prose, and rejecting it makes `fetchJina`
 * cache the failure for the host and skip later pages (issue #165, CodeRabbit
 * thread src/fetch-jina.ts:43). Product names and generic error wording are
 * therefore excluded — and so is `ray id` on its own, since troubleshooting
 * articles quote Ray IDs when reporting an error.
 */
const JINA_CHALLENGE_CONTEXT_MARKERS = [
	"ray id",
	"cf-ray",
	"you are unable to access",
	"performance & security by cloudflare",
	"click for more information",
	"has blocked your access",
	"unusual traffic from your network",
	"the security service that protects this website",
];

/**
 * Detect whether a Jina body that lacks a "Title:" line is actually a
 * bot-challenge / garbage page rather than genuine reader markdown.
 *
 * Reuses the shared structured detector first, then applies a focused
 * marker check for Jina-proxied challenge pages that the generic
 * heuristic (which requires ≥2 markers) may miss.
 */
function isJinaChallengeBody(body: string): boolean {
	if (detectBotBlock(body).blocked) return true;
	const sample = body.slice(0, 8000).toLowerCase();
	if (JINA_CHALLENGE_MARKERS.some((m) => sample.includes(m))) return true;
	// An ambiguous phrase alone is not enough: it must agree with a signal that is
	// specific to the interstitial. Plain-text interstitials still land here
	// because `detectBotBlock()` is structural and does not catch them (measured:
	// "Just a moment… Ray ID" -> blocked:false), which is why this list stays.
	return (
		JINA_CHALLENGE_AMBIGUOUS_MARKERS.some((m) => sample.includes(m)) &&
		JINA_CHALLENGE_CONTEXT_MARKERS.some((m) => sample.includes(m))
	);
}

/** Hostname title fallback, guarded against invalid URLs. */
function hostnameOf(url: string): string {
	try {
		return new URL(url).hostname;
	} catch {
		return "";
	}
}

/**
 * Jina reader wraps its payload in a header block that is NOT page content:
 *
 *   URL Source: https://example.com/
 *   Published Time: Thu, 29 Oct 2026 09:14:22 GMT
 *   Warning: This page maybe not yet fully loaded, …
 *   Markdown Content:
 *
 * Returning it verbatim did two damage (issue #165 F7): the agent was served
 * proxy chrome as the article, and `content.ts` picks Jina over local extraction
 * by `wordCount(jina.content) > localWords` — a comparison the wrapper inflates,
 * so on low-word pages Jina won on its own boilerplate.
 *
 * Only the LEADING header block is consumed, and `Markdown Content:` terminates
 * it, so an article that legitimately mentions those words keeps its text.
 */
const JINA_HEADER_LINE = /^(?:URL[ ]Source|Published[ ]Time|Retrieved|Warning|Fetched[ ]At|Cache[ ]Status)\s*:/i;
const JINA_MARKER_LINE = /^Markdown[ ]Content\s*:/i;

export function stripJinaEnvelope(content: string): string {
	const lines = content.split("\n");
	let idx = 0;
	for (; idx < lines.length; idx++) {
		const trimmed = lines[idx]!.trim();
		if (JINA_MARKER_LINE.test(trimmed)) {
			idx++; // everything after the marker is the payload
			break;
		}
		if (trimmed === "" || JINA_HEADER_LINE.test(trimmed)) continue;
		break; // no marker present: the payload starts here
	}
	return lines.slice(idx).join("\n").replace(/^\s+/, "");
}

/**
 * Classify a raw Jina reader body into a PullResult.
 *
 * Returns null when the body is empty or is a bot-challenge / garbage
 * page, so the caller skips Jina and falls through to the real
 * extraction pipeline (readability → RSC → defuddle), which produces
 * correct titles AND content.
 *
 * Exported for offline testing — fetchJina() wraps this with the
 * network fetch.
 */
export function parseJinaBody(text: string, url: string): PullResult | null {
	const body = text.trim();
	if (!body) return null;

	// Presence and value are two different questions. `Title: ` with no value is
	// Jina saying "no title", not "there is no Title line": conflating them made
	// `titleLine` an empty string that was neither `null` (so the challenge check
	// below was skipped) nor truthy (so the branch that slices past the header was
	// skipped), and the body fell through to the hostname path with its envelope
	// intact — including Cloudflare challenge pages served as the article.
	const hasTitleLine = body.startsWith("Title:");
	const titleValue = hasTitleLine ? body.slice(6).split("\n")[0]!.trim() : "";

	// Everything the reader-proxy added, minus the payload.
	let payload = body;
	if (hasTitleLine) {
		const contentStart = body.indexOf("\n\n", 6);
		// A Title line with no blank separator has no payload at all.
		payload = contentStart === -1 ? "" : body.slice(contentStart + 2);
	}
	const content = stripJinaEnvelope(payload);
	// Nothing behind the envelope: fall through to the real pipeline instead of
	// returning an empty "successful" page.
	if (!content.trim()) return null;
	// The challenge check runs on the PAYLOAD, so it now covers a response that
	// does carry a Title line — a challenge page has one, and previously only
	// title-less bodies were screened.
	if (isJinaChallengeBody(content)) return null;
	return {
		ok: true,
		url,
		title: titleValue || hostnameOf(url),
		content,
	};
}

// ─── Timeout ───────────────────────────────────────────────────────
// Jina is a *fallback* proxy that re-fetches a page we already have, so
// it should never inherit smartFetch's generous 30s whole-request
// timeout. Bound it to a few seconds: long enough for a genuine render
// on a JS-heavy page, short enough that a blocked/rate-limited Jina does
// not stall the pipeline (measured nulls took ~4–5.5s before falling
// through to local extraction anyway).
export const JINA_TIMEOUT_MS = 4000;

// ─── Per-domain negative cache ─────────────────────────────────────
// When Jina returns null for a domain (blocked/rate-limited/challenge),
// the very next page of the same pull almost certainly will too. Skip
// re-trying it. Bounded LRU so a long-running process does not grow this
// without limit.
const JINA_NEGATIVE_CACHE_MAX = 50;
const jinaNegativeCache = new Map<string, true>();

function rememberJinaFailure(host: string): void {
	if (!host) return;
	// Re-insert so the entry is the most-recently-used.
	jinaNegativeCache.delete(host);
	jinaNegativeCache.set(host, true);
	if (jinaNegativeCache.size > JINA_NEGATIVE_CACHE_MAX) {
		// Evict the least-recently-used (first) key.
		const oldest = jinaNegativeCache.keys().next().value;
		if (oldest !== undefined) jinaNegativeCache.delete(oldest);
	}
}

/** True when a domain recently failed Jina and should be skipped. */
export function isJinaNegativeCached(url: string): boolean {
	return jinaNegativeCache.has(hostnameOf(url));
}

/** Test helper — reset the per-domain negative cache. */
export function clearJinaNegativeCache(): void {
	jinaNegativeCache.clear();
}

// ─── Injectable transport (test seam) ──────────────────────────────
// The real transport does a network round-trip through smartFetch. Tests
// override this to assert call/skip behavior offline; the timeout and
// negative cache below still wrap whatever transport is installed.
type JinaTransport = (url: string) => Promise<PullResult | null>;

async function defaultJinaTransport(url: string): Promise<PullResult | null> {
	const res = await smartFetch(`https://r.jina.ai/${encodeURIComponent(url)}`, {
		timeoutMs: JINA_TIMEOUT_MS,
	});
	if (!res || res.status >= 400) return null;
	return parseJinaBody(res.text, url);
}

let jinaTransport: JinaTransport = defaultJinaTransport;

/** Test helper — override the Jina transport (pass null to restore). */
export function __setJinaTransportForTests(fn: JinaTransport | null): void {
	jinaTransport = fn ?? defaultJinaTransport;
}

/** Race a promise against the Jina timeout without dangling rejections. */
function withJinaTimeout(
	promise: Promise<PullResult | null>,
): Promise<PullResult | null> {
	return new Promise<PullResult | null>((resolve) => {
		const timer = setTimeout(() => resolve(null), JINA_TIMEOUT_MS);
		promise.then(
			(v) => {
				clearTimeout(timer);
				resolve(v);
			},
			() => {
				clearTimeout(timer);
				resolve(null);
			},
		);
	});
}

export async function fetchJina(url: string): Promise<PullResult | null> {
	const host = hostnameOf(url);
	// A domain that just returned null is skipped on the next page of a
	// pull instead of paying the round-trip again.
	if (host && jinaNegativeCache.has(host)) return null;

	let result: PullResult | null = null;
	try {
		result = await withJinaTimeout(jinaTransport(url));
	} catch {
		result = null;
	}
	// A cancelled request says nothing about the host.
	throwIfAborted();
	if (result === null && host) rememberJinaFailure(host);
	return result;
}
