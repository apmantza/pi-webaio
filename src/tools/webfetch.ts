import { TOOL_METADATA } from "./lazy.ts";
import {
	contentBudget,
	failed,
	succeeded,
	toolErrorFrom,
	type ToolError,
	InvalidArgumentsError,
} from "./tool-result.ts";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { MAX_PREVIEW_CHARS, pullPageEnhanced } from "../content.ts";
import { compileContextPackage } from "../context-package.ts";
import {
	chunkMarkdown,
	DEFAULT_OVERLAP_TOKENS,
	formatChunksText,
	type Chunk,
} from "../chunker.ts";
import { fetchTinyfish, tinyfishAvailable } from "../tinyfish.ts";
import { fetchFirecrawl } from "../firecrawl.ts";
import { fetchParallel, parallelAvailable } from "../parallel.ts";
import { DEFAULT_OS, getLatestChromeProfile, smartFetch } from "../fetch.ts";
import {
	aiSummaryAvailable,
	ensureChrome,
	summarizeUrl,
} from "../google-ai.ts";
import {
	extractInteractables,
	formatInteractablesSection,
} from "../interactive-elements.ts";
import {
	inspectHiddenContent,
	type HiddenItem,
} from "../hidden-content.ts";
import { pruneMarkdown, applyTokenBudget, trimToTokenBudget } from "../prune-markdown.ts";
import { createBM25Scorer } from "../bm25.ts";
import {
	formatMultiSourceAnswer,
	rankChunksAcrossSources,
	truncateVisible,
	type RankedChunk,
} from "../multi-answer.ts";
import {
	extractOutline,
	renderOutlineText,
	selectFrugalSection,
	splitSections,
} from "../outline.ts";
import {
	BASE_TEMP,
	focusedSummaryAnnotation,
	getSearchContext,
	getStoredContent,
	peekStoredContent,
	shouldInjectSearchContext,
	storeContent,
	summaryCache,
	summaryCacheKey,
} from "../session-store.ts";
import { storeResult } from "../storage.ts";
import {
	attachValidators,
	buildConditionalHeaders,
	drainCapturedValidators,
	extractValidators,
	getRevalidationCandidate,
	refreshEntryOnNotModified,
} from "../http-validators.ts";
import { diffContent } from "../content-diff.ts";
import { contentHashShort } from "../content-hash.ts";
import { estimateTokens } from "../token-count.ts";
import type { ScrapeMode } from "../types.ts";
import {
	applyFormat,
	createCallComponent,
	createProgressComponent,
	createResultComponent,
	type FetchItemProgress,
	SPINNER_INTERVAL_MS,
	type WebfetchDetails,
} from "./render-result.ts";
import {
	buildUserFacingFetchErrorSummary,
	classifyError,
	createFetchError,
	type FetchError,
	type FetchErrorCode,
	type FetchPhase,
	fetchErrorFromStatus,
	fetchErrorInfoFromUnknown,
	isFetchError,
	suggestRetryTimeoutMs,
} from "./fetch-error.ts";
import {
	contentBudgetForFraming,
	frontmatter,
	normalizeFetchTarget,
	runInBatches,
	safeResolveInBaseTemp,
	summarizeResults,
} from "./utils.ts";
import { withCallSignal } from "../call-context.ts";
import { stripWrapper } from "../markdown-frontmatter.ts";
import { queryIndex } from "../webquery-index.ts";
import { resolveCorpusDir } from "./webquery.ts";

/** What a keyed provider's failure means for the page that was asked for. */
function providerFailure(url: string, error: string, status?: number) {
	return {
		ok: false,
		url,
		error,
		...(status === undefined
			? {}
			: { fetchError: fetchErrorFromStatus(status, error, url) }),
	};
}

// ─── P1 batch defensive backstops ──────────────────────────────────
// The per-URL handler below wraps pullPageEnhanced in a try/catch so one
// URL's throw cannot reject runInBatches' bare Promise.all and abort the
// whole batch. These two pure helpers are the second line of defense the
// observability audit (docs/observability-gaps.md, P1) recommended on top
// of that fix:
//
//  (a) backfillMissingResults — after runInBatches resolves, guarantee one
//      result slot per target so the rendered "Fetched N/M" count can never
//      silently under-report a dropped URL.
//  (b) detectErrorMisattribution — flag an error line whose message names a
//      *different* http(s) URL than the result it is rendered against, so
//      the render loop can label the mismatch instead of misleading the
//      reader.
//
// Both are pure and side-effect free so they can be unit-tested offline
// (tests/obs-small-wins.test.mjs).

/** Minimal shape every batch result slot shares. */
interface BatchResultSlot {
	ok: boolean;
	url?: string;
	error?: string;
}

/**
 * P1(a): guarantee one result per target. Any missing/undefined slot (a URL
 * dropped by an internal error before it could be recorded as ok or error)
 * is replaced with an explicit "no result recorded" error item, so the
 * rendered count can never lie. The returned array always has exactly
 * `targets.length` entries, positionally aligned with `targets`.
 */
export function backfillMissingResults<T extends BatchResultSlot>(
	results: ReadonlyArray<T | undefined | null>,
	targets: ReadonlyArray<string>,
): T[] {
	const out: T[] = [];
	for (let i = 0; i < targets.length; i++) {
		const r = results[i];
		if (r == null) {
			out.push({
				ok: false,
				url: targets[i],
				error: "no result recorded (internal error)",
			} as T);
		} else {
			out.push(r);
		}
	}
	return out;
}

/** Matches http(s) URLs embedded in free text. */
const ERROR_URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;

/**
 * P1(b): detect a mis-attributed error. Returns true when `errorText`
 * references an http(s) URL that is different from `url` — the audit
 * reproduced a batch case where an error line named one URL but carried
 * another URL's message. Callers use this to label the mismatch explicitly
 * rather than render a misleading `✗ <url>: <other url's error>` line.
 *
 * Pure. Returns false when the text carries no URL, or every URL it carries
 * matches `url` (compared case-insensitively, treating http and https as
 * equivalent — the tool auto-upgrades http→https, so a blocked `http://` URL's
 * error legitimately names its `https://` form — and ignoring trailing slashes
 * and sentence punctuation).
 */
export function detectErrorMisattribution(
	url: string | undefined,
	errorText: string | undefined,
): boolean {
	if (!url || !errorText) return false;
	const norm = (u: string): string =>
		u
			.toLowerCase()
			.replace(/^https?:\/\//, "") // http == https (auto-upgrade)
			.replace(/[/.,;:!?]+$/, ""); // trailing slash + punctuation
	const target = norm(url);
	const mentioned = errorText.match(ERROR_URL_RE);
	if (!mentioned) return false;
	return mentioned.some((m) => norm(m) !== target);
}

/**
 * Build a deterministic fallback summary from markdown content.
 *
 * Used when AI summarization (Google AI Mode) is unavailable or fails.
 * Output is truncated to MAX_PREVIEW_CHARS.
 *
 * @internal Exported for unit tests only. Not part of the public API.
 */

// Cap the input size to avoid blocking the event loop on multi-MB
// markdown pages. 50KB is plenty for a meaningful summary; anything
// beyond that we'd be reading off-screen anyway.
const MAX_SUMMARY_INPUT_CHARS = 50_000;

// CommonMark headings H1-H6 with required space (e.g. "## Section").
const HEADING_RE = /^#{1,6}\s/;

// First sentence of a body line. Minimum 5 chars to skip labels like
// "Hi." (3 chars) and "OK." (3 chars), while still capturing short
// sentences like "Tap Continue." (13 chars) and "Done." (5 chars).
const FIRST_SENTENCE_RE = /^(.{5,120}?)[.!?](\s|$)/;

// ─── Local-knowledge pre-check (F8) ───────────────────────────────────
// Opt-in check run before a live fetch: is the topic/URL already covered
// by a locally-pulled aio-webpull corpus? Reuses the same corpus resolution
// (resolveCorpusDir) and BM25 query primitive (queryIndex) as aio-webquery
// so nothing is duplicated. Fully isolated — when `localCheck` is absent the
// fetch path is byte-for-byte unchanged.

/** One local corpus hit surfaced in the fetch result. */
interface LocalKnowledgeHit {
	score: number;
	file: string;
	url: string;
	heading: string;
}

/** Shape of `details.localKnowledge` when the pre-check finds coverage. */
interface LocalKnowledge {
	checked: true;
	/** Absolute corpus directory that was searched. */
	corpusDir: string;
	/** The query text actually searched. */
	query: string;
	/** Whether the query came from the fetch's `query` param or the URL. */
	source: "query" | "url";
	matchCount: number;
	chunkCount: number;
	hits: LocalKnowledgeHit[];
}

/** Default number of local hits to surface in the pre-check. */
const LOCAL_PRECHECK_TOP_K = 3;

/**
 * Search the pulled corpus for the first target's hostname for content
 * matching the fetch's `query` (or a query derived from the URL path when
 * no explicit query is given). Returns `undefined` when there is no corpus,
 * nothing matches, or the target URL cannot be parsed — i.e. a no-op that
 * leaves the fetch result untouched.
 *
 * @internal Exported for unit tests only. Not part of the public API.
 */
export async function runLocalKnowledgePreCheck(
	targets: string[],
	query: string | undefined,
	topK: number = LOCAL_PRECHECK_TOP_K,
): Promise<LocalKnowledge | undefined> {
	const first = targets[0];
	if (!first) return undefined;

	let hostname: string;
	let urlDerivedQuery: string;
	try {
		const guard = normalizeFetchTarget(first);
		if (!guard.ok) return undefined;
		const u = guard.parsed;
		hostname = u.hostname;
		const pathTokens = u.pathname.split(/[/._-]+/).filter(Boolean);
		urlDerivedQuery = [hostname, ...pathTokens].join(" ");
	} catch {
		return undefined;
	}
	if (!hostname) return undefined;

	const trimmedQuery = query?.trim();
	const searchText = trimmedQuery ? trimmedQuery : urlDerivedQuery;
	if (!searchText) return undefined;

	// Corpora live under the web-aio cache dir / <hostname> (aio-webpull's
	// default layout); resolveCorpusDir(hostname) targets exactly that directory.
	const corpusDir = resolveCorpusDir(hostname);

	let result: Awaited<ReturnType<typeof queryIndex>>;
	try {
		result = await queryIndex(corpusDir, searchText, topK);
	} catch {
		return undefined;
	}
	if (!result.ok || result.hits.length === 0) return undefined;

	return {
		checked: true,
		corpusDir,
		query: searchText,
		source: trimmedQuery ? "query" : "url",
		matchCount: result.hits.length,
		chunkCount: result.chunkCount,
		hits: result.hits.map((h) => ({
			score: Math.round(h.score * 1000) / 1000,
			file: h.file,
			url: h.url,
			heading: h.heading,
		})),
	};
}

/**
 * Render a short agent-visible note for a pre-check result. Returns an empty
 * string when there is nothing to report, so appending it to the fetch output
 * is byte-for-byte invisible when the pre-check is off or finds nothing.
 */
function formatLocalKnowledgeNote(lk: LocalKnowledge | undefined): string {
	if (!lk) return "";
	const top = lk.hits[0];
	const topDesc = top
		? `${top.file}${top.heading ? ` › ${top.heading}` : ""}${top.url ? ` (${top.url})` : ""} score=${top.score}`
		: "";
	return (
		`\n\n[Local knowledge pre-check: ${lk.matchCount} relevant chunk(s) of ${lk.chunkCount} ` +
		`already pulled locally in ${lk.corpusDir} for "${lk.query}". ` +
		`Top hit: ${topDesc}. Consider aio-webquery (or reading the local file) ` +
		`before/instead of a live fetch.]`
	);
}

export function buildDeterministicSummary(content: string): string {
	const trimmedInput = content.slice(0, MAX_SUMMARY_INPUT_CHARS);
	const lines = trimmedInput.split("\n");
	const out: string[] = [];
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		if (HEADING_RE.test(trimmed)) {
			out.push(trimmed);
			continue;
		}
		if (out.length > 0 && !HEADING_RE.test(out[out.length - 1])) {
			continue;
		}
		const firstSentence = trimmed.match(FIRST_SENTENCE_RE);
		if (firstSentence) {
			out.push(`${firstSentence[1]}.`);
		}
	}
	return out.join("\n\n").slice(0, MAX_PREVIEW_CHARS);
}

