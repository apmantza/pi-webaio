import { failed, succeeded, toolErrorFrom } from "./tool-result.ts";
import { TOOL_METADATA } from "./lazy.ts";
import type {
	AgentToolResult,
	ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { smartFetch, getLatestChromeProfile, DEFAULT_OS } from "../fetch.ts";
import { discover } from "../discovery.ts";
import {
	isGitHubUrl,
	mapGitHubRepo,
	parseGitHubMapUrl,
} from "../github-map.ts";
import type { FetchOpts } from "../types.ts";
import { normalizeInputUrl } from "./utils.ts";

/** URLs of one kind printed; the structured result has all of them. */
const MAX_LISTED = 100;

export function registerWebmapTool(pi: ExtensionAPI): void {
	pi.registerTool({
		...TOOL_METADATA["aio-webmap"],
		async execute(_toolCallId, params): Promise<AgentToolResult<unknown>> {
			const url = normalizeInputUrl(params.url);

			const max = params.max ?? 100;
			const browser = (params.browser as string) ?? getLatestChromeProfile();
			const os = (params.os as string) ?? DEFAULT_OS;
			const fetchOpts: FetchOpts = { browser, os };

			// ── GitHub fast path ──────────────────────────────────────────
			// Without this, aio-webmap on a GitHub URL falls back to crawling
			// github.com's explore pages — useless. Detect GitHub and route
			// to a repo-native mapper that returns a real file tree +
			// feature URLs.
			if (isGitHubUrl(url.href)) {
				const ref = parseGitHubMapUrl(url.href);
				if (ref) {
					const ghMap = await mapGitHubRepo(url.href, ref, { max });
					const text = renderGitHubMap(ghMap);
					return {
						content: [{ type: "text", text }],
						details: {
							url: url.href,
							totalUrls: ghMap.urls.length,
							urls: ghMap.urls,
							llmsUrls: [],
							sources: ghMap.sources,
							source: ghMap.source,
							browser,
							os,
							repo: ghMap.repo,
							treeMarkdown: ghMap.treeMarkdown,
							architecture: ghMap.architecture,
						},
						...(ghMap.ok
							? succeeded("aio-webmap", {
									url: url.href,
									urls: ghMap.urls,
									sources: ghMap.sources,
									repo: ghMap.repo,
									tree: ghMap.treeMarkdown,
								})
							: failed(
									"aio-webmap",
									toolErrorFrom(new Error(ghMap.error ?? ghMap.summary)),
									{ url: url.href },
								)),
					};
				}
			}

			// ── Generic web discovery — parallel llms.txt (life-depends)
			// discover() can take 1-2s for sitemaps; llms.txt is ~200ms and
			// independent, so race them together instead of sequential.
			const [urls, llmsUrls] = await Promise.all([
				discover(url.href, max, fetchOpts),
				(async (): Promise<string[]> => {
					try {
						const llmsRes = await smartFetch(`${url.origin}/llms.txt`, fetchOpts);
						if (llmsRes && llmsRes.status < 400) {
							return llmsTxtUrls(llmsRes.text, `${url.origin}/llms.txt`);
						}
					} catch {
						/* ignore */
					}
					return [];
				})(),
			]);

			// Build sources map for the generic path
			const sources: Record<string, string[]> = {};
			if (urls.length) sources["sitemap-or-nav-or-crawl"] = urls;
			if (llmsUrls.length) sources["llms.txt"] = llmsUrls;

			const list = (all: string[]) => [
				...urlsBySite(all.slice(0, MAX_LISTED)),
				...(all.length > MAX_LISTED ? [`… and ${all.length - MAX_LISTED} more`] : []),
			];
			const known = new Set(urls);
			const llmsOnly = llmsUrls.filter((u) => !known.has(u));
			const text = [
				`🌐 Site map for ${url.href}`,
				`Discovered ${urls.length} pages via sitemaps/robots/nav/crawl.`,
				...list(urls),
				...(llmsUrls.length
					? [
							"",
							`Found ${llmsUrls.length} entries in llms.txt${llmsOnly.length < llmsUrls.length ? `, ${llmsOnly.length} not listed above` : ""}:`,
							...list(llmsOnly),
						]
					: []),
			].join("\n");

			return {
				content: [{ type: "text", text }],
				details: {
					url: url.href,
					totalUrls: urls.length,
					urls,
					llmsUrls,
					sources,
					source: "sitemap-or-nav-or-crawl",
					browser,
					os,
				},
				...succeeded("aio-webmap", { url: url.href, urls, sources, llmsUrls }),
			};
		},
	});
}

/**
 * Render a GitHubMapResult as a readable text block for the agent.
 * Keeps both the high-level summary and the file tree / feature lists.
 */
export function renderGitHubMap(
	map: import("../github-map.ts").GitHubMapResult,
): string {
	if (!map.ok) {
		return `${map.summary}\n\nError: ${map.error ?? "unknown"}`;
	}

	const lines: string[] = [map.summary];

	if (map.architecture) {
		lines.push(map.architecture);
	}

	if (map.treeMarkdown) {
		lines.push(map.treeMarkdown);
	}

	const listed = Object.entries(map.sources).flatMap(([source, urls]) =>
		// What the tree or list above already shows is not repeated.
		!urls.length ||
		map.treeMarkdown?.includes(urls[0]) ||
		(source === "github-api:tags" &&
			urls.every((url) => map.sources["github-api:releases"]?.includes(url)))
			? []
			: [`- ${source.replace("github-api:", "")} (${urls.length}): ${shortUrlList(urls)}`],
	);
	if (listed.length) lines.push("## URLs by source\n", ...listed);

	return lines.join("\n");
}

/** A few URLs with their shared beginning written once: `https://github.com/o/r/pull/{12, 9, 4, …+17}`. */
function shortUrlList(urls: string[], shown = 5): string {
	if (urls.length === 1) return urls[0];
	const preview = urls.slice(0, shown);
	const more = urls.length > shown ? `, …+${urls.length - shown}` : "";
	let prefix = preview[0].slice(0, preview[0].lastIndexOf("/") + 1);
	while (!preview.every((url) => url.startsWith(prefix))) {
		prefix = prefix.slice(0, prefix.lastIndexOf("/", prefix.length - 2) + 1);
	}
	return `${prefix}{${preview.map((url) => url.slice(prefix.length)).join(", ")}${more}}`;
}

/** One line per URL, with the site they share written once above its paths. */
export function urlsBySite(urls: string[]): string[] {
	const sites = new Map<string, string[]>();
	for (const url of urls) {
		const origin = URL.canParse(url) ? new URL(url).origin : "";
		// Only when the address is written that way: "https://A.example:443/x" stays whole.
		const site = url.startsWith(`${origin}/`) ? origin : "";
		sites.set(site, [...(sites.get(site) ?? []), url]);
	}
	return [...sites].flatMap(([site, own]) =>
		own.length === 1 || !site
			? own.map((url) => `- ${url}`)
			: [`On ${site}:`, ...own.map((url) => `- ${url.slice(site.length)}`)],
	);
}

// In turn: `](<a b>)`, `](a_(b) "title")`, `[x]: a`, and an address that starts a line or list item.
// No part of it can cross a line, or a long file would take minutes.
const LLMS_TXT_LINK =
	/\]\([ \t]*(?:<([^<>\n]+)>|((?:[^\s()<>]|\([^\s()]*\))+))|^[ \t]*\[[^\]\n]*\]:[ \t]*<?((?:https?:|\.{0,2}\/)[^\s<>]+)|^[ \t]*(?:(?:[-*+]|\d{1,3}\.)[ \t]+)?<?(https?:\/\/[^\s<>]+)/gim;

/** The links of an llms.txt: bare URLs and Markdown links, each once. */
export function llmsTxtUrls(text: string, base: string): string[] {
	const found = new Set<string>();
	for (const [, angled, link, defined, bare] of text.matchAll(LLMS_TXT_LINK)) {
		const address = (angled ?? link ?? defined ?? (bare?.includes("(") ? bare : bare?.replace(/[):,.;]{1,5}$/, "")))
			?.replace(/\\([!-/:-@[-`{-~])/g, "$1") // Markdown's escapes
			.replaceAll("&amp;", "&");
		const url = address && URL.canParse(address, base) ? new URL(address, base) : null;
		if (url && /^https?:$/.test(url.protocol)) found.add(url.href);
	}
	return [...found];
}
