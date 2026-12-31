import { failed, succeeded, toolErrorFrom } from "./tool-result.ts";
import { TOOL_METADATA } from "./lazy.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { smartFetch, getLatestChromeProfile, DEFAULT_OS } from "../fetch.ts";
import { discover } from "../discovery.ts";
import {
	isGitHubUrl,
	mapGitHubRepo,
	parseGitHubMapUrl,
} from "../github-map.ts";
import type { FetchOpts } from "../types.ts";
import { normalizeInputUrl } from "./utils.ts";

export function registerWebmapTool(pi: ExtensionAPI): void {
	pi.registerTool({
		...TOOL_METADATA["aio-webmap"],
		async execute(_toolCallId, params) {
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
							return llmsRes.text
								.split(/\n/)
								.filter((l) => /^https?:\/\//i.test(l.trim()))
								.map((l) => l.trim());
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

			const text = [
				`🌐 Site map for ${url.href}`,
				`\nDiscovered ${urls.length} pages via sitemaps/robots/nav/crawl.`,
				llmsUrls.length > 0 ? `\nFound ${llmsUrls.length} entries in llms.txt` : "",
				"\n\nFirst 50 pages:",
				...urls.slice(0, 50).map((u, i) => `${i + 1}. ${u}`),
				urls.length > 50 ? `\n... and ${urls.length - 50} more` : "",
				llmsUrls.length > 0
					? `\n\nllms.txt entries:\n${llmsUrls.map((u) => `  - ${u}`).join("\n")}`
					: "",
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
function renderGitHubMap(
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

	// Per-source URL lists (capped so the chat doesn't blow up)
	const sourceLines: string[] = [];
	for (const [src, urls] of Object.entries(map.sources)) {
		if (urls.length === 0) continue;
		const preview = urls.slice(0, 5);
		const more =
			urls.length > preview.length ? ` …+${urls.length - preview.length}` : "";
		sourceLines.push(`**${src}** (${urls.length}):`);
		for (const u of preview) sourceLines.push(`  - ${u}`);
		sourceLines.push(more ? `  ${more}` : "");
	}
	if (sourceLines.length > 0) {
		lines.push("## URLs by source\n");
		lines.push(sourceLines.join("\n"));
	}

	return lines.join("\n");
}
