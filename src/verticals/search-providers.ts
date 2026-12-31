/**
 * Vertical search providers — platform-native search behind `aio-websearch`'s
 * `source` parameter.
 *
 * Why this exists: cross-engine search discovers pages, but a platform's own
 * index is authoritative for that platform. GitHub's Search API returns
 * structured repositories/issues (stars, language, state, comment counts) that
 * no SERP carries. X has no keyless search API at all, so it is served through
 * the web index and declared `partial` rather than silently pretending to be
 * native. Reddit's search rides the existing CDP lane so there is one
 * implementation, not two; when that lane is unavailable or blocked, a
 * subreddit-scoped query can fall back to the Arctic Shift public archive
 * (declared `partial` — an archive, not Reddit's live index). grep.app indexes
 * public repository code without a key; its API answers only through the
 * browser-fingerprinted `smartFetch` lane (a plain HTTP client gets a bot
 * challenge), so code search for public repos needs no GitHub auth.
 *
 * Coverage is declared, never inferred:
 *   - `full`    — the platform's own index answered
 *   - `partial` — a web index filtered by host; the platform was not queried
 *
 * Callers must surface `coverage` and `caveat`; a `partial` result set is not
 * a substitute for native search and must never be presented as one.
 */

import { smartFetch } from "../fetch.ts";
import { ghFetch } from "../github-api.ts";
import { searchWeb as defaultSearchWeb } from "../search.ts";
import {
	redditPostLine,
	searchReddit as defaultSearchReddit,
} from "./reddit_search.ts";

/** Platforms reachable through `aio-websearch(source: …)`. */
export type VerticalSearchSource = "github" | "reddit" | "x" | "grep.app";

/** Per-source result shapes; `posts` is X's only shape. */
export type VerticalSearchType = "repositories" | "issues" | "code" | "posts";

/**
 * How close the answer is to the platform's own index. See the module header:
 * `partial` means the platform itself was never queried.
 */
export type VerticalSearchCoverage = "full" | "partial";

/** Provider-specific structured fields, rendered as a compact meta line. */
export interface VerticalSearchMeta {
	[key: string]: string | number | boolean | undefined;
}

export interface VerticalSearchItem {
	title: string;
	url: string;
	snippet: string;
	/** ISO-8601 timestamp when the provider exposes one. */
	publishedAt?: string;
	meta?: VerticalSearchMeta;
}

export interface VerticalSearchResult {
	source: VerticalSearchSource;
	ok: boolean;
	/** The platform answered, and had nothing. Absent when it could not answer. */
	empty?: boolean;
	items: VerticalSearchItem[];
	coverage: VerticalSearchCoverage;
	/** Which upstream answered — e.g. `github-rest`, `web-index`, `reddit-cdp`. */
	backend: string;
	/** Why the result set is partial or bounded, in the caller's words. */
	caveat?: string;
	error?: string;
}

export interface VerticalSearchOptions {
	/** Requested item count; clamped to {@link HARD_MAX_ITEMS}. */
	max?: number;
	type?: VerticalSearchType;
	signal?: AbortSignal;
	/** Absolute deadline (epoch ms) for lanes that can outlive the caller. */
	deadlineAt?: number;
	/** Injection point: replaces the cross-engine search used by the X lane. */
	webSearch?: typeof defaultSearchWeb;
	/** Injection point: replaces the CDP Reddit search. */
	redditSearch?: typeof defaultSearchReddit;
	/**
	 * Subreddit scope for `source:"reddit"` (with or without `r/`). The Arctic
	 * Shift archive only answers subreddit-scoped queries, so this also gates
	 * the archive fallback: without it there is no keyless Reddit search.
	 */
	subreddit?: string;
	/** Injection point: replaces the Arctic Shift archive search. */
	arcticSearch?: typeof searchRedditArctic;
	/** Injection point: replaces the fingerprinted fetch used by the grep.app lane. */
	grepFetch?: typeof smartFetch;
}

export const DEFAULT_MAX_ITEMS = 10;
export const HARD_MAX_ITEMS = 50;

