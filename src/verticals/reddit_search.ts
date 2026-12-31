// ─── Reddit search (CDP) ───────────────────────────────────────────
// Synthetic Reddit search via Chrome CDP — no external APIs, no PullPush.
// Uses the dedicated Chrome instance (greedysearch-chrome-profile).
// Activated automatically when the shared Chrome CDP instance is available.

import {
	resolveCdpWsUrl,
	CDPClient,
	evalInMainContext,
	clearMainContext,
	cdpIsAvailable,
} from "./_cdp-shared.ts";
import { randomInt } from "crypto";
import { STEALTH_SCRIPT } from "#stealth-script";

/** Page navigation timeout */
/** Max wait for Reddit JS to hydrate */
const CDP_HYDRATE_TIMEOUT_MS = 25_000;
const POLL_INTERVAL_MS = 100;
/** How long a finished page may stay without posts before it counts as empty. */
const NO_POSTS_SETTLE_MS = 3_000;
/** The longest wait for a check page to clear by itself. */
const BLOCKED_SETTLE_MS = 5_000;
/** How long the number of posts must stay the same: more may still be arriving. */
const POSTS_SETTLE_MS = 300;
/** The number of posts, or -1 while the page is not ready to say. */
const POSTS_ON_PAGE = `document.readyState === 'loading' ? -1 : document.querySelectorAll('[data-testid="sdui-post-unit"], [data-testid="search-post-unit"]').length || (document.readyState === 'complete' ? 0 : -1)`;

interface RedditSearchResult {
	title: string;
	url: string;
	subreddit: string;
	/** Absent when the page did not say. */
	score?: number;
	comments?: number;
	author: string;
}

export interface RedditSearchOutput {
	ok: boolean;
	query: string;
	count: number;
	results: RedditSearchResult[];
	elapsed: number;
	error?: string;
}

interface RedditSearchOptions {
	/** Do not start/continue optional Reddit CDP work after this timestamp. */
	deadlineAt?: number;
	signal?: AbortSignal;
}

function redditDeadlineExpired(options: RedditSearchOptions): boolean {
	return (
		options.signal?.aborted === true ||
		(options.deadlineAt !== undefined && Date.now() >= options.deadlineAt)
	);
}

function redditRemainingMs(
	options: RedditSearchOptions,
	fallbackMs: number,
): number {
	if (options.deadlineAt === undefined) return fallbackMs;
	return Math.max(1, Math.min(fallbackMs, options.deadlineAt - Date.now()));
}

/**
 * CDP send bounded by both the client default and the caller's response
 * budget (#97): a slow/hung Chrome command must not keep running long after
 * aio-websearch has returned.
 */
async function sendBounded(
	cdp: CDPClient,
	options: RedditSearchOptions,
	method: string,
	params: Record<string, unknown> = {},
	sessionId?: string,
): Promise<any> {
	const remaining =
		options.deadlineAt !== undefined
			? Math.max(1, options.deadlineAt - Date.now())
			: Number.POSITIVE_INFINITY;
	return cdp.send(method, params, sessionId, Math.min(5_000, remaining));
}

function redditTimeoutResult(
	query: string,
	startTime: number,
): RedditSearchOutput {
	return {
		ok: false,
		query,
		count: 0,
		results: [],
		elapsed: Date.now() - startTime,
		error: "Reddit search missed the aio-websearch response budget",
	};
}

