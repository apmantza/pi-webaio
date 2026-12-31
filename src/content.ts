// ─── Content extraction pipeline ───────────────────────────────────
// Extracted from index.ts. HTML cleaning, Readability, Defuddle, PDF,
// JSON, RSC extraction, alternate links, and bot protection fallback.

import { FENCE_OPEN, linesWithFenceState } from "./prune-markdown.ts";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseHTML } from "linkedom";
import { Readability } from "@mozilla/readability";
import { Defuddle } from "defuddle/node";
import { detectBotBlock, GOOGLE_LINK_CHECK } from "./bot-detection.ts";
import type { BotBlockResult } from "./bot-detection.ts";
import { extractDataIslands } from "./data-islands.ts";
import { throwIfAborted } from "./call-context.ts";
import { smartFetch, fetchWithPlaywright, fetchBuffer } from "./fetch.ts";
import { captureResponseValidators } from "./http-validators.ts";
import {
	runVerticalExtractor,
	findVerticalExtractor,
} from "./verticals/registry.ts";
import {
	detectPaywall,
	bypassUrl,
	stripPaywallText,
	findStrategy,
	isKnownPaywallSite,
	tryArchiveOrgFetch,
} from "./paywall.ts";
import { detectPromptInjection, applyInjectionAction } from "./injection.ts";
import { sanitizeDocument } from "./sanitizer.ts";
import { debug } from "./debug.ts";
import { compressHtml } from "./html-compress.ts";
import {
	extractClientSideRedirect,
	isGoogleCheckUrl,
	isGoogleRedirectUrl,
} from "./client-redirect.ts";
import {
	binarySignature,
	cleanText,
	isJsonContentType,
	isLikelyJsonBody,
	stripMarkdownSyntax,
} from "./http-text.ts";
import { cleanMarkdown } from "./markdown-clean.ts";
import { isDangerousUrl, scanForSecrets } from "./security.ts";
import { BASE_TEMP, getStoredContentAnyAge } from "./session-store.ts";
import { loadPdfParseCtor } from "./types.ts";
import type { PullResult, FetchOpts, FetchErrorInfo } from "./types.ts";
import { formatErrorInfo } from "./types.ts";
import {
	createFetchError,
	fetchErrorCategory,
	type FetchError,
} from "./tools/fetch-error.ts";

// ─── Constants ─────────────────────────────────────────────────────

const MARKDOWN_SIGNAL =
	/^(#{1,6}\s|[-*]\s|\d+\.\s|```|>\s|\[[^\]]+\]\([^)]+\))/m;
// Defuddle is CPU-bound and ~14x slower than Readability on large docs
// (measured 2605ms vs 182ms on 625KB). It only runs when Readability
// fails, so bound its worst-case worker stall tightly rather than the
// previous generous 8s.
export const DEFUDDLE_TIMEOUT = 3000; // life-depends: 4000→3000 — Readability already covers 95%, Defuddle is fallback only
export const MAX_PREVIEW_CHARS = 1800;

const MAX_CLIENT_REDIRECTS = 5;
const MIN_ALTERNATE_FALLBACK_WORDS = 30;

// Local extraction (Readability/Defuddle) is considered to have produced
// enough content when it yields at least this many words. Below this, the
// page is likely JS-heavy and we fall back to the Jina proxy reader.
export const MIN_LOCAL_WORDS = 50;

// Fraction of the local article's distinctive words the reader-proxy body must
// still contain to count as "more content" rather than "different content".
// See `shouldPreferJinaFallback`.
export const JINA_MIN_LOCAL_PRESERVATION = 0.5;

// How many distinctive words the local body needs before its overlap ratio is
// evidence of anything. Below this the ratio is noise: a placeholder body of
// `## loading` is a single word, so one shared word scores 1.0 and one
// unshared word scores 0.0 — and 0.0 would keep the placeholder and reject the
// proxy's real article, trading a wrong-article bug for a no-article bug.
export const JINA_MIN_PRESERVATION_SAMPLE = 6;

/**
 * Should the reader-proxy body replace the local extraction?
 *
 * The ladder's stated intent is "prefer Jina only when it actually recovered
 * more content" (issue #165 F7 removed the envelope words that used to inflate
 * that comparison). Volume alone still gets it backwards on short-article
 * pages: `typescriptlang.org/tsconfig/noCheck.html` extracts a correct 15-word
 * article locally, while Jina serves the SPA's sidebar — 177 words of
 * navigation that omit the option's own definition entirely. Comparing lengths
 * hands the page to the navigation.
 *
 * So require the fallback to *contain* what the page's own extraction already
 * found. A body that drops the article to add a sidebar is not "more", it is a
 * different document, and the local one came from the page itself with
 * nav/header/footer stripped by `preCleanHtml`.
 *
 * When local extraction found nothing at all the requirement is vacuous and
 * returns true: on a genuinely JS-heavy page the proxy is the only path to the
 * article, and that is exactly what the escalation exists for.
 *
 * A body is only worth protecting if it carries the page's OWN title. Counting
 * words is not identity: `loading spinner content page please wait` is six
 * generic UI words, and shielding it would throw away the proxy's real article
 * — the same wrong-body-wins outcome this guard exists to prevent, just with a
 * placeholder instead of a sidebar (found reviewing PR #180). So the guard
 * protects a body it can positively identify as this page's article, and
 * otherwise stands aside. Deliberately not a list of placeholder words: that
 * would be an enumeration of known-bad spellings, which finds the next one
 * every review.
 */
export function shouldPreferJinaFallback(
	localContent: string,
	jinaContent: string,
	localTitle = "",
): boolean {
	const localWords = significantWords(localContent);
	// Vacuous when there is nothing to preserve, and also when there is too
	// little to have an identity: see JINA_MIN_PRESERVATION_SAMPLE.
	if (localWords.size < JINA_MIN_PRESERVATION_SAMPLE) return true;
	// No title, or a title the local body does not carry, means we cannot
	// positively identify this body as the page's article — so do not shield it.
	const anchor = significantWords(localTitle);
	if (anchor.size === 0) return true;
	let anchored = false;
	for (const w of anchor) if (localWords.has(w)) anchored = true;
	if (!anchored) return true;
	const jinaWords = significantWords(jinaContent);
	let preserved = 0;
	for (const w of localWords) if (jinaWords.has(w)) preserved++;
	return preserved / localWords.size >= JINA_MIN_LOCAL_PRESERVATION;
}

/**
 * Words used to identify a document: letters of any script, 4+ chars,
 * lowercased, deduped — plus character bigrams for scripts that do not use word
 * separators.
 *
 * Script coverage is not a nicety. A pure-ASCII `[a-z][a-z-]{3,}` tokenizer
 * returns an EMPTY set for `型検査を無効にする`, which reads as "nothing to
 * preserve" and lets the navigation body win — the exact #154 failure, silently
 * reintroduced for every non-Latin page. Bigram indexing is the standard answer
 * for Han/Kana/Hangul, where there are no spaces to split on.
 *
 * Deliberately NOT stemmed and NOT stopword-filtered — it is a coarse identity
 * fingerprint, and the title anchor above is what decides whether a body is
 * identified at all.
 */
function significantWords(text: string): Set<string> {
	const out = new Set<string>();
	const lowered = text.toLowerCase();
	for (const m of lowered.matchAll(/[\p{L}][\p{L}\p{M}-]{3,}/gu)) out.add(m[0]);
	for (const run of lowered.match(WORDLESS_SCRIPT_RUN) ?? []) {
		for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2));
	}
	return out;
}

/** Runs of Han / Hiragana / Katakana / Hangul, long enough to yield bigrams. */
const WORDLESS_SCRIPT_RUN =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,}/gu;

// Readability is accepted unless its output is a suspiciously tiny
// fraction of a large HTML document (a sign it latched onto boilerplate
// rather than the article). Lowered from 1% to 0.5% so more pages resolve
// via the much-cheaper Readability path instead of falling through to
// Defuddle.
export const READABILITY_MIN_RATIO = 0.005;

/**
 * Heuristic: did Readability "fail" by extracting far too little of a
 * large document? Only applied to large HTML (>10KB) where a real article
 * should dwarf the boilerplate. Exported for offline testing.
 */
/**
 * Pre-flight secret-scan result: builds the FetchErrorInfo + FetchError for
 * a URL that carried a credential. Shared by the pull paths (dedup, jscpd).
 */
