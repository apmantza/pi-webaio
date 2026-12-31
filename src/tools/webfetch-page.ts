/**
 * One page of an `aio-webfetch` call: fetch it, keep the full copy (saved file,
 * content cache, stored result) and hand back what the call may show.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pullPageEnhanced } from "../content.ts";
import { diffContent } from "../content-diff.ts";
import { contentHashShort } from "../content-hash.ts";
import { smartFetch } from "../fetch.ts";
import { fetchFirecrawl } from "../firecrawl.ts";
import { inspectHiddenContent, type HiddenItem } from "../hidden-content.ts";
import {
	attachValidators,
	buildConditionalHeaders,
	drainCapturedValidators,
	extractValidators,
	getRevalidationCandidate,
	refreshEntryOnNotModified,
} from "../http-validators.ts";
import {
	extractInteractables,
	formatInteractablesSection,
} from "../interactive-elements.ts";
import { extractOutline, type OutlineHeading } from "../outline.ts";
import { fetchParallel, parallelAvailable } from "../parallel.ts";
import {
	BASE_TEMP,
	getStoredContent,
	getStoredContentAnyAge,
	storeContent,
} from "../session-store.ts";
import { splitFrontmatter } from "../markdown-frontmatter.ts";
import { storeResult } from "../storage.ts";
import { fetchTinyfish, tinyfishAvailable } from "../tinyfish.ts";
import type { FetchErrorInfo, FetchOpts, PullResult } from "../types.ts";
import {
	buildUserFacingFetchErrorSummary,
	classifyError,
	createFetchError,
	FETCH_ERROR_CODES,
	FETCH_PHASES,
	fetchErrorFromStatus,
	isFetchError,
	suggestRetryTimeoutMs,
	type FetchError,
} from "./fetch-error.ts";
import type { WebfetchParams } from "./params.ts";
import {
	applyFormat,
	type FetchItemProgress,
	type FormattedOutput,
} from "./render-result.ts";
import {
	frontmatter,
	normalizeFetchTarget,
	safeResolveInBaseTemp,
} from "./utils.ts";

export interface FetchedPage {
	ok: true;
	url: string;
	title?: string;
	author?: string;
	published?: string;
	site?: string;
	/** The saved file; only markdown fetched just now is saved. */
	outPath?: string;
	/** Set when the site could not be reached and this is an older copy. */
	stale?: { date?: string; reason?: string };
	length: number;
	responseId: string;
	/** What this call shows. */
	body: string;
	/** The whole page as markdown, as in its saved file. */
	full: string;
	format: FormattedOutput["format"];
	outline: OutlineHeading[];
	wordCount: number;
	hidden?: HiddenItem[];
	hiddenStatus?: ReturnType<typeof inspectHiddenContent>["status"];
}

export interface FailedPage {
	ok: false;
	url: string;
	error: string;
	userErrorSummary: string;
	fetchError?: FetchError;
	suggestedTimeoutMs?: number;
}

export type PageResult = FetchedPage | FailedPage;

/** What the pages of one call share. */
export interface PageOptions {
	params: WebfetchParams;
	browser: string;
	os: string;
	proxy?: string;
	/** Connection and cookies shared by the pages of a batch. */
	wreqSession?: FetchOpts["wreqSession"];
	/** `out` names one file, so it only applies when one page is asked for. */
	out?: string;
}

type Report = (progress: Partial<FetchItemProgress>) => void;

/** Fetch one page. Never throws: a page that fails must not take the others along. */
export async function fetchPage(
	target: string,
	options: PageOptions,
	report: Report,
): Promise<PageResult> {
	const startedAt = Date.now();
	report({ status: "fetching", progress: 0.1 });
	const guard = normalizeFetchTarget(target);
	const url = guard.ok ? guard.parsed.href : target;
	let page: PageResult;
	if (guard.ok) {
		try {
			page = await loadPage(guard.parsed, options, report, startedAt);
		} catch (thrown) {
			page = failedPage(
				url,
				isFetchError(thrown) ? thrown : classifyError(thrown, { url }),
			);
		}
	} else {
		// A scheme mistake is a refusal, not a network failure (issue #165 F4).
		page = failedPage(
			url,
			guard.code === "unsupported_protocol"
				? createFetchError(
						"unsupported_protocol",
						`Unsupported protocol ${guard.scheme} for ${target}. Only http(s) URLs can be fetched.`,
						{ url, phase: "validation" },
					)
				: createFetchError("invalid_url", `Bad URL: ${target}`, {
						url,
						phase: "validation",
					}),
		);
	}
	report({
		progress: 1,
		elapsedMs: Date.now() - startedAt,
		...(page.ok
			? { status: "done" }
			: { status: "error", error: page.userErrorSummary }),
	});
	return page;
}