function buildSearchExtractor(): string {
	return String.raw`
    (function() {
      var results = [];
      var units = document.querySelectorAll('[data-testid="sdui-post-unit"], [data-testid="search-post-unit"]');
      
      // The text is filled in later by the page's scripts, and shortened ("1.2K").
      function readCounts(unit) {
        var row = unit.querySelector('[data-testid="search-counter-row"]');
        return Array.from(row ? row.querySelectorAll('faceplate-number') : []).map(function(n) {
          var value = parseInt(n.getAttribute('number'), 10);
          return isNaN(value) ? undefined : value;
        });
      }
      for (var i = 0; i < units.length; i++) {
        var unit = units[i];
        var tracker = unit.querySelector('search-telemetry-tracker[data-faceplate-tracking-context]');
        
        // Primary: structured JSON from telemetry tracker
        if (tracker) {
          try {
            var ctx = JSON.parse(tracker.getAttribute('data-faceplate-tracking-context'));
            var post = ctx.post || {};
            var subreddit = ctx.subreddit || {};
            var profile = ctx.profile || {};
            
            var title = post.title || '';
            var url = '';
            var titleEl = unit.querySelector('[data-testid="post-title-text"]') || unit.querySelector('[data-testid="post-title"]');
            if (titleEl) url = titleEl.getAttribute('href') || '';
            if (url && !url.startsWith('http')) url = 'https://www.reddit.com' + url;
            
            var counts = readCounts(unit);
            
            if (title && url) {
              results.push({
                title: title,
                url: url,
                subreddit: (subreddit.name || '').replace(/^r\//, ''),
                score: counts[0],
                comments: counts[1],
                author: (profile.name || '').replace(/^u\//, '')
              });
              continue;
            }
          } catch(e) {}
        }
        
        // Fallback: DOM selectors
        var titleEl = unit.querySelector('[data-testid="post-title-text"]') || unit.querySelector('[data-testid="post-title"]');
        var title = titleEl ? (titleEl.getAttribute('aria-label') || titleEl.textContent.trim()) : '';
        var url = titleEl ? (titleEl.getAttribute('href') || '') : '';
        if (url && !url.startsWith('http')) url = 'https://www.reddit.com' + url;
        
        var subredditEl = unit.querySelector('[data-testid="search-subreddit-desc-text"]');
        var subreddit = subredditEl ? subredditEl.textContent.trim().split('\n')[0].trim() : '';
        
        var counts = readCounts(unit);
        
        if (title && url) {
          results.push({
            title: title,
            url: url,
            subreddit: subreddit,
            score: counts[0],
            comments: counts[1],
            author: ''
          });
        }
      }
      
      return JSON.stringify(results);
    })()
  `;
}

/** `r/node · 274 points · 71 comments`, leaving out what the page did not say. */
export function redditPostLine(post: RedditSearchResult): string {
	return [
		post.subreddit && `r/${post.subreddit}`,
		post.score !== undefined && `${post.score} points`,
		post.comments !== undefined && `${post.comments} comments`,
	]
		.filter(Boolean)
		.join(" · ");
}

export function isRedditBlocked(value: unknown): boolean {
	// Runtime.evaluate with returnByValue returns the primitive boolean. Do not
	// compare against the CLI client's string serialization.
	return value === true;
}

/** Whether a page without posts says that the search found nothing. */
const SAYS_NO_RESULTS =
	"/find any results/i.test(document.body ? document.body.innerText : '')";

/**
 * Why Reddit refused the page, in one token. The block shapes are different
 * answers with different remedies — a network-security (IP) block is not
 * cured by signing in, a login wall usually is — so the reason is surfaced
 * in the error instead of one generic "verification/block page" string.
 * Observed live 2026-12-14: www.reddit.com/search redirects to a
 * `js_challenge=1` URL and serves "You've been blocked by network security";
 * old.reddit.com redirects to /login (reason=lor2) for logged-out profiles.
 */
export function buildBlockReason(): string {
	return String.raw`
    (function() {
      var href = location.href || '';
      if (href.indexOf('js_challenge') !== -1) return 'network-security';
      if (href.indexOf('/login') !== -1) return 'login-required';
      var body = document.body ? document.body.innerText.toLowerCase() : '';
      // An empty answer repeats the query, whatever words are in it.
      if (${SAYS_NO_RESULTS}) return '';
      if (body.indexOf('blocked by network security') !== -1) return 'network-security';
      if (body.indexOf('please wait while we verify') !== -1 ||
          body.indexOf('prove your humanity') !== -1 ||
          body.indexOf('verifying your browser') !== -1) return 'verification';
      if (body.indexOf('captcha') !== -1) return 'captcha';
      if (body.indexOf('cloudflare') !== -1) return 'bot-check';
      if (body.indexOf('access denied') !== -1 || body.indexOf('forbidden') !== -1) return 'access-denied';
      if (body.indexOf('rate limit') !== -1 || body.indexOf('too many requests') !== -1) return 'rate-limited';
      return '';
    })()
  `;
}

