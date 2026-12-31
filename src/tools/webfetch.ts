/**
 * `aio-webfetch`: fetch the pages (`webfetch-page.ts`), then answer with the view
 * the call asked for: one page, passages that answer a query, or a list.
 */
import { join } from "node:path";
import type {
	AgentToolUpdateCallback,
	ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { withCallSignal } from "../call-context.ts";
import { DEFAULT_OVERLAP_TOKENS, formatChunksText } from "../chunker.ts";
import { MAX_PREVIEW_CHARS } from "../content.ts";
import { compileContextPackage } from "../context-package.ts";
import { DEFAULT_OS, getLatestChromeProfile } from "../fetch.ts";
import {
	aiSummaryAvailable,
	ensureChrome,
	summarizeUrl,
} from "../google-ai.ts";
import {
	rankChunksAcrossSources,
	truncateVisible,
	type RankedChunk,
} from "../multi-answer.ts";
import {
	BASE_TEMP,
	focusedSummaryAnnotation,
	getSearchContext,
	shouldInjectSearchContext,
	summaryCache,
	summaryCacheKey,
} from "../session-store.ts";
import { queryIndex } from "../webquery-index.ts";
import { TOOL_METADATA } from "./lazy.ts";
import type { WebfetchParams } from "./params.ts";
import {
	createCallComponent,
	createProgressComponent,
	createResultComponent,
	type FetchItemProgress,
	SPINNER_INTERVAL_MS,
	type WebfetchDetails,
} from "./render-result.ts";
import {
	contentBudget,
	failed,
	InvalidArgumentsError,
	succeeded,
	toolErrorFrom,
	type ToolError,
} from "./tool-result.ts";
import { normalizeFetchTarget, runInBatches, summarizeResults } from "./utils.ts";
import {
	fetchPage,
	type FailedPage,
	type FetchedPage,
	type PageResult,
} from "./webfetch-page.ts";
import {
	applyQueryAnswerMode,
	buildCompactJsonPreview,
	buildDeterministicSummary,
	buildFrugalPreview,
	buildMultiAnswerText,
	buildOutlineDisplay,
	composeBudgetedFetchText,
	DEFAULT_TOP_CHUNKS,
	detectErrorMisattribution,
	displayBodyForFormat,
	FRUGAL_PREVIEW_THRESHOLD_CHARS,
	maybeChunkMarkdown,
	trimPreviewFrontmatter,
} from "./webfetch-text.ts";
import { resolveCorpusDir } from "./webquery.ts";

/** Pages of one call fetched at the same time. */
const CONCURRENCY = 4;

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
 * The typed result. The call failed only when every page did; a batch that got
 * some pages is a success whose failed pages carry their own error. With
 * `passages` the page text is left out: the caller asked for the answer, and
 * the full text is one `aio-webcontent` call away.
 */
function fetchOutput(
	targets: string[],
	results: PageResult[],
	extra: {
		query?: string;
		passages?: RankedChunk[];
		/** The bounded text of a single page, when the caller asked for one. */
		shaped?: string;
		packagePath?: string;
	} = {},
) {
	const take = contentBudget();
	const pageError = (page: FailedPage): ToolError =>
		toolErrorFrom(page.fetchError ?? new Error(page.error));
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
			staleSince: r.stale?.date,
			...(extra.passages ? {} : take(extra.shaped ?? r.body)),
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
	const [firstFailure] = failures;
	if (!firstFailure || failures.length < results.length) {
		return succeeded("aio-webfetch", fields);
	}
	const first = pageError(firstFailure);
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

/** What one call knows, for the views below. */
interface Call {
	params: WebfetchParams;
	targets: string[];
	pages: PageResult[];
	/** How the pages were fetched, for the reader's details. */
	via: { browser: string; os: string; proxy?: string };
	progress: WebfetchDetails;
	localKnowledge?: LocalKnowledge;
	/** The note about local knowledge, or "". */
	note: string;
}

/** Live progress of a call: `details` is what the reader sees. */
function trackProgress(
	targets: string[],
	onUpdate: AgentToolUpdateCallback | undefined,
) {
	const items: FetchItemProgress[] = targets.map((url, index) => ({
		index,
		url,
		status: "queued",
		progress: 0,
	}));
	const details: WebfetchDetails = {
		total: targets.length,
		completed: 0,
		succeeded: 0,
		failed: 0,
		items,
		url: targets[0],
		status: "connecting",
		progress: 0,
		spinnerTick: 0,
		format: "markdown",
	};
	const emit = () =>
		onUpdate?.({
			content: [{ type: "text", text: `Fetching ${details.url}…` }],
			details: { ...details },
		});
	const spinner =
		onUpdate &&
		setInterval(() => {
			details.spinnerTick = (details.spinnerTick ?? 0) + 1;
			emit();
		}, SPINNER_INTERVAL_MS);
	// Must not keep a one-shot `pi -p` alive.
	spinner?.unref?.();
	return {
		details,
		update(index: number, change: Partial<FetchItemProgress>) {
			Object.assign(items[index]!, change);
			details.succeeded = items.filter((it) => it.status === "done").length;
			details.failed = items.filter((it) => it.status === "error").length;
			details.completed = details.succeeded + details.failed;
			emit();
		},
		stop: () => clearInterval(spinner),
	};
}

/** Cookies and connections shared by the pages of a batch, when available. */
async function openSession({ browser, os, proxy }: Call["via"]) {
	try {
		const { createSession } = await import("wreq-js");
		return await createSession({
			browser: browser as any,
			os: os as any,
			...(proxy ? { proxy } : {}),
		});
	} catch {
		return undefined; // each page then gets its own connection
	}
}

async function fetchPages(
	{ params, targets, via }: Pick<Call, "params" | "targets" | "via">,
	update: (index: number, change: Partial<FetchItemProgress>) => void,
): Promise<PageResult[]> {
	const single = targets.length === 1;
	const wreqSession = single ? undefined : await openSession(via);
	try {
		return await runInBatches(
			targets,
			Math.min(CONCURRENCY, targets.length),
			(target, index) =>
				fetchPage(
					target,
					{ params, ...via, wreqSession, out: single ? params.out : undefined },
					(change) => update(index, change),
				),
		);
	} finally {
		await wreqSession?.close().catch(() => {});
	}
}

/** A page that could not be fetched. */
function failureView(call: Call, page: FailedPage) {
	const { fetchError: fe, userErrorSummary: summary } = page;
	const tags = fe
		? `[phase=${fe.phase} code=${fe.code} category=${fe.category} retryable=${fe.retryable}${fe.statusCode ? ` http=${fe.statusCode}` : ""}]`
		: "";
	const text = `✗ Failed to fetch ${page.url}\n${tags ? "" : "\n"}${summary}\n${tags ? `${tags}\n` : ""}${page.error}`;
	return {
		content: [{ type: "text" as const, text: text.trim() + call.note }],
		details: {
			url: page.url,
			status: "error",
			progress: 1,
			spinnerTick: call.progress.spinnerTick,
			errorText: page.error,
			userErrorSummary: summary,
			suggestedTimeoutMs: page.suggestedTimeoutMs,
			errorPhase: fe?.phase,
			errorCategory: fe?.category,
			errorRetryable: fe?.retryable,
			...localDetails(call),
			items: call.progress.items,
		},
		...fetchOutput(call.targets, call.pages),
	};
}

const localDetails = ({ localKnowledge }: Call) =>
	localKnowledge ? { localKnowledge } : {};

const chunkOptions = ({ maxTokens, overlapTokens }: WebfetchParams) => ({
	maxTokens,
	overlapTokens,
});

/** The model's text and the reader's details for one fetched page. */
function pageResult(
	call: Call,
	page: FetchedPage,
	shown: { label: string; body: string; budgetTokens?: number },
) {
	const { params } = call;
	const errors: string[] = [];
	const chunks =
		page.format === "markdown"
			? maybeChunkMarkdown(page.body, params, errors)
			: undefined;
	const chunkText = formatChunksText(
		chunks,
		params.overlapTokens ?? DEFAULT_OVERLAP_TOKENS,
	);
	// The budget covers the header and the note as well as the body.
	const composed = composeBudgetedFetchText({
		parts: {
			formatLabel: shown.label,
			title: page.title,
			url: page.url,
			format: page.format,
			author: page.author,
			published: page.published,
			site: page.site,
			chunkHeader: chunkText.header || undefined,
			displayContent: "",
			chunkBody: chunkText.body || undefined,
			chunkCount: chunks?.length,
			warning: errors.length
				? `\n\n[WARN] Chunking failed: ${errors.join("; ")}`
				: undefined,
		},
		body: shown.body,
		budgetTokens: shown.budgetTokens,
		query: params.query,
		url: page.url,
		note: call.note,
	});
	return {
		content: [{ type: "text" as const, text: composed.text }],
		details: {
			outPath: page.outPath,
			title: page.title,
			url: page.url,
			responseId: page.responseId,
			browser: call.via.browser,
			os: call.via.os,
			...localDetails(call),
			status: "done",
			progress: 1,
			spinnerTick: call.progress.spinnerTick,
			// What the model got, never the full page.
			content: composed.display,
			format: page.format,
			outline: page.outline,
			wordCount: page.wordCount,
			chunks,
			hidden: page.hidden,
			hiddenStatus: page.hiddenStatus,
			items: call.progress.items,
		},
	};
}

/** Says that a page is an older copy, because every view must. */
const staleLabel = ({ stale }: FetchedPage) =>
	stale &&
	`⚠ Could not load the page now (${stale.reason}); this is the copy from ${stale.date}. Nothing was saved or compared.`;

/** Where the whole page is, for the notices below. */
const savedLabel = (page: FetchedPage) =>
	staleLabel(page) ??
	(page.outPath
		? `✓ Fetched and saved to ${page.outPath}`
		: "✓ Unchanged on the server; this is the cached copy");

/** The passages of one page that answer `query`, or undefined if none do. */
function answerView(call: Call, page: FetchedPage, fullLength: number) {
	const { params } = call;
	const { query, topChunks: topK = DEFAULT_TOP_CHUNKS } = params;
	if (!query || params.prune || page.format !== "markdown") return undefined;
	const answer = applyQueryAnswerMode(
		page.body,
		query,
		topK,
		chunkOptions(params),
	);
	if (answer === undefined) return undefined;

	const notice = `[Answer mode: top ${topK} chunks for "${query}". Full content${page.outPath ? `: ${fullLength} chars` : ` cached (result ID ${page.responseId})`}.]`;
	const result = pageResult(call, page, {
		label: `${savedLabel(page)}\n${notice}`,
		body: answer,
		budgetTokens: params.budgetTokens,
	});
	return {
		content: result.content,
		details: {
			...result.details,
			truncated:
				params.budgetTokens !== undefined && result.details.content !== answer,
			summarized: false,
			fullLength,
		},
		...fetchOutput(call.targets, call.pages, {
			query,
			passages: rankChunksAcrossSources(
				[{ url: page.url, title: page.title, content: page.body }],
				query,
				{ topK, chunkOptions: chunkOptions(params) },
			),
		}),
	};
}

/** GitHub and API-backed pages are compact already. */
function isWorthSummarizing(page: FetchedPage, preview: string): boolean {
	// A provider may report an address that is not a full URL.
	const hostname = URL.canParse(page.url) ? new URL(page.url).hostname : "";
	const isGitHub = [
		"github.com",
		"raw.githubusercontent.com",
		"gist.github.com",
	].some((host) => hostname === host || hostname.endsWith(`.${host}`));
	return !isGitHub && !preview.includes("> via ");
}

/** Google's AI summary of a page, or a plain one when that fails. */
async function summarize(
	page: FetchedPage,
	preview: string,
): Promise<string | null> {
	// The last search only steers the summary when it is about this page.
	const lastSearch = getSearchContext()?.query;
	const heading = preview
		.split("\n")
		.find((line) => /^#{1,6}\s/.test(line))
		?.replace(/^#{1,6}\s*/, "");
	const context =
		lastSearch &&
		shouldInjectSearchContext(lastSearch, {
			url: page.url,
			title: page.title,
			heading,
		})
			? lastSearch
			: undefined;
	const key = summaryCacheKey(page.url, context);
	const cached = summaryCache.get(key);
	if (cached) return cached;
	try {
		await ensureChrome(undefined, { signal: withCallSignal() });
		const summary = await summarizeUrl(page.url, { timeoutMs: 15000, context });
		if (!summary) return null;
		// Say so when the summary is not neutral, also when it is served again.
		const noted = context ? summary + focusedSummaryAnnotation(context) : summary;
		summaryCache.set(key, noted);
		return noted;
	} catch {
		return buildDeterministicSummary(preview) || null;
	}
}

/** What a page shows when no passage was asked for, and the notice about it. */
function choosePreview(
	page: FetchedPage,
	preview: string,
	{ outline, summary }: { outline: boolean; summary: string | null },
): { notice: string; body: string } {
	const total = `${preview.length} chars`;
	const { outPath, responseId } = page;
	const saved = outPath && `saved to ${outPath}.`;
	const cached = "cached — retrieve with aio-webcontent by URL.";
	if (outline) {
		return {
			notice: `[Outline mode: heading structure only. Full content (${total}) ${saved ? `${saved} Fetch a section with aio-webfetch(query) or the whole page with aio-webcontent.` : cached}]`,
			body: buildOutlineDisplay(preview, { url: page.url }),
		};
	}
	if (preview.length <= MAX_PREVIEW_CHARS) return { notice: "", body: preview };
	if (summary) {
		return {
			notice: `[AI-summarized by Google AI. Full content (${total}${saved ? `) ${saved} Use the read tool for full text.` : `, result ID ${responseId}).`}]`,
			body: summary,
		};
	}
	const json = buildCompactJsonPreview(preview, {
		outPath,
		responseId,
		length: preview.length,
	});
	if (json) return { notice: "", body: json };
	if (preview.length > FRUGAL_PREVIEW_THRESHOLD_CHARS) {
		return {
			notice: `[Frugal preview: outline + largest section shown (${total} total). Full content ${saved ? `${saved} Use aio-webcontent (by URL) or read the file for the rest.` : cached}]`,
			body: buildFrugalPreview(preview, { url: page.url }),
		};
	}
	return {
		notice: `[Preview truncated: ${total} total, ${MAX_PREVIEW_CHARS} chars shown. ${saved ? "Use the read tool for full content." : `Full result ID: ${responseId}.`}]`,
		body: preview.slice(0, MAX_PREVIEW_CHARS),
	};
}

async function pageView(call: Call, page: FetchedPage) {
	const { params } = call;
	// `prune` bounds what is shown; the saved page stays whole (issue #171).
	const preview = displayBodyForFormat(
		page.body,
		page.format,
		params.prune,
		params.query,
	).returned;
	const answer = answerView(call, page, preview.length);
	if (answer) return answer;

	const isMarkdown = page.format === "markdown";
	const outline = params.outline === true && isMarkdown;
	const isShort = preview.length <= MAX_PREVIEW_CHARS;
	const summary =
		params.summarize &&
		!outline &&
		!isShort &&
		aiSummaryAvailable() &&
		isWorthSummarizing(page, preview)
			? await summarize(page, preview)
			: null;
	const { notice, body } = choosePreview(page, preview, { outline, summary });
	const label = isMarkdown || page.stale
		? savedLabel(page)
		: `✓ Fetched as ${page.format} (${preview.length} chars, result ID ${page.responseId})`;
	const result = pageResult(call, page, {
		label: notice ? `${label}\n${notice}` : label,
		body: isMarkdown && !outline ? trimPreviewFrontmatter(body) : body,
		budgetTokens: isMarkdown ? params.budgetTokens : undefined,
	});
	// A caller that asked for less text gets that text; otherwise the whole
	// page, however short the preview shown to the model is.
	const asksForLess =
		summary !== null ||
		outline ||
		(isMarkdown &&
			(params.budgetTokens !== undefined || params.prune !== undefined));
	return {
		content: result.content,
		details: {
			...result.details,
			truncated: summary === null && !isShort,
			summarized: summary !== null,
			fullLength: preview.length,
			summaryLength: summary?.length,
			outlineMode: outline || undefined,
		},
		...fetchOutput(call.targets, call.pages, {
			shaped: asksForLess ? result.details.content : undefined,
		}),
	};
}

/** The details every batch shares: no page text, so sessions stay small. */
const batchDetails = (call: Call) => {
	const { spinnerTick, items, total, completed, succeeded, failed } =
		call.progress;
	return {
		resultSummaries: summarizeResults(call.pages),
		...localDetails(call),
		browser: call.via.browser,
		os: call.via.os,
		progress: 1,
		spinnerTick,
		items,
		total,
		completed,
		succeeded,
		failed,
		format: "markdown",
	};
};

/** The passages across all pages that answer `query`, each with its source. */
function batchAnswerView(call: Call, fetched: FetchedPage[]) {
	const { params, targets } = call;
	const { query } = params;
	if (
		!query ||
		params.prune ||
		!fetched.length ||
		fetched.some((page) => page.format !== "markdown")
	) {
		return undefined;
	}
	const sources = fetched
		.filter((page) => page.body)
		.map(({ url, title, body }) => ({ url, title, content: body }));
	const ranked = rankChunksAcrossSources(sources, query, {
		topK: params.topChunks ?? DEFAULT_TOP_CHUNKS,
		chunkOptions: chunkOptions(params),
	});
	if (!ranked.length) return undefined;
	const old = fetched.flatMap((page) =>
		page.stale ? `\n${page.url}: ${staleLabel(page)}` : [],
	);
	const text = buildMultiAnswerText({
		ranked,
		query,
		sourcesCount: sources.length,
		header: `Fetched ${fetched.length}/${targets.length} URLs.${old.join("")}`,
		notice: `\n[Query: "${truncateVisible(query, 64)}"]`,
		localKnowledgeNote: call.note,
		budgetTokens: params.budgetTokens,
	});
	return {
		content: [{ type: "text" as const, text }],
		details: {
			...batchDetails(call),
			multiAnswerQuery: query,
			summarized: false,
			status: "done",
			content: text,
		},
		...fetchOutput(targets, call.pages, { query, passages: ranked }),
	};
}

/** Put the whole pages of a batch into one file. */
async function compilePages(pages: FetchedPage[]): Promise<string | undefined> {
	const sources = pages.map(({ url, title, outPath, full }) => ({
		url,
		title: title || url,
		content: full,
		relPath: outPath?.replace(BASE_TEMP, "").replace(/^\\/, "") ?? url,
	}));
	const { packagePath } = await compileContextPackage(
		sources,
		join(BASE_TEMP, "packages"),
		{ packageName: `webfetch-${Date.now()}` },
	);
	return packagePath;
}

async function listView(call: Call, fetched: FetchedPage[]) {
	const { params, targets } = call;
	const packagePath =
		params.compile &&
		fetched.length &&
		fetched.every((page) => page.format === "markdown")
			? await compilePages(fetched)
			: undefined;

	const chunkErrors: string[] = [];
	const fetchedLines = fetched.map((page) => {
		const chunkText = formatChunksText(
			page.format === "markdown"
				? maybeChunkMarkdown(page.body, params, chunkErrors)
				: undefined,
			params.overlapTokens ?? DEFAULT_OVERLAP_TOKENS,
			"  ",
		);
		const place = page.outPath
			? `${page.outPath} (${page.length} chars)`
			: `${page.format} (${page.length} chars, in-memory)`;
		const old = staleLabel(page);
		return `✓ ${page.title} — ${page.url}${old ? `\n  ${old}` : ""}\n  → ${place}\n  ID: ${page.responseId}${chunkText.header ? `\n${chunkText.header}` : ""}${chunkText.body}`;
	});
	const failedLines = call.pages
		.filter((page) => !page.ok)
		.map(({ url, error, fetchError }) => {
			// Label an error that names another page, so it cannot mislead.
			const mismatch = detectErrorMisattribution(url, error)
				? " [error references a different URL]"
				: "";
			const status = fetchError?.statusCode;
			const tag = fetchError
				? ` [${fetchError.code}${status ? `, HTTP ${status}` : ""}]`
				: "";
			return `✗ ${url}: ${error}${mismatch}${tag}`;
		});
	const lines = [
		`Fetched ${fetched.length}/${targets.length} URLs:`,
		...(packagePath ? ["", `📦 Compiled package: ${packagePath}`] : []),
		"",
		...fetchedLines,
		...(failedLines.length ? ["", "Errors:", ...failedLines] : []),
		...(chunkErrors.length
			? [
					"",
					"[WARN] Chunking failed for some results:",
					...chunkErrors.map((error) => `  - ${error}`),
				]
			: []),
	];
	return {
		content: [{ type: "text" as const, text: lines.join("\n") + call.note }],
		details: {
			...batchDetails(call),
			packagePath,
			status: failedLines.length ? "error" : "done",
		},
		...fetchOutput(targets, call.pages, { packagePath }),
	};
}

export function registerWebfetchTool(pi: ExtensionAPI): void {
	pi.registerTool({
		...TOOL_METADATA["aio-webfetch"],
		async execute(_toolCallId, params, _signal, onUpdate) {
			const targets = resolveFetchTargets(params.url, params.urls);
			if (!targets.length) {
				throw new InvalidArgumentsError("Provide either 'url' or 'urls'");
			}
			const via = {
				browser: params.browser ?? getLatestChromeProfile(),
				os: params.os ?? DEFAULT_OS,
				proxy: params.proxy,
			};
			const progress = trackProgress(targets, onUpdate);
			try {
				const localKnowledge = params.localCheck
					? await runLocalKnowledgePreCheck(targets, params.query)
					: undefined;
				const call: Call = {
					params,
					targets,
					via,
					pages: await fetchPages({ params, targets, via }, progress.update),
					progress: progress.details,
					localKnowledge,
					note: formatLocalKnowledgeNote(localKnowledge),
				};
				const [first] = call.pages;
				if (first && targets.length === 1) {
					return first.ok ? await pageView(call, first) : failureView(call, first);
				}
				const fetched = call.pages.filter((page) => page.ok);
				return batchAnswerView(call, fetched) ?? (await listView(call, fetched));
			} finally {
				progress.stop();
			}
		},

		renderCall(args, theme) {
			return createCallComponent({ ...args }, theme);
		},

		renderResult(result, { expanded, isPartial }, theme) {
			const details = (result?.details ?? {}) as WebfetchDetails;
			return isPartial
				? createProgressComponent(details, theme)
				: createResultComponent(details, expanded, theme);
		},
	});
}
