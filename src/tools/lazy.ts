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

import { AsyncResource } from "node:async_hooks";
import { runInCallContext } from "../call-context.ts";
import type {
	AgentToolResult,
	ExtensionAPI,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { redactSecrets } from "../redact.ts";
import { OUTPUT_SCHEMAS, type ToolName } from "./output-schemas.ts";
import type { ToolParams } from "./params.ts";

type JsonSchema = Record<string, unknown>;
type ToolArgs = Record<string, unknown>;
type Update = (update: AgentToolResult<unknown>) => void;
type RenderCall = NonNullable<ToolDefinition["renderCall"]>;
type RenderResult = NonNullable<ToolDefinition["renderResult"]>;

export type RegisteredTool = {
	name: string;
	parameters?: unknown;
	execute: (
		toolCallId: string,
		params: unknown,
		signal?: AbortSignal,
		onUpdate?: Update,
	) => Promise<AgentToolResult<unknown>>;
	renderCall?: RenderCall;
	renderResult?: RenderResult;
};

type ToolModule = {
	register: (pi: ExtensionAPI) => void;
};

export type Ready = () => Promise<void>;

/** What a call does to its surroundings, as MCP and pi describe it. */
export type ToolAnnotations = {
	readOnlyHint: boolean;
	destructiveHint?: boolean;
	idempotentHint?: boolean;
	openWorldHint: boolean;
};

// Their own cache of fetched pages does not count as a change.
const READS_WEB: ToolAnnotations = { readOnlyHint: true, openWorldHint: true };
const READS_CACHE: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
const WRITES_FILES: ToolAnnotations = {
	readOnlyHint: false,
	destructiveHint: false,
	openWorldHint: true,
};
// A second run in the same `outDir` replaces the first one's files, an edited CLAIMS.md too.
const REPLACES_FILES: ToolAnnotations = { ...WRITES_FILES, destructiveHint: true };

type LazyTool = {
	name: ToolName;
	label: string;
	description: string;
	promptSnippet: string;
	/** pi lists them among all other rules, so each names its tool. */
	promptGuidelines: string[];
	annotations: ToolAnnotations;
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
		{ type: "array", items: { type: "object" } },
	],
};

