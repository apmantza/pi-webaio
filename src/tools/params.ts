/**
 * The parameters of each tool, as types for SDK callers. The schemas in
 * `lazy.ts` stay what models and validators see; `PARAM_KEYS` lets a test hold
 * the two together (it must name every key of the types to compile).
 */
import type { ToolName } from "./output-schemas.ts";

/** A rerank preset, a path to a rules file, or inline rules. */
export type GogglesParam = string | Record<string, unknown> | Record<string, unknown>[];

export interface WebsearchParams {
	query: string;
	max?: number;
	google?: boolean;
	reddit?: boolean;
	source?: "github" | "reddit" | "x" | "grep.app";
	type?: "repositories" | "issues" | "code" | "posts";
	subreddit?: string;
	compact?: boolean;
	prefetch?: boolean | number;
	goggles?: GogglesParam;
}

export interface WebfetchParams {
	url?: string | string[];
	urls?: string[];
	out?: string;
	mode?: "auto" | "fast" | "fingerprint" | "browser";
	browser?: string;
	os?: string;
	proxy?: string;
	cacheTtlSeconds?: number;
	compile?: boolean;
	prune?: number;
	query?: string;
	topChunks?: number;
	interactive?: boolean;
	reveal?: boolean;
	start_index?: number;
	max_length?: number;
	bypass?: boolean;
	bypassStrategies?: string[];
	format?: "markdown" | "html" | "text" | "json" | "raw";
	chunks?: boolean;
	maxTokens?: number;
	overlapTokens?: number;
	budgetTokens?: number;
	diff?: boolean;
	localCheck?: boolean;
	outline?: boolean;
	summarize?: boolean;
	tinyfish?: boolean;
	firecrawl?: boolean;
	parallel?: boolean;
}

export interface WebcontentParams {
	url: string;
	budgetTokens?: number;
	query?: string;
	diff?: boolean;
}

export interface WebresultParams {
	id: string;
}

export interface WebmapParams {
	url: string;
	max?: number;
	browser?: string;
	os?: string;
}

export interface WebpullRoute {
	pattern: string;
	mode?: string;
	extractor?: string;
	browser?: string;
	os?: string;
}

export interface WebpullParams {
	url: string;
	out?: string;
	max?: number;
	mode?: "auto" | "fast" | "fingerprint" | "browser";
	browser?: string;
	os?: string;
	proxy?: string;
	compile?: boolean;
	resume?: boolean;
	routes?: WebpullRoute[];
	adaptive?: boolean;
	bypass?: boolean;
}

export interface WebqueryParams {
	query: string;
	dir?: string;
	topK?: number;
}

export interface WebresearchParams {
	query: string;
	queries?: string[];
	maxSources?: number;
	outDir?: string;
	writeBundle?: boolean;
	goggles?: GogglesParam;
}

export interface ToolParams {
	"aio-websearch": WebsearchParams;
	"aio-webfetch": WebfetchParams;
	"aio-webcontent": WebcontentParams;
	"aio-webresult": WebresultParams;
	"aio-webmap": WebmapParams;
	"aio-webpull": WebpullParams;
	"aio-webquery": WebqueryParams;
	"aio-webresearch": WebresearchParams;
}

type KeyMap<T> = { [K in keyof Required<T>]: undefined extends T[K] ? false : true };

/** Every parameter of every tool, and whether it is required. */
export const PARAM_KEYS: { [N in ToolName]: KeyMap<ToolParams[N]> } = {
	"aio-websearch": {
		query: true,
		max: false,
		google: false,
		reddit: false,
		source: false,
		type: false,
		subreddit: false,
		compact: false,
		prefetch: false,
		goggles: false,
	},
	"aio-webfetch": {
		url: false,
		urls: false,
		out: false,
		mode: false,
		browser: false,
		os: false,
		proxy: false,
		cacheTtlSeconds: false,
		compile: false,
		prune: false,
		query: false,
		topChunks: false,
		interactive: false,
		reveal: false,
		start_index: false,
		max_length: false,
		bypass: false,
		bypassStrategies: false,
		format: false,
		chunks: false,
		maxTokens: false,
		overlapTokens: false,
		budgetTokens: false,
		diff: false,
		localCheck: false,
		outline: false,
		summarize: false,
		tinyfish: false,
		firecrawl: false,
		parallel: false,
	},
	"aio-webcontent": {
		url: true,
		budgetTokens: false,
		query: false,
		diff: false,
	},
	"aio-webresult": { id: true },
	"aio-webmap": { url: true, max: false, browser: false, os: false },
	"aio-webpull": {
		url: true,
		out: false,
		max: false,
		mode: false,
		browser: false,
		os: false,
		proxy: false,
		compile: false,
		resume: false,
		routes: false,
		adaptive: false,
		bypass: false,
	},
	"aio-webquery": { query: true, dir: false, topK: false },
	"aio-webresearch": {
		query: true,
		queries: false,
		maxSources: false,
		outDir: false,
		writeBundle: false,
		goggles: false,
	},
};