function parseJsonCandidate(value: string): unknown | null {
	try {
		return JSON.parse(value);
	} catch {
		return null;
	}
}

function extractJsonPayload(body: string): unknown | null {
	let trimmed = body.trim();
	const wrapper = parseJsonCandidate(trimmed);
	if (
		wrapper &&
		typeof wrapper === "object" &&
		!Array.isArray(wrapper) &&
		"content" in wrapper &&
		"contentLength" in wrapper &&
		typeof (wrapper as { content?: unknown }).content === "string"
	) {
		trimmed = (wrapper as { content: string }).content.trim();
	}

	// Shared parser: the local copy of this was LF-only, so a CRLF page never had
	// its frontmatter/markers stripped and JSON detection missed it (issue #165 F21).
	trimmed = stripWrapper(trimmed).trim();

	const fenced = trimmed.match(/^```json\s*\n([\s\S]*?)\n```\s*$/i);
	if (fenced) return parseJsonCandidate(fenced[1]!.trim());
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		return parseJsonCandidate(trimmed);
	}
	return null;
}

function describeJsonPayload(payload: unknown): string[] {
	if (Array.isArray(payload)) {
		return [
			`JSON array: ${payload.length} item${payload.length === 1 ? "" : "s"}`,
		];
	}
	if (!payload || typeof payload !== "object") {
		return [`JSON ${typeof payload}`];
	}

	const obj = payload as Record<string, unknown>;
	const keys = Object.keys(obj);
	const visibleKeys = keys.slice(0, 12);
	const lines = [
		`JSON object: ${keys.length} top-level key${keys.length === 1 ? "" : "s"}`,
		`Keys: ${visibleKeys.join(", ")}${keys.length > visibleKeys.length ? ", …" : ""}`,
	];

	for (const key of keys.slice(0, 6)) {
		const value = obj[key];
		if (Array.isArray(value)) {
			lines.push(`- ${key}: ${value.length} item${value.length === 1 ? "" : "s"}`);
		} else if (value && typeof value === "object") {
			const nestedKeys = Object.keys(value as Record<string, unknown>);
			lines.push(
				`- ${key}: object (${nestedKeys.slice(0, 5).join(", ")}${nestedKeys.length > 5 ? ", …" : ""})`,
			);
		} else {
			lines.push(`- ${key}: ${value === null ? "null" : typeof value}`);
		}
	}
	return lines;
}

export function buildCompactJsonPreview(
	body: string,
	options: { outPath?: string; responseId?: string; length?: number } = {},
): string | null {
	const payload = extractJsonPayload(body);
	if (payload === null) return null;

	const length = options.length ?? body.length;
	const lines = [
		`JSON payload omitted from chat (${length} chars).`,
		...describeJsonPayload(payload),
	];
	if (options.outPath) {
		lines.push(`Full markdown saved to: ${options.outPath}`);
	}
	if (options.responseId) {
		lines.push(`Full result ID: ${options.responseId}`);
	}
	return lines.join("\n");
}

/**
 * Compute RAG chunks for a single markdown result, if requested.
 * Returns undefined if chunks are not requested, the body is
 * empty, or chunking fails. Errors are pushed to the caller-
 * provided `errors` array as generic messages (no internal
 * details leak to users). Full error is logged for debugging.
 */
export function maybeChunkMarkdown(
	body: string | undefined,
	params: {
		chunks?: boolean;
		maxTokens?: number;
		overlapTokens?: number;
		prune?: number;
		budgetTokens?: number;
		query?: string;
	},
	errors: string[],
): Chunk[] | undefined {
	if (!params.chunks || !body) return undefined;
	try {
		// Issue #171 follow-up (CodeRabbit on #172): the three call sites all pass
		// the FULL result body, so with `prune` + `chunks` set together the returned
		// chunk list was generated from the unpruned page and the requested output
		// reduction was bypassed by the largest part of the output. Chunks are
		// returned, so `prune` bounds them — same display-only seam as the preview,
		// so the two cannot disagree about what "bounded" means.
		const display = splitPrunedDisplay(
			body,
			params.prune,
			params.query,
		).returned;
		// `budgetTokens` is documented as a hard ceiling on what the agent is
		// handed, and `details.chunks` is handed back too — bounding only `prune`
		// left the larger returned surface unbudgeted (review round 4).
		const source = splitPrunedDisplay(
			display,
			params.budgetTokens,
			params.query,
		).returned;
		const result = chunkMarkdown(source, {
			maxTokens: params.maxTokens,
			overlapTokens: params.overlapTokens,
		});
		// Bounding the SOURCE is not sufficient: `chunkMarkdown` re-adds up to
		// `overlapTokens` to every chunk AFTER the split, so a small `maxTokens`
		// re-inflates the total (measured: 436 tokens against budgetTokens=300 at
		// maxTokens=10). Cap the produced surface, keeping at least one chunk so a
		// tiny budget still returns the head of the page rather than nothing.
		if (params.budgetTokens && params.budgetTokens > 0 && result.length > 0) {
			let used = 0;
			let keep = 0;
			for (const chunk of result) {
				used += estimateTokens(chunk.text);
				if (used > params.budgetTokens) break;
				keep++;
			}
			if (keep === 0) keep = 1;
			return result.slice(0, keep);
		}
		return result.length > 0 ? result : undefined;
	} catch {
		errors.push("chunking failed for this result");
		return undefined;
	}
}

/**
 * Bound a body for DISPLAY, honouring the format contract.
 *
 * `pruneMarkdown` is a MARKDOWN pruner: trimming serialized JSON or raw HTML
 * mid-structure yields an unusable artifact, which is the same reason
 * `budgetTokens` is documented as markdown-only. An absent format is the default
 * markdown path.
 *
 * This is the single seam for that rule. The batch projection and the single-URL
 * preview previously each had their own copy of the check, which is exactly how
 * the batch path ended up guarding non-markdown while the single path kept
 * corrupting it (issue #172 review, P1).
 */
export function displayBodyForFormat(
	body: string,
	format: string | undefined,
	pruneTokens: number | undefined,
	query?: string,
): { pruned: boolean; returned: string } {
	if (format !== undefined && format !== "markdown") {
		return { pruned: false, returned: body };
	}
	return splitPrunedDisplay(body, pruneTokens, query);
}

/** Default number of top chunks returned in answer mode. */
export const DEFAULT_TOP_CHUNKS = 5;

/**
 * Whether the pre-fetch conditional-request revalidation path may run. With
 * `reveal: true` a 304 would reuse cached content with no HTML source, so the
 * hidden-content inspection could not run and would be mislabeled.
 */
export function shouldAttemptRevalidation(
	mode: string | undefined,
	revealEnabled: boolean,
): boolean {
	return mode !== "browser" && !revealEnabled;
}

/**
 * Which markdown the shared durable record (saved file, content cache, diff
 * baseline) receives. The reveal section is opt-in and response-only; storing
 * it would let a later ordinary fetch read a previous request's hidden report
 * from the cache. Non-markdown formats are never persisted here.
 */
export function persistedMarkdown(args: {
	revealEnabled: boolean;
	format: string;
	displayMarkdown: string;
	baseMarkdown: string;
}): string {
	return args.revealEnabled && args.format === "markdown"
		? args.baseMarkdown
		: args.displayMarkdown;
}

/**
 * UX11: resolve the fetch target list from the `url` + `urls` params.
 *
 * `url` accepts a single URL string OR an array of strings (additive). `urls`
 * is the array form and takes precedence when both are given (unchanged
 * behavior). Pure + side-effect free (unit-tested offline).
 */
export function resolveFetchTargets(
	urlParam: string | string[] | undefined,
	urls: string[] | undefined,
): string[] {
	let urlParamTargets: string[];
	if (Array.isArray(urlParam)) urlParamTargets = urlParam;
	else if (urlParam) urlParamTargets = [urlParam];
	else urlParamTargets = [];
	return urls ?? urlParamTargets;
}

/**
 * Apply query-focused answer mode to a markdown body.
 *
 * Chunks the markdown, scores each chunk by BM25 against the query,
 * selects the top-k highest-scoring chunks (breaking ties by document
 * position), re-orders them by original position, and prefixes each
 * with its heading breadcrumb. A footer notes how many sections were
 * omitted and that the full content is cached.
 *
 * Returns `undefined` when the body is empty, the query is empty, or
 * chunking yields no results so the caller can fall back to full content.
 *
 * @internal Exported for unit tests only.
 */
export function applyQueryAnswerMode(
	body: string,
	query: string,
	topK: number = DEFAULT_TOP_CHUNKS,
	chunkOptions: { maxTokens?: number; overlapTokens?: number } = {},
): string | undefined {
	if (!body || !query?.trim()) return undefined;

	let chunks: Chunk[];
	try {
		chunks = chunkMarkdown(body, chunkOptions);
	} catch {
		return undefined;
	}
	if (chunks.length === 0) return undefined;

	// Score all chunks in one pass (better IDF than scoring one at a time).
	const scorer = createBM25Scorer(query);
	const texts = chunks.map((c) => c.text);
	const scores = scorer.scoreAll(texts);

	// Pair each chunk with its score and original index.
	const scored = chunks.map((c, i) => ({ chunk: c, score: scores[i] ?? 0 }));

	// Select top-k by score; preserve document order among ties.
	const sorted = scored.slice().sort((a, b) => b.score - a.score);
	const topK_ = Math.max(1, Math.floor(topK));
	const selected = sorted.slice(0, topK_);

	// Re-sort selected chunks by original document position.
	selected.sort((a, b) => a.chunk.index - b.chunk.index);

	const omitted = chunks.length - selected.length;

	// Build a heading-breadcrumb for each chunk by scanning ALL chunks in
	// document order (not just the selected ones) to track heading context.
	// This correctly handles the case where the chunker splits a heading
	// into a separate chunk from its body text, and also handles overlap
	// prepending (which means chunk.text may not be verbatim in `body`).
	const HEADING_INLINE_RE = /^#{1,6}\s+(.+)/m;

	// Walk all chunks in order, tracking the last heading seen.
	const headingByIndex = new Map<number, string>();
	let currentHeadingCtx = "";
	for (const c of chunks) {
		const hm = c.text.match(HEADING_INLINE_RE);
		if (hm) currentHeadingCtx = hm[1]!.trim();
		headingByIndex.set(c.index, currentHeadingCtx);
	}

	// Issue #131: overlap is a SCORING aid. When two adjacent chunks are both
	// selected, the span the chunker prepended to the later one is the earlier
	// one's tail, so it would render twice. Trim only that recorded span, and only
	// when the previously displayed chunk actually ends with it — a legitimate
	// repeat (table headers, an intentional code-block repeat) is left intact.
	//
	// CodeRabbit (#172, thread 1) proposed ALSO requiring index adjacency. Rejected
	// after building the fixture it needed (three identical paragraphs, so
	// tail(N-1) === tail(N-2)) and failing to make the guard fail on any input.
	// `endsWith` is the load-bearing condition: when it matches, that span is
	// already on screen, so a coincidental match cannot hide anything from the
	// reader. An adjacency check would be mechanism with no reachable failure.
	const parts: string[] = [];
	let lastDisplayedBody = "";
	for (const { chunk } of selected) {
		let text = chunk.text;
		const prefix = chunk.overlapPrefix;
		if (prefix && lastDisplayedBody.endsWith(prefix)) {
			// `overlapPrefix` is the span itself; the chunker joined it with a blank
			// line, so the display copy drops the span plus that separator.
			text = text.slice(prefix.length).replace(/^\s+/, "");
		}
		const heading = headingByIndex.get(chunk.index) ?? "";
		const breadcrumb = heading ? `> **${heading}**\n\n` : "";
		parts.push(`${breadcrumb}${text}`);
		lastDisplayedBody = text;
	}

	const footer =
		omitted > 0
			? `\n\n---\n_${omitted} section${omitted === 1 ? "" : "s"} omitted. Full content cached — retrieve with aio-webcontent by URL._`
			: `\n\n---\n_Full content cached — retrieve with aio-webcontent by URL._`;

	return parts.join("\n\n---\n\n") + footer;
}

