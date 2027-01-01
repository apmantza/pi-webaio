// What each search engine answers with, read into results, and how to ask Brave.

import { parseHTML } from "linkedom";
import { currentContext } from "./call-context.ts";
import { resolveBraveConfigKey } from "./config.ts";
import { debug } from "./debug.ts";
import { extractDomain } from "./domain.ts";
import { providerAvailable, providerFetch } from "./provider-transport.ts";
import type { FetchOpts, SearchResult } from "./types.ts";
import { decodeXmlEntities } from "./verticals/arxiv.ts";

export function extractDdgUrl(href: string): string {
	try {
		const u = new URL(href, "https://duckduckgo.com");
		const real = u.searchParams.get("uddg");
		if (real) return decodeURIComponent(real);
	} catch {
		/* ignore */
	}
	return href;
}

function checkSearchFilters(
	_url: string,
	hostname: string,
	engines: string[],
): boolean {
	for (const eng of engines) {
		if (hostname === eng || hostname.endsWith(`.${eng}`)) return false;
	}
	return true;
}

export function parseDuckDuckGoResults(html: string): SearchResult[] {
	const { document } = parseHTML(html);
	const results: SearchResult[] = [];

	for (const el of document.querySelectorAll(".result")) {
		const a = el.querySelector(".result__a");
		const snippet = el.querySelector(".result__snippet");
		if (!a) continue;
		const rawUrl = a.getAttribute("href") || "";
		const url = extractDdgUrl(rawUrl);
		const title = a.textContent?.trim() || "";
		const text = snippet?.textContent?.trim() || "";
		if (url && title) {
			results.push({ title, url, snippet: text, domain: extractDomain(url) });
		}
	}
	return results;
}

export function parseYahooResults(html: string): SearchResult[] {
	const { document } = parseHTML(html);
	const results: SearchResult[] = [];

	// Results are `.algo` blocks, inside `<li>` or (since late 2026) plain `<div>`s.
	const blocks = document.querySelectorAll(".algo");
	for (const el of blocks.length
		? blocks
		: document.querySelectorAll("#web li, ol.searchCenterMiddle li")) {
		const a = el.querySelector("a");
		if (!a) continue;
		const rawUrl = a.getAttribute("href") || "";
		// The anchor wraps the WHOLE citation block on the current SERP (favicon,
		// site span, breadcrumb URL, then the title), so `a.textContent` came back as
		// "zustand.sitehttps://zustand.site › en › docsPersist Middleware - …" for
		// every Yahoo result (issue #165 F1). The clean title is in h3.title;
		// older/alternate markup has no h3, so the anchor text stays the fallback.
		const titleEl = a.querySelector("h3.title") || a.querySelector("h3");
		const title = (titleEl?.textContent || a.textContent || "")
			.replace(/\s+/g, " ")
			.trim();
		if (!title || !rawUrl) continue;

		let url: string | undefined;
		try {
			const u = new URL(rawUrl, "https://search.yahoo.com");
			const ru = u.searchParams.get("RU") || u.searchParams.get("ru");
			if (ru) {
				url = decodeURIComponent(ru);
			} else if (u.hostname.endsWith(".search.yahoo.com")) {
				const match = u.pathname.match(/\/RU=([^/]+)\//);
				if (match?.[1]) url = decodeURIComponent(match[1]);
			} else {
				url = rawUrl;
			}
		} catch {
			url = rawUrl;
		}

		if (!url || !/^https?:/i.test(url)) continue;
		if (
			!checkSearchFilters(url, extractDomain(url) ?? "", [
				"search.yahoo.com",
				"video.search.yahoo.com",
				"r.search.yahoo.com",
				"rd.search.yahoo.com",
			])
		)
			continue;

		const snippet = el.querySelector(".compText, p")?.textContent?.trim() || "";
		results.push({ title, url, snippet, domain: extractDomain(url) });
	}
	return results;
}

/** On Bing's page that says "There are no results". */
export const BING_NONE = 'class="b_no"';

export function parseBingResults(html: string): SearchResult[] {
	const { document } = parseHTML(html);
	const results: SearchResult[] = [];

	for (const el of document.querySelectorAll("li.b_algo")) {
		const a = el.querySelector("h2 a");
		if (!a) continue;
		const rawUrl = a.getAttribute("href") || "";
		const title = a.textContent?.trim() || "";
		if (!title || !rawUrl) continue;

		let url: string | undefined;
		try {
			const u = new URL(rawUrl, "https://www.bing.com");
			if (u.pathname.startsWith("/ck/a") && u.searchParams.has("u")) {
				const encoded = u.searchParams.get("u")!;
				const normalized = encoded.startsWith("a1") ? encoded.slice(2) : encoded;
				const decoded = Buffer.from(normalized, "base64").toString("utf8");
				url = /^https?:/i.test(decoded) ? decoded : undefined;
			} else {
				url = rawUrl;
			}
		} catch {
			url = rawUrl;
		}

		if (!url || !/^https?:/i.test(url)) continue;
		if (!checkSearchFilters(url, extractDomain(url) ?? "", ["bing.com"]))
			continue;

		const snippet = el.querySelector(".b_caption p")?.textContent?.trim() || "";
		results.push({ title, url, snippet, domain: extractDomain(url) });
	}
	return results;
}

/** Parse a Brave Search API response (`web.results`); malformed entries are skipped. */
export function parseBraveApiResults(json: string): SearchResult[] {
	let items: unknown;
	try {
		items = JSON.parse(json)?.web?.results;
	} catch {
		debug("search", "brave API returned malformed JSON");
	}
	if (!Array.isArray(items)) return [];

	const text = (value: unknown) =>
		typeof value === "string" ? decodeXmlEntities(value).trim() : "";
	return items
		.map((r) => {
			const url = typeof r?.url === "string" ? r.url : "";
			return {
				title: text(r?.title),
				url,
				snippet: text(r?.description),
				domain: extractDomain(url),
			};
		})
		.filter((r) => r.title && r.url);
}

/** Brave's API through the host's transport, in the shape searchWeb reads. */
export async function fetchBraveThroughHost(
	url: string,
	options: FetchOpts,
): Promise<{ status: number; text: string }> {
	const res = await providerFetch("brave", url, {
		headers: { Accept: options.headers?.Accept ?? "application/json" },
	});
	return { status: res.status, text: await res.text() };
}

/** True when Brave can be searched: its results page refuses programs, so only with a key. */
export function braveAvailable(): boolean {
	return providerAvailable("brave");
}

/** The Brave engine: the Search API. Only for when `braveAvailable()`. */
export function braveEngine(encodedQuery: string) {
	const { providers } = currentContext();
	const apiKey = providers ? null : resolveBraveConfigKey();
	return {
		id: "brave" as const,
		url: `https://api.search.brave.com/res/v1/web/search?q=${encodedQuery}&count=20&result_filter=web&text_decorations=false`,
		headers: {
			Accept: "application/json",
			...(apiKey ? { "X-Subscription-Token": apiKey } : {}),
		},
		parser: parseBraveApiResults,
		...(providers ? { fetch: fetchBraveThroughHost } : {}),
	};
}
