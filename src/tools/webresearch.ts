import { callCwd, throwIfAborted } from "../call-context.ts";
import { failed, succeeded } from "./tool-result.ts";
import { TOOL_METADATA } from "./lazy.ts";
import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { tidySnippet } from "../search-text.ts";
import { searchWeb } from "../search.ts";
import { loadGoggles, type GogglesInput } from "../goggles.ts";
import { pullPageEnhanced } from "../content.ts";
import { getLatestChromeProfile, DEFAULT_OS } from "../fetch.ts";
import { buildIndex } from "../webquery-index.ts";
import type { ScrapeMode } from "../types.ts";
import { frontmatter, runInBatches } from "./utils.ts";
import {
	bundleDirName,
	clampMaxSources,
	classifyReachability,
	classifySourceStance,
	extractEvidence,
	isPrimarySource,
	rankSources,
	slugify,
	summarizeStance,
	buildStatusMd,
	buildEvidenceMd,
	buildClaimsMdScaffold,
	buildGapsMd,
	buildStanceMd,
	buildManifest,
	buildSourcesJson,
	buildEvidenceJson,
	buildStanceJson,
	writeBundle,
	type QueryResults,
	type FetchedSourceRecord,
	type EvidenceEntry,
	type RankedSource,
	type SourceStance,
} from "../research.ts";

/** Cap on the number of sub-queries fanned out to aio-websearch, to bound work. */
const MAX_QUERIES = 6;

/** Concurrency for fetching top-ranked sources. */
const FETCH_CONCURRENCY = 3;

export function resolveOutDir(
	outDir: string | undefined,
	defaultName: string,
): string {
	// Relative outDirs resolve under .pi/webaio-research/ (battery finding
	// 2026-09-19): a bare name used to land in the process CWD root -
	// polluting the working tree, since only the default research path is
	// gitignored. Absolute paths stay honored for scripts that own their
	// storage layout.
	if (outDir && isAbsolute(outDir)) return resolve(outDir);
	return resolve(callCwd(), ".pi", "webaio-research", outDir || defaultName);
}

/** The start of a source's best passage, on one line. */
function bestLine({ heading, quote }: EvidenceEntry): string {
	return `${heading ? `${heading} › ` : ""}${tidySnippet(quote)}`;
}

/**
 * The typed result. Finding nothing because no engine answered, and finding
 * sources of which none could be read, are failures; an answered search with
 * no hits is a result.
 */
function researchOutput(run: {
	query: string;
	bundleDir?: string;
	searchAnswered: boolean;
	ranked: RankedSource[];
	fetched: FetchedSourceRecord[];
	evidence: EvidenceEntry[];
}) {
	const { query, bundleDir, ranked, fetched, evidence } = run;
	const fields = {
		query,
		bundleDir,
		sources: fetched.map((f) => ({
			id: f.id,
			url: f.url,
			status: f.reachability,
			title: f.title,
			primary: f.primary,
			file: f.file,
			error: f.errorMessage,
		})),
		evidence: evidence
			.map(({ sourceId, url, quote, score, heading }) => ({
				sourceId,
				url,
				text: quote,
				score,
				heading,
			}))
			.sort((a, b) => b.score - a.score),
	};
	if (ranked.length === 0 && !run.searchAnswered) {
		return failed(
			"aio-webresearch",
			{
				code: "search_unavailable",
				message: "No search engine could answer.",
				retryable: true,
			},
			fields,
		);
	}
	if (fetched.length > 0 && !fetched.some((f) => f.ok)) {
		return failed(
			"aio-webresearch",
			{
				code: "no_sources",
				message: `None of the ${fetched.length} sources could be read.`,
				retryable: true,
			},
			fields,
		);
	}
	return succeeded("aio-webresearch", fields);
}

