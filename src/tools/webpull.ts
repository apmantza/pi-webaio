import { failed, succeeded, toolErrorFrom } from "./tool-result.ts";
import type { ToolOutputs } from "./output-schemas.ts";
import { TOOL_METADATA } from "./lazy.ts";
import { join } from "node:path";
import { cpus } from "node:os";
import { readFile, writeFile } from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getLatestChromeProfile, DEFAULT_OS } from "../fetch.ts";
import { abortableDelay } from "../call-context.ts";
import { pullPageEnhanced } from "../content.ts";
import { discover } from "../discovery.ts";
import { storeContent, BASE_TEMP } from "../session-store.ts";
import { compileContextPackage } from "../context-package.ts";
import {
	safeResolveInBaseTemp,
	normalizeInputUrl,
	normalizeFetchTarget,
} from "./utils.ts";
import {
	RequestQueue,
	canonicalQueueUrl,
	hasQueueFile,
} from "../request-queue.ts";
import { BrowserPool } from "../browser-pool.ts";
import { SessionRouter, parseRoutes } from "../session-router.ts";
import type { FetchOpts, ScrapeMode, Page } from "../types.ts";
import {
	frontmatter,
	writePage,
	rewriteLinks,
	runPullFromQueue,
	urlToPagePath,
} from "./utils.ts";
import { buildIndex } from "../webquery-index.ts";

const MAX_CRAWL_ITEMS = 500;

/**
 * Headline line for the pull summary (B8). Distinguishes a pull that fetched
 * nothing new because a previous pull already completed everything (resume
 * defaults on) from a genuine zero-result pull, so "Pulled 0 pages" no longer
 * looks like a silent failure.
 */
export function formatPullHeadline(
	ok: number,
	priorCompleted: number,
	outDir: string,
): string {
	if (ok === 0 && priorCompleted > 0) {
		return `✅ 0 new pages (${priorCompleted} already completed from a previous pull — pass resume:false to re-pull) in ${outDir}`;
	}
	return `✅ Pulled ${ok} pages to ${outDir}`;
}

// ─── Pull concurrency sizing (P4) ────────────────────────────────────
// A single-host pull is rate-limiter-bound, not CPU- or network-bound:
// smartFetch's per-host TokenBucket (burst 10, 5/s refill) sustains ~6
// req/s no matter how many workers dispatch into it. Measured: 32 workers
// = 6.37 pages/s vs 4 workers = 4.03 pages/s — 8× workers bought only
// 1.58× throughput, the surplus just queueing on the bucket lock and
// burning memory. Right-size the worker count to the rate limit instead of
// blindly using cpus×2 (which is 32 on a 16-core host).
//
// Multi-host pulls are the exception: every host has its OWN bucket, so
// concurrency actually pays off across hosts. Scale the worker count with
// the distinct-host count there, bounded by CPU headroom (parallel
// extraction is CPU-bound) and a hard ceiling.

/** Minimum workers for any pull (keeps tiny/odd inputs sane). */
export const PULL_CONCURRENCY_FLOOR = 4;
/** Hard ceiling so a huge multi-host pull cannot exhaust resources. */
export const PULL_CONCURRENCY_CEILING = 32;
/**
 * Workers that saturate one host's 5 req/s bucket (burst 10) with headroom
 * — the 8–12 range the perf audit (docs/perf-improvements.md, P4) measured
 * as optimal for a single host.
 */
const PULL_WORKERS_PER_HOST = 10;

/**
 * Count the distinct hostnames in a set of target URLs. Unparsable URLs
 * are ignored (they cannot be fetched anyway). Used to decide whether a
 * pull is single-host (rate-limiter-bound) or multi-host (where more
 * workers help). Exported for unit tests.
 */
export function countDistinctHosts(targetUrls: string[]): number {
	const hosts = new Set<string>();
	for (const raw of targetUrls) {
		const guard = normalizeFetchTarget(raw);
		if (!guard.ok) continue; // unparsable or non-http(s): not a host
		const host = guard.hostname.toLowerCase();
		if (host) hosts.add(host);
	}
	return hosts.size;
}

/**
 * Right-size pull worker count for a target URL set (P4). Pure/offline.
 *
 * - Single host (≤1 distinct host): rate-limiter-bound, so return
 *   ~PULL_WORKERS_PER_HOST (10) regardless of URL count or CPU — surplus
 *   workers only add lock contention + memory.
 * - Multi host: scale ~PULL_WORKERS_PER_HOST per distinct host (each host
 *   has its own bucket), bounded by CPU headroom (cpus×2, floored) and the
 *   hard ceiling.
 *
 * Always returns a value within [PULL_CONCURRENCY_FLOOR, PULL_CONCURRENCY_CEILING].
 * The deliberate 5/s per-host rate cap is NOT touched here.
 */
