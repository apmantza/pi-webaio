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
 *   response: { success, data: { markdown, metadata } }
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

/** Enter the rate-limit cooldown for as long as the 429 body asks. */
async function handleRateLimitResponse(res: Response): Promise<void> {
	let retryAfter = 600;
	try {
		const body = (await res.json()) as { retry_after_seconds?: number };
		if (body.retry_after_seconds) retryAfter = body.retry_after_seconds;
	} catch {
		/* ignore parse error */
	}
	recordRateLimit(retryAfter);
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
 */
export async function searchFirecrawl(
	query: string,
	options: { maxResults?: number } = {},
): Promise<{ results: FirecrawlSearchResult[]; latencyMs: number } | null> {
	// Skip if rate-limited
	if (isFirecrawlRateLimited()) {
		debug("firecrawl", "search skipped: rate-limited cooldown");
		return { results: [], latencyMs: 0 };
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
			return { results: [], latencyMs };
		}

		if (!res.ok) {
			debug("firecrawl", `search HTTP ${res.status}`);
			return { results: [], latencyMs };
		}

		const body = (await res.json()) as {
			success: boolean;
			data?: { web?: FirecrawlRawSearchResult[] };
		};

		const items = body.data?.web;
		if (!body.success || !Array.isArray(items)) {
			debug("firecrawl", "search returned no data.web array");
			return { results: [], latencyMs };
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
		return { results, latencyMs };
	} catch (err) {
		const latencyMs = Date.now() - start;
		debug(
			"firecrawl",
			`search error: ${String(err instanceof Error ? err.message : err)}`,
		);
		return { results: [], latencyMs };
	}
}

// ─── Scrape API ─────────────────────────────────────────────────────

export interface FirecrawlScrapeResult {
	url: string;
	title?: string;
	description?: string;
	markdown?: string;
	language?: string;
}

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
	options: { formats?: Array<"markdown" | "html"> } = {},
): Promise<FirecrawlScrapeResult | null> {
	// Skip if rate-limited
	if (isFirecrawlRateLimited()) {
		debug("firecrawl", "scrape skipped: rate-limited cooldown");
		return null;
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
			return null;
		}

		if (!res.ok) {
			debug("firecrawl", `scrape HTTP ${res.status}`);
			return null;
		}

		const body = (await res.json()) as {
			success: boolean;
			data?: {
				markdown?: string;
				html?: string;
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
			return null;
		}

		return {
			url: body.data.metadata?.sourceURL ?? url,
			title: firstText(body.data.metadata?.title),
			description: firstText(body.data.metadata?.description),
			markdown: body.data.markdown,
			language: firstText(body.data.metadata?.language),
		};
	} catch (err) {
		debug(
			"firecrawl",
			`scrape error: ${String(err instanceof Error ? err.message : err)}`,
		);
		return null;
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