// ─── UX1/UX2/UX5/UX6: agent-facing output shaping ────────────────────
// The consumer of aio-webfetch is a coding AGENT, so these pure helpers
// optimize the RETURNED preview for low token waste ("see the shape before
// committing tokens"). They only ever change what is RETURNED — the full
// content is always saved to disk + cached by the worker before any of this
// runs, so no data is lost. Each helper re-wraps web-derived text in the
// [UNTRUSTED WEB CONTENT] markers (prompt-injection safety, non-negotiable).

/**
 * UX2 threshold: only apply the frugal (outline + top section) preview to
 * content longer than this. Below it the existing fixed-length teaser is
 * kept, so short/medium pages are byte-for-byte unchanged.
 */
export const FRUGAL_PREVIEW_THRESHOLD_CHARS = 6000;

/** Wrap web-derived display text in the prompt-injection safety markers. */
function wrapUntrusted(inner: string): string {
	return `[UNTRUSTED WEB CONTENT START]\n${inner}\n[UNTRUSTED WEB CONTENT END]`;
}

/**
 * UX1: build the outline-only display for `outline: true`. Returns a compact
 * heading outline (+ total word count + per-section word counts) instead of
 * the body, so the agent can see a page's shape and then fetch only the
 * section it wants. The full content is still saved/cached by the worker.
 *
 * @internal Exported for unit tests only.
 */
export function buildOutlineDisplay(
	markdown: string,
	opts: { url?: string } = {},
): string {
	const outline = extractOutline(markdown);
	const footer = opts.url
		? `Full content cached — fetch a section with aio-webfetch(query) or the whole page via aio-webcontent with URL: ${opts.url}`
		: "Full content cached — retrieve via aio-webcontent by URL";
	return `${wrapUntrusted(renderOutlineText(outline))}\n\n---\n_${footer}_`;
}

/**
 * UX2: build a frugal default preview for long content — the heading outline
 * plus the single largest section's body (truncated to `maxChars`) — instead
 * of a blind head-truncation. The footer keeps the "full content cached —
 * retrieve with aio-webcontent" contract.
 *
 * @internal Exported for unit tests only.
 */
export function buildFrugalPreview(
	markdown: string,
	opts: { url?: string; maxChars?: number } = {},
): string {
	const maxChars = opts.maxChars ?? MAX_PREVIEW_CHARS;
	const outline = extractOutline(markdown);
	const sections = splitSections(markdown);

	let sectionBlock = "";
	if (sections.length > 0) {
		// Fix 1: showcase the largest *content* section — skip low-value tail
		// sections (References, External links, …) and CSS/link-heavy bodies
		// that would otherwise win a naive largest-by-word-count pick.
		const top = selectFrugalSection(sections);
		if (top && top.body) {
			const excerpt =
				top.body.length > maxChars ? `${top.body.slice(0, maxChars)}…` : top.body;
			sectionBlock = `\n\n## ${top.text}\n\n${excerpt}`;
		}
	}

	const footer = opts.url
		? `Outline + largest section shown (${outline.totalWords} words total). Full content cached — retrieve via aio-webcontent with URL: ${opts.url}`
		: `Outline + largest section shown (${outline.totalWords} words total). Full content cached — retrieve via aio-webcontent by URL`;
	return `${wrapUntrusted(renderOutlineText(outline) + sectionBlock)}\n\n---\n_${footer}_`;
}

// Low-value YAML frontmatter fields dropped from the agent-visible preview
// (UX6). title + url are always kept; the full frontmatter still lands in the
// saved file. Matches the keys frontmatter() emits.
const LOW_VALUE_FRONTMATTER_KEYS =
	/^(author|published|site|language|word_count):/;

/**
 * UX6: trim low-value fields (author/published/site/language/word_count) from
 * a LEADING YAML frontmatter block, keeping title + url. No-op when there is
 * no leading frontmatter (e.g. outline/frugal/summary output). Only the
 * agent-visible preview is affected — the saved file keeps full frontmatter.
 *
 * @internal Exported for unit tests only.
 */
export function trimPreviewFrontmatter(markdown: string): string {
	const m = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
	if (!m) return markdown;
	const trimmedFm = m[1]!
		.split("\n")
		.filter((line) => !LOW_VALUE_FRONTMATTER_KEYS.test(line.trim()))
		.join("\n");
	const start = m.index ?? 0;
	return (
		markdown.slice(0, start) +
		`---\n${trimmedFm}\n---` +
		markdown.slice(start + m[0].length)
	);
}

/** Parts needed to compose the agent-visible single-result text. */
export interface FetchTextParts {
	formatLabel: string;
	title?: string;
	url?: string;
	format: string;
	/** Provenance metadata — rendered only when the page provides it. */
	author?: string;
	published?: string;
	site?: string;
	responseId?: string;
	/**
	 * UX5: whether to print a standalone `Response ID:` line. Defaults to
	 * false (de-emphasized) — the ID stays available in `details` and in the
	 * non-markdown format label.
	 */
	showResponseId?: boolean;
	chunkHeader?: string;
	displayContent: string;
	chunkBody?: string;
	chunkCount?: number;
	warning?: string;
}

/**
 * Compose the agent-visible text for a single successful result. Shared by
 * the answer-mode, outline-mode, and default paths so they stay consistent.
 *
 * @internal Exported for unit tests only.
 */
export function composeFetchText(parts: FetchTextParts): string {
	const lines: string[] = [
		parts.formatLabel,
		`\nTitle: ${parts.title}`,
		`URL: ${parts.url}`,
		`Format: ${parts.format}`,
	];
	// Provenance block: the extraction pipeline fills these from meta tags
	// when the page provides them; absent fields render nothing at all.
	if (parts.author) lines.push(`Author: ${parts.author}`);
	if (parts.published) lines.push(`Published: ${parts.published}`);
	if (parts.site) lines.push(`Site: ${parts.site}`);
	if (parts.showResponseId && parts.responseId) {
		lines.push(`Response ID: ${parts.responseId}`);
	}
	if (parts.chunkHeader) lines.push(`\n${parts.chunkHeader}`);
	lines.push("\n---\n", parts.displayContent);
	if (parts.chunkBody) {
		lines.push(
			[
				"\n\n---\n",
				`## Chunks (${parts.chunkCount ?? 0})\n`,
				parts.chunkBody,
			].join("\n"),
		);
	}
	if (parts.warning) lines.push(parts.warning);
	return lines.join("\n");
}

/**
 * Elide the middle of a string so it fits a token budget, keeping both ends.
 *
 * Used for the save-path line: the head (`✓ Fetched and saved to /tmp/…`) and the
 * tail (the filename) are what a reader actually scans for, and the authoritative
 * untruncated value is returned in `details.outPath`, so shortening the visible line
 * loses no information.
 */
function elideToTokenBudget(text: string, maxTokens: number): string {
	if (estimateTokens(text) <= maxTokens) return text;
	const headTokens = Math.max(4, Math.floor(maxTokens * 0.6));
	const tailTokens = Math.max(2, maxTokens - headTokens - 1);
	const head = trimToTokenBudget(text, headTokens);
	let tail = text.slice(Math.max(0, text.length - tailTokens * 4));
	// Snap to a line boundary so an elided label cannot start mid-sentence.
	const nl = tail.indexOf("\n");
	if (nl >= 0 && nl < tail.length - 1) tail = tail.slice(nl + 1);
	let guard = 0;
	while (estimateTokens(tail) > tailTokens && tail.length > 1 && guard < 20) {
		tail = tail.slice(Math.ceil(tail.length * 0.1));
		guard++;
	}
	return `${head}\n…${tail}`;
}

/**
 * Budget the body AND bound the framing, then compose what the agent receives.
 *
 * This is the whole boundary for a single fetched result, and both the answer-mode and
 * the default markdown path go through it so they cannot drift. It exists because
 * reserving framing out of the budget is not enough on its own: the fetch header can be
 * larger than the budget it is inside (a long page title plus a deep save path measured
 * 208 tokens of framing, so `budgetTokens: 100` came back at 209 with the body floored
 * at 1). `contentBudgetForFraming` can only shrink the body; it cannot shrink the
 * caller's header, exactly as documented on `fitHeaderToBudget` in webcontent (issue
 * #169, independent review dlg-4e01c1e1).
 *
 * The body keeps the larger share — at least 70%, never below 8 tokens — the same ratio
 * `fitHeaderToBudget` settled on after two wrong ratios were measured. Title is shortened
 * first (it is descriptive only), then the save-path line is elided in the middle.
 */
/**
 * Issue #171: `prune` is an OUTPUT knob. It bounds what the agent is handed and
 * must never touch the durable copy.
 *
 * The defect this exists to prevent: `prune` reassigned the one variable that fed
 * both `writeFile()`/`storeContent()` and the returned preview, so the saved file
 * and the content cache kept the excerpt while the agent still got the whole
 * page — the exact inverse of the documented contract ("Full content is ALWAYS
 * saved to disk + cached; these controls only change what is RETURNED"). Measured
 * on the installed extension: `prune: 300` on a 13,160-char Express page left
 * 1,134 chars in the cache, and the truncation footer tells the agent to read
 * that record back via `aio-webcontent`.
 *
 * Returning both values from one call is the point: the bug was two consumers of
 * a single variable, so the split is named rather than implied by ordering.
 */
export function splitPrunedDisplay(
	body: string,
	pruneTokens: number | undefined,
	query?: string,
): { stored: string; returned: string; pruned: boolean } {
	if (!pruneTokens || pruneTokens <= 0) {
		return { stored: body, returned: body, pruned: false };
	}
	if (estimateTokens(body) <= pruneTokens) {
		return { stored: body, returned: body, pruned: false };
	}
	const pruned = pruneMarkdown(body, { maxTokens: pruneTokens, query });
	return { stored: body, returned: pruned.content, pruned: true };
}

