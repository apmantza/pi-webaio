/**
 * Lightweight pi registrations for the eight aio tools.
 *
 * The regular tool modules contain the fetch/extraction/search dependency graph
 * and are intentionally imported only after the tool is called. This module
 * keeps only JSON-schema metadata and a small capture shim at startup. The
 * real registration is replayed into the shim on first execution so the
 * existing execute and renderer implementations remain the single source of
 * truth for runtime behavior.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { redactSecrets } from "../redact.ts";

type JsonSchema = Record<string, unknown>;
type ToolArgs = Record<string, unknown>;
type Update = (update: unknown) => void;
type RenderCall = (args: unknown, theme: unknown) => unknown;
type RenderResult = (
	result: unknown,
	options: unknown,
	theme: unknown,
) => unknown;

export type RegisteredTool = {
	name: string;
	parameters?: unknown;
	execute: (
		toolCallId: string,
		params: unknown,
		signal?: AbortSignal,
		onUpdate?: Update,
	) => Promise<unknown>;
	renderCall?: RenderCall;
	renderResult?: RenderResult;
};

type ToolModule = {
	register: (pi: ExtensionAPI) => void;
};

export type Ready = () => Promise<void>;

type LazyTool = {
	name: string;
	label: string;
	description: string;
	promptSnippet: string;
	promptGuidelines: string[];
	parameters: JsonSchema;
	needsUserExtractors?: boolean;
	needsCache?: boolean;
	load: () => Promise<ToolModule>;
};

function schema(
	properties: Record<string, JsonSchema>,
	required: string[] = [],
): JsonSchema {
	return {
		type: "object",
		properties,
		...(required.length > 0 ? { required } : {}),
	};
}

function string(description?: string, extra: JsonSchema = {}): JsonSchema {
	return {
		type: "string",
		...(description ? { description } : {}),
		...extra,
	};
}

function number(description?: string, extra: JsonSchema = {}): JsonSchema {
	return { type: "number", ...(description ? { description } : {}), ...extra };
}

function boolean(description?: string, extra: JsonSchema = {}): JsonSchema {
	return {
		type: "boolean",
		...(description ? { description } : {}),
		...extra,
	};
}

function array(items: JsonSchema, description?: string): JsonSchema {
	return {
		type: "array",
		items,
		...(description ? { description } : {}),
	};
}

const gogglesSchema: JsonSchema = {
	description:
		"Rerank preset (docs-first|research|news-balanced), rules path, or inline rules.",
	anyOf: [
		string(),
		{
			type: "object",
			patternProperties: { "^.*$": {} },
		},
	],
};

const routeSchema = schema(
	{
		pattern: string(
			"Pattern: substring, glob (*/docs/*), or regex.",
		),
		mode: string("Fetcher mode override."),
		extractor: string("Vertical extractor name (e.g. npm, pypi, wikipedia)."),
		browser: string("Browser override."),
		os: string("OS override."),
	},
	["pattern"],
);

export const lazyTools: LazyTool[] = [
	{
		name: "aio-websearch",
		label: "Web Search",
		needsCache: true,
		description:
			"Search the web; returns deduped, cross-engine ranked results with title, url, snippet, and sourceType (official-docs/repo/academic/maintainer-blog/website/community/news/social). Runs DDG, Brave, Yahoo, and Bing in parallel (no keys needed), plus TinyFish (requires TINYFISH_API_KEY) and FireCrawl Keyless (no key, 1k credits/month) as parallel bonus providers, capped at ~7s (returns deterministic partial results at the deadline). Google is enabled by default when Chrome CDP is available. Reddit is OFF by default — opt in per call with reddit:true (requires Chrome CDP). Common: query, max. Situational: compact:true for URL-scouting (one line per result — title + url + sourceType, no snippet), goggles to rerank additively (presets: docs-first, research, news-balanced, or custom rules), prefetch to warm the cache with the top hits, google:false to skip Google only. Platform-native search: source:\"github\" (repositories/issues/code via the GitHub REST Search API), source:\"reddit\" (Chrome CDP), or source:\"x\" (web index filtered to x.com/twitter.com — partial coverage, since X has no keyless search API).",
		promptSnippet: "Search the web for current information or references",
		promptGuidelines: [
			"Use aio-websearch when the user asks a question that requires current or external information not in your training data.",
			"After getting search results, use aio-webfetch or aio-webpull to retrieve the full content of the most relevant result.",
			"Runs DDG/Brave/Yahoo/Bing in parallel. Google requires headless Chrome (auto-launched) and is enabled by default. Reddit is OFF by default; pass reddit:true to include it (also needs Chrome CDP). Set google: false to skip Google.",
			'For platform-native search pass source:"github" (repositories/issues/code, structured results), source:"reddit" (Chrome CDP; add subreddit to enable the keyless archive fallback when CDP is unavailable/blocked), or source:"x" (partial — indexed posts only). With source set, cross-engine search, Google, and the bonus lanes are skipped; read result coverage/caveat before treating results as complete.',
			"Set compact: true for URL scouting — one line per result (title + URL + sourceType, no snippet) to minimize token waste.",
		],
		parameters: schema(
			{
				query: string("Search query (e.g. 'React Server Components RFC')."),
				max: number("Max results to request from each engine.", { default: 8 }),
				google: boolean("Also search Google via Chrome CDP.", { default: true }),
				reddit: boolean("Also search Reddit via Chrome CDP (off by default).", {
					default: false,
				}),
				source: string(
					'Search a platform\'s own index instead of the open web: "github" (repositories/issues/code via the GitHub REST Search API), "reddit" (Chrome CDP), or "x" (web index filtered to x.com/twitter.com). When set, cross-engine search, Google, and the bonus lanes are skipped. X has no keyless search API, so that source reports partial coverage.',
					{ enum: ["github", "reddit", "x"] },
				),
				type: string(
					'Shape: repositories (default) | issues | code for github; posts for x.',
					{ enum: ["repositories", "issues", "code", "posts"] },
				),
				subreddit: string(
					'Reddit scope (source:"reddit", with/without r/); enables Arctic Shift archive fallback when CDP is down/blocked (partial).',
				),
				compact: boolean("Return one compact line per result.", { default: false }),
				prefetch: {
					anyOf: [boolean(), number()],
					description: "Prefetch the top result URLs into the session cache.",
				},
				goggles: gogglesSchema,
			},
			["query"],
		),
		load: async () => ({
			register: (await import("./websearch.ts")).registerWebsearchTool,
		}),
	},
	{
		name: "aio-webfetch",
		label: "Web Fetch",
		description:
			"Fetch URL(s) to markdown (TLS fingerprinting; PDFs/GitHub/RSC handled); full content always saved + cached — controls shape only what's returned. Patterns: (url) · (url, query) BM25 answer chunks · (urls, query) cited multi-source answer · (urls, compile) one document. Controls: outline, budgetTokens (hard cap), prune (soft), format markdown|html|text|json|raw, summarize (opt-in lossy). Advanced: mode/browser/os/proxy, chunks/RAG params, start_index/max_length, bypass, cacheTtlSeconds, interactive, localCheck, diff, tinyfish/firecrawl/parallel.", 
		promptSnippet:
			"aio-webfetch(url|urls, query?, outline?, budgetTokens?, compile?, format?, …): fetch to markdown, always cached. query → BM25 answer chunks; urls+query → cited answer. Read saved file for full text.",
		promptGuidelines: [
			"Use aio-webfetch when the user wants to retrieve specific webpage(s), article(s), or file(s).",
			"Use aio-webpull when the user wants to download an entire site or docs collection.",
			"After aio-webfetch completes, use the built-in read tool to inspect the generated markdown file(s).",
			"Pass `urls:[...]` (or `url` as an array) for parallel multi-fetch; add `query` for a cited multi-source answer.",
			"`summarize:true` only when a lossy AI summary is wanted; the default preview/outline is lossless.",
		],
		needsUserExtractors: true,
		needsCache: true,
		parameters: schema({
			url: {
				anyOf: [string(), array(string())],
				description:
					"URL(s) to fetch; string or array. `urls` wins when both given.",
			},
			urls: array(
				string(),
				"URLs fetched in parallel (precedence over `url`).",
			),
			out: string("Output path under temp (single URL; default auto-derived)."),
			mode: string(
				"Scrape mode: auto (default, escalates on bot protection), fast, fingerprint, or browser.",
			),
			browser: string(
				"TLS fingerprint browser profile (default chrome_145).",
			),
			os: string("Fingerprint OS (default windows)."),
			proxy: string(
				"Proxy URL (http/https/socks5).",
			),
			cacheTtlSeconds: number("Cache TTL seconds; omit for fresh."),
			compile: boolean("Merge batch into one markdown package."),
			prune: number(
				"Soft body token budget (markdown only; total can exceed it — budgetTokens is the hard cap). Query-aware with `query`; full body cached.",
			),
			query: string(
				"Without `prune`: answer mode (top-k BM25 chunks). With `prune`: relevance filter. Full content cached.",
			),
			topChunks: number(
				"Answer-mode chunk cap (default 5, min 1).",
				{
					minimum: 1,
				},
			),
			interactive: boolean("List interactive elements as numbered refs."),
			start_index: number("Char offset to start from (with max_length)."),
			max_length: number("Max chars to return (default unlimited)."),
			bypass: boolean(
				"Opt-in paywall bypass chain on paywall-detected pages.",
			),
			bypassStrategies: array(
				string(),
				"Override the bypass chain. Values: ua:googlebot, ua:bingbot, ua:facebookbot, referer:google, block_js, archive, archive_first, cookies.",
			),
			format: string(
				"markdown (default) | html | text | json | raw.",
				{
					default: "markdown",
				},
			),
			chunks: boolean(
				"Also return RAG chunks (markdown only).",
			),
			maxTokens: number(
				"Chunk size cap when chunks:true (default 512).",
				{ minimum: 1 },
			),
			overlapTokens: number(
				"Chunk overlap tokens (default 50).",
				{
					minimum: 0,
				},
			),
			budgetTokens: number(
				"Hard cap on returned tokens (markdown only; skeleton preserved). Min 100.",
				{
					minimum: 100,
				},
			),
			diff: boolean(
				"Return only sections changed vs the cached copy.",
			),
			localCheck: boolean(
				"Pre-check pulled corpora for this host; advisory only.",
			),
			outline: boolean(
				"Heading outline only (~50 tok); full cached.",
			),
			summarize: boolean(
				"Lossy AI summary (opt-in; default off).",
			),
			tinyfish: boolean(
				"Via TinyFish API (needs TINYFISH_API_KEY): markdown|html|json.",
			),
			firecrawl: boolean(
				"Via Firecrawl Keyless (no key): markdown|html.",
			),
			parallel: boolean(
				"Via Parallel Extract API (needs PARALLEL_API_KEY): markdown.",
			),
		}),
		load: async () => ({
			register: (await import("./webfetch.ts")).registerWebfetchTool,
		}),
	},
	{
		name: "aio-webcontent",
		label: "Web Content",
		needsCache: true,
		description:
			"Retrieve previously fetched content from session storage by URL. Content is stored automatically after every successful aio-webfetch or aio-webpull.",
		promptSnippet: "Get stored content from a previous fetch",
		promptGuidelines: [
			"Use aio-webcontent when you need the full content of a previously fetched URL without re-downloading.",
			"Pass diff: true to see a section-level diff of the URL's current cached content against its previous version.",
		],
		parameters: schema(
			{
				url: string("URL of previously fetched content."),
				budgetTokens: number(
					"Hard token budget for the content returned to the agent. When set, heading structure is preserved and a footer notes omitted sections. Min 100.",
					{
						minimum: 100,
					},
				),
				query: string(
					"Relevance query for budget-aware pruning. When set alongside budgetTokens, sections are scored by BM25 relevance.",
				),
				diff: boolean(
					"When true, return a section-level diff of the URL's current cached content against its previous version. Requires at least two fetched versions.",
				),
			},
			["url"],
		),
		load: async () => ({
			register: (await import("./webcontent.ts")).registerWebcontentTool,
		}),
	},
	{
		name: "aio-webresult",
		label: "Get Stored Result",
		description:
			"Retrieve a previously fetched web scrape result by response ID. Results are stored automatically after every successful aio-webfetch or aio-webpull.",
		promptSnippet: "Retrieve a stored web scrape by response ID",
		promptGuidelines: [
			"Use aio-webresult when you need to retrieve a previously fetched result by its response ID.",
			"Response IDs are shown after every successful aio-webfetch call.",
			"Use aio-webcontent to retrieve content by URL instead of by ID.",
		],
		parameters: schema(
			{ id: string("Response ID from a previous webfetch call.") },
			["id"],
		),
		load: async () => ({
			register: (await import("./webresult.ts")).registerWebresultTool,
		}),
	},
	{
		name: "aio-webmap",
		label: "Web Map",
		description:
			"Discover a site's pages (sitemap/robots/nav/crawl; GitHub URLs get tree + feature URLs) without fetching content; URLs grouped by source.",
		promptSnippet: "Discover pages on a website without fetching content",
		promptGuidelines: [
			"Use aio-webmap to discover all pages on a site before a full pull.",
			"GitHub repo URLs return a file tree, architecture signals, and feature URLs (issues, PRs, releases, tags).",
			"Returns URLs grouped by discovery source: repo-clone, github-api, github-api:<feature>, sitemaps, robots.txt, navigation, llms.txt, crawl.",
			"Use aio-webpull to actually fetch and convert the discovered pages.",
		],
		parameters: schema(
			{
				url: string(
					"URL to discover pages for (e.g. https://docs.example.com or https://github.com/owner/repo).",
				),
				max: number("Max URLs to discover (default: 100).", { default: 100 }),
				browser: string(
					"TLS fingerprint browser profile (default chrome_145).",
				),
				os: string("Fingerprint OS (default windows)."),
			},
			["url"],
		),
		load: async () => ({
			register: (await import("./webmap.ts")).registerWebmapTool,
		}),
	},
	{
		name: "aio-webpull",
		label: "Webpull",
		needsUserExtractors: true,
		needsCache: true,
		description:
			"Pull a whole site into local markdown files (offline-queryable via aio-webquery). Discovers pages via sitemap, navigation links, or crawling; writes files preserving URL structure with YAML frontmatter, with anti-bot TLS fingerprinting. Common: url, max, out. Situational: compile (bundle into one context package), resume (checkpoint/resume, auto by default — pass false to force fresh), routes (per-URL-pattern fetcher routing), adaptive (survive element structure changes), bypass (opt-in paywall bypass). Advanced: mode/browser/os/proxy.",
		promptSnippet: "Pull an entire website into local markdown files",
		promptGuidelines: [
			"Use aio-webpull to download a whole site/docs collection into local markdown, offline-queryable via aio-webquery.",
			"After aio-webpull completes, inspect the generated markdown files with the built-in read tool.",
		],
		parameters: schema(
			{
				url: string("URL to pull (e.g. https://docs.example.com)."),
				out: string("Output directory under temp (default: <hostname>)."),
				max: number("Max pages to pull (default: 100, capped at 500).", {
					default: 100,
				}),
				mode: string(
					"auto (default, escalates on bot walls) | fast | fingerprint | browser.",
				),
				browser: string(
					"TLS fingerprint profile (default chrome_145; also firefox_147, safari_26, edge_145).",
				),
				os: string(
					"Fingerprint OS (default windows; also macos, linux, android, ios).",
				),
				proxy: string(
					"Proxy URL (http/https/socks5).",
				),
				compile: boolean(
					"Bundle pages into one context package.",
				),
				resume: boolean(
					"Resume previous pull (default auto; false = fresh).",
				),
				routes: array(
					routeSchema,
					"Pattern → mode/extractor routes, first match wins.",
				),
				adaptive: boolean(
					"Structural selectors that survive redesigns.",
				),
				bypass: boolean(
					"Paywall bypass chain on every page.",
				),
			},
			["url"],
		),
		load: async () => ({
			register: (await import("./webpull.ts")).registerWebpullTool,
		}),
	},
	{
		name: "aio-webquery",
		label: "Web Query",
		description:
			"Search a locally-pulled website corpus (from aio-webpull) using BM25. No re-fetching — offline, token-cheap knowledge base retrieval. Returns top-k relevant chunks with source file, original URL, and heading breadcrumb.",
		promptSnippet: "Search pulled docs locally with BM25",
		promptGuidelines: [
			"Use aio-webquery to search content previously pulled with aio-webpull without re-downloading anything.",
			"Use aio-webpull first if no index exists yet — it will build the BM25 index automatically.",
			"Use aio-websearch or aio-webfetch for live searches.",
		],
		parameters: schema(
			{
				query: string("Search query to run against the local corpus."),
				dir: string(
					"Directory containing a pulled corpus. Relative paths resolve under the web-aio cache directory ($PI_WEBAIO_CACHE_DIR, or the platform cache dir); absolute paths pass through unchanged.",
				),
				topK: number("Number of top chunks to return (default: 8).", {
					default: 8,
				}),
			},
			["query"],
		),
		load: async () => ({
			register: (await import("./webquery.ts")).registerWebqueryTool,
		}),
	},
	{
		name: "aio-webresearch",
		label: "Web Research",
		needsUserExtractors: true,
		needsCache: true,
		description:
			"Single-round research orchestrator: fans out aio-websearch over a query (and optional sub-queries), ranks and dedupes sources, fetches the top-N through the webfetch pipeline, indexes them into a local BM25 corpus, and writes an auditable research bundle (STATUS.md, reports/, sources/, data/) to disk. Deterministic retrieval + bookkeeping only — no LLM calls inside the tool; the calling agent writes the cited claims.",
		promptSnippet:
			"aio-webresearch(query, queries?, maxSources?, outDir?, writeBundle?): run a single-round research pass and write a bundle under .pi/webaio-research/",
		promptGuidelines: [
			"Use aio-webresearch when the user wants a multi-source research pass with a durable, auditable trail (as opposed to a single aio-websearch/aio-webfetch call).",
			"This is a single-round MVP: one fan-out of searches, one fetch pass. There is no iterative follow-up loop yet.",
			"After the tool returns, read reports/EVIDENCE.md and data/evidence.json, then fill in reports/CLAIMS.md yourself — the tool does not call an LLM to synthesize claims.",
			"Pass queries with a few complementary phrasings (different phrasings/angles) to widen coverage beyond the single query.",
		],
		parameters: schema(
			{
				query: string("Primary research question or topic."),
				queries: array(string(), "Optional sub-queries; capped at six total."),
				maxSources: number("Maximum sources to fetch; clamped to 3-12.", {
					default: 6,
					minimum: 3,
					maximum: 12,
				}),
				outDir: string("Output directory for the research bundle."),
				writeBundle: boolean("Write the research bundle to disk.", {
					default: true,
				}),
				goggles: gogglesSchema,
			},
			["query"],
		),
		load: async () => ({
			register: (await import("./webresearch.ts")).registerWebresearchTool,
		}),
	},
];

/** Shared metadata used by both the lazy pi wrappers and real registrations. */
export const TOOL_METADATA: Record<
	string,
	Omit<LazyTool, "load" | "needsUserExtractors" | "needsCache">