function failedPage(
	url: string,
	fetchError: FetchError | undefined,
	error = fetchError?.message ?? "Fetch failed",
): FailedPage {
	return {
		ok: false,
		url,
		error,
		userErrorSummary: fetchError
			? buildUserFacingFetchErrorSummary(fetchError)
			: error,
		fetchError,
		suggestedTimeoutMs: fetchError && suggestRetryTimeoutMs(fetchError),
	};
}

async function loadPage(
	url: URL,
	options: PageOptions,
	report: Report,
	startedAt: number,
): Promise<PageResult> {
	const { params } = options;
	const outFile = resolveOutFile(url, options.out);

	if (canServeCachedCopy(params)) {
		const unchanged = await revalidate(url.href, options);
		if (unchanged) return unchanged;
	}
	report({ status: "loading", progress: 0.4 });

	// Read before the fetch below replaces it. An expired copy still counts:
	// the question is what changed since, however long ago that was.
	const baseline = params.diff ? getStoredContentAnyAge(url.href) : null;
	const previous = baseline && { content: baseline.content, timestamp: baseline.timestamp };

	let result = await pull(url.href, options);
	if (
		!result.ok &&
		params.mode !== "browser" &&
		(result.errorInfo?.retryable || result.errorInfo?.code === "blocked")
	) {
		report({ status: "loading", progress: 0.65 });
		const inBrowser = await pullPageEnhanced(url.href, {
			browser: options.browser,
			os: options.os,
			proxy: options.proxy,
			mode: "browser",
			wreqSession: options.wreqSession,
		}).catch((thrown) => {
			// The browser got further than the first try and was led to a private
			// address. That is the answer, not the first try's "could not connect".
			if (isFetchError(thrown) && thrown.code === "blocked_ssrf") throw thrown;
			return null;
		});
		if (inBrowser?.ok) result = inBrowser;
	}
	if (!result.ok) {
		// The rich error knows how far the download got; `errorInfo` is what
		// remains on paths that do not build one.
		return failedPage(
			url.href,
			result.fetchError ??
				fromErrorInfo(result.errorInfo, url.href, Date.now() - startedAt),
			result.error,
		);
	}
	report({ status: "processing", progress: 0.85 });

	const title = result.title || url.pathname;
	const meta = {
		author: result.author,
		published: result.published,
		site: result.site,
		language: result.language,
		wordCount: result.wordCount,
	};
	// What is kept: the whole page, whatever part of it this call shows (issue
	// #171). Later fetches are answered from it.
	// A stale result is the kept page itself, header included, under a notice.
	const head = result.stale ? "" : frontmatter(title, result.url, meta);
	const kept = head + (result.content ?? "");
	const actions = params.interactive ? listActions(result.rawHtml) : "";
	const saved = head + actions + (result.content ?? "");
	const shown = head + slice(actions + (result.content ?? ""), params);
	// What is hidden in the page is for this caller only. Later fetches read the
	// kept copy and must see the ordinary page.
	const hidden = params.reveal
		? inspectHiddenContent(result.rawHtml)
		: undefined;
	const formatted = applyFormat(
		{ ...result, ok: true },
		params.format,
		hidden?.section
			? `${shown}\n\n[UNTRUSTED WEB CONTENT START]\n${hidden.section}[UNTRUSTED WEB CONTENT END]`
			: shown,
	);

	let outPath: string | undefined;
	// Saving a stale page would make the old copy pass for a new one.
	if (formatted.savedToDisk && !result.stale) {
		outPath = resolve(outFile);
		await mkdir(dirname(outPath), { recursive: true });
		await writeFile(outPath, saved, "utf8");
		storeContent(result.url, result.title, kept, undefined, meta);
		const validators = drainCapturedValidators(result.url);
		if (validators) attachValidators(result.url, validators);
	}
	const responseId = await storeResult(result.url, formatted.body, "webfetch", {
		title,
		ttlSeconds: params.cacheTtlSeconds,
		meta: { format: formatted.format, savedToDisk: outPath !== undefined },
	});

	const isDiff =
		params.diff === true && formatted.format === "markdown" && !result.stale;
	const body = isDiff
		? describeChanges(result.url, previous, kept)
		: formatted.body;
	const outline = extractOutline(isDiff ? kept : (result.content ?? ""));
	return {
		ok: true,
		url: result.url,
		title,
		author: result.author,
		published: result.published,
		site: result.site,
		outPath,
		stale: result.stale
			? { date: result.staleDate, reason: result.staleReason }
			: undefined,
		length: body.length,
		responseId,
		body,
		full: saved,
		format: formatted.format,
		outline: outline.headings,
		wordCount: outline.totalWords,
		hidden: hidden?.items,
		hiddenStatus: hidden?.status,
	};
}