function blockedSecretResult(url: string, matches: string[]): PullResult {
	const info: FetchErrorInfo = {
		message: `Request blocked: potential secret(s) detected in URL (${matches.join(", ")})`,
		code: "blocked",
		phase: "validation",
		retryable: false,
	};
	const fetchError = createFetchError("blocked_secret", info.message, {
		url,
		phase: "validation",
	});
	return {
		ok: false,
		url,
		error: formatErrorInfo(info),
		errorInfo: info,
		fetchError,
	};
}

export function readabilityRatioFailed(
	contentLength: number,
	htmlLength: number,
): boolean {
	return (
		htmlLength > 10000 && contentLength < READABILITY_MIN_RATIO * htmlLength
	);
}

// ─── Noise selectors ───────────────────────────────────────────────

const NOISE_SELECTORS = [
	"nav",
	"footer",
	"header",
	"svg",
	"canvas",
	"iframe",
	"form",
	"[aria-hidden='true']",
	"[hidden]",
	"[role='navigation']",
	"[role='banner']",
	"[role='contentinfo']",
].join(",");

const CONSENT_SELECTORS = [
	"#onetrust-banner-sdk",
	"#onetrust-consent-sdk",
	".onetrust-pc-dark-filter",
	".onetrust-banner-container",
	"#CybotCookiebotDialog",
	".CybotCookiebotDialog",
	"#CybotCookiebotDialogBackground",
	"#didomi-host",
	"#didomi-notice",
	".didomi-notice",
	".qc-cmp2-ui-root",
	".qc-cmp2-container",
	".qc-cmp2-panel-container",
	"#usercentrics-root",
	".uc-ui-container",
	"#truste-consent-modal",
	"#truste-consent-track",
	".trustarc-banner",
	"#truste-consent-heading",
	".klaro",
	"#sp-root",
	"#sp-frame-root",
	".sp-root",
	"#cookie-law-info-bar",
	".cky-consent-container",
	"#cookie-law-info",
	"#osano-cm-dialog",
	".osano-cm-dialog",
	"#osano-cm-window",
	".osano-cm-window",
	"#cookie-first",
	"#adobe-font-manager",
	"#adobe-privacy-message-center",
	"#smartconsent-modal",
	"#smartconsent-root",
	"#chv-banner",
	"#chv-module",
	"#tc-warning",
	"#cookie-preferences",
	"#cookie-policy",
	"[class*='cookie-banner']",
	"[class*='cookie-consent']",
	"[class*='cookie-notice']",
	"[class*='cookieBar']",
	"[class*='cookieConsent']",
	"[class*='CookieBanner']",
	"[class*='CookieConsent']",
	"[class*='CookieNotice']",
	"[class*='cookie-bar']",
	"[class*='CookieBar']",
	"[class*='gdpr-banner']",
	"[class*='gdpr-consent']",
	"[class*='GdprBanner']",
	"[class*='consent-banner']",
	"[class*='consent-modal']",
	"[class*='consent-dialog']",
	"[class*='consentBar']",
	"[class*='ConsentBanner']",
	"[class*='ConsentModal']",
	"[class*='privacy-banner']",
	"[class*='privacy-notice']",
	"[class*='PrivacyBanner']",
	"[id*='cookie-banner']",
	"[id*='cookie-consent']",
	"[id*='cookie-notice']",
	"[id*='cookieBar']",
	"[id*='CookieBanner']",
	"[id*='CookieConsent']",
	"[id*='gdpr-banner']",
	"[id*='consent-banner']",
	"[id*='consent-dialog']",
	"[id*='consent-modal']",
	"[role='dialog']",
	"[data-cookieconsent]",
	"[data-cmp]",
].join(",");

const ALL_NOISE_SELECTORS = `${NOISE_SELECTORS},${CONSENT_SELECTORS}`;

// ─── HTML cleaning ─────────────────────────────────────────────────

export function preCleanHtml(html: string): string {
	const res = preCleanHtmlWithDocument(html);
	return res ? res.html : html;
}

/**
 * Single-parse variant: returns both cleaned HTML and its Document to avoid
 * double parseHTML. After the selector-based noise removal, the reader-
 * visibility sanitizer removes what a rendered-page reader cannot see
 * (hidden elements, invisible code points) BEFORE extraction — on this same
 * Document, so the primary Readability rung and the Defuddle fallback both
 * consume the sanitized tree. A sanitizer crash must never cost the fetch:
 * one debug record, then proceed unsanitized (injection detection still
 * runs downstream on the extracted text).
 */
function preCleanHtmlWithDocument(
	html: string,
): { html: string; document: Document } | null {
	try {
		const { document } = parseHTML(html);
		document
			.querySelectorAll(ALL_NOISE_SELECTORS)
			.forEach((el: Element) => el.remove());
		try {
			const removedHidden = sanitizeDocument(document);
			if (removedHidden > 0) {
				debug("sanitize", `removed ${removedHidden} reader-hidden element(s)`);
			}
		} catch (sanitizerError) {
			debug("sanitize", "sanitizer failed; proceeding unsanitized:", sanitizerError);
		}
		return {
			html: document.documentElement.outerHTML,
			// SAFETY: linkedom's Document implements the DOM Document surface required by Readability
			document: document as unknown as Document,
		};
	} catch {
		return null;
	}
}

