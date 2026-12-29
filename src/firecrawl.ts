/**
 * firecrawl.ts — Firecrawl Search & Scrape API client
 *
 * Firecrawl Keyless works without an API key (1k free credits/month, rate-limited).
 * For higher rate limits, set `FIRECRAWL_API_KEY` in `~/.piwebaio/config`,
 * `~/.piwebaio/.env`, or the environment.
 *
 * Search API:  POST https://api.firecrawl.dev/v2/search  body: { query, limit }
 *   response: { success, data: { web: [{ title, url, description }] } }
 * Scrape API:  POST https://api.firecrawl.dev/v2/scrape  body: { url, formats }
 *   response: { success, data: { markdown, rawHtml, metadata } }
 *   v2 may serve a cached copy up to 2 days old (its default `maxAge`).
 *
 * Rate-limit handling: 429 responses trigger an in-memory cooldown so
 * subsequent requests are skipped until the cooldown expires.
 *
 * https://docs.firecrawl.dev/
 */

import { debug } from "./debug.ts";
import { resolveFirecrawlConfigKey } from "./config.ts";
import { stripWww } from "./domain.ts";
import type { EngineStatus } from "./search.ts";

// ─── Rate-limit cooldown (in-memory) ───────────────────────────────

let rateLimitedUntil = 0;

/** True when FireCrawl is in a rate-limit cooldown. */
export function isFirecrawlRateLimited(): boolean {
	return Date.now() < rateLimitedUntil;
}

/** Record a rate-limit hit with the server's retry-after (or 10min default). */
function recordRateLimit(retryAfterSeconds = 600): void {
	rateLimitedUntil = Date.now() + retryAfterSeconds * 1000;
	debug(
		"firecrawl",
		`rate-limited for ${retryAfterSeconds}s (until ${new Date(rateLimitedUntil).toISOString()})`,
	);
}

/** Reset the rate-limit cooldown (used by tests). */
export function resetFirecrawlRateLimit(): void {
	rateLimitedUntil = 0;
}

/** Longest cooldown a server hint may ask for. */
const MAX_COOLDOWN_SECONDS = 24 * 60 * 60;

/** A usable wait in seconds, or undefined when the server's hint is not one. */
function validRetryAfter(value: unknown): number | undefined {
	return typeof value === "number" && value > 0
		? Math.min(value, MAX_COOLDOWN_SECONDS)
		: undefined;
}

/** Parse a `Retry-After` header: delta-seconds or an HTTP date. */
function parseRetryAfterHeader(value: string | null): number | undefined {
	if (!value) return undefined;
	const seconds = Number(value);
	return validRetryAfter(
		Number.isNaN(seconds)
			? Math.ceil((Date.parse(value) - Date.now()) / 1000)
			: seconds,
	);
}

/**
 * Enter the rate-limit cooldown after a 429. The wait comes from the
 * `Retry-After` header, then a `retry_after_seconds` body field, then the
 * 10min default: Firecrawl documents neither hint for these endpoints.
 */
async function handleRateLimitResponse(res: Response): Promise<void> {
	let retryAfter = parseRetryAfterHeader(res.headers.get("retry-after"));
	if (retryAfter === undefined) {
		try {
			const body = (await res.json()) as { retry_after_seconds?: unknown };
			retryAfter = validRetryAfter(body.retry_after_seconds);
		} catch {
			/* ignore parse error */
		}
	}
	recordRateLimit(retryAfter);
}

/** Describe a non-ok response, with the API's error code when it sends one. */
async function describeHttpFailure(res: Response): Promise<string> {
	let code: unknown;
	try {
		code = ((await res.json()) as { code?: unknown }).code;
	} catch {
		/* no JSON body */
	}
	return typeof code === "string" && /^\w{1,64}$/.test(code)
		? `HTTP ${res.status} (${code})`
		: `HTTP ${res.status}`;
}

// ─── API key resolution ────────────────────────────────────────────

function resolveApiKey(): string | null {
	return resolveFirecrawlConfigKey();
}

function buildHeaders(): Record<string, string> {
	const headers: Record<string, string> = { "Content-Type": "application/json" };
	const apiKey = resolveApiKey();
	if (apiKey) {
		headers["Authorization"] = `Bearer ${apiKey}`;
	}
	return headers;
}

// ─── Search API ─────────────────────────────────────────────────────

export interface FirecrawlSearchResult {
	title: string;
	url: string;
	snippet: string;
	domain: string;
}

interface FirecrawlRawSearchResult {
	title?: string;
	url?: string;
	description?: string;
}

/**
 * Search via Firecrawl Search API.
 * Works keyless (rate-limited) or with an API key for higher limits.
 * Never throws: a failure yields no results plus the `status` that caused it.
 */