export function computePullConcurrency(
	targetUrls: string[],
	cpus: number,
): number {
	const distinctHosts = countDistinctHosts(targetUrls);

	if (distinctHosts <= 1) {
		// Single-host (or empty/unparsable): one bucket, I/O-bound. CPU
		// count is irrelevant — clamp the per-host worker count and return.
		return Math.min(
			PULL_CONCURRENCY_CEILING,
			Math.max(PULL_CONCURRENCY_FLOOR, PULL_WORKERS_PER_HOST),
		);
	}

	// Multi-host: more workers pay off across hosts. Scale with host count,
	// cap by CPU headroom (parallel extraction is CPU-bound) and the ceiling.
	const safeCpus = Math.max(1, Math.round(cpus));
	const hostScaled = distinctHosts * PULL_WORKERS_PER_HOST;
	const cpuCap = Math.max(PULL_CONCURRENCY_FLOOR, safeCpus * 2);
	return Math.min(
		PULL_CONCURRENCY_CEILING,
		Math.max(PULL_CONCURRENCY_FLOOR, Math.min(hostScaled, cpuCap)),
	);
}

/** The typed result: a cancelled pull, or one that saved nothing, failed. */
function pullOutput(
	run: Omit<Required<ToolOutputs["aio-webpull"]>, "ok" | "error" | "packagePath"> & {
		packagePath?: string;
		aborted: boolean;
	},
) {
	const { aborted, ...fields } = run;
	if (aborted) {
		return failed(
			"aio-webpull",
			{
				code: "aborted",
				message: `The pull was cancelled after ${fields.succeeded} pages. Run it again to resume.`,
				retryable: false,
			},
			fields,
		);
	}
	if (fields.succeeded === 0 && fields.failed > 0) {
		return failed(
			"aio-webpull",
			{
				...toolErrorFrom(new Error(fields.errors[0]?.message)),
				message: `None of the ${fields.failed} pages could be fetched. First error: ${fields.errors[0]?.message}`,
			},
			fields,
		);
	}
	return succeeded("aio-webpull", fields);
}