function extractHeadingTitle(text: string): string | null {
	const match = text.match(/^#{1,2}\s+(.+)/m);
	if (!match) return null;
	const cleaned = match[1]!.replace(/\*+/g, "").trim();
	return cleaned || null;
}

export function stripDefuddleComments(content: string): string {
	return content.replace(/\n---\n+## Comments[\s\S]*$/i, "").trimEnd();
}

/**
 * Safe hostname extraction for log messages: new URL throws on malformed
 * input, and hostnames here can originate from user-supplied URLs. Returns
 * "<invalid-url>" rather than throwing (unchecked-throwing-call hardening).
 */
function safeHostname(url: string): string {
	try {
		return new URL(url).hostname;
	} catch {
		return "<invalid-url>";
	}
}

// ─── CSS / style cruft stripping (Fix 2) ────────────────────────
// Wikipedia-style pages leak `<style>` blocks and standalone CSS rules
// (`.mw-parser-output …{…}`, `#id{…}`) into the extracted markdown. This
// pollutes word counts, the outline, the frugal preview, and the cached
// content. Strip that leaked CSS — but NEVER legitimate fenced code blocks:
// a ```css / ```scss / ```less fence is preserved verbatim. Conservative by
// design: when a line is not clearly leaked CSS, it is left alone.

/**
 * Does this (trimmed, outside-any-fence) line look like a standalone CSS
 * rule that leaked into prose — `selector { declarations }` on one line?
 * Requires a `{…}` pair whose selector carries a CSS signal char
 * (`. # [ : > ~ + @`) and whose body holds a `prop:value` declaration, so
 * prose or code like `if (x) { y }` is never touched.
 */
function isCssRuleLine(trimmed: string): boolean {
	if (!trimmed) return false;
	const m = trimmed.match(/^([^{}]+)\{([^{}]*)\}$/);
	if (!m) return false;
	const selector = m[1]!.trim();
	const decls = m[2]!;
	// Selector must carry a CSS signal char (catches .class, #id, a:hover,
	// @media, [attr], child combinators) — avoids `if (…) {…}` false positives.
	if (!/[.#:[>@~+]/.test(selector)) return false;
	// Declarations must contain a CSS `prop:value`.
	if (!/[a-z-]+\s*:/i.test(decls)) return false;
	return true;
}

/** CSS at-rules that can wrap nested rule blocks (`@media (…) { .x { … } }`). */
const CSS_AT_RULE_RE =
	/^@(media|supports|keyframes|import|font-face|page|charset|namespace|layer|container|scope|property|document)\b/i;

/**
 * Classify a (trimmed, outside-any-fence) line for CSS at-rule cruft that the
 * simple `isCssRuleLine` regex can't catch because at-rules nest braces
 * (`@media (…) { .sel { prop:val } }`). Returns:
 *  - `0`  — not an at-rule line;
 *  - `-1` — a complete single-line at-rule (balanced braces) → strip this line;
 *  - `>0` — opens a multi-line at-rule with this many unclosed `{` → skip lines
 *           until the braces balance.
 * Requires a CSS signal inside so prose that merely starts with an `@media`-like
 * token is never touched.
 */
function cssAtRuleState(trimmed: string): number {
	if (!CSS_AT_RULE_RE.test(trimmed) || !trimmed.includes("{")) return 0;
	if (!/[.#:[>@~+]/.test(trimmed) && !/[a-z-]+\s*:/i.test(trimmed)) return 0;
	const opens = (trimmed.match(/\{/g) || []).length;
	const closes = (trimmed.match(/\}/g) || []).length;
	if (opens === 0) return 0;
	const delta = opens - closes;
	return delta === 0 ? -1 : delta;
}

/**
 * Remove CSS/style cruft that leaked into extracted markdown: `<style>…</style>`
 * blocks, standalone single-line CSS rules, and CSS at-rules (`@media` /
 * `@supports` / …, single- or multi-line). Fence-aware — anything inside a
 * ``` / ~~~ code fence (including ```css) is preserved verbatim. Idempotent.
 */
export function stripCssCruft(markdown: string): string {
	const lines = markdown.split("\n");
	const out: string[] = [];
	let inStyle = false;
	let atRuleDepth = 0;

	for (const [line, inFence] of linesWithFenceState(lines)) {
		// Code blocks are sacred, their marker lines too.
		if (inFence || FENCE_OPEN.test(line)) {
			out.push(line);
			continue;
		}

		// `<style>…</style>` block removal (may span multiple lines).
		if (inStyle) {
			if (/<\/style\s*>/i.test(line)) inStyle = false;
			continue;
		}
		if (/<style\b[^>]*>/i.test(line)) {
			// A style block that opens AND closes on one line.
			if (!/<\/style\s*>/i.test(line)) inStyle = true;
			continue;
		}

		// CSS at-rule cruft (`@media` / `@supports` / …), possibly multi-line.
		if (atRuleDepth > 0) {
			const opens = (line.match(/\{/g) || []).length;
			const closes = (line.match(/\}/g) || []).length;
			atRuleDepth = Math.max(0, atRuleDepth + opens - closes);
			continue;
		}
		const atState = cssAtRuleState(line.trim());
		if (atState === -1) continue; // complete single-line at-rule
		if (atState > 0) {
			atRuleDepth = atState; // multi-line at-rule begins
			continue;
		}

		// Standalone leaked CSS rule line.
		if (isCssRuleLine(line.trim())) continue;

		out.push(line);
	}

	return out.join("\n");
}

// ─── Readability extraction ────────────────────────────────────────

export function extractReadability(
	html: string,
	_url: string,
): { title: string; content: string; html: string } | null {
	try {
		const { document } = parseHTML(html);
		// SAFETY: linkedom's Document implements the DOM Document surface required by Readability
		return extractReadabilityFromDocument(document as unknown as Document);
	} catch {
		return null;
	}
}

function extractReadabilityFromDocument(
	document: Document,
): { title: string; content: string; html: string } | null {
	try {
		// SAFETY: caller guarantees Document is a linkedom Document compatible with Readability
		const reader = new Readability(document as unknown as Document);
		const article = reader.parse();
		if (!article || (article.textContent?.length ?? 0) < 200) return null;
		return {
			title: article.title || extractHeadingTitle(article.textContent || "") || "",
			content: article.textContent || "",
			// The selected article as HTML. `textContent` is kept as the flat
			// fallback, but it must not be the returned body: it destroys every
			// block boundary (issue #165 F2/F3/F11, see articleHtmlToMarkdown).
			html: article.content || "",
		};
	} catch {
		return null;
	}
}

/**
 * Serialize the article HTML that Readability already selected into markdown.
 *
 * Why this exists (issue #165, cluster A — F2/F3/F11): the dominant extraction
 * rung returned `article.textContent`, which silently degrades everything that
 * consumes the body. `textContent` never inserts a separator between sibling
 * elements, so `<h2>Overview<a>#</a></h2><p>A.</p><p>B.</p>` becomes the single
 * string `"Overview#A.B."` — headings disappear, adjacent sentences are glued
 * into one run-on sentence, the anchor permalink is inlined, and code blocks
 * lose their fences so their `#` comments get reparsed as ATX headings by
 * `outline.ts`. `outline` mode, `budgetTokens`' heading skeleton, `prune`'s
 * omitted-sections TOC, answer-mode breadcrumbs and `aio-webresearch` evidence
 * quotes all read that body, so the damage is system-wide and invisible.
 *
 * Defuddle is already this project's HTML→markdown dependency and is already
 * imported here, so it is reused rather than hand-rolling a serializer. Two
 * deliberate differences from the whole-page fallback call below:
 *  - Readability has ALREADY chosen the article, so Defuddle's own scoring,
 *    content-pattern and hidden-element removal is switched off — re-running
 *    them over an already-extracted fragment can delete legitimate prose.
 *  - `useAsync: false` keeps this purely local. A page whose HTML we already
 *    hold must never gain a third-party fetch hop from inside extraction.
 *
 * Returns null on empty input, timeout or any failure so the caller can fall
 * back to the flat body; a slower or buggier structured pass must never cost
 * the agent the text it already had.
 */
export async function articleHtmlToMarkdown(
	articleHtml: string,
	url: string,
): Promise<string | null> {
	if (!articleHtml || !articleHtml.trim()) return null;
	try {
		const result = await withTimeout(
			Defuddle(
				`<!DOCTYPE html><html><head><title></title></head><body>${articleHtml}</body></html>`,
				url,
				{
					markdown: true,
					removeLowScoring: false,
					removeContentPatterns: false,
					removeHiddenElements: false,
					useAsync: false,
				},
			),
			DEFUDDLE_TIMEOUT,
		);
		let md = stripDefuddleComments(result.content || "");
		// Structure-preserving: a fence body is the program, and a nested list's
		// indent is its parentage (issue #162 corpus found `cleanText` flattening
		// both, on output Defuddle had already produced correctly).
		md = cleanMarkdown(md);
		return md.trim() ? md : null;
	} catch {
		return null;
	}
}

/**
 * Minimum share of the flat body's words a structured body must retain to be
 * preferred over it. Markdown syntax costs a few tokens while structure costs
 * none of the prose, so anything below this means the structured pass lost
 * content and the flat body is the safer answer.
 */
export const ARTICLE_MARKDOWN_MIN_WORD_RATIO = 0.9;

/**
 * Choose between the structured (markdown) and flat (textContent) rendering of
 * the same article. Pure and exported so the preference rule itself is testable
 * without driving the whole pipeline.
 */
export function chooseArticleBody(
	markdown: string | null,
	flat: string,
): string {
	if (!markdown) return flat;
	const flatWords = wordCount(flat);
	// Like-for-like: `flat` is plain text, so the markdown side must be counted
	// with its syntax removed. Counting `##`, `-`, ` ``` ` and table pipes as
	// words let a conversion that DROPPED a section still clear the ratio, because
	// the markup tokens replaced the prose they were attached to (issue #165).
	if (
		flatWords > 0 &&
		wordCount(stripMarkdownSyntax(markdown)) <
			flatWords * ARTICLE_MARKDOWN_MIN_WORD_RATIO
	) {
		return flat;
	}
	return markdown;
}

// ─── RSC (React Server Components) extraction ──────────────────────

export function extractRSC(html: string): string | null {
	const matches = [...html.matchAll(/self\.__next_f\.push\((\[.*?\])\)/gs)];
	if (!matches.length) return null;

	const chunks: string[] = [];
	for (const m of matches) {
		try {
			const data = JSON.parse(m[1]!);
			if (Array.isArray(data) && data.length >= 2) {
				const payload =
					typeof data[1] === "string" ? data[1] : JSON.stringify(data[1]);
				const readable = payload
					.split(/["\n]/)
					.filter(
						(s) =>
							s.length > 30 &&
							/[a-z]{3,}/.test(s) &&
							!s.startsWith("$") &&
							!s.startsWith("@"),
					)
					.join("\n\n");
				if (readable) chunks.push(readable);
			}
		} catch {
			/* ignore */
		}
	}
	return chunks.length ? chunks.join("\n\n").slice(0, 20000) : null;
}

// ─── PDF extraction ────────────────────────────────────────────────

async function extractPDF(
	buffer: Buffer,
	url: string,
): Promise<PullResult | null> {
	try {
		const PDFParseCtor = await loadPdfParseCtor();
		const parser = new PDFParseCtor({ data: new Uint8Array(buffer) });
		try {
			await parser.load();
			const data = await parser.getText();
			if (!data.text?.trim()) return null;
			return {
				ok: true,
				url,
				title: new URL(url).pathname.split("/").pop() || "Document",
				content: `## PDF Content (${data.total} pages)\n\n${data.text}`,
			};
		} finally {
			// Frees the document; a failure here must not lose the text.
			await parser.destroy().catch(() => {});
		}
	} catch {
		return null;
	}
}

// ─── Timeout helper ────────────────────────────────────────────────

/**
 * Race a promise against a timeout, without leaving the loser promise
 * dangling (which would cause an unhandled rejection in Node 15+ when
 * the timeout wins and the original promise later rejects).
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => {
			reject(new Error("timeout"));
		}, ms);
		promise.then(
			(v) => {
				clearTimeout(timer);
				resolve(v);
			},
			(e) => {
				clearTimeout(timer);
				reject(e);
			},
		);
	});
}

// ─── Smart content-type detection ──────────────────────────────────
//
// The predicates themselves live in ./http-text.ts so the static fetch
// entrypoint can share them without importing this module (which pulls in
// the browser, search, Jina, and storage layers). Re-exported here because
// they are part of this module's established surface.

export { isJsonContentType, isLikelyJsonBody } from "./http-text.ts";

export function formatJsonContent(text: string, url: string): PullResult {
	try {
		const parsed = JSON.parse(text);
		const formatted = JSON.stringify(parsed, null, 2);
		const truncated =
			formatted.length > 50000
				? formatted.slice(0, 50000) + "\n\n[... truncated]"
				: formatted;
		return {
			ok: true,
			url,
			title: new URL(url).pathname.split("/").pop() || "response.json",
			content: `\`\`\`json\n${truncated}\n\`\`\``,
		};
	} catch {
		return {
			ok: true,
			url,
			title: "response.json",
			content: `\`\`\`\n${text.slice(0, 50000)}\n\`\`\``,
		};
	}
}

// ─── Client-side redirect extraction ───────────────────────────────
//
// Implemented in ./client-redirect.ts and shared with the static fetch
// entrypoint; re-exported here as part of this module's surface.

export { extractClientSideRedirect } from "./client-redirect.ts";

// ─── Alternate link extraction ─────────────────────────────────────

export function extractAlternateLinks(html: string, baseUrl: string): string[] {
	const accepted = [
		"application/json",
		"text/json",
		"text/markdown",
		"text/plain",
	];
	const snippet = html.length > 10000 ? html.slice(0, 10000) : html;
	const links: string[] = [];
	const pattern =
		/<link[^>]+rel=["']alternate["'][^>]*type=["']([^"']+)["'][^>]*href=["']([^"']+)["'][^>]*>/gi;
	const pattern2 =
		/<link[^>]+type=["']([^"']+)["'][^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["'][^>]*>/gi;
	for (const re of [pattern, pattern2]) {
		let match: RegExpExecArray | null;
		while ((match = re.exec(snippet)) !== null) {
			const type = match[1]!.toLowerCase();
			if (accepted.some((a) => type === a || type.endsWith("+json"))) {
				const href = match[2]!;
				try {
					const target = new URL(href, baseUrl).toString();
					if (target !== baseUrl && !links.includes(target)) {
						links.push(target);
					}
				} catch {
					/* ignore */
				}
			}
		}
	}
	return links;
}

// ─── Fallback extraction ───────────────────────────────────────────

function fallbackExtract(html: string): {
	title: string;
	content: string;
} {
	const { document } = parseHTML(html);
	const t = document.querySelector("title")?.textContent || "";
	const el =
		document.querySelector("main") ??
		document.querySelector("article") ??
		document.querySelector("body");
	return {
		title: t,
		content: cleanText(el?.textContent ?? ""),
	};
}

// ─── Title resolution ──────────────────────────────────────────────

/**
 * Resolve a human-readable title from raw HTML, trying og:title, then
 * <title>, then the first <h1>, before falling back to the hostname.
 * Hostname is the true last resort — used only when every real signal
 * is empty.
 */
export function resolveHtmlTitle(html: string, finalUrl: string): string {
	try {
		const { document } = parseHTML(html);
		const og = document
			.querySelector('meta[property="og:title"]')
			?.getAttribute("content")
			?.trim();
		if (og) return og;
		const title = document.querySelector("title")?.textContent?.trim();
		if (title) return title;
		const h1 = document.querySelector("h1")?.textContent?.trim();
		if (h1) return h1;
	} catch {
		// fall through to hostname fallback
	}
	try {
		return new URL(finalUrl).hostname;
	} catch {
		return "";
	}
}

// ─── Inject detection & trust boundaries ─────────────────────────

export function finalizePullResult(
	result: PullResult,
	redirectNotice?: string,
): PullResult {
	if (!result.ok || !result.content) return result;

	let content = result.content;

	// Fix 2: strip leaked CSS / `<style>` cruft before anything else so the
	// cached content, word counts, outline, and preview are all clean.
	// Fence-aware — legitimate ```css code blocks are preserved verbatim.
	content = stripCssCruft(content);

	// Always strip trailing paywall text from extracted markdown,
	// even when bypass wasn't requested. Sites like Medium embed
	// "Subscribe to read more" inline; this cleans them up.
	if (!content.startsWith("> via ") && !content.startsWith("> Data islands")) {
		content = stripPaywallText(content);
	}

	if (redirectNotice) {
		content = redirectNotice + "\n\n" + content;
	}

	content = `[UNTRUSTED WEB CONTENT START]\n${content}\n[UNTRUSTED WEB CONTENT END]`;

	const injection = detectPromptInjection(content);
	// Site provenance fallback (battery finding 2026-09-19): defuddle only
	// fills `site` when the page exposes a publisher meta tag; the URL
	// hostname is a valid degradation so the agent-visible metadata block
	// renders on essentially every page. Unparseable URLs stay silent.
	let site = result.site;
	if (!site) {
		try {
			site = new URL(result.url).hostname || undefined;
		} catch {
			// no hostname guess for malformed URLs
		}
	}
	return {
		...result,
		site,
		content: applyInjectionAction(content, injection),
	};
}

// ─── Alternate link fallback ──────────────────────────────────────

/**
 * Injectable network primitives for the fetch/extraction pipeline.
 *
 * Production callers use `runtimePipelineDeps` (the real wreq-js ladder,
 * Playwright fallback and buffer fetch). Tests pass fakes of these three
 * primitives so the pipeline paths that route through them — verticals,
 * bot-block detection, browser escalation, stale-serve — can be exercised
 * offline. Other network paths stay runtime-only and are NOT covered by
 * this seam: the Jina proxy reader (stubbed per-suite via
 * `__setJinaTransportForTests`), the GitHub pipeline, the Wayback fallback
 * and the paywall bypass chain. Not a public API: do not construct it
 * outside the source tree; the default argument keeps every caller one line.
 */
export interface PipelineDeps {
	smartFetch: typeof smartFetch;
	fetchBuffer: typeof fetchBuffer;
	fetchWithPlaywright: typeof fetchWithPlaywright;
}

export const runtimePipelineDeps: PipelineDeps = {
	smartFetch,
	fetchBuffer,
	fetchWithPlaywright,
};

async function tryAlternateLinks(
	rawHtml: string,
	baseUrl: string,
	opts: FetchOpts | undefined,
	deps: PipelineDeps = runtimePipelineDeps,
): Promise<PullResult | null> {
	const altLinks = extractAlternateLinks(rawHtml, baseUrl);
	for (const altUrl of altLinks.slice(0, 3)) {
		const altRes = await deps.smartFetch(altUrl, {
			...opts,
			headers: {
				Accept: "application/json,text/plain,*/*;q=0.8",
				...opts?.headers,
			},
		});
		if (altRes && altRes.status < 400) {
			const altText = altRes.text;
			const altCt = altRes.headers.get("content-type") ?? "";
			if (isJsonContentType(altCt) || isLikelyJsonBody(altText)) {
				return formatJsonContent(altText, baseUrl);
			}
			return {
				ok: true,
				url: baseUrl,
				title: "",
				content: altText,
			};
		}
	}
	return null;
}

// ─── Binary download ────────────────────────────────────────────────

/**
 * Normalize a filename into a path-safe basename: strip diacritics,
 * collapse path separators, and replace anything outside [A-Za-z0-9._-]
 * with `_`. No directory components survive — the caller always joins the
 * result under BASE_TEMP/downloads.
 */
export function sanitizeDownloadFilename(value: string): string {
	const cleaned = value
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/^[\s.]+/, "")
		.replace(/[\\/]+/g, "_")
		.replace(/[^A-Za-z0-9._-]+/g, "_")
		.replace(/_+/g, "_")
		.replace(/^[._-]+/, "")
		.replace(/[._-]+$/, "");
	return cleaned || "download";
}

/**
 * Write `buffer` to `path` with exclusive create, 0600 mode, and partial-file
 * cleanup on failure. EEXIST is rethrown so the caller can retry with a fresh
 * name — we must never overwrite an existing download (same-name downloads
 * from different URLs are distinct artifacts). EEXIST is rethrown as-is so
 * the caller can distinguish it from a real write failure.
 */
async function writeExclusiveDownload(path: string, buffer: Buffer): Promise<void> {
	try {
		await writeFile(path, buffer, { mode: 0o600, flag: "wx" });
	} catch (err) {
		if ((err as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") {
			await unlink(path).catch(() => {});
		}
		throw err;
	}
}

const DOWNLOAD_MAX_NAME_ATTEMPTS = 20;

/**
 * Atomically allocate a fresh name in `dir` and write the buffer there.
 * Retries `stem-N.ext` up to DOWNLOAD_MAX_NAME_ATTEMPTS times before giving up.
 */
async function allocateExclusiveDownload(
	dir: string,
	filename: string,
	buffer: Buffer,
): Promise<{ filePath: string; filename: string }> {
	const dot = filename.lastIndexOf(".");
	const stem = dot > 0 ? filename.slice(0, dot) : filename;
	const ext = dot > 0 ? filename.slice(dot) : "";
	for (let attempt = 0; attempt < DOWNLOAD_MAX_NAME_ATTEMPTS; attempt++) {
		const candidate = attempt === 0 ? filename : `${stem}-${attempt}${ext}`;
		const filePath = join(dir, candidate);
		try {
			await writeExclusiveDownload(filePath, buffer);
			return { filePath, filename: candidate };
		} catch (err) {
			if ((err as NodeJS.ErrnoException | undefined)?.code === "EEXIST") continue;
			throw err;
		}
	}
	throw new Error(`Could not allocate a unique download filename for ${filename}`);
}

async function downloadToTemp(
	buffer: Buffer,
	contentType: string,
	contentDisposition: string,
	url: string,
): Promise<PullResult> {
	let filename = "";
	// RFC 6266: the filename* form (percent-encoded, always UTF-8) wins over the plain
	// form, whatever order the header lists them in. The value is `charset ' language '
	// payload` — strip the whole prefix (any charset/language; compliant servers send
	// UTF-8, a non-UTF-8 charset is an accepted residual: the prefix is stripped but the
	// payload is kept raw) — then decode the payload once. If decoding fails, keep the
	// raw value. A bare percent-encoded payload (non-compliant but seen in the wild)
	// is accepted too. The plain form is parsed separately, byte-literal, never decoded.
	const starMatch = contentDisposition.match(
		/filename\*\s*=\s*(?:\x22?[^\x27\s]+\s*\x27[^\x27]*\x27\s*\x22?|\x22?)([^\x22;]+)/i,
	);
	if (starMatch && starMatch[1] !== undefined) {
		try {
			filename = decodeURIComponent(starMatch[1].trim());
		} catch {
			filename = starMatch[1].trim();
		}
	} else {
		// Plain form is byte-literal: no percent-decoding (a literal "%" in the
		// name is not a marker for anything).
		const plainMatch = contentDisposition.match(/filename\s*=\s*\x22?([^\x22;]+)\x22?/i);
		if (plainMatch && plainMatch[1] !== undefined) {
			filename = plainMatch[1].trim();
		}
	}
	if (!filename) {
		// new URL throws on malformed input; fall back to the raw URL stem.
		try {
			filename =
				new URL(url).pathname.split("/").filter(Boolean).pop() || "download";
		} catch {
			filename = "download";
		}
	}
	filename = sanitizeDownloadFilename(filename);

	const dir = join(BASE_TEMP, "downloads");
	await mkdir(dir, { recursive: true });
	const { filePath, filename: uniqueFilename } = await allocateExclusiveDownload(
		dir,
		filename,
		buffer,
	);

	const ext = uniqueFilename.split(".").pop() || "";
	const typeLabel = ext.toUpperCase() || contentType.split("/").pop() || "file";

	return {
		ok: true,
		url,
		title: `📦 ${uniqueFilename} (${typeLabel}, ${buffer.length} bytes)`,
		content: `Downloaded to \`${filePath}\` (${buffer.length} bytes, ${typeLabel})`,
		filePath,
	};
}

// ─── Word count helper ──────────────────────────────────────────────

const _wordCountCache = new Map<string, number>();
const _WORD_COUNT_CACHE_MAX = 256;

export function wordCount(text: string): number {
	const cached = _wordCountCache.get(text);
	if (cached !== undefined) return cached;
	const count = text.trim().split(/\s+/).filter(Boolean).length;
	if (_wordCountCache.size >= _WORD_COUNT_CACHE_MAX) {
		const oldest = _wordCountCache.keys().next().value as string | undefined;
		if (oldest !== undefined) _wordCountCache.delete(oldest);
	}
	_wordCountCache.set(text, count);
	return count;
}

// ─── HTML content pipeline (shared by normal + browser-mode paths) ─

/**
 * Follow a client-side (<meta http-equiv="refresh">) redirect if present,
 * bounded by MAX_CLIENT_REDIRECTS. Returns the recursive pull result, or
 * null when there is no redirect to follow (dedup, jscpd — shared by the
 * HTML override and regular HTML paths).
 */
async function maybeFollowClientRedirect(
	text: string,
	finalUrl: string,
	opts: FetchOpts | undefined,
	_redirectCount: number,
	deps: PipelineDeps = runtimePipelineDeps,
): Promise<PullResult | null> {
	if (_redirectCount >= MAX_CLIENT_REDIRECTS) return null;
	const redirectTarget = extractClientSideRedirect(text, finalUrl);
	if (!redirectTarget) return null;
	return pullPage(redirectTarget, opts, _redirectCount + 1, undefined, deps);
}

/**
 * Reprocess a bypassed page through the HTML pipeline (htmlOverride path),
 * prefixing the result with a note about the bypass strategy. Shared by the
 * hard-paywall and marker-based bypass paths (dedup, jscpd).
 */
async function reprocessViaBypass(
	url: string,
	opts: FetchOpts | undefined,
	_redirectCount: number,
	bypassed: {
		ok?: boolean;
		text?: string;
		strategy?: string;
		paywall?: { paywalled?: boolean; confidence?: number };
	} | null,
	note: string,
	deps: PipelineDeps = runtimePipelineDeps,
): Promise<PullResult | null> {
	if (!bypassed?.ok || !bypassed.text || bypassed.paywall?.paywalled)
		return null;
	const bypassedResult = await pullPage(
		url,
		opts,
		_redirectCount,
		bypassed.text,
		deps,
	);
	if (!bypassedResult.ok) return null;
	return finalizePullResult({
		...bypassedResult,
		content: bypassedResult.content
			? note + "\n\n" + bypassedResult.content
			: bypassedResult.content,
	});
}

export async function runHtmlPipeline(
	text: string,
	finalUrl: string,
	url: string,
	_opts: FetchOpts | undefined,
	redirectNotice: string | undefined,
	deps: PipelineDeps = runtimePipelineDeps,
): Promise<PullResult> {
	const redirectTarget = extractClientSideRedirect(text, finalUrl);
	if (redirectTarget) {
		return pullPage(redirectTarget, _opts, 1, undefined, deps);
	}

	// Single-parse optimisation: preClean once and reuse its Document for
	// Readability, avoiding a second parseHTML. Falls back to string path
	// if cleaning fails.
	const preCleaned = preCleanHtmlWithDocument(text);
	let cleaned: string;
	let preCleanDoc: Document | null = null;
	if (preCleaned) {
		cleaned = compressHtml(preCleaned.html);
		preCleanDoc = preCleaned.document;
	} else {
		cleaned = compressHtml(preCleanHtml(text));
	}
	const rawHtml = text;

	// Local extraction first (Readability → RSC → Defuddle → fallback) on
	// the HTML we already downloaded. The Jina proxy reader re-fetches the
	// same page server-side, so it is a *fallback* for genuinely JS-heavy
	// pages that yield too few words locally — not the first step.
	const local = await runLocalExtraction(
		cleaned,
		text,
		finalUrl,
		rawHtml,
		preCleanDoc,
	);

	let chosen = local;
	const localWords = wordCount(local.content || "");
	if (localWords < MIN_LOCAL_WORDS && !(await isDangerousUrl(url))) {
		const { fetchJina } = await import("./fetch-jina.ts");
		const jina = await fetchJina(url);
		// Prefer Jina only when it actually recovered more content than the
		// local pass — never downgrade a thin Jina body over a usable local
		// extraction. "More content" is containment, not length: a longer body
		// that omits the local article is navigation, not a better article
		// (issue #154).
		if (
			jina &&
			wordCount(jina.content || "") > localWords &&
			shouldPreferJinaFallback(local.content || "", jina.content || "", local.title || "")
		) {
			chosen = jina;
		}
	}

	if (wordCount(chosen.content || "") < MIN_ALTERNATE_FALLBACK_WORDS) {
		const alt = await tryAlternateLinks(text, finalUrl, _opts, deps);
		if (alt) return finalizePullResult(alt, redirectNotice);
	}
	return finalizePullResult(chosen, redirectNotice);
}

/**
 * Run the purely-local extraction chain (no network) over HTML we already
 * have: Readability, then Next.js RSC payloads, then Defuddle (bounded by
 * DEFUDDLE_TIMEOUT), then a last-resort text fallback. Returns an
 * unfinalized PullResult; the caller decides whether to fall back to Jina
 * and applies finalization / alternate-link handling.
 *
 * Exported for tests only — the #154 premise ("local extraction already reads
 * this page correctly") is only checkable by running this exact chain, and it
 * is not a published surface: `package.json` exports `.` and `./webfetch`,
 * neither of which maps to `src/content.ts`.
 */
export async function runLocalExtraction(
	cleaned: string,
	text: string,
	finalUrl: string,
	rawHtml: string,
	preCleanDoc?: Document | null,
): Promise<PullResult> {
	// Reuse the Document from the single preClean parse when available
	const readability = preCleanDoc
		? extractReadabilityFromDocument(preCleanDoc)
		: extractReadability(cleaned, finalUrl);
	if (readability) {
		// Accept Readability whenever it produced a usable article, or when
		// the ratio heuristic did not flag it as boilerplate. This resolves
		// more pages via the cheap Readability path instead of Defuddle.
		if (
			wordCount(readability.content) >= MIN_LOCAL_WORDS ||
			!readabilityRatioFailed(readability.content.length, text.length)
		) {
			// Prefer the markdown serialization of the selected article; fall back
			// to the flat textContent only when that pass yields nothing usable
			// (issue #165 F2/F3/F11).
			const markdown = await articleHtmlToMarkdown(readability.html, finalUrl);
			return {
				ok: true,
				url: finalUrl,
				title: readability.title,
				content: chooseArticleBody(markdown, readability.content),
				rawHtml,
			};
		}
	}

	const rscContent = extractRSC(text);
	if (rscContent) {
		return {
			ok: true,
			url: finalUrl,
			// Derive a real title from the HTML (og:title → <title> →
			// <h1>) instead of hardcoding the hostname for Next.js SPAs.
			title: resolveHtmlTitle(text, finalUrl),
			content: rscContent,
			rawHtml,
		};
	}

	try {
		const result = await withTimeout(
			Defuddle(cleaned, finalUrl, { markdown: true }),
			DEFUDDLE_TIMEOUT,
		);
		let defContent = result.content || "";
		defContent = stripDefuddleComments(defContent);
		defContent = cleanMarkdown(defContent);
		return {
			ok: true,
			url: finalUrl,
			title: result.title || "",
			content: defContent,
			author: result.author || undefined,
			published: result.published || undefined,
			site: result.site || undefined,
			language: result.language || undefined,
			wordCount: result.wordCount || undefined,
			rawHtml,
		};
	} catch {
		const { title, content } = fallbackExtract(cleaned);
		return { ok: true, url: finalUrl, title, content, rawHtml };
	}
}

// ─── Pull page (full fetch + pipeline) ─────────────────────────────

// ─── Wayback snapshot metadata ─────────────────────────────────────

/**
 * Extract the snapshot date (YYYY-MM-DD) from a Wayback Machine final URL
 * like `https://web.archive.org/web/20240115123456/https://example.com/a`.
 * Returns null when the URL carries no timestamp (e.g. the bare `2/` form)
 * or is not a wayback URL at all.
 */
export function waybackSnapshotDate(finalUrl: string | undefined): string | null {
	if (!finalUrl) return null;
	const m = finalUrl.match(/web\.archive\.org\/web\/(\d{4})(\d{2})(\d{2})/);
	if (!m) return null;
	return `${m[1]}-${m[2]}-${m[3]}`;
}

// ─── Stale-cache serving (unsloth adoption) ────────────────────────

/**
 * Serve the last-good cached copy after a hard network failure.
 *
 * Eligibility is deliberately narrow: network-category failures (dns,
 * connect, tls, timeout, download) plus 5xx http_error and rate limits —
 * the cases where the origin is unreachable or broken and an old copy is
 * better than nothing. NEVER served for validation/blocked failures
 * (blocked_ssrf, blocked_secret, private_ip, paywall, bot blocks) — stale
 * content must not mask a security block — and never for `aborted`, which
 * is the user cancelling, not the network failing. 4xx failures are the
 * origin making a statement about the resource, not transport trouble.
 * Unknown codes fail closed (no stale serving).
 */
export function serveStaleIfAvailable(
	url: string,
	failure: FetchError | { code: import("./tools/fetch-error.ts").FetchErrorCode; statusCode?: number },
): PullResult | null {
	const code = failure.code;
	if (code === "aborted") return null;
	const category = fetchErrorCategory(code);
	const statusCode = failure.statusCode;
	const eligible =
		category === "network" ||
		code === "rate_limited" ||
		(code === "http_error" && (statusCode ?? 0) >= 500);
	if (!eligible) return null;
	const entry = getStoredContentAnyAge(url);
	if (!entry?.content) return null;
	const staleDate = new Date(entry.timestamp).toISOString().slice(0, 10);
	const staleReason = `${code}${statusCode ? `, HTTP ${statusCode}` : ""}`;
	const notice = `> 📼 STALE cache from ${staleDate} — live fetch failed (${staleReason}); showing the last good copy.`;
	return {
		ok: true,
		url,
		title: entry.title,
		content: `${notice}\n\n${entry.content}`,
		stale: true,
		staleDate,
		staleReason,
	};
}

/** Google kept the reader instead of opening the link. */
function stoppedByGoogle(finalUrl: string): boolean {
	return isGoogleRedirectUrl(finalUrl) || isGoogleCheckUrl(finalUrl);
}

function blockedResult(url: string, block: BotBlockResult): PullResult {
	return {
		ok: false,
		url,
		error: `Blocked (${block.blockerType}, ${Math.round(block.confidence * 100)}% confidence) — ${block.message}`,
		errorInfo: {
			message: block.message ?? "",
			code: "blocked",
			phase: "loading",
			retryable: block.retryable,
		},
	};
}

async function pullPage(
	url: string,
	opts?: FetchOpts,
	_redirectCount = 0,
	htmlOverride?: string,
	deps: PipelineDeps = runtimePipelineDeps,
	/** Where the browser that gave `htmlOverride` ended. */
	renderedUrl?: string,
): Promise<PullResult> {
	let redirectNotice: string | undefined;

	if (htmlOverride !== undefined) {
		const text = htmlOverride;
		const finalUrl = renderedUrl ?? url;
		if (renderedUrl && stoppedByGoogle(renderedUrl)) {
			return blockedResult(url, GOOGLE_LINK_CHECK);
		}

		const redirected = await maybeFollowClientRedirect(
			text,
			finalUrl,
			opts,
			_redirectCount,
			deps,
		);
		if (redirected) return redirected;

		return runHtmlPipeline(text, finalUrl, url, opts, redirectNotice, deps);
	}

	// Pre-flight secret scan — surface a clear security error instead of
	// the generic "Could not reach server" the inner fetch returns when it
	// silently nulls out on a secret match.
	const secretScan = scanForSecrets(url);
	if (secretScan.found) return blockedSecretResult(url, secretScan.matches);

	// GitHub pipeline — extractor handles github.com URLs via API/smartFetch.
	// Try the compiled .js first (production runtime), fall back to the .ts
	// source (Node 24 native strip-types for the test runner). Either way,
	// the dynamic import resolves to the same pullGitHub function.
	let ghPipeline: ((u: string) => Promise<PullResult | null>) | null = null;
	try {
		const mod = await import("./github-pipeline.js");
		ghPipeline = mod.pullGitHub;
	} catch {
		try {
			const mod = await import("./github-pipeline.ts");
			ghPipeline = mod.pullGitHub;
		} catch {
			ghPipeline = null;
		}
	}
	if (ghPipeline) {
		const gh = await ghPipeline(url);
		if (gh) return finalizePullResult(gh, redirectNotice);
	}

	const binPeek = await deps.fetchBuffer(url, opts);
	if (binPeek && binPeek.status < 400) {
		const headBytes = binPeek.buffer.subarray(0, 1024);
		// A PDF is a PDF by its magic bytes, not by its extension: arXiv serves the
		// paper at `/pdf/2005.11401` with no `.pdf` suffix, so the extension test
		// alone fell through to the download branch and the caller got a file path
		// instead of the text it asked for (issue #165 F9). Reuses the shared
		// signature already used by the content-type path.
		const isPdf =
			url.toLowerCase().endsWith(".pdf") ||
			binarySignature(headBytes) === "pdf";
		if (isPdf) {
			const pdf = await extractPDF(binPeek.buffer, url);
			if (pdf) return finalizePullResult(pdf, redirectNotice);
			const dl = await downloadToTemp(binPeek.buffer, "application/pdf", "", url);
			return finalizePullResult(dl, redirectNotice);
		}

		const isBinary =
			headBytes.includes(0) ||
			headBytes.toString("utf8").replace(/[\x20-\x7E\n\r\t]/g, "").length >
				headBytes.length * 0.3;
		if (isBinary) {
			const dl = await downloadToTemp(binPeek.buffer, "", "", url);
			return finalizePullResult(dl, redirectNotice);
		}
	} else if (!binPeek) {
		const info: FetchErrorInfo = {
			message: "Could not reach server",
			code: "network_error",
			phase: "connecting",
			retryable: true,
		};
		const fetchError = createFetchError("connect_error", info.message, {
			url,
			phase: "connecting",
			mode: opts?.mode,
		});
		return {
			ok: false,
			url,
			error: formatErrorInfo(info),
			errorInfo: info,
			fetchError,
		};
	}

	let res = await deps.smartFetch(url, {
		...opts,
		headers: {
			Accept:
				"text/html,application/xhtml+xml,application/json;q=0.9,text/markdown;q=0.8,*/*;q=0.7",
			...opts?.headers,
		},
	});
	// Capture ETag / Last-Modified for HTTP revalidation (issue #46).
	// Uses a module-level side channel so the validators are available to
	// webfetch.ts without threading them through every return path below.
	if (res && res.status < 400) {
		captureResponseValidators(res.url, res.headers);
	}
	if (!res) {
		const info: FetchErrorInfo = {
			message: "Server unreachable or request failed after retries",
			code: "network_error",
			phase: "loading",
			retryable: true,
		};
		const fetchError = createFetchError("connect_error", info.message, {
			url,
			phase: "downloading",
			mode: opts?.mode,
		});
		return {
			ok: false,
			url,
			error: formatErrorInfo(info),
			errorInfo: info,
			fetchError,
		};
	}
	let waybackText: string | undefined;
	let waybackFinalUrl: string | undefined;
	if (res.status >= 400) {
		const snippet4096 = res.text.slice(0, 4096).toLowerCase();
		const isCf403 =
			res.status === 403 &&
			(res.headers.get("cf-mitigated") === "challenge" ||
				snippet4096.includes("just a moment") ||
				snippet4096.includes("cf-chl-bypass"));
		if (isCf403) {
			const cfRes = await deps.smartFetch(url, {
				...opts,
				headers: {
					Accept:
						"text/html,application/xhtml+xml,application/json;q=0.9,text/markdown;q=0.8,*/*;q=0.7",
					"User-Agent":
						"Mozilla/5.0 (compatible; OpenCode/1.0; +https://opencode.ai)",
					...opts?.headers,
				},
			});
			if (cfRes && cfRes.status < 400) {
				res = cfRes;
			}
		}
		// 404 → Wayback auto-fallback (unsloth adoption). Archival retrieval
		// of a dead page — legitimate fallback, distinct from the opt-in
		// paywall bypass chain. Runs after the Cloudflare retry (which may
		// still rescue the original) and before the error return.
		let waybackNotice: string | undefined;
		if (res.status === 404) {
			const archived = await tryArchiveOrgFetch(url, { proxy: opts?.proxy });
			if (archived?.text) {
				const snapshotDate = waybackSnapshotDate(archived.finalUrl);
				waybackNotice = `> 📼 Served from the Wayback Machine${snapshotDate ? ` (snapshot ${snapshotDate})` : ""} — the original returned HTTP 404.`;
				waybackText = archived.text;
				waybackFinalUrl = archived.finalUrl;
				redirectNotice = waybackNotice + (redirectNotice ? `\n\n${redirectNotice}` : "");
			}
		}
		// The error is returned only when the response is still failed AND the
		// Wayback fallback did not rescue it. The status re-check also fixes
		// the cf403-retry flow: a cleared challenge used to fall through to
		// "Server responded with HTTP 200" as an error, discarding the body.
		if (res.status >= 400 && !waybackNotice) {
			const httpInfo: FetchErrorInfo = {
				message: `Server responded with HTTP ${res.status}`,
				code: "http_error",
				phase: "loading",
				retryable: res.status >= 500 || res.status === 429,
				statusCode: res.status,
			};
			const fetchError = createFetchError("http_error", httpInfo.message, {
				url,
				finalUrl: res.url,
				phase: "headers",
				statusCode: res.status,
				mimeType: res.headers.get("content-type") ?? undefined,
				downloadedBytes: res.downloadedBytes,
				contentLength: res.contentLength ?? undefined,
				elapsedMs: res.elapsedMs,
				mode: opts?.mode,
			});
			return {
				ok: false,
				url,
				error: formatErrorInfo(httpInfo),
				errorInfo: httpInfo,
				fetchError,
			};
		}
	}

	const text = waybackText ?? res.text;
	const finalUrl = waybackFinalUrl ?? res.url;
	const ct = waybackText ? "text/html" : (res.headers.get("content-type") ?? "");

	// The cross-host redirect check is skipped for Wayback results: the
	// wayback notice already explains the web.archive.org provenance, and
	// the redirect warning would both mislead and overwrite it.
	try {
		const origHost = new URL(url).hostname;
		const finalHost = new URL(finalUrl).hostname;
		if (origHost !== finalHost && !waybackText) {
			redirectNotice = `> ⚠️ Cross-host redirect detected: \`${url}\` → \`${finalUrl}\``;
		}
	} catch {
		/* ignore */
	}

	if (ct.includes("application/pdf")) {
		const bin = await deps.fetchBuffer(url, opts);
		if (bin) {
			const pdf = await extractPDF(bin.buffer, url);
			if (pdf) return finalizePullResult(pdf);
			const dl = await downloadToTemp(
				bin.buffer,
				ct,
				res.headers.get("content-disposition") ?? "",
				url,
			);
			return finalizePullResult(dl, redirectNotice);
		}
	}

	if (isJsonContentType(ct) || isLikelyJsonBody(text)) {
		return finalizePullResult(formatJsonContent(text, finalUrl), redirectNotice);
	}

	if (ct.includes("text/plain") || ct.includes("text/markdown")) {
		let titleFromUrl = "";
		try {
			titleFromUrl = new URL(finalUrl).pathname.split("/").pop() || finalUrl;
		} catch {
			titleFromUrl = finalUrl;
		}
		const title = text.match(/^#\s+(.+)$/m)?.[1]?.trim() || titleFromUrl;
		if (MARKDOWN_SIGNAL.test(text) || ct.includes("text/markdown")) {
			return finalizePullResult(
				{ ok: true, url: finalUrl, title, content: text },
				redirectNotice,
			);
		}
		const truncated =
			text.length > 50000 ? text.slice(0, 50000) + "\n\n[... truncated]" : text;
		return finalizePullResult(
			{
				ok: true,
				url: finalUrl,
				title,
				content: "```\n" + truncated + "\n```",
			},
			redirectNotice,
		);
	}

	if (ct.includes("text/html")) {
		const redirected = await maybeFollowClientRedirect(
			text,
			finalUrl,
			opts,
			_redirectCount,
			deps,
		);
		if (redirected) return redirected;
	}

	return runHtmlPipeline(text, finalUrl, url, opts, redirectNotice, deps);
}

// ─── Enhanced pull page with verticals, bot detection, modes ─------

async function pullPageEnhancedInner(
	url: string,
	opts?: FetchOpts,
	_redirectCount = 0,
	deps: PipelineDeps = runtimePipelineDeps,
): Promise<PullResult> {
	// Pre-flight secret scan — surface a clear security error before any
	// fetch path runs (vertical extractors call smartFetch directly).
	const secretScan = scanForSecrets(url);
	if (secretScan.found) return blockedSecretResult(url, secretScan.matches);

	const mode = opts?.mode ?? "auto";

	const vertical = await runVerticalExtractor(
		url,
		async (u) => {
			const r = await deps.smartFetch(u, {
				...opts,
				headers: { Accept: "application/json", ...opts?.headers },
			});
			if (!r || r.status >= 400) return null;
			try {
				return JSON.parse(r.text);
			} catch {
				return null;
			}
		},
		async (u) => {
			const r = await deps.smartFetch(u, opts);
			if (!r || r.status >= 400) return null;
			return r.text;
		},
		async (u) => {
			const r = await deps.smartFetch(u, opts);
			if (!r || r.status >= 400) return null;
			return r.text;
		},
	);
	if (vertical) {
		// Honor vertical.ok — a vertical that returns ok:false (e.g. Reddit's
		// .json endpoint blocked, YouTube transcript unavailable) is signaling
		// a real error, not "this extractor doesn't apply". Fall through to
		// the regular HTML pipeline if the vertical failed and there's an
		// error message to surface.
		if (vertical.ok) {
			return finalizePullResult({
				ok: true,
				url,
				title: vertical.title,
				content: `> via ${findVerticalExtractor(url) ?? "vertical extractor"}\n\n${vertical.content}`,
			});
		}
		// Vertical reported a structured error. Surface it as a result so the
		// user gets a clear explanation (e.g. "Reddit blocked our network")
		// instead of an empty body or a generic 403 from the HTML fallback.
		if (vertical.error) {
			return {
				ok: false,
				url,
				title: vertical.title,
				error: vertical.error,
				errorInfo: {
					message: vertical.error,
					code: "http_error",
					phase: "loading",
					retryable: false,
				},
			};
		}
		// No error message — fall through to the regular HTML pipeline.
	}

	if (mode === "fast" || mode === "auto" || mode === "fingerprint") {
		const result = await pullPage(url, opts, _redirectCount, undefined, deps);

		// Paywall bypass — also triggers on 403/401 from known paywall
		// sites, even when the server returned no body for detectPaywall
		// to analyze (hard paywalls like NYT, WSJ, FT block before any
		// content is served). Generic 403s on unknown sites are NOT
		// treated as paywalls — only sites with a known strategy.
		if (opts?.bypass && !result.ok && result.errorInfo?.statusCode) {
			const status = result.errorInfo.statusCode;
			if (status === 403 || status === 401) {
				const knownStrategy = isKnownPaywallSite(url) ? findStrategy(url) : null;
				if (knownStrategy) {
					debug(
						"paywall",
						`${safeHostname(url)}: hard ${status} from known paywall site, triggering bypass strategy chain: ${knownStrategy.steps.join(" → ")}`,
					);
					const bypassed = await bypassUrl(url, {
						browser: opts.browser,
						os: opts.os,
						proxy: opts.proxy,
						wreqSession: opts.wreqSession,
						browserPool: opts.browserPool,
						strategies: opts.bypassStrategies,
						onProgress: (msg) => debug("paywall", msg),
					});
					const hardReprocessed = await reprocessViaBypass(
						url,
						opts,
						_redirectCount,
						bypassed,
						`> Hard paywall detected (HTTP ${status}) — bypassed via ${bypassed?.strategy ?? "?"}`,
						deps,
					);
					if (hardReprocessed) return hardReprocessed;
				}
			}
		}

		if (result.ok && result.content) {
			// Paywall bypass — runs before bot-block detection since
			// some paywall pages also trip generic bot markers
			// (e.g. "checking your browser" from Cloudflare's
			// metered paywall challenge).
			if (opts?.bypass) {
				const paywallCheck = detectPaywall(result.content);
				if (paywallCheck.paywalled) {
					debug(
						"paywall",
						`${safeHostname(url)}: ${paywallCheck.matchedMarkers.length} markers (${Math.round(paywallCheck.confidence * 100)}% confidence, vendor=${paywallCheck.vendor ?? "?"})`,
					);
					const bypassed = await bypassUrl(url, {
						browser: opts.browser,
						os: opts.os,
						proxy: opts.proxy,
						wreqSession: opts.wreqSession,
						browserPool: opts.browserPool,
						strategies: opts.bypassStrategies,
						onProgress: (msg) => debug("paywall", msg),
					});
					const markerReprocessed = await reprocessViaBypass(
						url,
						opts,
						_redirectCount,
						bypassed,
						`> Bypassed via ${bypassed?.strategy ?? "?"} (${Math.round((1 - (bypassed?.paywall?.confidence ?? 0)) * 100)}% clean)`,
						deps,
					);
					if (markerReprocessed) return markerReprocessed;
					debug(
						"paywall",
						`${safeHostname(url)}: bypass via ${bypassed?.strategy ?? "?"} ${bypassed?.paywall?.paywalled ? "still paywalled" : "did not return text"} — strategies exhausted`,
					);
					// Bypass failed — fall through and return the
					// paywalled result with a clear notice
					return finalizePullResult({
						...result,
						content: `> ⚠️ Paywall detected (${paywallCheck.matchedMarkers.slice(0, 3).join(", ")}${paywallCheck.matchedMarkers.length > 3 ? "…" : ""}) — bypass strategies exhausted\n\n${result.content}`,
					});
				}
			}

			const botCheck = stoppedByGoogle(result.url ?? url)
				? GOOGLE_LINK_CHECK
				: detectBotBlock(result.content);
			if (botCheck.blocked) {
				if (mode === "auto" && botCheck.retryable) {
					const fallbackBrowsers = ["firefox_147", "safari_26", "edge_145"];
					for (const fb of fallbackBrowsers) {
						const fbResult = await pullPage(
							url,
							{ ...opts, browser: fb },
							_redirectCount,
							undefined,
							deps,
						);
						if (fbResult.ok && fbResult.content) {
							const fbBotCheck = detectBotBlock(fbResult.content);
							if (!fbBotCheck.blocked) {
								return fbResult;
							}
						}
					}
					const rendered: { status: number; url?: string } = { status: 0 };
					const pwHtml = await deps.fetchWithPlaywright(
						url,
						opts?.browserPool,
						opts?.wreqSession,
						undefined,
						rendered,
						opts?.timeoutMs,
					);
					if (pwHtml) {
						const pwResult = await pullPage(
							url,
							opts,
							_redirectCount,
							pwHtml,
							deps,
							rendered.url ?? url,
						);
						if (pwResult.ok && pwResult.content) {
							const pwBotCheck = detectBotBlock(pwResult.content);
							if (!pwBotCheck.blocked) {
								return pwResult;
							}
						}
					}
				}
				return blockedResult(url, botCheck);
			}

			if (result.content.length < 5000) {
				const islands = extractDataIslands(result.content);
				if (islands.found && islands.markdown) {
					return finalizePullResult({
						...result,
						content: `> Data islands recovered from: ${islands.islands.map((i) => i.source).join(", ")}\n\n${islands.markdown}`,
					});
				}
			}
		}

		return result;
	}

	if (mode === "browser") {
		const rendered: { status: number; url?: string } = { status: 0 };
		const pwHtml = await deps.fetchWithPlaywright(
			url,
			opts?.browserPool,
			undefined,
			undefined,
			rendered,
			opts?.timeoutMs,
		);
		if (pwHtml) {
			return pullPage(
				url,
				opts,
				_redirectCount,
				pwHtml,
				deps,
				rendered.url ?? url,
			);
		}
		const pwInfo: FetchErrorInfo = {
			message: "Playwright browser rendering failed",
			code: "processing_error",
			phase: "loading",
			retryable: false,
		};
		return {
			ok: false,
			url,
			error: formatErrorInfo(pwInfo),
			errorInfo: pwInfo,
		};
	}

	return pullPage(url, opts, _redirectCount, undefined, deps);
}

/**
 * Stale-on-failure wrapper (unsloth adoption): when the full pipeline fails
 * with a hard network error and the session store holds a copy of the page,
 * degrade to the cached content (clearly marked) instead of a bare error.
 * Only the rich fetchError taxonomy drives eligibility — errorInfo-only
 * failures (vertical extractor errors, bot blocks) stay hard. Validation and
 * block failures never serve stale (see serveStaleIfAvailable). The cached
 * body was already finalizePullResult-wrapped (UNTRUSTED markers, injection
 * action) when first fetched, so it is served back as stored — no re-wrap.
 */
export async function pullPageEnhanced(
	url: string,
	opts?: FetchOpts,
	_redirectCount = 0,
	deps: PipelineDeps = runtimePipelineDeps,
): Promise<PullResult> {
	const result = await pullPageEnhancedInner(url, opts, _redirectCount, deps);
	// The steps above are best effort: one that a cancel cut short reads as "no
	// better text". Callers save what they get here, so a cancel must not pass for it.
	throwIfAborted();
	if (!result.ok && result.fetchError) {
		const stale = serveStaleIfAvailable(url, result.fetchError);
		if (stale) return stale;
	}
	return result;
}