export function composeBudgetedFetchText(opts: {
	parts: FetchTextParts;
	body: string;
	budgetTokens?: number;
	query?: string;
	url?: string;
	note?: string;
}): { text: string; display: string } {
	let note = opts.note ?? "";
	const unbounded = () => ({
		text: composeFetchText({ ...opts.parts, displayContent: opts.body }) + note,
		display: opts.body,
	});
	if (!opts.budgetTokens) return unbounded();

	const total = opts.budgetTokens;
	const minBody = Math.max(8, Math.ceil(total * 0.7));
	const room = Math.max(1, total - minBody);
	let parts = opts.parts;
	const composeFraming = (extra = "") =>
		composeFetchText({ ...parts, displayContent: "" }) + note + extra;
	let framing = composeFraming();
	// EVERY framing piece is bounded, in priority order: the title is descriptive only,
	// the save path is recoverable from `details.outPath`, the URL from `details.url`,
	// and the local-knowledge note from `details.localKnowledge`. Leaving ANY piece
	// unbounded reintroduces the overflow — the note alone overflowed a 100-token budget
	// by 242 tokens, and the URL by 159 (issue #169, verify review dlg-4961f07f).
	for (const piece of ["title", "formatLabel", "url", "note"] as const) {
		if (estimateTokens(framing) <= room) break;
		const share = Math.max(8, Math.floor(room / 3));
		if (piece === "title") {
			if (!parts.title) continue;
			parts = {
				...parts,
				title: trimToTokenBudget(parts.title, Math.max(4, Math.floor(room / 3))),
			};
		} else if (piece === "formatLabel") {
			parts = {
				...parts,
				formatLabel: elideToTokenBudget(parts.formatLabel, share),
			};
		} else if (piece === "url") {
			if (!parts.url) continue;
			parts = { ...parts, url: elideToTokenBudget(parts.url, share) };
		} else {
			if (!note) continue;
			note = elideToTokenBudget(note, share);
		}
		framing = composeFraming();
	}
	// If the header still does not fit, the body keeps its share anyway. Flooring it to
	// 1 token produced a 54-token answer containing a header and NONE of the page, which
	// fails the more important promise: a non-empty body always yields some prose.
	const display = applyTokenBudget(
		opts.body,
		Math.max(minBody, total - estimateTokens(framing)),
		opts.query,
		opts.url,
		// The body budget above is an internal share of the caller's ceiling; the footer the
		// caller reads must state `budgetTokens`, not that share (#211).
		{ displayBudgetTokens: total },
	);
	let text = composeFetchText({ ...parts, displayContent: display }) + note;
	// The overflow is stated only when it actually happened. Keying the notice off
	// "framing exceeded its share" was wrong: a 61-token answer-mode header at budget 200
	// left the answer at 196 (inside the ceiling) while still announcing that the header
	// had eaten the budget. Truthful by construction — measured on the composed answer.
	if (estimateTokens(text) > total) {
		text += `\n\n[Header needed ${estimateTokens(framing)} of the ${total}-token budget; less page content is shown than requested.]`;
	}
	return { text, display };
}

export interface MultiAnswerTextParts {
	/** e.g. `Fetched 3/4 URLs.` — the batch tally, printed once. */
	header: string;
	/** The echoed query line, or empty string when there is none. */
	notice: string;
	/** Output of `formatMultiSourceAnswer()` — owns the cited-answer framing. */
	displayContent: string;
	localKnowledgeNote?: string;
}

/**
 * Compose the agent-visible text for a multi-source cited answer.
 *
 * The library (`formatMultiSourceAnswer`) owns the `Cited answer:` header, the
 * per-source labels and the verify note; this layer adds only the batch tally
 * and the echoed query. It used to repeat the library's mode notice and verify
 * note on top of them (issue #165 F18), doubling framing the call claimed to
 * keep cheap. Extracted from the handler so that boundary is testable through
 * assembled output rather than by grepping this file's source.
 *
 * @internal Exported for unit tests only.
 */
export function composeMultiAnswerText(
	parts: MultiAnswerTextParts,
): string {
	return (
		parts.header +
		parts.notice +
		"\n\n" +
		parts.displayContent +
		(parts.localKnowledgeNote ?? "")
	);
}

/**
 * The chunk budget that leaves the COMPOSED answer inside `budgetTokens`.
 *
 * `budgetTokens` is documented as a hard output-size ceiling, but the framing
 * `composeMultiAnswerText` adds — batch tally, echoed query, local-knowledge note
 * — is not inside `formatMultiSourceAnswer`, so it was being added ON TOP of the
 * budget it claimed to bound (measured at budget 100: library 98, composed 107;
 * 119 with a local-knowledge note). The framing is therefore paid for out of the
 * budget.
 *
 * A budget too small for the single best chunk is still exceeded on purpose —
 * `formatMultiSourceAnswer` shows that chunk with an explicit notice rather than
 * returning nothing — so this bounds the framing, not the library's floor.
 */
function multiAnswerContentBudget(parts: {
	budgetTokens?: number;
	header: string;
	notice: string;
	localKnowledgeNote?: string;
}): number | undefined {
	if (!parts.budgetTokens) return undefined;
	return contentBudgetForFraming(
		parts.budgetTokens,
		parts.header + parts.notice + (parts.localKnowledgeNote ?? ""),
	);
}

/**
 * Build the agent-visible text of a multi-source cited answer.
 *
 * This is the whole boundary: ranking in, final text out. The handler calls it
 * rather than assembling the pieces itself, so "did the framing get charged
 * against the budget?" is a question the tests can actually ask — a previous
 * shape let the handler forget the subtraction with every test still green.
 *
 * @internal Exported for unit tests only.
 */
export function buildMultiAnswerText(opts: {
	ranked: Parameters<typeof formatMultiSourceAnswer>[0];
	query: string;
	sourcesCount: number;
	header: string;
	notice: string;
	localKnowledgeNote?: string;
	budgetTokens?: number;
}): string {
	return composeMultiAnswerText({
		header: opts.header,
		notice: opts.notice,
		localKnowledgeNote: opts.localKnowledgeNote,
		displayContent: formatMultiSourceAnswer(opts.ranked, opts.query, {
			sourcesCount: opts.sourcesCount,
			budgetTokens: multiAnswerContentBudget(opts),
			// The value enforced above is the caller's number minus this function's
			// framing. The footer must name what the caller asked for, not the
			// remainder it never mentioned.
			displayBudgetTokens: opts.budgetTokens,
		}),
	});
}

/**
 * The typed result. The call failed only when every page did; a batch that got
 * some pages is a success whose failed pages carry their own error. With
 * `passages` the page text is left out: the caller asked for the answer, and
 * the full text is one `aio-webcontent` call away.
 */
function fetchOutput(
	targets: string[],
	results: any[],
	extra: {
		query?: string;
		passages?: RankedChunk[];
		/** The bounded text of a single page, when the caller asked for one. */
		shaped?: string;
		packagePath?: string;
	} = {},
) {
	const take = contentBudget();
	const pageError = (r: any): ToolError =>
		toolErrorFrom(r.fetchError ?? new Error(r.error ?? "Fetch failed"));
	const pages = results.map((r, i) => {
		const url = targets[i] ?? r.url;
		if (!r.ok) return { url, ok: false, error: pageError(r) };
		return {
			url,
			ok: true,
			finalUrl: r.url,
			title: r.title,
			responseId: r.responseId,
			filePath: r.outPath,
			...(extra.passages ? {} : take(extra.shaped ?? r.body ?? "")),
		};
	});
	const { query, packagePath } = extra;
	const passages = extra.passages?.map(
		({ url, title, heading, text, score }) => ({
			url,
			title,
			heading: heading || undefined,
			text,
			score,
		}),
	);
	const fields = { query, passages, packagePath, pages };
	const failures = results.filter((r) => !r.ok);
	if (failures.length < results.length) {
		return succeeded("aio-webfetch", fields);
	}
	const first = pageError(failures[0] ?? {});
	return failed(
		"aio-webfetch",
		failures.length === 1
			? first
			: {
					...first,
					message: `None of the ${failures.length} pages could be fetched. First error: ${first.message}`,
				},
		fields,
	);
}