> = Object.fromEntries(
	lazyTools.map(
		({
			load: _load,
			needsUserExtractors: _needsUserExtractors,
			needsCache: _needsCache,
			...metadata
		}) => [metadata.name, metadata],
	),
);

function fallbackComponent(text: string): {
	render(width: number): string[];
	invalidate(): void;
} {
	return {
		render(width: number): string[] {
			return [
				text.length > width && width > 1 ? `${text.slice(0, width - 1)}…` : text,
			];
		},
		invalidate(): void {
			// The fallback is immutable.
		},
	};
}

function fallbackCallText(name: string, args: unknown, theme: unknown): string {
	const values = args && typeof args === "object" ? (args as ToolArgs) : {};
	const primary = values.query ?? values.url ?? values.urls;
	const value = primary === undefined ? "" : String(primary);
	let label: string;
	if (name === "aio-websearch") {
		label = `aio-websearch "${value.slice(0, 90)}${value.length > 90 ? "…" : ""}"`;
	} else if (name === "aio-webfetch") {
		const urls = Array.isArray(values.urls) ? values.urls : undefined;
		const fetchLabel =
			urls && urls.length > 1 ? `aio-webfetch ×${urls.length}` : "aio-webfetch";
		let fetchUrl = "...";
		if (typeof values.url === "string" && values.url) {
			fetchUrl = values.url;
		} else if (urls?.[0] !== undefined) {
			fetchUrl = String(urls[0]);
		}
		label = `${fetchLabel} ${fetchUrl}`;
	} else {
		label = value ? `${name} ${value}` : name;
	}
	return styleFallbackText(redactSecrets(label), theme);
}