/** Normalize a Runtime.evaluate block-reason result to a token ("" = not blocked). */
export function redditBlockReason(value: unknown): string {
	return typeof value === "string" ? value : "";
}

/**
 * Best-effort recovery for targets whose Target.createTarget response was
 * lost (Chrome created the target but the CDP reply never arrived, so the
 * caller never learned its targetId): close any page target carrying our
 * unique marker URL that was not present in the pre-create snapshot.
 *
 * The marker URL makes recovery race-safe under concurrency: a bare
 * about:blank match could close a live target created by a concurrent search
 * or another CDP consumer during the (up to 5s) recovery window, so each
 * search creates its target with a per-call marker fragment and recovery
 * matches only that exact URL. Skipped when the snapshot itself failed —
 * without a baseline we cannot tell new targets from pre-existing ones, and
 * closing the wrong target would be worse than the leak. Never throws.
 */
async function recoverLeakedTargets(
	cdp: CDPClient,
	snapshotIds: Set<string> | undefined,
	markerUrl: string,
): Promise<void> {
	if (!snapshotIds) return;
	try {
		const targets = await cdp.send("Target.getTargets");
		for (const info of targets?.targetInfos ?? []) {
			const id = info?.targetId;
			if (typeof id !== "string" || snapshotIds.has(id)) continue;
			if (info?.type !== "page" || info?.url !== markerUrl) continue;
			await cdp.send("Target.closeTarget", { targetId: id }).catch(() => {});
		}
	} catch {
		// Recovery is best-effort; a dead connection must not mask the
		// original setup error.
	}
}

/**
 * Search Reddit via CDP. Returns null if Chrome/CDP is unavailable.
 */