export function registerWebfetchTool(pi: ExtensionAPI): void {
	pi.registerTool({
		...TOOL_METADATA["aio-webfetch"],
		async execute(
			_toolCallId: string,
			params: any,
			_signal: AbortSignal | undefined,
			onUpdate: ((update: any) => void) | undefined,
			_ctx: any,
		): Promise<any> {
			// Per-execution chunking error tracker (avoids module-level
			// state contamination across concurrent requests).
			const chunkingErrors: string[] = [];
			// UX11: `url` accepts a string OR an array (additive). `urls` still
			// works and takes precedence when both are given (unchanged).
			const targets: string[] = resolveFetchTargets(params.url, params.urls);
			if (!targets.length) {
				throw new InvalidArgumentsError("Provide either 'url' or 'urls'");
			}

			const browser = (params.browser as string) ?? getLatestChromeProfile();
			const os = (params.os as string) ?? DEFAULT_OS;
			const proxy = (params.proxy as string) ?? undefined;

			// ── TUI progress tracking ─────────────────────────────────────
			// `details` is mutated in place; the renderer reads it via closure
			// when `onUpdate` fires. Spinner ticks re-emit the same details with
			// an incremented spinnerTick so the animation actually moves.
			const details: WebfetchDetails = {
				total: targets.length,
				completed: 0,
				succeeded: 0,
				failed: 0,
				items: targets.map((u: string, i: number) => ({
					index: i,
					url: u,
					status: "queued",
					progress: 0,
				})),
				url: targets[0],
				status: "connecting",
				progress: 0,
				spinnerTick: 0,
				format: "markdown",
			};

			let spinnerTimer: ReturnType<typeof setInterval> | null = null;
			if (onUpdate) {
				spinnerTimer = setInterval(() => {
					if (details.status === "done" || details.status === "error") {
						return;
					}
					details.spinnerTick = (details.spinnerTick ?? 0) + 1;
					onUpdate({
						content: [{ type: "text", text: `Fetching ${details.url ?? "URL"}…` }],
						details: { ...details },
					});
				}, SPINNER_INTERVAL_MS);
				// .unref() so the interval doesn't keep the event loop alive
				// when the tool returns (e.g. one-shot `pi -p` invocations).
				spinnerTimer.unref?.();
			}

			function updateItem(
				index: number,
				updates: Partial<FetchItemProgress>,
			): void {
				if (!details.items) return;
				const item = details.items[index];
				if (!item) return;
				Object.assign(item, updates);
				details.completed = details.items.filter(
					(it) => it.status === "done" || it.status === "error",
				).length;
				details.succeeded = details.items.filter(
					(it) => it.status === "done",
				).length;
				details.failed = details.items.filter((it) => it.status === "error").length;
				onUpdate?.({
					content: [{ type: "text", text: `Fetching ${details.url ?? "URL"}…` }],
					details: { ...details },
				});
			}

			// Mark an item as errored with a summary message + wall-clock
			// elapsed time. Centralized so the three error sites (URL
			// parse, pullPageEnhanced, single-URL outer) stay in sync.
			function markItemError(
				index: number,
				summary: string,
				startedAt: number,
			): void {
				updateItem(index, {
					status: "error",
					progress: 1,
					error: summary,
					elapsedMs: Date.now() - startedAt,
				});
			}

			// ── Validators for legacy → new error mapping ──────────────────
			const VALID_FETCH_ERROR_CODES: Set<string> = new Set([
				"invalid_url",
				"private_ip",
				"blocked_secret",
				"redirect_loop",
				"dns_error",
				"connect_error",
				"tls_error",
				"aborted",
				"timeout",
				"rate_limited",
				"http_error",
				"not_found",
				"auth_required",
				"download_error",
				"empty_body",
				"binary_content",
				"checksum_mismatch",
				"parse_error",
				"encoding_error",
				"out_of_memory",
				"blocked",
				"paywall",
				"bot_detected",
				"no_content",
				"unknown",
			]);
			const VALID_FETCH_PHASES: Set<string> = new Set([
				"validation",
				"connecting",
				"tls",
				"waiting",
				"headers",
				"downloading",
				"processing",
				"rendering",
				"writing",
				"finished",
			]);
			function asFetchErrorCode(s: string | undefined): FetchErrorCode {
				return s && VALID_FETCH_ERROR_CODES.has(s)
					? (s as FetchErrorCode)
					: ("unknown" as FetchErrorCode);
			}
			function asFetchPhase(s: string | undefined): FetchPhase {
				return s && VALID_FETCH_PHASES.has(s)
					? (s as FetchPhase)
					: ("downloading" as FetchPhase);
			}

			// Build a minimal FetchError from a legacy FetchErrorInfo shape.
			function legacyToFetchError(
				legacy:
					| {
							code?: string;
							phase?: string;
							message?: string;
							retryable?: boolean;
							statusCode?: number;
					  }
					| undefined,
				url: string,
				elapsedMs?: number,
			): FetchError | null {
				if (!legacy) return null;
				return createFetchError(
					asFetchErrorCode(legacy.code),
					legacy.message ?? "Fetch failed",
					{
						url,
						phase: asFetchPhase(legacy.phase),
						statusCode: legacy.statusCode,
						elapsedMs,
					},
					{ retryable: legacy.retryable },
				);
			}

			function userErrorSummaryFor(err: {
				error?: string;
				code?: string;
				phase?: string;
				statusCode?: number;
				fetchError?: FetchError;
				url?: string;
			}): string {
				// If the upstream pullPage already built a rich FetchError, use it.
				if (err.fetchError && isFetchError(err.fetchError)) {
					return buildUserFacingFetchErrorSummary(err.fetchError);
				}
				// Otherwise, build a minimal FetchError from the legacy fields.
				const fe =
					legacyToFetchError(err, err.url ?? "unknown") ??
					createFetchError("unknown", err.error ?? "Fetch failed", {
						url: err.url ?? "unknown",
						phase: "downloading",
						statusCode: err.statusCode,
					});
				return buildUserFacingFetchErrorSummary(fe);
			}

			let wreqSession: any = null;
			if (targets.length > 1) {
				try {
					const { createSession } = await import("wreq-js");
					wreqSession = await createSession({
						browser: browser as any,
						os: os as any,
						...(proxy ? { proxy } : {}),
					});
				} catch {
					/* session creation failed — fall back to isolated fetches */
				}
			}

			// ── Local-knowledge pre-check (F8, opt-in) ─────────────────────
			// Runs before any network I/O. When `localCheck` is absent this is
			// `undefined` and every return path below is byte-for-byte unchanged.
			const localKnowledge =
				params.localCheck === true
					? await runLocalKnowledgePreCheck(
							targets,
							params.query as string | undefined,
						)
					: undefined;
			const localKnowledgeNote = formatLocalKnowledgeNote(localKnowledge);

			const singleStartedAt = Date.now();
			let results = await (async () => {
				try {
					return await runInBatches(
						targets,
						Math.min(4, targets.length),
						async (raw, idx) => {
							const startedAt = Date.now();
							updateItem(idx, { status: "fetching", progress: 0.1 });

							const guard = normalizeFetchTarget(raw);
							if (!guard.ok) {
								// A scheme mistake is a validation refusal, not a network
								// failure: the old prefix-into-https path turned
								// `file:///etc/passwd` into a retryable dns_error for a
								// host spelled `file` (issue #165 F4).
								const fe =
									guard.code === "unsupported_protocol"
										? createFetchError(
												"unsupported_protocol",
												`Unsupported protocol ${guard.scheme} for ${raw}. Only http(s) URLs can be fetched.`,
												{ url: raw, phase: "validation" },
											)
										: createFetchError("invalid_url", `Bad URL: ${raw}`, {
												url: raw,
												phase: "validation",
											});
								markItemError(idx, buildUserFacingFetchErrorSummary(fe), startedAt);
								return {
									ok: false,
									error: fe.message,
									url: raw,
									fetchError: fe,
								};
							}
							const url = guard.parsed;

							let outFile: string;
							if (targets.length === 1 && params.out) {
								outFile = safeResolveInBaseTemp(params.out);
							} else {
								const name =
									url.pathname.replace(/^\//, "").replace(/\//g, "-") || "index";
								// Pages that differ only in the query (`item?id=1`) are
								// different pages and must not overwrite each other.
								const query = url.search ? `-${contentHashShort(url.search)}` : "";
								outFile = join(BASE_TEMP, url.hostname, `${name}${query}.md`);
							}

							const mode = (params.mode as ScrapeMode) ?? "auto";
							const interactive = params.interactive === true;
							const startIndex = params.start_index as number | undefined;
							const maxLength = params.max_length as number | undefined;
							const bypass = params.bypass === true;
							const bypassStrategies = params.bypassStrategies as string[] | undefined;
							const diffMode = params.diff === true;
							const revealEnabled = params.reveal === true;

							// ── HTTP revalidation (issue #46) ─────────────────────────
							// When the session-cache entry is present but TTL-expired and
							// has stored validators (ETag/Last-Modified), send a
							// conditional request before falling through to pullPageEnhanced.
							// 304 → refresh TTL, serve cached entry, skip re-extraction.
							// 200 → proceed as normal fresh fetch (validators updated below).
							// Only applies to the plain/wreq rung (mode !== "browser") so we
							// don't try to send HTTP headers via Playwright. Skipped when
							// `reveal: true`: a 304 reuses cached content with no HTML
							// source, so the hidden-content inspection could not run and
							// the explicit "not inspected" marker would be wrong.
							let notModifiedResult: {
								ok: true;
								url: string;
								title?: string;
								content: string;
								fromCache: true;
								notModified: true;
								cachedAt: number;
							} | null = null;

							if (shouldAttemptRevalidation(mode, revealEnabled)) {
								// P5: peek (do NOT get) the raw entry so an expired-but-present
								// entry with validators survives to be revalidated. The old code
								// called getStoredContent() first, which deletes expired entries
								// as a side effect and silently made this conditional-request
								// path dead code. getRevalidationCandidate returns the entry only
								// when it is expired AND carries an ETag/Last-Modified.
								const rawEntry = getRevalidationCandidate(url.href);

								if (rawEntry) {
									// Entry is expired but has validators — attempt revalidation.
									const condHeaders = buildConditionalHeaders(rawEntry);
									const revalRes = await smartFetch(url.href, {
										browser,
										os,
										proxy,
										wreqSession,
										headers: condHeaders,
									});
									if (revalRes && revalRes.status === 304) {
										// Server confirmed content unchanged.
										const newValidators = extractValidators(revalRes.headers);
										refreshEntryOnNotModified(url.href, newValidators);
										// Re-fetch the entry (TTL is now fresh again).
										const refreshed = getStoredContent(url.href);
										if (refreshed && refreshed.content) {
											notModifiedResult = {
												ok: true,
												url: url.href,
												title: refreshed.title,
												content: refreshed.content,
												fromCache: true,
												notModified: true,
												cachedAt: refreshed.timestamp,
											};
										}
									}
									// On 200 or other: fall through to normal pullPageEnhanced below.
								}
							}

							updateItem(idx, { status: "loading", progress: 0.4 });

							// ── Diff mode early-exit on 304 (issue #45 + #46 synergy) ──
							if (notModifiedResult && diffMode) {
								const cachedDate = new Date(notModifiedResult.cachedAt).toISOString();
								const diffText = `Unchanged since ${cachedDate}, 0 changes (304 Not Modified — server confirmed content identical).`;
								updateItem(idx, {
									status: "done",
									progress: 1,
									elapsedMs: Date.now() - startedAt,
								});
								const responseId = await storeResult(
									notModifiedResult.url,
									notModifiedResult.content,
									"webfetch",
									{ title: notModifiedResult.title },
								);
								return {
									ok: true,
									url: notModifiedResult.url,
									title: notModifiedResult.title,
									outPath: undefined,
									length: diffText.length,
									responseId,
									body: diffText,
									format: "markdown",
									savedToDisk: false,
									diffResult: diffText,
									outline: extractOutline(notModifiedResult.content).headings,
									wordCount: extractOutline(notModifiedResult.content).totalWords,
								};
							}

							// ── Serve from 304 cache (no diff mode) ─────────────────────
							if (notModifiedResult && !diffMode) {
								updateItem(idx, {
									status: "done",
									progress: 1,
									elapsedMs: Date.now() - startedAt,
								});
								const responseId = await storeResult(
									notModifiedResult.url,
									notModifiedResult.content,
									"webfetch",
									{ title: notModifiedResult.title },
								);
								return {
									ok: true,
									url: notModifiedResult.url,
									title: notModifiedResult.title,
									outPath: undefined,
									length: notModifiedResult.content.length,
									responseId,
									body: notModifiedResult.content,
									format: "markdown",
									savedToDisk: false,
									outline: extractOutline(notModifiedResult.content).headings,
									wordCount: extractOutline(notModifiedResult.content).totalWords,
								};
							}

							// ── Capture old content for diff (issue #45) ─────────────────
							// Before the fresh fetch, record current cached content if
							// diff mode is on and there is a baseline.
							let diffBaseline: string | null = null;
							let diffBaselineTimestamp: number | null = null;
							if (diffMode) {
								// Try fresh from cache (non-expired entry).
								const existing = getStoredContent(url.href);
								if (existing && existing.content) {
									diffBaseline = existing.content;
									diffBaselineTimestamp = existing.timestamp;
								} else {
									// Check raw map for expired entries too (we want to diff
									// even if cache expired — new content replaces it below).
									const raw = peekStoredContent(url.href);
									if (raw && raw.content) {
										diffBaseline = raw.content;
										diffBaselineTimestamp = raw.timestamp;
									}
								}
							}
							let result: Awaited<ReturnType<typeof pullPageEnhanced>>;

							// ── Firecrawl Keyless Scrape API path ───────────────────
							// When the user passes firecrawl: true, delegate the URL to
							// Firecrawl's Keyless Scrape API. No API key needed — works
							// out of the box. Free tier: 1,000 credits/month.
							const useFirecrawl = params.firecrawl === true;
							if (useFirecrawl) {
								const wantsHtml = (params.format as string) === "html";
								const fcResult = await fetchFirecrawl(url.href, {
									formats: wantsHtml ? ["markdown", "rawHtml"] : ["markdown"],
								});
								if (
									fcResult.ok &&
									(wantsHtml ? fcResult.rawHtml : fcResult.markdown)
								) {
									result = {
										ok: true,
										url: fcResult.url,
										title: fcResult.title,
										description: fcResult.description,
										language: fcResult.language,
										content: fcResult.markdown ?? "",
										rawHtml: fcResult.rawHtml,
									};
								} else {
									result = providerFailure(
										url.href,
										fcResult.ok
											? "Firecrawl returned no content"
											: `Firecrawl scrape failed: ${fcResult.error}`,
										fcResult.ok ? undefined : fcResult.status,
									);
								}
							} else {
								// ── TinyFish Fetch API path ────────────────────────────
								// When the user passes tinyfish: true and an API key is
								// configured, delegate the URL to TinyFish's Fetch API.
								// It handles JS rendering + anti-bot server-side and
								// returns clean extracted content in the requested format.
								const useTinyfish =
									params.tinyfish === true && tinyfishAvailable();
								if (useTinyfish) {
									const tfFormat =
										(params.format as string) === "markdown" ||
										(params.format as string) === "html" ||
										(params.format as string) === "json"
											? (params.format as "markdown" | "html" | "json")
											: "markdown";
									const tfResult = await fetchTinyfish([url.href], {
										format: tfFormat,
										ttl: 0,
									});
									if (tfResult?.results?.[0]) {
										const r = tfResult.results[0];
										result = {
											ok: true,
											url: r.finalUrl ?? r.url,
											title: r.title,
											description: r.description ?? undefined,
											language: r.language,
											content: r.text,
											rawHtml: (params.format as string) === "html" ? r.text : undefined,
										};
									} else {
										const failure = tfResult?.errors?.[0];
										result = providerFailure(
											url.href,
											failure
												? `TinyFish fetch failed: ${failure.error}`
												: "TinyFish fetch returned no results",
											failure?.status,
										);
									}
								} else if (params.parallel === true && parallelAvailable()) {
									// ── Parallel Extract API path ──────────────────────
									// When the user passes parallel: true and an API key is
									// configured, delegate the URL to Parallel's Extract API.
									// It handles JS pages and PDFs server-side and returns
									// clean markdown full content.
									const pResult = await fetchParallel([url.href]);
									if (pResult?.results?.[0]) {
										const r = pResult.results[0];
										result = {
											ok: true,
											url: r.url,
											title: r.title,
											language: undefined,
											content: r.text,
										};
									} else {
										const failure = pResult?.errors?.[0];
										result = providerFailure(
											url.href,
											failure
												? `Parallel extract failed: ${failure.error}`
												: "Parallel extract returned no content",
											failure?.status,
										);
									}
								} else {
									try {
										result = await pullPageEnhanced(url.href, {
											browser,
											os,
											proxy,
											mode,
											wreqSession,
											bypass,
											bypassStrategies: bypassStrategies as any,
										});
									} catch (thrown) {
										// A thrown FetchError (e.g. blocked_ssrf from the SSRF guard)
										// must not reject runInBatches' bare Promise.all and abort the
										// WHOLE batch — record it as this URL's error and let the other
										// targets proceed. Mirrors the single-fetch throw handler below.
										const fe: FetchError = isFetchError(thrown)
											? thrown
											: classifyError(thrown, { url: url.href });
										const userErrorSummary = buildUserFacingFetchErrorSummary(fe);
										markItemError(idx, userErrorSummary, startedAt);
										return {
											ok: false,
											error: fe.message,
											errorInfo: fetchErrorInfoFromUnknown(thrown, {
												url: url.href,
											}),
											userErrorSummary,
											fetchError: fe,
											suggestedTimeoutMs: suggestRetryTimeoutMs(fe),
											url: url.href,
										};
									}
								}
							}
							if (!result.ok) {
								const shouldRetryBrowser =
									mode !== "browser" &&
									(result.errorInfo?.retryable || result.errorInfo?.code === "blocked");
								if (shouldRetryBrowser) {
									updateItem(idx, { status: "loading", progress: 0.65 });
									try {
										const browserResult = await pullPageEnhanced(url.href, {
											browser,
											os,
											proxy,
											mode: "browser",
											wreqSession,
										});
										if (browserResult.ok) {
											result = browserResult;
										}
									} catch {
										/* browser retry threw — keep the original non-ok result */
									}
								}
							}
							if (!result.ok) {
								const errInfo = result.errorInfo;
								// Prefer the rich FetchError that pullPage already built —
								// it carries downloadedBytes / contentLength / elapsedMs
								// for a smarter suggested-retry-timeout. Fall back to
								// lifting the legacy errorInfo for paths that don't
								// produce a fetchError (e.g. paywall-403 short-circuits).
								const fetchErr: FetchError | null =
									result.fetchError ??
									legacyToFetchError(errInfo, url.href, Date.now() - startedAt);
								const userErrorSummary = fetchErr
									? buildUserFacingFetchErrorSummary(fetchErr)
									: (result.error ?? "Fetch failed");
								const suggestedTimeoutMs = fetchErr
									? suggestRetryTimeoutMs(fetchErr)
									: undefined;
								markItemError(idx, userErrorSummary, startedAt);
								return {
									ok: false,
									error: result.error ?? "Fetch failed",
									errorInfo: errInfo,
									userErrorSummary,
									fetchError: fetchErr ?? undefined,
									suggestedTimeoutMs,
									url: url.href,
								};
							}
							updateItem(idx, { status: "processing", progress: 0.85 });

							let contentBody = result.content ?? "";

							if (interactive && result.rawHtml) {
								const interactables = extractInteractables(result.rawHtml);
								const actionsSection = formatInteractablesSection(interactables);
								if (actionsSection) {
									contentBody = `${actionsSection}\n${contentBody}`;
								}
							}

							const totalChars = contentBody.length;

							if (startIndex !== undefined || maxLength !== undefined) {
								const si = startIndex ?? 0;
								const ml =
									maxLength !== undefined && maxLength > 0 ? maxLength : totalChars - si;
								const end = Math.min(si + ml, totalChars);
								if (si < totalChars) {
									contentBody = contentBody.slice(si, end);
									contentBody += `\n\n_(chars ${si + 1}-${end} of ${totalChars} total)_`;
								} else {
									contentBody = `_(start_index ${si} exceeds content length ${totalChars})_`;
								}
							}

							// The durable copy (saved file + content cache + diff baseline)
							// excludes the reveal-only section: later non-reveal fetches
							// read the shared cache/file and must see the ordinary page,
							// not a one request's opt-in hidden-content report. Pagination
							// is part of the ordinary record as before.
							const cacheContentBody = contentBody;

							// `reveal: true` surfaces what the page source hides from the
							// extracted text (comments, hidden inputs/elements, invisible
							// chars, inline color==background). Wrapped in the untrusted
							// markers because hidden text is still page text; the empty
							// case adds nothing, and a missing HTML source is reported as
							// `hiddenStatus: "not-inspected"` rather than silently skipped.
							let hiddenItems: HiddenItem[] | undefined;
							let hiddenStatus: ReturnType<typeof inspectHiddenContent>["status"] | undefined;
							if (revealEnabled) {
								const inspection = inspectHiddenContent(result.rawHtml);
								hiddenItems = inspection.items;
								hiddenStatus = inspection.status;
								if (inspection.section) {
									contentBody =
										contentBody +
										"\n\n[UNTRUSTED WEB CONTENT START]\n" +
										inspection.section +
										"[UNTRUSTED WEB CONTENT END]";
								}
							}

							// Issue #171: `prune` used to rewrite `contentBody` here, which
							// is the value that feeds the file write and `storeContent()`
							// below. Bounding it belongs on the returned text instead, so
							// it is applied at the preview site. Nothing may reassign
							// `contentBody` for display reasons from here on.

							const frontmatterBlock = frontmatter(
								result.title || url.pathname,
								result.url!,
								{
									author: result.author,
									published: result.published,
									site: result.site,
									language: result.language,
									wordCount: result.wordCount,
								},
							);
							const markdown = frontmatterBlock + contentBody;
							const cacheMarkdown =
								revealEnabled && hiddenStatus ? frontmatterBlock + cacheContentBody : markdown;

							// Apply the `format` parameter to the markdown result.
							// `markdown` saves to disk; all other formats stay
							// in-memory (raw HTML / text / JSON / raw).
							const formatParam = params.format as string | undefined;
							const formatted = applyFormat(
								result as Extract<typeof result, { ok: true }>,
								formatParam,
								markdown,
							);

							// Only the markdown format writes to disk; the others
							// return the body inline (e.g. for piping into another
							// tool, or for JSON consumers that need a structured
							// object).
							let outPath: string | undefined;
							const persistedBody = persistedMarkdown({
								revealEnabled,
								format: formatted.format,
								displayMarkdown: formatted.body,
								baseMarkdown: cacheMarkdown,
							});
							if (formatted.savedToDisk) {
								outPath = resolve(outFile);
								await mkdir(dirname(outPath), { recursive: true });
								await writeFile(outPath, persistedBody, "utf8");
								storeContent(result.url!, result.title, persistedBody, undefined, {
									author: result.author,
									published: result.published,
									site: result.site,
									language: result.language,
									wordCount: result.wordCount,
								});
								// Drain HTTP validators captured by pullPage's internal
								// smartFetch call via the side channel in http-validators.ts
								// and persist them with the session-cache entry (issue #46).
								const captured = drainCapturedValidators(result.url!);
								if (captured) {
									attachValidators(result.url!, captured);
								}
							} else if (formatted.format === "markdown") {
								// Non-disk markdown (e.g. when savedToDisk is false but format
								// is still markdown): store in session cache for diff baseline.
								storeContent(result.url!, result.title, persistedBody, undefined, {
									author: result.author,
									published: result.published,
									site: result.site,
									language: result.language,
									wordCount: result.wordCount,
								});
								const capturedNonDisk = drainCapturedValidators(result.url!);
								if (capturedNonDisk) {
									attachValidators(result.url!, capturedNonDisk);
								}
							}

							const responseId = await storeResult(
								result.url!,
								formatted.body,
								"webfetch",
								{
									title: result.title || url.pathname,
									ttlSeconds: params.cacheTtlSeconds,
									meta: {
										format: formatted.format,
										savedToDisk: formatted.savedToDisk,
									},
								},
							);

							// ── Diff mode return (issue #45) ──────────────────────────────
							if (diffMode && formatted.format === "markdown") {
								let diffText: string;
								const diffCurrent = persistedBody;
								if (diffBaseline === null) {
									diffText = `No baseline cached for ${result.url!} — fetched fresh content (${diffCurrent.length} chars). Diff will be available on the next call.`;
								} else {
									const dr = diffContent(diffBaseline, diffCurrent);
									if (dr.unchanged) {
										const baseDate = diffBaselineTimestamp
											? new Date(diffBaselineTimestamp).toISOString()
											: "unknown";
										diffText = `Unchanged since ${baseDate}, 0 changes.`;
									} else {
										const baseDate = diffBaselineTimestamp
											? new Date(diffBaselineTimestamp).toISOString()
											: "unknown";
										diffText = `Changes vs cached version from ${baseDate}:\n\n${dr.summary}`;
									}
								}
								return {
									ok: true,
									url: result.url!,
									title: result.title || url.pathname,
									author: result.author,
									published: result.published,
									site: result.site,
									outPath,
									length: diffText.length,
									responseId,
									body: diffText,
									format: "markdown",
									savedToDisk: formatted.savedToDisk,
									diffResult: diffText,
									outline: extractOutline(diffCurrent).headings,
									wordCount: extractOutline(diffCurrent).totalWords,
									hidden: hiddenItems,
									hiddenStatus,
								};
							}

							// UX4: pre-fetch relevance signal — a compact heading
							// outline + word count over the FULL extraction, so the
							// agent can judge whether the body is worth reading.
							const relevanceOutline = extractOutline(result.content ?? "");
							return {
								ok: true,
								url: result.url!,
								title: result.title || url.pathname,
								author: result.author,
								published: result.published,
								site: result.site,
								outPath,
								length: formatted.contentLength,
								responseId,
								body: formatted.body,
								format: formatted.format,
								savedToDisk: formatted.savedToDisk,
								outline: relevanceOutline.headings,
								wordCount: relevanceOutline.totalWords,
								hidden: hiddenItems,
								hiddenStatus,
							};
						},
						// A page of a batch counts as completed when it is, not when all
						// are. A single URL is marked below, after its summary.
						(idx, result) => {
							if (result.ok && targets.length > 1) {
								updateItem(idx, { status: "done", progress: 1 });
							}
						},
					);
				} catch (thrown) {
					// Worker threw (e.g. unexpected Error in pipeline). Convert to a
					// single-element PullResult with a phase-aware FetchError.
					const thrownUrl = (() => {
						try {
							return new URL(targets[0] as string).href;
						} catch {
							return String(targets[0] ?? "unknown");
						}
					})();
					const isFE = isFetchError(thrown);
					const fe: FetchError = isFE
						? thrown
						: classifyError(thrown, { url: thrownUrl });
					const userErrorSummary = buildUserFacingFetchErrorSummary(fe);
					updateItem(0, {
						status: "error",
						progress: 1,
						error: userErrorSummary,
					});
					return [
						{
							ok: false,
							error: fe.message,
							errorInfo: fetchErrorInfoFromUnknown(thrown, { url: thrownUrl }),
							userErrorSummary,
							fetchError: fe,
							suggestedTimeoutMs: suggestRetryTimeoutMs(fe),
							url: thrownUrl,
						},
					];
				}
			})();

			// P1(a) defensive backstop: guarantee one result slot per target so a
			// URL dropped by an internal error is rendered as an explicit
			// "no result recorded" error instead of silently vanishing from the
			// "Fetched N/M" count.
			results = backfillMissingResults(results, targets);

			try {
				if (wreqSession) {
					try {
						await wreqSession.close();
					} catch {
						/* best-effort */
					}
				}

				const okResults = results.filter((r) => r.ok);
				const errResults = results.filter((r) => !r.ok);

				if (targets.length === 1) {
					const r = results[0]!;
					if (!r.ok) {
						const errInfo = (r as any).errorInfo;
						// Prefer the precomputed userErrorSummary from the batch
						// callback; fall back to deriving it from the legacy fields.
						const summary =
							(r as any).userErrorSummary ??
							userErrorSummaryFor({
								error: r.error,
								code: errInfo?.code,
								phase: errInfo?.phase,
								statusCode: errInfo?.statusCode,
								fetchError: (r as any).fetchError,
								url: r.url,
							});
						markItemError(0, summary, singleStartedAt);
						const fe = (r as any).fetchError as FetchError | undefined;
						const fetchErrForAgent = (r as any).fetchError as FetchError | undefined;
						const tags = fetchErrForAgent
							? `phase=${fetchErrForAgent.phase} code=${fetchErrForAgent.code} ` +
								`category=${fetchErrForAgent.category} ` +
								`retryable=${fetchErrForAgent.retryable}` +
								(fetchErrForAgent.statusCode
									? ` http=${fetchErrForAgent.statusCode}`
									: "")
							: "";
						const agentText = tags
							? `✗ Failed to fetch ${r.url}\n${summary}\n[${tags}]\n${r.error ?? ""}`
							: `✗ Failed to fetch ${r.url}\n\n${summary}\n${r.error ?? ""}`;
						return {
							content: [
								{
									type: "text",
									text: agentText.trim() + localKnowledgeNote,
								},
							],
							details: {
								url: r.url,
								status: "error",
								progress: 1,
								spinnerTick: details.spinnerTick,
								errorText: r.error,
								userErrorSummary: summary,
								suggestedTimeoutMs: (r as any).suggestedTimeoutMs,
								errorPhase: fe?.phase,
								errorCategory: fe?.category,
								errorRetryable: fe?.retryable,
								...(localKnowledge ? { localKnowledge } : {}),
								items: details.items,
							},
							...fetchOutput(targets, results),
						};
					}
					updateItem(0, {
						status: "done",
						progress: 1,
						elapsedMs: Date.now() - singleStartedAt,
					});
					// Use the in-memory body for the preview, not a disk read.
					// Markdown and non-markdown formats both populate `r.body`,
					// so this works regardless of whether the result was saved
					// to disk. For non-markdown (html/text/json/raw), `outPath`
					// is undefined and a readFile would throw.
					//
					// Resolved output format + opt-in outline mode (UX1). Defined
					// before the prune step: `pruneMarkdown` is a MARKDOWN pruner, and
					// trimming serialized JSON or raw HTML mid-structure returns an
					// unusable artifact (the truncated JSON no longer parses).
					const itemFormat = (r as any).format ?? "markdown";
					// Issue #171: `prune` is applied HERE, to the returned preview only.
					// The saved file and the content cache were written from the
					// unpruned body above, so the durable record stays complete while
					// every display branch below sees bounded text.
					const pruneSplit = displayBodyForFormat(
						r.body ?? "",
						itemFormat,
						params.prune as number | undefined,
						params.query as string | undefined,
					);
					const preview = pruneSplit.returned;
					const outlineMode = params.outline === true && itemFormat === "markdown";

					let summary: string | null = null;
					let summarized = false;
					const isGitHubUrl = (() => {
						if (!r.url) return false;
						try {
							const host = new URL(r.url).hostname;
							return (
								host === "github.com" ||
								host === "raw.githubusercontent.com" ||
								host === "gist.github.com" ||
								host.endsWith(".github.com") ||
								host.endsWith(".raw.githubusercontent.com") ||
								host.endsWith(".gist.github.com")
							);
						} catch {
							return false;
						}
					})();
					const skipSummary = isGitHubUrl || preview.includes("> via ");

					const searchCtx = getSearchContext()?.query;
					// Only inject the prior search query into the summary prompt
					// when it is actually related to this page (relatedness gate).
					// Otherwise an unrelated query would bias the summary.
					const pageHeading = preview
						.split("\n")
						.find((l) => /^#{1,6}\s/.test(l))
						?.replace(/^#{1,6}\s*/, "");
					const injectSearchCtx =
						!!searchCtx &&
						shouldInjectSearchContext(searchCtx, {
							url: r.url as string | undefined,
							title: r.title,
							heading: pageHeading,
						});

					const isShort = preview.length <= MAX_PREVIEW_CHARS;
					// UX9: AI summarization is OPT-IN. When `summarize` is not true we
					// skip the lossy/latency-heavy Google AI summary entirely and let
					// the frugal preview (UX2) / outline be the default for long
					// content. Full content is already saved + cached by the worker
					// above regardless of this flag.
					const summarizeOptIn = params.summarize === true;
					if (
						summarizeOptIn &&
						!outlineMode &&
						!skipSummary &&
						!isShort &&
						aiSummaryAvailable()
					) {
						const cacheKey = summaryCacheKey(
							r.url as string,
							injectSearchCtx ? searchCtx : undefined,
						);
						const cached = summaryCache.get(cacheKey);
						if (cached) {
							summary = cached;
							summarized = true;
						} else {
							try {
								await ensureChrome(undefined, { signal: withCallSignal() });
								summary = await summarizeUrl(r.url as string, {
									timeoutMs: 15000,
									context: injectSearchCtx ? searchCtx : undefined,
								});
								if (summary) {
									// Annotate focused summaries so downstream agents
									// know the summary is not neutral. Cached with the
									// annotation so re-serves are consistent.
									if (injectSearchCtx) {
										summary += focusedSummaryAnnotation(searchCtx as string);
									}
									summarized = true;
									summaryCache.set(cacheKey, summary);
								}
							} catch {
								summary = buildDeterministicSummary(preview);
								if (summary) {
									summarized = true;
								}
							}
						}
					}

					const responseId = (r as any).responseId as string | undefined;
					let summaryNotice: string;
					let displayContent: string;

					// ── Answer mode ──────────────────────────────────────────────
					// When `query` is set without `prune`, return only the top-k
					// most relevant chunks scored by BM25. Full content is already
					// stored above; only the agent-visible display is narrowed.
					const answerModeQuery = params.query as string | undefined;
					const answerModePrune = params.prune as number | undefined;
					const answerModeActive =
						!!answerModeQuery && !answerModePrune && itemFormat === "markdown";
					if (answerModeActive) {
						const topK =
							(params.topChunks as number | undefined) ?? DEFAULT_TOP_CHUNKS;
						const answerBody = applyQueryAnswerMode(
							(r as any).body ?? preview,
							answerModeQuery!,
							topK,
							{
								maxTokens: params.maxTokens as number | undefined,
								overlapTokens: params.overlapTokens as number | undefined,
							},
						);
						if (answerBody !== undefined) {
							summaryNotice = r.outPath
								? `\n[Answer mode: top ${topK} chunks for "${answerModeQuery}". Full content (${preview.length} chars) saved to ${r.outPath}.]`
								: `\n[Answer mode: top ${topK} chunks for "${answerModeQuery}". Full content cached (result ID ${responseId ?? "unavailable"}).]`;
							// Apply hard token budget after answer mode, through the SAME
							// seam as the default path: budgeting the raw body here and then
							// appending the header and the local-knowledge note put the
							// composed answer over the ceiling (measured 137 tokens at
							// `budgetTokens: 100`; issue #169, review dlg-4e01c1e1).
							const budgetTokens = params.budgetTokens as number | undefined;
							// Skip the normal summarize/truncate path.
							const formatLabel = `✓ Fetched and saved to ${r.outPath}${summaryNotice}`;
							const chunks = maybeChunkMarkdown(
								(r as any).body,
								params,
								chunkingErrors,
							);
							const chunkFmt = formatChunksText(
								chunks,
								params.overlapTokens ?? DEFAULT_OVERLAP_TOKENS,
							);
							// Same composition seam as the default path (one header
							// block, one metadata block) so the two cannot drift.
							const composed = composeBudgetedFetchText({
								parts: {
									formatLabel,
									title: r.title,
									url: r.url,
									format: itemFormat,
									author: r.author,
									published: r.published,
									site: r.site,
									chunkHeader: chunkFmt.header || undefined,
									displayContent: "",
									chunkBody: chunkFmt.body || undefined,
									chunkCount: chunks?.length,
									warning:
										chunkingErrors.length > 0
											? `\n\n[WARN] Chunking failed: ${chunkingErrors.join("; ")}`
											: undefined,
								},
								body: answerBody,
								budgetTokens,
								query: answerModeQuery,
								url: r.url as string | undefined,
								note: localKnowledgeNote,
							});
							displayContent = composed.display;
							const text = composed.text;
							return {
								content: [{ type: "text", text }],
								details: {
									outPath: r.outPath,
									title: r.title,
									url: r.url,
									responseId,
									browser,
									os,
									proxy,
										truncated:
											budgetTokens !== undefined &&
											displayContent !== answerBody,
									...(localKnowledge ? { localKnowledge } : {}),
									summarized: false,
									fullLength: preview.length,
									status: "done",
									progress: 1,
									spinnerTick: details.spinnerTick,
									content: displayContent,
									format: itemFormat,
									outline: (r as any).outline,
									wordCount: (r as any).wordCount,
									chunks,
									hidden: (r as any).hidden,
									hiddenStatus: (r as any).hiddenStatus,
									items: details.items,
								},
								...fetchOutput(targets, results, {
									query: answerModeQuery,
									passages: rankChunksAcrossSources(
										[
											{
												url: r.url as string,
												title: r.title as string | undefined,
												content: (r as any).body ?? preview,
											},
										],
										answerModeQuery!,
										{
											topK,
											chunkOptions: {
												maxTokens: params.maxTokens as number | undefined,
												overlapTokens: params.overlapTokens as number | undefined,
											},
										},
									),
								}),
							};
						}
					}

					const compactJsonPreview = summarized
						? null
						: buildCompactJsonPreview(preview, {
								outPath: r.outPath,
								responseId,
								length: preview.length,
							});

					if (outlineMode) {
						// UX1: return ONLY the heading outline, not the body. Full
						// content is already saved/cached by the worker.
						summaryNotice = r.outPath
							? `\n[Outline mode: heading structure only. Full content (${preview.length} chars) saved to ${r.outPath}. Fetch a section with aio-webfetch(query) or the whole page with aio-webcontent.]`
							: `\n[Outline mode: heading structure only. Full content (${preview.length} chars) cached — retrieve with aio-webcontent by URL.]`;
						displayContent = buildOutlineDisplay(preview, {
							url: r.url as string | undefined,
						});
					} else if (compactJsonPreview && !isShort) {
						summaryNotice = "";
						displayContent = compactJsonPreview;
					} else if (summarized && summary) {
						summaryNotice = r.outPath
							? `\n[AI-summarized by Google AI. Full content (${preview.length} chars) saved to ${r.outPath}. Use the read tool for full text.]`
							: `\n[AI-summarized by Google AI. Full content (${preview.length} chars, result ID ${responseId ?? "unavailable"}).]`;
						displayContent = summary;
					} else if (isShort) {
						summaryNotice = "";
						displayContent = preview;
					} else if (preview.length > FRUGAL_PREVIEW_THRESHOLD_CHARS) {
						// UX2: long content with no query/outline — show the outline
						// + largest section instead of a blind head-truncation. Full
						// content stays saved/cached; only the preview changes.
						summaryNotice = r.outPath
							? `\n[Frugal preview: outline + largest section shown (${preview.length} chars total). Full content saved to ${r.outPath}. Use aio-webcontent (by URL) or read the file for the rest.]`
							: `\n[Frugal preview: outline + largest section shown (${preview.length} chars total). Full content cached — retrieve with aio-webcontent by URL.]`;
						displayContent = buildFrugalPreview(preview, {
							url: r.url as string | undefined,
						});
					} else {
						summaryNotice = r.outPath
							? `\n[Preview truncated: ${preview.length} chars total, ${MAX_PREVIEW_CHARS} chars shown. Use the read tool for full content.]`
							: `\n[Preview truncated: ${preview.length} chars total, ${MAX_PREVIEW_CHARS} chars shown. Full result ID: ${responseId ?? "unavailable"}.]`;
						displayContent = preview.slice(0, MAX_PREVIEW_CHARS);
					}

					// UX6: trim low-value frontmatter fields from the agent-visible
					// preview (title + url kept; saved file keeps full frontmatter).
					// No-op for outline/frugal/summary output (no leading frontmatter).
					if (itemFormat === "markdown" && !outlineMode) {
						displayContent = trimPreviewFrontmatter(displayContent);
					}

					// UX5: the standalone `Response ID:` line is de-emphasized (agents
					// retrieve by URL via aio-webcontent). The ID stays in `details`
					// and in the non-markdown format label above.
					const formatLabel =
						itemFormat === "markdown"
							? `✓ Fetched and saved to ${r.outPath}${summaryNotice}`
							: `✓ Fetched as ${itemFormat} (${preview.length} chars, result ID ${responseId ?? "unavailable"})${summaryNotice}`;

					// Apply hard token budget to the display content if requested.
					// Full content is already cached above — only the agent-visible
					// portion is narrowed here. Only applied to markdown format.
					// The budget is charged against the COMPOSED answer, through the same
					// seam as the answer-mode path: the fetch header and the local-knowledge
					// note are part of what the agent receives, so they are reserved and
					// bounded rather than stacked on top of the ceiling. Measured before the
					// seam: body 91, composed 147 at `budgetTokens: 100`; with a long title
					// and a deep save path the header alone was 208 tokens.
					const budgetTokens = params.budgetTokens as number | undefined;

					// For non-markdown formats, the content is in the response-id cache
					// rather than written as a markdown file. Show a different header.
					// RAG chunks are a separate opt-in output and are additive to the
					// budget, like the answer-mode chunk bodies; the reserved framing here
					// is the fetch header plus the note, not the chunk bodies.
					const chunks =
						itemFormat === "markdown"
							? maybeChunkMarkdown((r as any).body, params, chunkingErrors)
							: undefined;
					const chunkFmt = formatChunksText(
						chunks,
						params.overlapTokens ?? DEFAULT_OVERLAP_TOKENS,
					);

					// UX5: the standalone `Response ID:` line is de-emphasized (agents
					// retrieve by URL via aio-webcontent). The ID stays in `details`
					// and in the non-markdown format label above.
					const composed = composeBudgetedFetchText({
						parts: {
							formatLabel,
							title: r.title,
							url: r.url,
							format: itemFormat,
							author: r.author,
							published: r.published,
							site: r.site,
							responseId,
							showResponseId: false,
							chunkHeader: chunkFmt.header || undefined,
							displayContent: "",
							chunkBody: chunkFmt.body || undefined,
							chunkCount: chunks?.length,
							warning:
								chunkingErrors.length > 0
									? `\n\n[WARN] Chunking failed: ${chunkingErrors.join("; ")}`
									: undefined,
						},
						body: displayContent,
						budgetTokens: itemFormat === "markdown" ? budgetTokens : undefined,
						query: params.query as string | undefined,
						url: r.url as string | undefined,
						note: localKnowledgeNote,
					});
					displayContent = composed.display;
					const text = composed.text;

					return {
						content: [{ type: "text", text }],
						details: {
							outPath: r.outPath,
							title: r.title,
							url: r.url,
							responseId,
							browser,
							os,
							proxy,
							truncated: !summarized && !isShort,
							...(localKnowledge ? { localKnowledge } : {}),
							summarized,
							fullLength: preview.length,
							summaryLength: summary?.length,
							status: "done",
							progress: 1,
							spinnerTick: details.spinnerTick,
							// The TUI details payload is for rendering only. Keep it aligned
							// with the agent-visible preview/summary instead of leaking the
							// full in-memory body when the result is marked truncated.
							content: displayContent,
							format: itemFormat,
							// UX1/UX4: outline mode flag + relevance signal for the TUI
							// and for agents deciding whether to read the body.
							outlineMode: outlineMode ? true : undefined,
							outline: (r as any).outline,
							wordCount: (r as any).wordCount,
							chunks,
							hidden: (r as any).hidden,
							hiddenStatus: (r as any).hiddenStatus,
							items: details.items,
						},
						// A caller that asked for less text gets that text; otherwise the
						// whole page, however short the preview shown to the model is.
						...fetchOutput(targets, results, {
							shaped:
								summarized ||
								outlineMode ||
								(itemFormat === "markdown" &&
									(budgetTokens !== undefined || params.prune !== undefined))
									? displayContent
									: undefined,
						}),
					};
				}

				// UX8: multi-source focused answer mode (cited retrieval). When MORE
				// than one URL is fetched WITH a `query` (and no `prune`), pool the
				// chunks from every page, BM25-rank the pool, and return the top-k
				// chunks each labeled with its source URL + heading breadcrumb. This
				// is verifiable cited RETRIEVAL, not a generated answer. Single-URL
				// answer mode (handled above) is unchanged. Full content for every
				// page was already saved + cached by the worker.
				const multiAnswerQuery = params.query as string | undefined;
				const multiAnswerPrune = params.prune as number | undefined;
				const multiAnswerActive =
					targets.length > 1 &&
					!!multiAnswerQuery &&
					!multiAnswerPrune &&
					okResults.length > 0 &&
					okResults.every((r) => ((r as any).format ?? "markdown") === "markdown");
				if (multiAnswerActive) {
					const sources = okResults
						.filter((r) => r.url && (r as any).body)
						.map((r) => ({
							url: r.url as string,
							title: r.title as string | undefined,
							content: (r as any).body as string,
						}));
					const topK =
						(params.topChunks as number | undefined) ?? DEFAULT_TOP_CHUNKS;
					const ranked = rankChunksAcrossSources(sources, multiAnswerQuery!, {
						topK,
						chunkOptions: {
							maxTokens: params.maxTokens as number | undefined,
							overlapTokens: params.overlapTokens as number | undefined,
						},
					});
					if (ranked.length > 0) {
						// The cited-answer block owns its own framing: it states the
						// mode, the verify note and the cache pointer once. The tool
						// layer used to print the same three lines again on top of it
						// (issue #165 F18), spending the budget it claimed to conserve.
						const budgetTokens = params.budgetTokens as number | undefined;
						const header = `Fetched ${okResults.length}/${targets.length} URLs.`;
						const notice =
							`\n[Query: "${truncateVisible(multiAnswerQuery, 64)}"]`;
						const answerText = buildMultiAnswerText({
							ranked,
							query: multiAnswerQuery!,
							sourcesCount: sources.length,
							header,
							notice,
							localKnowledgeNote,
							budgetTokens,
						});
						return {
							content: [
								{
									type: "text",
									text: answerText,
								},
							],
							details: {
								resultSummaries: summarizeResults(results),
								...(localKnowledge ? { localKnowledge } : {}),
								browser,
								os,
								proxy,
								multiAnswerQuery,
								summarized: false,
								status: "done",
								progress: 1,
								spinnerTick: details.spinnerTick,
								// The composed answer, not the bare cited block: the preview
								// must be the text the agent actually received. Keeping a
								// separate unframed variant was a second path that could
								// drift from the one the tool returned.
								content: answerText,
								format: "markdown",
								items: details.items,
								total: targets.length,
								completed: details.completed,
								succeeded: details.succeeded,
								failed: details.failed,
							},
							...fetchOutput(targets, results, {
								query: multiAnswerQuery,
								passages: ranked,
							}),
						};
					}
				}

				let packagePath: string | undefined;
				// compile only makes sense for markdown (which is saved to disk).
				// For html/text/json/raw the body is in-memory.
				const allMarkdown = okResults.every(
					(r) => ((r as any).format ?? "markdown") === "markdown",
				);
				if (params.compile && okResults.length > 0 && allMarkdown) {
					const pages = await Promise.all(
						okResults.map(async (r) => {
							const content = await readFile(r.outPath!, "utf8");
							return {
								url: r.url,
								title: r.title || r.url,
								content,
								relPath: r.outPath!.replace(BASE_TEMP, "").replace(/^\\/, ""),
							};
						}),
					);
					const pkg = await compileContextPackage(
						pages,
						join(BASE_TEMP, "packages"),
						{
							packageName: `webfetch-${Date.now()}`,
						},
					);
					packagePath = pkg.packagePath;
				}

				// Compute RAG chunks for each markdown result, if requested.
				// Other formats are in-memory; caller can chunk them.
				// Use a local Map instead of mutating result objects to
				// keep the data flow explicit.
				const chunksByUrl = new Map<string, Chunk[]>();
				if (params.chunks) {
					for (const r of okResults) {
						const itemFormat = (r as any).format ?? "markdown";
						if (itemFormat === "markdown" && r.url) {
							const c = maybeChunkMarkdown((r as any).body, params, chunkingErrors);
							if (c) chunksByUrl.set(r.url, c);
						}
					}
				}

				const lines = [
					`Fetched ${okResults.length}/${targets.length} URLs:`,
					packagePath ? `\n📦 Compiled package: ${packagePath}` : "",
					"",
					...okResults.map((r) => {
						const itemFormat = (r as any).format ?? "markdown";
						const dest = r.outPath
							? `→ ${r.outPath} (${r.length} chars)`
							: `→ ${itemFormat} (${r.length} chars, in-memory)`;
						const chunks = r.url ? chunksByUrl.get(r.url) : undefined;
						const chunkFmt = formatChunksText(
							chunks,
							params.overlapTokens ?? DEFAULT_OVERLAP_TOKENS,
							"  ",
						);
						return `✓ ${r.title} — ${r.url}\n  ${dest}${(r as any).responseId ? `\n  ID: ${(r as any).responseId}` : ""}${chunkFmt.header ? `\n${chunkFmt.header}` : ""}${chunkFmt.body}`;
					}),
					...(errResults.length
						? [
								"",
								"Errors:",
								...errResults.map((r) => {
									const code = (r as any).fetchError?.code ?? (r as any).errorInfo?.code; // phase-aware (e.g. blocked_ssrf) over legacy errorInfo.code
									const sc =
										(r as any).fetchError?.statusCode ?? (r as any).errorInfo?.statusCode;
									const tag = [code, sc ? `HTTP ${sc}` : null]
										.filter(Boolean)
										.join(", ");
									const suffix = tag ? ` [${tag}]` : "";
									// P1(b): if the error message names a *different* URL than
									// this result slot, label the mismatch so the line cannot
									// mislead the reader into thinking r.url caused an error
									// that actually belongs to another URL.
									const mismatch = detectErrorMisattribution(r.url, r.error)
										? " [error references a different URL]"
										: "";
									return `✗ ${r.url}: ${r.error}${mismatch}${suffix}`;
								}),
							]
						: []),
					chunkingErrors.length > 0
						? [
								"",
								"[WARN] Chunking failed for some results:",
								...chunkingErrors.map((e) => `  - ${e}`),
							]
						: [],
				];
				return {
					content: [{ type: "text", text: lines.join("\n") + localKnowledgeNote }],
					details: {
						resultSummaries: summarizeResults(results),
						...(localKnowledge ? { localKnowledge } : {}),
						browser,
						os,
						packagePath,
						status: okResults.length === targets.length ? "done" : "error",
						progress: 1,
						spinnerTick: details.spinnerTick,
						items: details.items,
						total: targets.length,
						completed: details.completed,
						succeeded: details.succeeded,
						failed: details.failed,
						format: "markdown",
					},
					...fetchOutput(targets, results, { packagePath }),
				};
			} finally {
				if (spinnerTimer) clearInterval(spinnerTimer);
			}
		},

		renderCall(args: unknown, theme: any) {
			const callArgs =
				args && typeof args === "object" ? (args as Record<string, unknown>) : {};
			return createCallComponent(callArgs, theme);
		},

		renderResult(
			result: any,
			options: { expanded: boolean; isPartial: boolean },
			theme: any,
		) {
			const details = (result?.details ?? {}) as WebfetchDetails;
			if (options.isPartial) {
				return createProgressComponent(details, theme);
			}
			return createResultComponent(details, options.expanded, theme);
		},
	});
}