function clampMax(max: number | undefined): number {
	if (typeof max !== "number" || !Number.isFinite(max) || max <= 0) {
		return DEFAULT_MAX_ITEMS;
	}
	return Math.min(HARD_MAX_ITEMS, Math.floor(max));
}

/** Truncate on a word boundary so snippets never cut mid-token. */
function excerpt(text: string | null | undefined, limit: number): string {
	const flat = (text ?? "").replace(/\s+/g, " ").trim();
	if (flat.length <= limit) return flat;
	const cut = flat.slice(0, limit);
	const space = cut.lastIndexOf(" ");
	return `${(space > limit * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** `${count} of ${total}` when the provider reports a total, else the count. */
function coverageLine(returned: number, total: number | undefined): string | undefined {
	if (typeof total !== "number" || total <= returned) return undefined;
	return `bounded to top ${returned} of ${total.toLocaleString("en-US")}; refine the query for more`;
}

// ─── GitHub ────────────────────────────────────────────────────────

interface GitHubRepo {
	full_name: string;
	html_url: string;
	description: string | null;
	stargazers_count: number;
	language: string | null;
	updated_at: string;
	open_issues_count: number;
	archived: boolean;
	fork: boolean;
}

interface GitHubIssue {
	title: string;
	html_url: string;
	body: string | null;
	state: string;
	comments: number;
	created_at: string;
	repository_url: string;
	pull_request?: unknown;
}

interface GitHubCodeItem {
	name: string;
	path: string;
	html_url: string;
	repository: { full_name: string };
}

interface GitHubSearchResponse<T> {
	total_count?: number;
	items?: T[];
}

/**
 * GitHub search via the REST Search API (reuses `ghFetch`, so it inherits the
 * token priority chain and the 429/5xx retry policy).
 *
 * `code` requires authentication — unauthenticated code search is rejected
 * upstream, and the refusal is reported honestly rather than degrading to
 * repository results.
 */
export async function searchGitHub(
	query: string,
	options: VerticalSearchOptions = {},
): Promise<VerticalSearchResult> {
	const base = {
		source: "github" as const,
		backend: "github-rest",
		coverage: "full" as const,
	};
	const trimmed = query.trim();
	if (!trimmed) {
		return { ...base, ok: false, items: [], error: "query is empty" };
	}

	const max = clampMax(options.max);
	const type =
		options.type === "issues" || options.type === "code"
			? options.type
			: "repositories";
	const encoded = encodeURIComponent(trimmed);

	try {
		if (type === "code") {
			const res = await ghFetch<GitHubSearchResponse<GitHubCodeItem>>(
				`/search/code?q=${encoded}&per_page=${max}&order=desc`,
			);
			const items = (res.items ?? []).slice(0, max).map((item) => ({
				title: `${item.repository.full_name}/${item.path}`,
				url: item.html_url,
				snippet: item.name,
				meta: { repo: item.repository.full_name, path: item.path },
			}));
			return {
				...base,
				ok: items.length > 0,
				empty: items.length === 0,
				items,
				caveat: coverageLine(items.length, res.total_count),
				error: items.length > 0 ? undefined : "no code results",
			};
		}

		if (type === "issues") {
			const res = await ghFetch<GitHubSearchResponse<GitHubIssue>>(
				`/search/issues?q=${encoded}&per_page=${max}`,
			);
			const items = (res.items ?? []).slice(0, max).map((item) => {
				const repo = item.repository_url.split("/repos/")[1] ?? "";
				return {
					title: item.title,
					url: item.html_url,
					snippet: excerpt(item.body, 240),
					publishedAt: item.created_at,
					meta: {
						repo,
						kind: item.pull_request ? "pr" : "issue",
						state: item.state,
						comments: item.comments,
					},
				};
			});
			return {
				...base,
				ok: items.length > 0,
				empty: items.length === 0,
				items,
				caveat: coverageLine(items.length, res.total_count),
				error: items.length > 0 ? undefined : "no issue or pull-request results",
			};
		}

		const res = await ghFetch<GitHubSearchResponse<GitHubRepo>>(
			`/search/repositories?q=${encoded}&per_page=${max}`,
		);
		const items = (res.items ?? []).slice(0, max).map((item) => ({
			title: item.full_name,
			url: item.html_url,
			snippet: excerpt(item.description, 200) || "No description",
			publishedAt: item.updated_at,
			meta: {
				stars: item.stargazers_count,
				language: item.language ?? "unknown",
				openIssues: item.open_issues_count,
				archived: item.archived || undefined,
				fork: item.fork || undefined,
			},
		}));
		return {
			...base,
			ok: items.length > 0,
			empty: items.length === 0,
			items,
			caveat: coverageLine(items.length, res.total_count),
			error: items.length > 0 ? undefined : "no repository results",
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		// Code search is the one shape that genuinely needs a credential; say so
		// instead of surfacing a bare 401.
		if (type === "code" && /\b(401|403)\b/.test(message)) {
			return {
				...base,
				ok: false,
				items: [],
				error:
					"GitHub code search requires authentication — set GITHUB_TOKEN or run `gh auth login`, or use type: \"repositories\" / \"issues\"",
			};
		}
		return { ...base, ok: false, items: [], error: message };
	}
}

// ─── X / Twitter ───────────────────────────────────────────────────

const X_HOSTS = new Set([
	"x.com",
	"www.x.com",
	"mobile.x.com",
	"twitter.com",
	"www.twitter.com",
	"mobile.twitter.com",
]);

function isXHost(url: string): boolean {
	try {
		return X_HOSTS.has(new URL(url).hostname.toLowerCase());
	} catch {
		return false;
	}
}

/**
 * Post-shaped X URLs only (`/<user>/status/<id>`, `/<user>/article/<id>`).
 * Host-only filtering let profile pages through (observed live 2026-12-14:
 * a `x.com/<user>` profile ranked in `source:"x"` results for "pi-lens").
 */
function isXPostUrl(url: string): boolean {
	try {
		return /\/(?:status|article)\/\d+/i.test(new URL(url).pathname);
	} catch {
		return false;
	}
}

/**
 * X search through the web index.
 *
 * X offers no keyless search API, so this queries the existing cross-engine
 * search restricted to x.com/twitter.com and declares `partial` coverage. The
 * host filter is applied twice on purpose: once in the query (the engine's
 * hint) and once locally (the guarantee), because engines honour `site:` only
 * loosely.
 */
export async function searchX(
	query: string,
	options: VerticalSearchOptions = {},
): Promise<VerticalSearchResult> {
	const base = {
		source: "x" as const,
		backend: "web-index",
		coverage: "partial" as const,
		caveat:
			"Indexed public posts only — X has no keyless search API, so protected accounts, full reply threads, and uncrawled posts are missing. Not a substitute for native X search.",
	};
	const trimmed = query.trim();
	if (!trimmed) {
		return { ...base, ok: false, items: [], error: "query is empty" };
	}

	const webSearch = options.webSearch ?? defaultSearchWeb;
	const max = clampMax(options.max);

	try {
		const res = await webSearch(
			`(site:x.com OR site:twitter.com) ${trimmed}`,
		);
		const items = (res.results ?? [])
			.filter((result) => isXHost(result.url) && isXPostUrl(result.url))
			.slice(0, max)
			.map((result) => ({
				title: result.title || result.url,
				url: result.url,
				snippet: excerpt(result.snippet, 240),
				meta: {
					domain: result.domain,
					engines: result.sources?.join(", "),
				},
			}));
		// An empty list also comes back when every engine is down.
		const answered = Object.values(res.engineStatus ?? {}).some(
			({ status }) => status === "ok" || status === "empty",
		);
		return {
			...base,
			ok: items.length > 0,
			empty: items.length === 0 && answered,
			items,
			error:
				items.length > 0
					? undefined
					: "no indexed x.com/twitter.com results for this query",
		};
	} catch (err) {
		return {
			...base,
			ok: false,
			items: [],
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

// ─── Reddit ────────────────────────────────────────────────────────

/** Arctic Shift posts-search endpoint (public archive, no key, no login). */
export const ARCTIC_SHIFT_SEARCH_URL =
	"https://arctic-shift.photon-reddit.com/api/posts/search";

/** Hard ceiling for one archive query; the archive is best-effort, not a lane. */
const ARCTIC_TIMEOUT_MS = 8_000;

/** `typescript`, `r/typescript`, `/r/typescript` → `typescript`; else undefined. */
function sanitizeSubreddit(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const name = raw.trim().replace(/^\/?r\//i, "");
	return /^[A-Za-z0-9_]{2,21}$/.test(name) ? name : undefined;
}

interface ArcticPost {
	id?: string;
	title?: string;
	subreddit?: string;
	score?: number;
	num_comments?: number;
	author?: string;
	created_utc?: number;
	selftext?: string;
}

interface ArcticResponse {
	data?: ArcticPost[] | null;
	error?: string | null;
}

/**
 * Keyless Reddit search against the Arctic Shift public archive.
 *
 * Two honest limits, both probed live (2026-12-14): the archive only answers
 * *subreddit-scoped* keyword queries (`query` without `author`/`subreddit`
 * is a 400), and it is an archive, not Reddit's live index — it can lag and
 * omit recent or removed posts. Hence `partial` coverage and use strictly as
 * a fallback when the CDP lane is unavailable or blocked, never instead of a
 * working live lane. Bounded by {@link ARCTIC_TIMEOUT_MS} and the caller's
 * deadline/signal.
 */
export async function searchRedditArctic(
	query: string,
	options: VerticalSearchOptions = {},
): Promise<VerticalSearchResult> {
	const base = {
		source: "reddit" as const,
		backend: "reddit-arctic-shift",
		coverage: "partial" as const,
		caveat:
			"Arctic Shift public archive (subreddit-scoped) — may lag live Reddit and omit recent or removed posts; a fallback, not Reddit's live index.",
	};
	const trimmed = query.trim();
	if (!trimmed) {
		return { ...base, ok: false, items: [], error: "query is empty" };
	}
	const subreddit = sanitizeSubreddit(options.subreddit);
	if (!subreddit) {
		return {
			...base,
			ok: false,
			items: [],
			error:
				"Arctic Shift search is subreddit-scoped: pass subreddit (e.g. \"typescript\") — there is no keyless global Reddit search",
		};
	}

	const max = clampMax(options.max);
	const remaining =
		options.deadlineAt === undefined
			? ARCTIC_TIMEOUT_MS
			: Math.min(ARCTIC_TIMEOUT_MS, options.deadlineAt - Date.now());
	if (remaining <= 0) {
		return { ...base, ok: false, items: [], error: "search deadline exceeded" };
	}
	const timeoutSignal = AbortSignal.timeout(remaining);
	const signal =
		options.signal && typeof AbortSignal.any === "function"
			? AbortSignal.any([options.signal, timeoutSignal])
			: (options.signal ?? timeoutSignal);

	const params = new URLSearchParams({
		subreddit,
		query: trimmed,
		limit: String(max),
		sort: "desc",
		fields: "title,subreddit,score,num_comments,author,created_utc,selftext,id",
	});

	try {
		const res = await fetch(`${ARCTIC_SHIFT_SEARCH_URL}?${params}`, {
			headers: { accept: "application/json" },
			signal,
		});
		let payload: ArcticResponse | null = null;
		try {
			payload = (await res.json()) as ArcticResponse;
		} catch {
			payload = null;
		}
		if (!res.ok || !Array.isArray(payload?.data)) {
			return {
				...base,
				ok: false,
				items: [],
				error:
					payload?.error ??
					`Arctic Shift search failed (HTTP ${res.status})`,
			};
		}
		const items = payload.data.slice(0, max).flatMap((post) => {
			if (!post.id) return [];
			const sub = post.subreddit || subreddit;
			const created =
				typeof post.created_utc === "number" && post.created_utc > 0
					? new Date(post.created_utc * 1000).toISOString()
					: undefined;
			return [
				{
					title: post.title || "(untitled post)",
					url: `https://www.reddit.com/r/${sub}/comments/${post.id}/`,
					snippet: excerpt(post.selftext, 240),
					publishedAt: created,
					meta: {
						subreddit: sub,
						score: post.score ?? 0,
						comments: post.num_comments ?? 0,
						author: post.author,
					},
				},
			];
		});
		return {
			...base,
			ok: items.length > 0,
			empty: items.length === 0,
			items,
			error:
				items.length > 0
					? undefined
					: `no archived posts in r/${subreddit} match this query`,
		};
	} catch (err) {
		return {
			...base,
			ok: false,
			items: [],
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

/**
 * Reddit search through the existing CDP lane (`searchReddit`), reshaped into
 * the shared envelope. A missing CDP instance is reported as an unavailable
 * lane rather than an empty result set — those are different answers.
 *
 * Fallback policy: only on CDP *failure* (unavailable/blocked/error), never
 * on a successful empty answer, and only when the caller scoped the query
 * with `subreddit` — the archive cannot answer unscoped queries. When the
 * fallback answers, the CDP failure is kept in the caveat so the swap is
 * never silent.
 */
export async function searchRedditSource(
	query: string,
	options: VerticalSearchOptions = {},
): Promise<VerticalSearchResult> {
	const base = {
		source: "reddit" as const,
		backend: "reddit-cdp",
		coverage: "full" as const,
	};
	const trimmed = query.trim();
	if (!trimmed) {
		return { ...base, ok: false, items: [], error: "query is empty" };
	}

	const redditSearch = options.redditSearch ?? defaultSearchReddit;
	const max = clampMax(options.max);

	const withArchiveFallback = async (
		cdpError: string,
	): Promise<VerticalSearchResult> => {
		if (!sanitizeSubreddit(options.subreddit)) {
			return {
				...base,
				ok: false,
				items: [],
				error: `${cdpError} — pass subreddit to use the keyless Arctic Shift archive fallback`,
			};
		}
		const arcticSearch = options.arcticSearch ?? searchRedditArctic;
		const archived = await arcticSearch(trimmed, options);
		if (archived.ok) {
			return {
				...archived,
				caveat: `Live Reddit CDP search unavailable (${cdpError}); answered from the archive. ${archived.caveat ?? ""}`.trim(),
			};
		}
		return {
			...base,
			ok: false,
			empty: archived.empty,
			items: [],
			error: `${cdpError}; Arctic Shift archive fallback also failed: ${archived.error ?? "unknown error"}`,
		};
	};

	try {
		const out = await redditSearch(trimmed, {
			deadlineAt: options.deadlineAt,
			signal: options.signal,
		});
		if (out === null) {
			return withArchiveFallback(
				"Reddit search needs the Chrome CDP lane, which is not running on this machine",
			);
		}
		if (!out.ok) {
			return withArchiveFallback(out.error ?? "Reddit search failed");
		}
		const items = out.results.slice(0, max).map((result) => ({
			title: result.title,
			url: result.url,
			snippet: redditPostLine(result),
			meta: {
				subreddit: result.subreddit,
				score: result.score,
				comments: result.comments,
				author: result.author,
			},
		}));
		return {
			...base,
			ok: items.length > 0,
			empty: items.length === 0,
			items,
			error: items.length > 0 ? undefined : "no Reddit results",
		};
	} catch (err) {
		return {
			...base,
			ok: false,
			items: [],
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

// ─── grep.app ──────────────────────────────────────────────────────

export const GREPAPP_SEARCH_URL = "https://grep.app/api/search";

/** Hard ceiling for one grep.app search (all pages together). */
const GREPAPP_TIMEOUT_MS = 12_000;

/** grep.app's API returns 10 hits per page; `page` is 1-based. */
const GREPAPP_PAGE_SIZE = 10;
const GREPAPP_MAX_PAGES = 5;

interface GrepAppHit {
	repo?: string | { raw?: string };
	path?: string | { raw?: string };
	branch?: string | { raw?: string };
	content?: { snippet?: string };
	total_matches?: number;
}

interface GrepAppPayload {
	error?: { code?: string; message?: string };
	hits?: { total?: number; hits?: GrepAppHit[] };
}

/** grep.app returns either plain strings (2026 API) or `{ raw }` wrappers. */
function rawField(value: unknown): string {
	if (typeof value === "string") return value;
	if (value && typeof value === "object") {
		const raw = (value as { raw?: unknown }).raw;
		if (typeof raw === "string") return raw;
	}
	return "";
}

/**
 * Pull `repo:` and `language:`/`lang:` qualifiers out of a code query.
 *
 * grep.app searches `q` as a literal code pattern: `repo:x/y` inside `q` matched
 * nothing live (2026), while the API's facet parameters `f.repo` / `f.lang`
 * filter correctly. Only these two are mapped; everything else stays literal.
 */
export function parseGrepAppQuery(query: string): {
	literal: string;
	repo?: string;
	language?: string;
} {
	let repo: string | undefined;
	let language: string | undefined;
	const kept: string[] = [];
	const tokens = query.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
	for (const token of tokens) {
		const match = /^(repo|language|lang):(.+)$/i.exec(token);
		const value = match?.[2]?.replace(/^(["'])(.*)\1$/, "$2").trim();
		if (!match || !value) {
			kept.push(token);
			continue;
		}
		if (match[1].toLowerCase() === "repo") repo ??= value;
		else language ??= value;
	}
	return {
		literal: kept.join(" ").trim(),
		...(repo ? { repo } : {}),
		...(language ? { language } : {}),
	};
}

const GREPAPP_LANGUAGES: Record<string, string> = Object.fromEntries([
	...[
		"JavaScript", "TypeScript", "TSX", "PHP", "HTML", "CSS", "SCSS", "SQL", "JSON", "YAML",
		"TOML", "XML", "C++", "C#", "F#", "OCaml", "MATLAB", "GraphQL", "CMake", "PowerShell",
		"Objective-C", "Objective-C++", "CoffeeScript", "HCL", "INI", "GLSL", "HLSL", "reStructuredText",
		"jq", "sed",
	].map((name) => [name.toLowerCase(), name]),
	["js", "JavaScript"],
	["ts", "TypeScript"],
	["py", "Python"],
	["rb", "Ruby"],
	["rs", "Rust"],
	["golang", "Go"],
	["cpp", "C++"],
	["csharp", "C#"],
	["bash", "Shell"],
	["sh", "Shell"],
	["yml", "YAML"],
]);

/** grep.app matches the language's exact name: `rust` finds nothing, `Rust` does. */
export function grepAppLanguage(name: string): string {
	return (
		GREPAPP_LANGUAGES[name.toLowerCase()] ??
		name.replace(/(^|\s)[a-z]/g, (first) => first.toUpperCase())
	);
}

function decodeSnippetEntities(text: string): string {
	const named: Record<string, string> = {
		amp: "&",
		lt: "<",
		gt: ">",
		quot: '"',
		apos: "'",
		nbsp: " ",
	};
	return text.replace(
		/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi,
		(full, entity: string) => {
			if (entity.startsWith("#x") || entity.startsWith("#X")) {
				const code = Number.parseInt(entity.slice(2), 16);
				return Number.isFinite(code) && code <= 0x10ffff
					? String.fromCodePoint(code)
					: full;
			}
			if (entity.startsWith("#")) {
				const code = Number.parseInt(entity.slice(1), 10);
				return Number.isFinite(code) && code <= 0x10ffff
					? String.fromCodePoint(code)
					: full;
			}
			return named[entity.toLowerCase()] ?? full;
		},
	);
}

/** grep.app snippets are highlighted HTML tables; flatten rows to one line. */
function grepAppSnippet(html: string | undefined): string {
	const source = html ?? "";
	const rows = [...source.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map(
		(match) => match[1] ?? "",
	);
	const lines = (rows.length > 0 ? rows : [source])
		.map((row) =>
			decodeSnippetEntities(
				row
					.replace(/<div class="lineno"[^>]*>[\s\S]*?<\/div>/gi, " ")
					.replace(/<[^>]*>/g, " "),
			)
				.replace(/\s+/g, " ")
				.trim(),
		)
		.filter(Boolean);
	return excerpt(lines.join(" | "), 320);
}

function grepAppItemUrl(
	repo: string,
	path: string,
	branch: string | undefined,
): string {
	const revision = branch?.trim() || "HEAD";
	const encodePath = (value: string) =>
		value
			.split("/")
			.filter(Boolean)
			.map(encodeURIComponent)
			.join("/");
	return `https://github.com/${encodePath(repo)}/blob/${encodeURIComponent(revision)}/${encodePath(path)}`;
}

/**
 * Keyless code search via grep.app's public API.
 *
 * Live probe (2026-12-14): a plain `curl`/undici request gets HTTP 429 with an
 * HTML bot-challenge body, while `wreq-js` with Chrome fingerprinting gets
 * HTTP 200 JSON. Hence the default is `smartFetch` with `disableFallbacks: true`
 * (fingerprint tier only — no browser escalation for a search lane). The API
 * serves 10 hits per page, so `max > 10` walks `page` up to 5 pages.
 */
export async function searchGrepApp(
	query: string,
	options: VerticalSearchOptions = {},
): Promise<VerticalSearchResult> {
	const base = {
		source: "grep.app" as const,
		backend: "grep.app-api",
		coverage: "full" as const,
	};
	const trimmed = query.trim();
	if (!trimmed) {
		return { ...base, ok: false, items: [], error: "query is empty" };
	}
	const { literal, repo, language } = parseGrepAppQuery(trimmed);
	if (!literal) {
		return {
			...base,
			ok: false,
			items: [],
			error:
				"grep.app needs a code pattern; repo:/language: are filters, not a query",
		};
	}

	const fetchFn = options.grepFetch ?? smartFetch;
	const max = clampMax(options.max);
	const deadlineAt = options.deadlineAt ?? Date.now() + GREPAPP_TIMEOUT_MS;
	const pageCount = Math.min(
		GREPAPP_MAX_PAGES,
		Math.ceil(max / GREPAPP_PAGE_SIZE),
	);
	const items: VerticalSearchItem[] = [];
	let total: number | undefined;
	let lastError: string | undefined;

	for (let page = 1; page <= pageCount; page++) {
		const remaining = deadlineAt - Date.now();
		if (remaining <= 0) {
			lastError = "grep.app search exceeded its time budget";
			break;
		}
		const params = new URLSearchParams({ q: literal });
		if (repo) {
			if (repo.includes("/")) params.set("f.repo", repo);
			else params.set("f.repo.pattern", repo);
		}
		if (language) params.set("f.lang", grepAppLanguage(language));
		if (page > 1) params.set("page", String(page));
		const url = `${GREPAPP_SEARCH_URL}?${params.toString()}`;

		let res: Awaited<ReturnType<typeof smartFetch>>;
		try {
			res = await fetchFn(url, {
				headers: { accept: "application/json" },
				maxRetries: 0,
				timeoutMs: Math.max(1, remaining),
				disableFallbacks: true,
			});
		} catch (err) {
			lastError = err instanceof Error ? err.message : String(err);
			break;
		}
		if (!res) {
			lastError = "grep.app request failed (no response)";
			break;
		}

		let payload: GrepAppPayload | undefined;
		try {
			payload = JSON.parse(res.text) as GrepAppPayload;
		} catch {
			payload = undefined;
		}
		const apiError = payload?.error;
		if (res.status >= 400 || apiError) {
			const code = apiError?.code ? `${apiError.code}: ` : "";
			const message = apiError?.message ?? res.text.slice(0, 160).trim();
			lastError = `grep.app returned HTTP ${res.status}${code || message ? ` (${code}${message})` : ""}`;
			break;
		}
		if (!payload || !Array.isArray(payload.hits?.hits)) {
			lastError = "grep.app returned an unexpected payload";
			break;
		}
		if (typeof payload.hits.total === "number") {
			total = payload.hits.total;
		}

		const pageHits = payload.hits.hits;
		for (const hit of pageHits) {
			if (items.length >= max) break;
			const hitRepo = rawField(hit.repo);
			const hitPath = rawField(hit.path);
			if (!hitRepo || !hitPath) continue;
			const branch = rawField(hit.branch) || undefined;
			items.push({
				title: `${hitRepo}/${hitPath}`,
				url: grepAppItemUrl(hitRepo, hitPath, branch),
				snippet: grepAppSnippet(hit.content?.snippet),
				meta: {
					repo: hitRepo,
					path: hitPath,
					...(branch ? { branch } : {}),
				},
			});
		}

		if (pageHits.length < GREPAPP_PAGE_SIZE) break;
		if (typeof total === "number" && items.length >= Math.min(max, total)) {
			break;
		}
	}

	if (items.length === 0) {
		return {
			...base,
			ok: false,
			empty: !lastError,
			items: [],
			...(lastError ? { error: lastError } : { error: "no code results" }),
		};
	}
	return {
		...base,
		ok: true,
		items,
		caveat: coverageLine(items.length, total),
		...(lastError ? { error: lastError } : {}),
	};
}

// ─── Dispatch + rendering ──────────────────────────────────────────

/**
 * Single entry point used by `aio-websearch` — the one place that knows which
 * provider a `source` maps to.
 */
export async function runVerticalSearch(
	source: VerticalSearchSource,
	query: string,
	options: VerticalSearchOptions = {},
): Promise<VerticalSearchResult> {
	switch (source) {
		case "github":
			return searchGitHub(query, options);
		case "reddit":
			return searchRedditSource(query, options);
		case "x":
			return searchX(query, options);
		case "grep.app":
			return searchGrepApp(query, options);
		default: {
			// Fail closed: an unknown source is never treated as plain web search.
			const unknown = source as string;
			return {
				source: "x",
				ok: false,
				items: [],
				coverage: "partial",
				backend: "none",
				error: `unknown source "${unknown}" — expected github, reddit, x, or grep.app`,
			};
		}
	}
}

/** Compact `·`-joined meta line; skips empty/false values. */
function formatMeta(meta: VerticalSearchMeta | undefined): string {
	if (!meta) return "";
	const parts: string[] = [];
	for (const [key, value] of Object.entries(meta)) {
		if (value === undefined || value === "" || value === false) continue;
		if (key === "stars") parts.push(`★ ${Number(value).toLocaleString("en-US")}`);
		else if (key === "subreddit") parts.push(`r/${value}`);
		else if (key === "score") parts.push(`${value} points`);
		else if (key === "comments") parts.push(`${value} comments`);
		else if (key === "openIssues") parts.push(`${value} open issues`);
		else if (key === "archived") parts.push("archived");
		else if (key === "fork") parts.push("fork");
		else if (key === "branch") parts.push(`@${value}`);
		else if (key === "matches") parts.push(`${value} matches`);
		else parts.push(`${value}`);
	}
	return parts.join(" · ");
}

/**
 * Render a vertical search result as markdown. Kept beside the providers so
 * `websearch.ts` gains a call, not a rendering branch.
 */
export function renderVerticalSearchResults(
	result: VerticalSearchResult,
	options: { compact?: boolean; query?: string } = {},
): string {
	const header = `**${result.source} search**${options.query ? ` — "${options.query}"` : ""} · ${result.items.length} result${result.items.length === 1 ? "" : "s"} · ${result.coverage} coverage · ${result.backend}`;

	if (!result.ok && result.items.length === 0) {
		return `${header}\n\n${result.error ?? "search failed"}${result.caveat ? `\n\n_${result.caveat}_` : ""}`;
	}

	if (options.compact) {
		const lines = result.items.map(
			(item, index) => `${index + 1}. ${item.title} — ${item.url}`,
		);
		return [header, "", ...lines, ...footer(result)].join("\n");
	}

	const blocks = result.items.map((item, index) => {
		const meta = formatMeta(item.meta);
		const lines = [
			`${index + 1}. **${item.title}**${meta ? ` — ${meta}` : ""}`,
			`   ${item.url}`,
		];
		// A Reddit snippet only says what the line above already does.
		const repeated = item.snippet?.split(" · ").every((part) => meta.includes(part));
		if (item.snippet && !repeated) lines.push(`   ${item.snippet}`);
		return lines.join("\n");
	});

	return [header, "", ...blocks, ...footer(result)].join("\n");
}

function footer(result: VerticalSearchResult): string[] {
	const out: string[] = [];
	if (result.caveat) out.push("", `_${result.caveat}_`);
	if (result.error && result.items.length > 0) out.push("", `_${result.error}_`);
	return out;
}