function resolveOutFile(url: URL, out: string | undefined): string {
	if (out) return safeResolveInBaseTemp(out);
	const name = url.pathname.replace(/^\//, "").replace(/\//g, "-") || "index";
	// Pages that differ only in the query (`item?id=1`) are different pages and
	// must not overwrite each other.
	const query = url.search ? `-${contentHashShort(url.search)}` : "";
	return join(BASE_TEMP, url.hostname, `${name}${query}.md`);
}

/**
 * Whether the cached copy can answer this call once the server confirms it is
 * current. The copy is the page's markdown and nothing is saved again, so a call
 * that asks for another format, a part of the page, its HTML source, a file or
 * another way to fetch it needs a fetch.
 */
export function canServeCachedCopy(params: WebfetchParams): boolean {
	return (
		(params.format ?? "markdown") === "markdown" &&
		params.mode !== "browser" &&
		params.start_index === undefined &&
		params.max_length === undefined &&
		params.out === undefined &&
		!params.bypass &&
		!params.reveal &&
		!params.interactive &&
		!params.firecrawl &&
		!params.tinyfish &&
		!params.parallel
	);
}

/**
 * Ask the server whether an expired copy is still current (issue #46). Returns
 * the page when it is, undefined when it has to be fetched.
 */
async function revalidate(
	url: string,
	{ params, browser, os, proxy, wreqSession }: PageOptions,
): Promise<FetchedPage | undefined> {
	const expired = getRevalidationCandidate(url);
	if (!expired) return undefined;
	const cachedAt = new Date(expired.timestamp).toISOString(); // the refresh below resets it
	const response = await smartFetch(url, {
		browser,
		os,
		proxy,
		wreqSession,
		headers: buildConditionalHeaders(expired),
	});
	if (response?.status !== 304) return undefined;
	refreshEntryOnNotModified(url, extractValidators(response.headers));
	const copy = getStoredContent(url);
	if (!copy?.content) return undefined;

	const body = params.diff
		? `Unchanged since ${cachedAt}, 0 changes (304 Not Modified — server confirmed content identical).`
		: copy.content;
	const outline = extractOutline(copy.content);
	return {
		ok: true,
		url,
		title: copy.title,
		length: body.length,
		responseId: await storeResult(url, copy.content, "webfetch", {
			title: copy.title,
		}),
		body,
		full: copy.content,
		format: "markdown",
		outline: outline.headings,
		wordCount: outline.totalWords,
	};
}

/** Get the page from the service the call names, else fetch it ourselves. */
async function pull(url: string, options: PageOptions): Promise<PullResult> {
	const { params } = options;
	if (params.firecrawl) return pullFirecrawl(url, params.format === "html");
	if (params.tinyfish && tinyfishAvailable()) {
		return pullTinyfish(url, params.format);
	}
	if (params.parallel && parallelAvailable()) return pullParallel(url);
	return pullPageEnhanced(url, {
		browser: options.browser,
		os: options.os,
		proxy: options.proxy,
		mode: params.mode ?? "auto",
		wreqSession: options.wreqSession,
		bypass: params.bypass === true,
		bypassStrategies: params.bypassStrategies as FetchOpts["bypassStrategies"],
	});
}

async function pullFirecrawl(url: string, wantsHtml: boolean): Promise<PullResult> {
	const page = await fetchFirecrawl(url, {
		formats: wantsHtml ? ["markdown", "rawHtml"] : ["markdown"],
	});
	if (!page.ok) {
		return providerFailure(url, `Firecrawl scrape failed: ${page.error}`, page.status);
	}
	if (!(wantsHtml ? page.rawHtml : page.markdown)) {
		return providerFailure(url, "Firecrawl returned no content");
	}
	return {
		ok: true,
		url: page.url,
		title: page.title,
		description: page.description,
		language: page.language,
		content: page.markdown ?? "",
		rawHtml: page.rawHtml,
	};
}

async function pullTinyfish(
	url: string,
	format: WebfetchParams["format"],
): Promise<PullResult> {
	const answer = await fetchTinyfish([url], {
		format: format === "html" || format === "json" ? format : "markdown",
		ttl: 0,
	});
	const page = answer?.results?.[0];
	if (!page) {
		const failure = answer?.errors?.[0];
		return providerFailure(
			url,
			failure
				? `TinyFish fetch failed: ${failure.error}`
				: "TinyFish fetch returned no results",
			failure?.status,
		);
	}
	return {
		ok: true,
		url: page.finalUrl ?? page.url,
		title: page.title,
		description: page.description ?? undefined,
		language: page.language,
		content: page.text,
		rawHtml: format === "html" ? page.text : undefined,
	};
}

async function pullParallel(url: string): Promise<PullResult> {
	const answer = await fetchParallel([url]);
	const page = answer?.results?.[0];
	if (!page) {
		const failure = answer?.errors?.[0];
		return providerFailure(
			url,
			failure
				? `Parallel extract failed: ${failure.error}`
				: "Parallel extract returned no content",
			failure?.status,
		);
	}
	return { ok: true, url: page.url, title: page.title, content: page.text };
}

/** What a keyed provider's failure means for the page that was asked for. */
function providerFailure(url: string, error: string, status?: number): PullResult {
	return {
		ok: false,
		url,
		error,
		...(status === undefined
			? {}
			: { fetchError: fetchErrorFromStatus(status, error, url) }),
	};
}

/** Lift the older, smaller error shape into a FetchError. */
function fromErrorInfo(
	info: FetchErrorInfo | undefined,
	url: string,
	elapsedMs: number,
): FetchError | undefined {
	if (!info) return undefined;
	return createFetchError(
		FETCH_ERROR_CODES.find((code) => code === info.code) ?? "unknown",
		info.message ?? "Fetch failed",
		{
			url,
			phase: FETCH_PHASES.find((phase) => phase === info.phase) ?? "downloading",
			statusCode: info.statusCode,
			elapsedMs,
		},
		{ retryable: info.retryable },
	);
}

/** The page's buttons, links and forms as a numbered list, or "". */
function listActions(html: string | undefined): string {
	const list = html && formatInteractablesSection(extractInteractables(html));
	return list ? `${list}\n` : "";
}

/** The part of the text the call asked for. */
function slice(
	text: string,
	{ start_index, max_length: max }: WebfetchParams,
): string {
	if (start_index === undefined && max === undefined) return text;
	const start = start_index ?? 0;
	const total = text.length;
	if (start >= total) {
		return `_(start_index ${start} exceeds content length ${total})_`;
	}
	const end = max !== undefined && max > 0 ? Math.min(start + max, total) : total;
	return `${text.slice(start, end)}\n\n_(chars ${start + 1}-${end} of ${total} total)_`;
}

const textOf = (page: string) => splitFrontmatter(page).body.trim();

function describeChanges(
	url: string,
	previous: { content: string; timestamp: number } | null,
	current: string,
): string {
	if (!previous?.content) {
		return `No baseline cached for ${url} — fetched fresh content (${current.length} chars). Diff will be available on the next call.`;
	}
	const since = new Date(previous.timestamp).toISOString();
	// A copy read back from its file comes without the header.
	const diff = diffContent(textOf(previous.content), textOf(current));
	return diff.unchanged
		? `Unchanged since ${since}, 0 changes.`
		: `Changes vs cached version from ${since}:\n\n${diff.summary}`;
}