const routeSchema = schema(
	{
		pattern: string(
			"Pattern: substring, glob (*/docs/*), or regex.",
		),
		mode: string("Fetcher mode override."),
		extractor: string("Extractor name."),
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
			"Search the web (deduped results with sourceType), or platform index via source: github|reddit|x|grep.app (x partial; grep.app keyless code). Open web: returns what is ready after 3.5 s. Reddit lane: reddit:true.",
		promptSnippet: "Search the web, GitHub, Reddit, or X for current information or references",
		promptGuidelines: [
			"Use aio-websearch for current or external information, then aio-webfetch on the best hits.",
			'aio-websearch source:"github"|"reddit"|"x" (+type; +subreddit = archive fallback) searches one platform; x only has the posts that web search engines indexed.',
			'aio-websearch source:"grep.app" searches public code without a login (repo: and language: filters).',
			"aio-websearch asks Google unless google:false, and Reddit only with reddit:true; compact:true gives one line per result.",
		],
		annotations: READS_WEB,
		parameters: schema(
			{
				query: string("Search query."),
				max: number("Results per engine.", { default: 8 }),
				google: boolean("Google via CDP.", { default: true }),
				reddit: boolean("Reddit CDP (off by default).", {
					default: false,
				}),
				source: string(
					'Use for platform-itself questions. Platform own index, not open web; x partial; grep.app = keyless public code search.',
					{ enum: ["github", "reddit", "x", "grep.app"] },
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
					description: "Cache top hits speculatively.",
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
			"Fetch URL(s) to markdown; always cached. query=answer, urls+query=cited, compile=one doc. Controls: outline/budgetTokens/prune/format/summarize(opt-in).",
		promptSnippet:
			"aio-webfetch(url|urls, query?, budgetTokens?, …): fetch to markdown, cached. Read saved file for full text.",
		promptGuidelines: [
			"Use aio-webfetch for specific pages: only `url` (or `urls:[…]`) is needed, so omit options rather than guess.",
			"aio-webfetch with `query` returns only the passages that answer it, with sources for several `urls`.",
			"The aio-webfetch preview or outline drops nothing: the whole page is in the saved file and in aio-webcontent.",
			"aio-webfetch `summarize:true` gives a lossy AI summary.",
		],
		annotations: READS_WEB,
		needsUserExtractors: true,
		needsCache: true,
		parameters: schema({
			url: {
				anyOf: [string(), array(string())],
				description:
					"URL(s); string|array.",
			},
			urls: array(
				string(),
				"Parallel URLs (over `url`).",
			),
			out: string("Output path."),
			mode: string(
				"auto|fast|fingerprint|browser (auto escalates).",
			),
			browser: string(
				"Fingerprint profile (chrome_145).",
			),
			os: string("Fingerprint OS (windows)."),
			proxy: string(
				"Proxy URL (http/https/socks5).",
			),
			cacheTtlSeconds: number("Seconds aio-webresult keeps the result (default 1 day)."),
			compile: boolean("Merge batch to one doc."),
			prune: number(
				"Soft budget; hard cap: budgetTokens.",
			),
			query: string(
				"Without prune: answer mode. With prune: filter.",
			),
			topChunks: number(
				"Chunk cap (5).",
				{
					minimum: 1,
				},
			),
			interactive: boolean("Numbered interactive refs."),
			reveal: boolean(
				"Hidden-content section (markdown output; details.hidden + hiddenStatus=not-inspected when no HTML source).",
			),
			start_index: number("Char offset."),
			max_length: number("Max chars."),
			bypass: boolean(
				"Paywall bypass (opt-in).",
			),
			bypassStrategies: array(
				string(),
				"Chain override: ua:googlebot|ua:bingbot|ua:facebookbot|referer:google|block_js|archive|archive_first|cookies.",
			),
			format: string(
				"markdown|html|text|json|raw.",
				{
					default: "markdown",
				},
			),
			chunks: boolean(
				"Also return RAG chunks (markdown only).",
			),
			maxTokens: number(
				"Chunk cap (512).",
				{ minimum: 1 },
			),
			overlapTokens: number(
				"Overlap (50).",
				{
					minimum: 0,
				},
			),
			budgetTokens: number(
				"Hard token cap (min 100).",
				{
					minimum: 100,
				},
			),
			diff: boolean(
				"Changed sections only.",
			),
			localCheck: boolean(
				"Corpus pre-check.",
			),
			outline: boolean(
				"Headings only.",
			),
			summarize: boolean(
				"Lossy AI summary (opt-in; default off).",
			),
			tinyfish: boolean(
				"TinyFish (TINYFISH_API_KEY).",
			),
			firecrawl: boolean(
				"Firecrawl Keyless.",
			),
			parallel: boolean(
				"Parallel API (PARALLEL_API_KEY).",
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
			"Cached content by URL (stored after fetch/pull); a long page is shortened to 10,000 tokens, or to budgetTokens.",
		promptSnippet: "Get stored content from a previous fetch",
		promptGuidelines: [
			"Use aio-webcontent to read a page fetched before without downloading it again; of a long page, `query` picks what is kept.",
			"aio-webcontent `diff:true` shows what changed since the version before.",
		],
		annotations: READS_CACHE,
		parameters: schema(
			{
				url: string("Cached URL."),
				budgetTokens: number(
					"Hard cap (min 100).",
					{
						minimum: 100,
					},
				),
				query: string(
					"BM25 relevance.",
				),
				diff: boolean(
					"Changed sections only.",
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
			"Stored result by response ID; unknown ID lists recent results.",
		promptSnippet: "Retrieve a stored web scrape by response ID",
		promptGuidelines: [
			"Use aio-webresult with the response ID that a fetch printed; by URL, use aio-webcontent.",
		],
		annotations: READS_CACHE,
		parameters: schema(
			{ id: string("Response ID.") },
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
			"Use aio-webmap to see which pages a site has, or the files and links of a GitHub repository, before fetching or pulling.",
		],
		annotations: READS_WEB,
		parameters: schema(
			{
				url: string(
					"Site or GitHub repo URL.",
				),
				max: number("Max URLs (100).", { default: 100 }),
				browser: string(
					"Fingerprint profile (chrome_145).",
				),
				os: string("Fingerprint OS (windows)."),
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
			"Pull site to local markdown via sitemap/nav/crawl (query: aio-webquery). Advanced: compile/resume/routes/bypass.",
		promptSnippet: "Pull an entire website into local markdown files",
		promptGuidelines: [
			"Use aio-webpull to save a whole site or docs collection as local markdown, then search it with aio-webquery.",
		],
		annotations: WRITES_FILES,
		parameters: schema(
			{
				url: string("Site URL."),
				out: string("Output dir (default: hostname)."),
				max: number("Pages (default 100, cap 500).", {
					default: 100,
				}),
				mode: string(
					"auto|fast|fingerprint|browser.",
				),
				browser: string(
					"Fingerprint profile (chrome_145).",
				),
				os: string(
					"Fingerprint OS (windows).",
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
					"Routes (first match).",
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
			"Offline BM25 search of an aio-webpull corpus; top-k chunks with file/URL/breadcrumb.",
		promptSnippet: "Search pulled docs locally with BM25",
		promptGuidelines: [
			"Use aio-webquery to search a site that aio-webpull saved, offline.",
		],
		annotations: READS_CACHE,
		parameters: schema(
			{
				query: string("Corpus query."),
				dir: string(
					"Corpus dir (relative = cache dir).",
				),
				topK: number("Chunks (default 8).", {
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
			"Single-round research: fan-out search, fetch top-N, BM25-index, write auditable bundle. No LLM inside — agent writes claims.",
		promptSnippet:
			"aio-webresearch(query, queries?, …): single-round research bundle under .pi/webaio-research/",
		promptGuidelines: [
			"Use aio-webresearch for a question that needs several sources and a saved audit trail; `queries` with other phrasings finds more.",
			"aio-webresearch makes one round; write the cited claims into its CLAIMS.md from EVIDENCE.md.",
		],
		annotations: REPLACES_FILES,
		parameters: schema(
			{
				query: string("Research question."),
				queries: array(string(), "Sub-queries (max 6 total)."),
				maxSources: number("Sources to fetch (3-12).", {
					default: 6,
					minimum: 3,
					maximum: 12,
				}),
				outDir: string("Bundle output dir."),
				writeBundle: boolean("Write bundle (default true).", {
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

type ToolMetadata = {
	[N in ToolName]: Omit<
		LazyTool,
		"name" | "parameters" | "load" | "needsUserExtractors" | "needsCache"
	> & {
		name: N;
		// The schemas are plain JSON Schema; this tells pi's types what they accept.
		parameters: ToolDefinition["parameters"] & { "~unsafe": ToolParams[N] };
		outputSchema: JsonSchema;
	};
};

/** Shared metadata used by both the lazy pi wrappers and real registrations. */
// SAFETY: a test in sdk-host.test.mjs holds the schemas' names and required
// parameters to `ToolParams`; their value types are kept in step by hand.
export const TOOL_METADATA = Object.fromEntries(
	lazyTools.map(
		({
			load: _load,
			needsUserExtractors: _needsUserExtractors,
			needsCache: _needsCache,
			...metadata
		}) => [
			metadata.name,
			{ ...metadata, outputSchema: OUTPUT_SCHEMAS[metadata.name] },
		],
	),
) as unknown as ToolMetadata;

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
	// Imported here, like the tool itself, to keep pi's startup light.
	const { runToolCall } = await import("./tool-result.ts");
	const tool = captured;
	// Bound: a tool's execute may use its own `this`.
	const execute = tool.execute.bind(tool);
	return { ...tool, execute: runToolCall(tool.name, execute) };
}

function registerLazyTool(
	pi: ExtensionAPI,
	definition: LazyTool,
	ready: Ready,
): void {
	const metadata: Omit<ToolDefinition, "execute"> =
		TOOL_METADATA[definition.name];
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
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const tool = await getRuntime();
			// Work pi starts on an update is pi's, not this call's: its errors must
			// not be taken for ours (crash-guard.ts).
			const report = onUpdate && AsyncResource.bind(onUpdate);
			// pi can run a session in another directory than its own process.
			return runInCallContext({ cwd: ctx?.cwd }, () =>
				tool.execute(toolCallId, params, signal, report),
			);
		},
		renderCall(args, theme, context) {
			return (
				runtime?.renderCall?.(args, theme, context) ??
				fallbackComponent(fallbackCallText(definition.name, args, theme))
			);
		},
		renderResult(result, options, theme, context) {
			return (
				runtime?.renderResult?.(result, options, theme, context) ??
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
