/**
 * The text `aio-webfetch` returns: summaries, outlines, previews, answers and
 * the token budget. Pure functions; nothing here fetches or stores.
 */
import { createBM25Scorer } from "../bm25.ts";
import {
	chunkHeadings,
	chunkMarkdown,
	type Chunk,
} from "../chunker.ts";
import { MAX_PREVIEW_CHARS } from "../content.ts";
import { stripWrapper } from "../markdown-frontmatter.ts";
import { formatMultiSourceAnswer } from "../multi-answer.ts";
import {
	extractOutline,
	renderOutlineText,
	selectFrugalSection,
	splitSections,
} from "../outline.ts";
import {
	applyTokenBudget,
	pruneMarkdown,
	trimToTokenBudget,
} from "../prune-markdown.ts";
import { estimateTokens } from "../token-count.ts";
import { contentBudgetForFraming } from "./utils.ts";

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

	// Over ALL chunks, not just the selected ones: a heading can sit in an earlier chunk.
	const headings = chunkHeadings(chunks);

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
		const heading = headings[chunks.indexOf(chunk)];
		let text = chunk.text;
		const prefix = chunk.overlapPrefix;
		if (prefix && lastDisplayedBody.endsWith(prefix)) {
			// `overlapPrefix` is the span itself; the chunker joined it with a blank
			// line, so the display copy drops the span plus that separator.
			text = text.slice(prefix.length).replace(/^\s+/, "");
		}
		// Not above a chunk that opens with that heading itself.
		const breadcrumb =
			heading && !/^#{1,6}\s/.test(text) ? `> **${heading}**\n\n` : "";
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