export async function searchFirecrawl(
	query: string,
	options: { maxResults?: number } = {},
): Promise<{
	results: FirecrawlSearchResult[];
	latencyMs: number;
	status: EngineStatus;
}> {
	// Skip if rate-limited
	if (isFirecrawlRateLimited()) {
		debug("firecrawl", "search skipped: rate-limited cooldown");
		return { results: [], latencyMs: 0, status: "cooled_down" };
	}

	const start = Date.now();
	try {
		const res = await fetch("https://api.firecrawl.dev/v2/search", {
			method: "POST",
			headers: buildHeaders(),
			body: JSON.stringify({
				query,
				limit: options.maxResults ?? 10,
			}),
		});
		const latencyMs = Date.now() - start;

		// Handle 429 rate-limit
		if (res.status === 429) {
			await handleRateLimitResponse(res);
			return { results: [], latencyMs, status: "quota" };
		}

		if (!res.ok) {
			debug("firecrawl", `search ${await describeHttpFailure(res)}`);
			return { results: [], latencyMs, status: `http_${res.status}` };
		}

		const body = (await res.json()) as {
			success: boolean;
			data?: { web?: FirecrawlRawSearchResult[] };
		};

		const items = body.data?.web;
		if (!body.success || !Array.isArray(items)) {
			debug("firecrawl", "search returned no data.web array");
			return { results: [], latencyMs, status: "error" };
		}

		const results = items
			.map((r) => ({
				title: (r.title ?? "").trim(),
				url: (r.url ?? "").trim(),
				snippet: (r.description ?? "").trim().slice(0, 300),
				domain: extractDomain(r.url ?? ""),
			}))
			.filter((r) => r.title && r.url);

		debug(
			"firecrawl",
			`search returned ${results.length} results in ${latencyMs}ms`,
		);
		return {
			results,
			latencyMs,
			status: results.length > 0 ? "ok" : "empty",
		};
	} catch (err) {
		const latencyMs = Date.now() - start;
		debug(
			"firecrawl",
			`search error: ${String(err instanceof Error ? err.message : err)}`,
		);
		return { results: [], latencyMs, status: "error" };
	}
}

// ─── Scrape API ─────────────────────────────────────────────────────

export interface FirecrawlScrapeResult {
	url: string;
	title?: string;
	description?: string;
	markdown?: string;
	rawHtml?: string;
	language?: string;
}

/** A scrape either yields the page or says why it did not. */
export type FirecrawlScrapeOutcome =
	| ({ ok: true } & FirecrawlScrapeResult)
	| { ok: false; error: string };

/** v2 metadata fields may repeat, in which case they arrive as an array. */
type MetadataText = string | string[] | null;

/** First non-empty string of a metadata field. */
function firstText(value: MetadataText | undefined): string | undefined {
	const values = Array.isArray(value) ? value : [value];
	return values
		.map((v) => (typeof v === "string" ? v.trim() : ""))
		.find((v) => v !== "");
}

/**
 * Fetch a URL via Firecrawl Scrape API.
 * Works keyless (rate-limited) or with an API key for higher limits.
 */
export async function fetchFirecrawl(
	url: string,
	options: { formats?: Array<"markdown" | "rawHtml"> } = {},
): Promise<FirecrawlScrapeOutcome> {
	// Skip if rate-limited
	if (isFirecrawlRateLimited()) {
		debug("firecrawl", "scrape skipped: rate-limited cooldown");
		return { ok: false, error: "rate-limited (cooling down)" };
	}

	try {
		const res = await fetch("https://api.firecrawl.dev/v2/scrape", {
			method: "POST",
			headers: buildHeaders(),
			body: JSON.stringify({
				url,
				formats: options.formats ?? ["markdown"],
			}),
		});

		// Handle 429 rate-limit
		if (res.status === 429) {
			await handleRateLimitResponse(res);
			return { ok: false, error: "rate-limited (HTTP 429)" };
		}

		if (!res.ok) {
			const error = await describeHttpFailure(res);
			debug("firecrawl", `scrape ${error}`);
			return { ok: false, error };
		}

		const body = (await res.json()) as {
			success: boolean;
			data?: {
				markdown?: string;
				rawHtml?: string;
				metadata?: {
					title?: MetadataText;
					description?: MetadataText;
					language?: MetadataText;
					sourceURL?: string;
				};
			};
		};

		if (!body.success || !body.data) {
			debug("firecrawl", "scrape returned no data");
			return { ok: false, error: "response carried no data" };
		}

		return {
			ok: true,
			url: body.data.metadata?.sourceURL ?? url,
			title: firstText(body.data.metadata?.title),
			description: firstText(body.data.metadata?.description),
			markdown: body.data.markdown,
			rawHtml: body.data.rawHtml,
			language: firstText(body.data.metadata?.language),
		};
	} catch (err) {
		const error = String(err instanceof Error ? err.message : err);
		debug("firecrawl", `scrape error: ${error}`);
		return { ok: false, error };
	}
}

// ─── Helpers ───────────────────────────────────────────────────────

function extractDomain(url: string): string {
	try {
		return stripWww(new URL(url).hostname);
	} catch {
		return url;
	}
}