export async function searchReddit(
	query: string,
	options: RedditSearchOptions = {},
): Promise<RedditSearchOutput | null> {
	const startTime = Date.now();
	if (redditDeadlineExpired(options))
		return redditTimeoutResult(query, startTime);
	// Quick liveness probe — confirm Chrome is actually responding. No-arg
	// cdpIsAvailable also covers the port-file-missing case via
	// identity-verified discovery (see _cdp-shared.ts).
	try {
		// Liveness probe raced against the response budget so a hung probe cannot
		// outlive aio-websearch (#97).
		const alive = await Promise.race([
			cdpIsAvailable(),
			new Promise<false>((resolve) => {
				const t = setTimeout(
					() => resolve(false),
					redditRemainingMs(options, 3_000),
				);
				t.unref?.();
			}),
		]);
		if (!alive) return null;
	} catch {
		return null;
	}

	let cdp: CDPClient | undefined;
	let targetId: string | undefined;
	let sessionId: string | undefined;

	try {
		if (redditDeadlineExpired(options))
			return redditTimeoutResult(query, startTime);
		const wsUrl = await resolveCdpWsUrl();
		cdp = new CDPClient(wsUrl);
		await cdp.connect(redditRemainingMs(options, 5_000));

		// Leak-recovery snapshot: record which targets exist BEFORE we create
		// ours, so that if the Target.createTarget response is lost (Chrome
		// created the target but we never learn its targetId and `finally`
		// cannot close it), we can find and close the orphan afterwards.
		// Trade-off: one extra cheap getTargets round-trip (~few ms) on every
		// search, including the happy path, in exchange for guaranteed
		// no-leaked-targets. Correctness first; snapshot failure itself must
		// never abort the search.
		let snapshotIds: Set<string> | undefined;
		try {
			const targets = await sendBounded(cdp, options, "Target.getTargets");
			snapshotIds = new Set(
				(targets?.targetInfos ?? [])
					.map((t: any) => t?.targetId)
					.filter((id: unknown): id is string => typeof id === "string"),
			);
		} catch {
			snapshotIds = undefined;
		}

		// Keep setup inside the cleanup scope so failed attach/Page.enable
		// cannot leak a freshly created target or its socket.
		// Unique marker URL so leak recovery can identify exactly our orphan
		// target without ever touching targets created by concurrent searches
		// or other CDP consumers. A data: URL round-trips reliably through
		// Target.createTarget/getTargets (an about:blank fragment might not),
		// and the pid+random suffix makes cross-search collisions impossible.
		const markerUrl = `data:text/plain,pi-webaio-${process.pid}-${randomInt(0, 2 ** 31)}`;
		let created: { targetId?: string } | undefined;
		try {
			created = await sendBounded(cdp, options, "Target.createTarget", {
				url: markerUrl,
			});
		} catch {
			// Response lost or timed out — the target may still exist in
			// Chrome even though we have no targetId for it.
			created = undefined;
		}
		targetId = created?.targetId;
		if (!targetId) {
			await recoverLeakedTargets(cdp, snapshotIds, markerUrl);
			throw new Error("CDP target setup returned no target id");
		}

		const attached = await sendBounded(cdp, options, "Target.attachToTarget", {
			targetId,
			flatten: true,
		});
		sessionId = attached?.sessionId;
		if (!sessionId) throw new Error("CDP target setup returned no session id");
		await sendBounded(cdp, options, "Page.enable", {}, sessionId);

		// Shared anti-detection patches, registered BEFORE navigation so they
		// run on the new document. This lane previously sent none, while the
		// Playwright lane (fetch.ts applyStealth) and the CDP extractors
		// (extractors/common.mjs) both inject the same script — the Reddit
		// lane was the only unstealthed browser consumer. Best-effort, like
		// fetch.ts: a failed registration must never break the search.
		if (STEALTH_SCRIPT) {
			await sendBounded(
				cdp,
				options,
				"Page.addScriptToEvaluateOnNewDocument",
				{ source: STEALTH_SCRIPT },
				sessionId,
			).catch(() => {});
		}

		const searchUrl = `https://www.reddit.com/search?q=${encodeURIComponent(query)}&sort=relevance`;
		if (redditDeadlineExpired(options))
			return redditTimeoutResult(query, startTime);
		const navResult = await sendBounded(
			cdp,
			options,
			"Page.navigate",
			{ url: searchUrl },
			sessionId,
		);
		if (navResult.errorText)
			throw new Error(`Navigation failed: ${navResult.errorText}`);

		// Reddit sends the posts with the page (measured at 0.7-1.0 s), well before
		// the load event, so look for them rather than wait for it: in a normal
		// search this lane has under 3 s in all (#97). A finished page that still
		// shows no post is empty or blocked.
		const pollDeadline =
			Date.now() + redditRemainingMs(options, CDP_HYDRATE_TIMEOUT_MS);
		let found = 0;
		let blockedNow = false;
		// When the page last changed: another count, a check page come or gone.
		let steadyAt: number | undefined;
		while (Date.now() < pollDeadline && !redditDeadlineExpired(options)) {
			const answer = await sendBounded(
				cdp,
				options,
				"Runtime.evaluate",
				{
					expression: POSTS_ON_PAGE,
					returnByValue: true,
				},
				sessionId,
			);
			const posts = parseInt(answer.result.value, 10);
			if (posts !== found) steadyAt = undefined;
			found = posts;
			if (posts > 0) {
				steadyAt ??= Date.now();
				if (Date.now() - steadyAt >= POSTS_SETTLE_MS) break;
				// Too late to wait: what is there is the answer.
				if (pollDeadline - Date.now() < 2 * POSTS_SETTLE_MS) break;
			}
			if (posts === 0) {
				const blocked = await sendBounded(
					cdp,
					options,
					"Runtime.evaluate",
					{ expression: buildBlockReason(), returnByValue: true },
					sessionId,
				);
				const isBlocked = redditBlockReason(blocked.result.value) !== "";
				if (isBlocked !== blockedNow) steadyAt = undefined;
				blockedNow = isBlocked;
				steadyAt ??= Date.now();
				// Some checks clear by themselves, so wait, but leave time to name the
				// block: running out of it would report a timeout.
				const settleMs = isBlocked
					? Math.min(BLOCKED_SETTLE_MS, (pollDeadline - steadyAt) / 2)
					: NO_POSTS_SETTLE_MS;
				if (Date.now() - steadyAt >= settleMs) break;
			}
			await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
		}

		if (redditDeadlineExpired(options))
			return redditTimeoutResult(query, startTime);

		const blocked = await sendBounded(
			cdp,
			options,
			"Runtime.evaluate",
			{ expression: buildBlockReason(), returnByValue: true },
			sessionId,
		);
		// A page with posts is no block, whatever words its posts use.
		const blockReason =
			found > 0 ? "" : redditBlockReason(blocked.result.value);
		if (blockReason) {
			return {
				ok: false,
				query,
				count: 0,
				results: [],
				elapsed: Date.now() - startTime,
				error:
					blockReason === "login-required"
						? "Reddit requires login for search (login-required): sign in to Reddit in the dedicated Chrome profile, or use the subreddit archive fallback"
						: `Reddit returned a verification/block page (${blockReason})`,
			};
		}

		if (redditDeadlineExpired(options))
			return redditTimeoutResult(query, startTime);

		// Reddit has more check pages than we know. Only its own word makes a
		// search empty.
		if (found <= 0) {
			const answer = await sendBounded(
				cdp,
				options,
				"Runtime.evaluate",
				{ expression: SAYS_NO_RESULTS, returnByValue: true },
				sessionId,
			);
			if (answer.result.value !== true) {
				return {
					ok: false,
					query,
					count: 0,
					results: [],
					elapsed: Date.now() - startTime,
					error:
						"Reddit showed neither posts nor \"no results\"; it may be checking the browser",
				};
			}
		}

		const raw = await evalInMainContext(cdp, sessionId, buildSearchExtractor());
		let posts: RedditSearchResult[];
		try {
			posts = JSON.parse(raw);
		} catch {
			return {
				ok: false,
				query,
				count: 0,
				results: [],
				elapsed: Date.now() - startTime,
				error: "Failed to parse search results",
			};
		}

		if (found > 0 && posts.length === 0) {
			return {
				ok: false,
				query,
				count: 0,
				results: [],
				elapsed: Date.now() - startTime,
				error: "Reddit showed posts, but none could be read; its page may have changed",
			};
		}

		const seen = new Set<string>();
		const unique = posts.filter((p) => {
			if (seen.has(p.url)) return false;
			seen.add(p.url);
			return true;
		});
		return {
			ok: true,
			query,
			count: unique.length,
			results: unique,
			elapsed: Date.now() - startTime,
		};
	} catch (err) {
		return {
			ok: false,
			query,
			count: 0,
			results: [],
			elapsed: Date.now() - startTime,
			error: `Reddit search failed: ${(err as Error).message}`,
		};
	} finally {
		// Cleanup covers create, attach, Page.enable, navigation, evaluation,
		// parsing, timeout, and cancellation failures. Teardown is strictly
		// best-effort: never throw out of finally and never leave an unhandled
		// rejection. If closeTarget fails or times out, retry exactly once
		// while the connection may still be open; when the socket is already
		// dead the retry rejects immediately, so it costs nothing. Always drop
		// the socket afterwards.
		if (cdp && targetId) {
			try {
				await cdp.send("Target.closeTarget", { targetId });
			} catch {
				await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
			}
		}
		if (sessionId) clearMainContext(sessionId);
		cdp?.close();
	}
}