export function registerWebresearchTool(pi: ExtensionAPI): void {
	pi.registerTool({
		...TOOL_METADATA["aio-webresearch"],
		async execute(_toolCallId, params, _signal, onUpdate) {
			const { query } = params;
			const startedAt = new Date();
			const shouldWrite = params.writeBundle !== false;
			const maxSources = clampMaxSources(params.maxSources);
			const goggles = await loadGoggles(params.goggles as GogglesInput);

			const subQueries: string[] = Array.isArray(params.queries)
				? params.queries.filter(
						(q: unknown) => typeof q === "string" && q.trim(),
					)
				: [];
			const allQueries = [query, ...subQueries]
				.map((q) => q.trim())
				.filter((q, i, arr) => q && arr.indexOf(q) === i)
				.slice(0, MAX_QUERIES);

			onUpdate?.({
				content: [
					{
						type: "text",
						text: `Researching "${query}" across ${allQueries.length} quer${allQueries.length === 1 ? "y" : "ies"}...`,
					},
				],
				details: undefined,
			});

			// ── 1. Fan out search ────────────────────────────────────────────
			let searchAnswered = false;
			const perQuery: QueryResults[] = await Promise.all(
				allQueries.map(async (q) => {
					try {
						const r = await searchWeb(q, goggles);
						searchAnswered ||= Object.values(r.engineStatus).some(
							({ status }) => status === "ok" || status === "empty",
						);
						return { query: q, results: r.results };
					} catch {
						throwIfAborted();
						return { query: q, results: [] };
					}
				}),
			);
			const zeroResultQueries = perQuery
				.filter((p) => p.results.length === 0)
				.map((p) => p.query);

			// ── 2. Rank + dedupe ─────────────────────────────────────────────
			const ranked: RankedSource[] = rankSources(perQuery);
			const toFetch = ranked.slice(0, maxSources);
			const unfetchedRanked = ranked.slice(maxSources);

			// ── 3. Fetch top-N through the webfetch pipeline ─────────────────
			const bundleName = bundleDirName(query, startedAt);
			const bundleDir = resolveOutDir(params.outDir, bundleName);
			const sourcesDir = join(bundleDir, "sources");
			if (shouldWrite) await mkdir(sourcesDir, { recursive: true });

			const browser = getLatestChromeProfile();
			const os = DEFAULT_OS;

			onUpdate?.({
				content: [
					{
						type: "text",
						text: `Fetching top ${toFetch.length} of ${ranked.length} ranked source(s)...`,
					},
				],
				details: undefined,
			});

			const fetched: FetchedSourceRecord[] = await runInBatches(
				toFetch,
				Math.min(FETCH_CONCURRENCY, Math.max(1, toFetch.length)),
				async (source, idx) => {
					// Guard the per-source fetch so a single throwing source (e.g. a
					// mis-routed vertical extractor whose own network call rejects) is
					// classified "dead" instead of aborting the whole research run (B3).
					let result: Awaited<ReturnType<typeof pullPageEnhanced>>;
					try {
						result = await pullPageEnhanced(source.url, {
							browser,
							os,
							mode: "auto" as ScrapeMode,
						});
						if (!result.ok) {
							const retryable =
								result.errorInfo?.retryable ||
								result.errorInfo?.code === "blocked";
							if (retryable) {
								const browserResult = await pullPageEnhanced(source.url, {
									browser,
									os,
									mode: "browser" as ScrapeMode,
								});
								if (browserResult.ok) result = browserResult;
							}
						}
					} catch (err) {
						throwIfAborted();
						const errorMessage =
							err instanceof Error ? err.message : String(err);
						const deadRecord: FetchedSourceRecord = {
							id: source.id,
							url: source.url,
							title: tidySnippet(source.title),
							domain: source.domain,
							primary: isPrimarySource(source.domain),
							ok: false,
							statusCode: undefined,
							errorCode: "network",
							errorMessage,
							reachability: classifyReachability({
								ok: false,
								statusCode: undefined,
								errorCode: "network",
							}),
							wordCount: undefined,
							publishedAt: undefined,
						};
						return deadRecord;
					}

					const statusCode = result.errorInfo?.statusCode;
					const errorCode = result.errorInfo?.code;
					const reachability = classifyReachability({
						ok: result.ok,
						statusCode,
						errorCode,
					});

					const record: FetchedSourceRecord = {
						id: source.id,
						url: source.url,
						// On one line, or it could write lines of its own into the answer and the bundle.
						title: tidySnippet((result.ok ? result.title : "") || source.title),
						domain: source.domain,
						primary: isPrimarySource(source.domain),
						ok: result.ok,
						statusCode,
						errorCode,
						errorMessage: result.ok ? undefined : (result.error ?? undefined),
						reachability,
						wordCount: result.ok ? result.wordCount : undefined,
						publishedAt: result.ok ? result.published : undefined,
					};

					if (result.ok && shouldWrite) {
						const fileSlug = slugify(
							record.title || source.domain || `source-${idx + 1}`,
							40,
						);
						const fileName = `${String(idx + 1).padStart(2, "0")}-${fileSlug}.md`;
						const md =
							frontmatter(record.title, source.url, {
								author: result.author,
								published: result.published,
								site: result.site,
								language: result.language,
								wordCount: result.wordCount,
							}) + (result.content ?? "");
						await writeFile(join(sourcesDir, fileName), md, "utf8");
						record.file = `sources/${fileName}`;
					}
					if (result.ok) (record as any)._content = result.content ?? "";

					return record;
				},
			);

			throwIfAborted();

			// ── 4. BM25-index the fetched sources (aio-webquery compatible) ──
			let indexBuilt = false;
			if (shouldWrite && fetched.some((f) => f.ok)) {
				try {
					await buildIndex(sourcesDir);
					indexBuilt = true;
				} catch {
					/* best effort — bundle is still valid without the index */
				}
			}

			// ── 5. Deterministic evidence extraction (BM25, no LLM) ──────────
			const evidence: EvidenceEntry[] = [];
			const sourceStances: SourceStance[] = [];
			for (const f of fetched) {
				const content = (f as any)._content as string | undefined;
				delete (f as any)._content;
				if (!f.ok || !content) continue;
				const e = extractEvidence(f.id, f.url, f.title, content, query);
				if (e) evidence.push(e);
				sourceStances.push(
					classifySourceStance({
						sourceId: f.id,
						url: f.url,
						title: f.title,
						text: content,
						query,
						primary: f.primary,
						publishedAt: f.publishedAt,
					}),
				);
			}

			// ── 5b. Deterministic claim-stance pass (keyword/pattern-based, no LLM) ──
			const stance = summarizeStance(query, sourceStances);

			const finishedAt = new Date();
			const summary = {
				query,
				queries: allQueries,
				startedAt: startedAt.toISOString(),
				finishedAt: finishedAt.toISOString(),
				maxSources,
				consulted: ranked.length,
				fetched,
				unfetchedRanked,
				stance,
			};

			// ── 6. Write the bundle ───────────────────────────────────────────
			if (shouldWrite) {
				const statusMd = buildStatusMd(summary);
				const evidenceMd = buildEvidenceMd(evidence, fetched);
				const claimsMd = buildClaimsMdScaffold(query, fetched);
				const gapsMd = buildGapsMd(summary, zeroResultQueries);
				const stanceMd = buildStanceMd(stance);
				const manifest = buildManifest({
					query,
					queries: allQueries,
					maxSources,
					startedAt: summary.startedAt,
					finishedAt: summary.finishedAt,
					consulted: ranked.length,
					fetched,
					bundleDir,
					stance,
				});
				const sourcesJson = buildSourcesJson(ranked, fetched);
				const evidenceJson = buildEvidenceJson(evidence);
				const stanceJson = buildStanceJson(stance);

				await writeBundle({
					bundleDir,
					statusMd,
					evidenceMd,
					claimsMd,
					gapsMd,
					stanceMd,
					manifest,
					sourcesJson,
					evidenceJson,
					stanceJson,
				});
			}

			const okCount = fetched.filter((f) => f.ok).length;
			const skippedCount = fetched.filter(
				(f) => f.reachability === "skipped",
			).length;
			const deadCount = fetched.filter((f) => f.reachability === "dead").length;
			const primaryCount = fetched.filter((f) => f.primary && f.ok).length;

			const lines = [
				shouldWrite
					? `✓ Research bundle written to ${bundleDir}`
					: `✓ Research pass complete (writeBundle: false — nothing saved to disk)`,
				``,
				`Query: "${query}"${allQueries.length > 1 ? ` (+${allQueries.length - 1} sub-quer${allQueries.length - 1 === 1 ? "y" : "ies"})` : ""}`,
				`Sources consulted: ${ranked.length}  |  fetched: ${fetched.length}  |  primary: ${primaryCount}`,
				`Reachability: ${okCount} ok, ${skippedCount} skipped (anti-bot), ${deadCount} dead`,
				`Claim stance (heuristic, non-authoritative): ${stance.verdict} (${stance.supportingCount} supporting, ${stance.conflictingCount} conflicting, ${stance.neutralCount} neutral) — keyword/pattern-based, not semantic entailment; verify before treating as fact.`,
				"\n[UNTRUSTED WEB CONTENT START]",
				...fetched.map((f) => {
					const quote = evidence.find((e) => e.sourceId === f.id);
					const where = f.file ? ` → ${f.file}` : f.ok ? "" : ` (${f.reachability})`;
					const best = quote ? `\n   ${bestLine(quote)}` : "";
					return `${f.id}. ${f.title || f.url}${where}\n   ${f.url}${best}`.replace(
						/untrusted web content/gi, // only the lines around the list may say so
						"web content",
					);
				}),
				"[UNTRUSTED WEB CONTENT END]",
				shouldWrite
					? `\nIn that directory: reports/EVIDENCE.md has longer quotes, reports/CLAIMS.md is yours to fill in, STANCE.md explains the stance.${indexBuilt ? ` aio-webquery with dir "${join(bundleDir, "sources")}" searches the sources.` : ""}`
					: "",
			]
				.filter(Boolean)
				.join("\n");

			return {
				content: [{ type: "text", text: lines }],
				details: {
					bundleDir: shouldWrite ? bundleDir : undefined,
					query,
					queries: allQueries,
					maxSources,
					consulted: ranked.length,
					fetchedCount: fetched.length,
					okCount,
					skippedCount,
					deadCount,
					primaryCount,
					indexBuilt,
					sources: ranked,
					fetched,
					stance,
					goggles: goggles?.name,
				},
				...researchOutput({
					query,
					bundleDir: shouldWrite ? bundleDir : undefined,
					searchAnswered,
					ranked,
					fetched,
					evidence,
				}),
			};
		},
	});
}