export function registerWebpullTool(pi: ExtensionAPI): void {
	pi.registerTool({
		...TOOL_METADATA["aio-webpull"],
		async execute(_toolCallId, params, signal, onUpdate) {
			const url = normalizeInputUrl(params.url);
			const seedQueueUrl = canonicalQueueUrl(url.href);

			const outDir = params.out
				? safeResolveInBaseTemp(params.out)
				: join(BASE_TEMP, url.hostname);
			const max = Math.min(
				MAX_CRAWL_ITEMS,
				Number.isFinite(params.max) && (params.max as number) > 0
					? (params.max as number)
					: 100,
			);
			// Right-sized via computePullConcurrency once the target URL set is
			// known (below). Seed with a single-host sizing from the root URL so
			// the value is always sane before discovery/resume refines it (P4).
			let concurrency = computePullConcurrency([url.href], cpus().length);
			const browser = (params.browser as string) ?? getLatestChromeProfile();
			const os = (params.os as string) ?? DEFAULT_OS;
			const proxy = (params.proxy as string) ?? undefined;
			const mode = (params.mode as ScrapeMode) ?? "auto";
			const compile = (params.compile as boolean) ?? false;
			const resume = params.resume !== false;
			const routes = (params.routes ?? []) as {
				pattern: string;
				mode?: string;
				extractor?: string;
				browser?: string;
				os?: string;
			}[];
			let wreqSession: any = null;
			try {
				const { createSession } = await import("wreq-js");
				wreqSession = await createSession({
					browser: browser as any,
					os: os as any,
					...(proxy ? { proxy } : {}),
				});
			} catch {
				/* session creation failed — fall back to isolated fetches */
			}

			const fetchOpts: FetchOpts = {
				browser,
				os,
				proxy,
				mode,
				wreqSession,
				bypass: params.bypass === true,
			};

			const router =
				routes.length > 0 ? new SessionRouter(parseRoutes(routes)) : null;

			let queue: RequestQueue | null = null;
			let priorCompleted = 0;
			let seedAlreadyCompleted = false;
			if (resume && hasQueueFile(outDir)) {
				queue = await RequestQueue.resume(outDir, urlToPagePath);
				if (queue) {
					// Repair completed-before-write entries from older queue files,
					// then backfill the explicitly requested page. RequestQueue
					// preserves an already-written page as completed.
					await queue.requeueCompletedMissingFiles();
					await queue.addPreservingCompletedFiles([seedQueueUrl]);
					seedAlreadyCompleted = queue
						.snapshot()
						.some(
							(entry) => entry.url === seedQueueUrl && entry.status === "completed",
						);
					const s = queue.stats();
					priorCompleted = s.completed;
					// Size workers from the URLs still to be fetched (P4).
					concurrency = computePullConcurrency(
						queue
							.snapshot()
							.filter((e) => e.status === "queued" || e.status === "in_progress")
							.map((e) => e.url),
						cpus().length,
					);
					onUpdate?.({
						content: [
							{
								type: "text",
								text: `🔄 Resuming pull: ${s.completed} done, ${s.queued} queued, ${s.failed} failed`,
							},
						],
						details: { stage: "resume", stats: s },
					});
				}
			}

			if (!queue) {
				onUpdate?.({
					content: [
						{
							type: "text",
							text: `🔍 Discovering pages for ${url.href} (${browser}/${os})...`,
						},
					],
					details: { stage: "discover", browser, os },
				});

				const urls = await discover(url.href, max, fetchOpts);
				if (!urls.length) throw new Error("No pages found.");

				queue = await RequestQueue.create(outDir, urlToPagePath);
				await queue.add(urls);

				// Size workers from the discovered URL set (P4): single-host
				// pulls are rate-limiter-bound (~10 workers), multi-host scale up.
				concurrency = computePullConcurrency(urls, cpus().length);

				onUpdate?.({
					content: [
						{
							type: "text",
							text: `📄 Found ${urls.length} pages. Pulling with ${concurrency} workers...`,
						},
					],
					details: { stage: "pull", total: urls.length, browser, os },
				});
			}

			const needsBrowser = mode === "browser" || mode === "auto";
			const browserPool = needsBrowser
				? new BrowserPool({ headless: true, channel: "chrome" })
				: null;

			// Session warm-up: hit root URL before deep links to establish
			// cookies, TLS state, and anti-bot clearance.
			if (mode !== "fast" && !seedAlreadyCompleted) {
				try {
					await pullPageEnhanced(url.href, {
						...fetchOpts,
						...(browserPool ? { browserPool } : {}),
					});
					// Dwell: 800-1500ms jittered pause to mimic human behavior
					await abortableDelay(800 + Math.random() * 700);
				} catch {
					/* warm-up failed, proceed anyway */
				}
			}

			let ok = 0;
			let err = 0;
			const files: string[] = [];
			const errors: string[] = [];
			const failures: { url: string; message: string }[] = [];
			const pageUrlToPath = new Map<string, string>();
			const pagePathToUrl = new Map<string, string>();
			const pagePathToTitle = new Map<string, string>();
			// Of this run: pages an earlier one finished are not counted again.
			const totalUrls = queue.stats().queued + queue.stats().inProgress;
			const reportPage = (what: string, page: Record<string, unknown>) =>
				onUpdate?.({
					content: [
						{
							type: "text",
							text: `⏳ ${ok + err}/${totalUrls} pages processed — ${what}`,
						},
					],
					details: {
						stage: "stream",
						ok,
						err,
						total: totalUrls,
						...page,
						queueStats: queue?.stats(),
					},
				});

			try {
				const errorText = (error: unknown) =>
					error instanceof Error ? error.message : String(error);
				/** The queue tries a page again; one it gives up on is counted and named. */
				const losePage = async (pageUrl: string, message: string) => {
					if (await queue.fail(pageUrl, message)) return;
					err++;
					errors.push(`${pageUrl}: ${message}`);
					failures.push({ url: pageUrl, message });
					reportPage(`could not get ${pageUrl}`, { url: pageUrl });
				};
				await runPullFromQueue(queue, concurrency, async (pageUrl: string) => {
					if (signal?.aborted) return;

					const urlOpts: FetchOpts = {
						...fetchOpts,
						...(browserPool ? { browserPool } : {}),
					};

					if (router) {
						const match = router.match(pageUrl);
						if (match) {
							if (match.mode) urlOpts.mode = match.mode as ScrapeMode;
							if (match.browser) urlOpts.browser = match.browser;
							if (match.os) urlOpts.os = match.os;
						}
					}

					let result: Awaited<ReturnType<typeof pullPageEnhanced>>;
					try {
						result = await pullPageEnhanced(pageUrl, urlOpts);
					} catch (error) {
						// Left in progress: a resumed pull fetches it again.
						if (signal?.aborted) return;
						await losePage(pageUrl, errorText(error));
						return;
					}
					if (!result.ok) {
						if (signal?.aborted) return;
						await losePage(pageUrl, result.error ?? "Unknown error");
						return;
					}
					// A pull is of the site as it is now, so an older copy is a failure.
					if (result.stale) {
						await losePage(
							pageUrl,
							`could not load the page (${result.staleReason})`,
						);
						return;
					}

					const page: Page = {
						url: result.url!,
						title: result.title || new URL(result.url!).pathname,
						markdown:
							frontmatter(result.title || "", result.url!, {
								author: result.author,
								published: result.published,
								site: result.site,
								language: result.language,
								wordCount: result.wordCount,
							}) + (result.content ?? ""),
					};

					let rel: string;
					try {
						rel = await writePage(page, outDir);
					} catch (error) {
						await losePage(pageUrl, errorText(error));
						return;
					}
					await queue.complete(pageUrl, result.url!);
					files.push(rel);
					pageUrlToPath.set(page.url, rel);
					pagePathToUrl.set(rel, page.url);
					pagePathToTitle.set(rel, page.title || rel);
					ok++;

					storeContent(result.url!, result.title, page.markdown, undefined, {
						author: result.author,
						published: result.published,
						site: result.site,
						language: result.language,
						wordCount: result.wordCount,
					});

					reportPage(`pulled ${result.title || page.url} → ${rel}`, {
						file: rel,
						title: result.title,
						url: result.url,
						wordCount: result.wordCount,
					});
				});
			} finally {
				if (browserPool) {
					await browserPool.drain();
				}
				if (queue) {
					await queue.close();
				}
				if (wreqSession) {
					try {
						await wreqSession.close();
					} catch {
						/* best-effort */
					}
				}
			}

			if (pageUrlToPath.size > 1) {
				let rewrites = 0;
				for (const rel of files) {
					const full = join(outDir, rel);
					try {
						const md = await readFile(full, "utf8");
						const rewritten = rewriteLinks(md, pageUrlToPath, rel);
						if (rewritten !== md) {
							await writeFile(full, rewritten, "utf8");
							rewrites++;
						}
					} catch {
						/* best effort */
					}
				}
				if (rewrites > 0) {
					onUpdate?.({
						content: [
							{ type: "text", text: `🔗 Rewrote links in ${rewrites} files` },
						],
						details: { stage: "rewrite", filesRewritten: rewrites },
					});
				}
			}

			// Build BM25 index from all markdown files currently on disk.
			// A full rebuild keeps the index consistent even after resume/append pulls.
			let indexBuilt = false;
			if (ok > 0) {
				try {
					await buildIndex(outDir);
					indexBuilt = true;
				} catch {
					/* best effort — pull result is still valid */
				}
			}

			const summary = [
				formatPullHeadline(ok, priorCompleted, outDir),
				err > 0 ? `⚠️ ${err} pages failed` : "",
				indexBuilt
					? `🔍 BM25 index built — use aio-webquery to search this corpus`
					: "",
				``,
				`Files:`,
				...files.slice(0, 30).map((f) => `  - ${f}`),
				files.length > 30 ? `  ... and ${files.length - 30} more` : "",
				errors.length > 0
					? `\nErrors:\n${errors
							.slice(0, 10)
							.map((e) => `  - ${e}`)
							.join("\n")}`
					: "",
			]
				.filter(Boolean)
				.join("\n");

			let packagePath: string | undefined;
			if (compile && ok > 0) {
				try {
					const pages = await Promise.all(
						files.map(async (rel) => {
							const filePath = join(outDir, rel);
							try {
								const content = await readFile(filePath, "utf8");
								return {
									url: pagePathToUrl.get(rel) ?? rel,
									title: pagePathToTitle.get(rel) ?? rel,
									content,
									relPath: rel,
								};
							} catch {
								return null;
							}
						}),
					);
					const validPages = pages.filter((p) => p !== null);
					if (validPages.length > 0) {
						const pkg = await compileContextPackage(
							validPages,
							join(outDir, "..", "packages"),
							{
								packageName: `${url.hostname}-${Date.now()}`,
							},
						);
						packagePath = pkg.packagePath;
					}
				} catch {
					/* best effort */
				}
			}

			const totalProcessed = ok + err;
			return {
				content: [
					{
						type: "text",
						text:
							summary + (packagePath ? `\n📦 Compiled package: ${packagePath}` : ""),
					},
				],
				details: {
					outDir,
					total: totalProcessed,
					ok,
					err,
					files,
					errors,
					browser,
					os,
					proxy,
					packagePath,
					indexBuilt,
					queueStats: queue?.stats(),
					browserPoolStats: browserPool?.stats(),
				},
				...pullOutput({
					aborted: signal?.aborted === true,
					outDir,
					total: totalProcessed,
					succeeded: ok,
					failed: err,
					files,
					errors: failures,
					packagePath,
					indexed: indexBuilt,
				}),
			};
		},
	});
}