function styleFallbackText(text: string, theme: unknown): string {
	if (!theme || typeof theme !== "object") return text;
	const candidate = theme as {
		fg?: (color: string, value: string) => string;
		bold?: (value: string) => string;
	};
	if (typeof candidate.fg !== "function") return text;
	const split = text.indexOf(" ");
	const head = split === -1 ? text : text.slice(0, split);
	const tail = split === -1 ? "" : text.slice(split);
	const title =
		typeof candidate.bold === "function" ? candidate.bold(head) : head;
	return `${candidate.fg("toolTitle", title)}${candidate.fg("accent", tail)}`;
}

function fallbackResultText(
	result: unknown,
	options: unknown,
	name: string,
): string {
	if (
		options &&
		typeof options === "object" &&
		(options as { isPartial?: boolean }).isPartial
	) {
		return `${name}…`;
	}
	if (result && typeof result === "object") {
		const content = (result as { content?: unknown }).content;
		if (Array.isArray(content)) {
			const firstText = content.find(
				(item): item is { text: string } =>
					Boolean(item) &&
					typeof item === "object" &&
					typeof (item as { text?: unknown }).text === "string",
			);
			if (firstText) {
				return redactSecrets(firstText.text.split("\n", 1)[0] ?? name);
			}
		}
	}
	return name;
}

export async function loadRegisteredTool(
	loader: () => Promise<ToolModule>,
): Promise<RegisteredTool> {
	let captured: RegisteredTool | undefined;
	const capture = {
		registerTool(tool: RegisteredTool): void {
			captured = tool;
		},
	};
	const module = await loader();
	// SAFETY: the capture shim implements the only ExtensionAPI method used by
	// registerWeb*Tool; it records the complete tool config and never calls pi.
	module.register(capture as unknown as ExtensionAPI);
	if (!captured) throw new Error("aio tool registration did not produce a tool");
	return captured;
}

function registerLazyTool(
	pi: ExtensionAPI,
	definition: LazyTool,
	ready: Ready,
): void {
	const metadata = TOOL_METADATA[definition.name];
	if (!metadata) throw new Error(`Missing metadata for ${definition.name}`);
	let runtime: RegisteredTool | undefined;
	let loading: Promise<RegisteredTool> | undefined;

	const getRuntime = async (): Promise<RegisteredTool> => {
		if (runtime) return runtime;
		if (!loading) {
			const pending = ready().then(() => loadRegisteredTool(definition.load));
			loading = pending.then(
				(tool) => {
					runtime = tool;
					return tool;
				},
				(err: unknown) => {
					loading = undefined;
					const message = err instanceof Error ? err.message : String(err);
					throw new Error(`Failed to initialize ${definition.name}: ${message}`);
				},
			);
		}
		return loading;
	};

	pi.registerTool({
		...metadata,
		async execute(toolCallId, params, signal, onUpdate) {
			const tool = await getRuntime();
			return tool.execute(toolCallId, params, signal, onUpdate);
		},
		renderCall(args, theme) {
			return (
				runtime?.renderCall?.(args, theme) ??
				fallbackComponent(fallbackCallText(definition.name, args, theme))
			);
		},
		renderResult(result, options, theme) {
			return (
				runtime?.renderResult?.(result, options, theme) ??
				fallbackComponent(fallbackResultText(result, options, definition.name))
			);
		},
	});
}

/** Register all tools without importing their implementation graphs. */
export function registerLazyTools(
	pi: ExtensionAPI,
	userExtractorsReady: Ready = async () => {},
	cacheReady: Promise<void> = Promise.resolve(),
): void {
	for (const definition of lazyTools) {
		const ready: Ready = async () => {
			if (definition.needsUserExtractors) await userExtractorsReady();
			if (definition.needsCache) await cacheReady;
		};
		registerLazyTool(pi, definition, ready);
	}
}

/** Names are exported for startup tests and diagnostics. */
export const LAZY_TOOL_NAMES = lazyTools.map((tool) => tool.name);
