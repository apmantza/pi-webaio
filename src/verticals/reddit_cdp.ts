// ─── Reddit post read via CDP ──────────────────────────────────────
// Fallback for the .json extractor (reddit.ts): when reddit.com's .json
// endpoint is blocked from this network (403 network-security wall —
// observed live 2026-12-14, in the same hour the CDP *search* lane still
// worked), the dedicated Chrome can usually still read the post page.
// The page's innerText yields title, author, post body, and comments as
// readable text. This mirrors rsrc's "live threads in your own browser"
// route; their keyless alternative is the Arctic Shift archive, which is
// a *search* fallback here (search-providers.ts), not a read fallback.
//
// Returns null when the lane is unavailable (no such Chrome / discovery
// failed / navigation failed) so callers keep their existing error.
// A Reddit-side refusal returns { kind: "blocked", reason } instead.

import {
	CDPClient,
	cdpIsAvailable,
	clearMainContext,
	resolveCdpWsUrl,
} from "./_cdp-shared.ts";
import { buildBlockReason, redditBlockReason } from "./reddit_search.ts";
import { STEALTH_SCRIPT } from "#stealth-script";

export type RedditCdpRead =
	| { kind: "ok"; title: string; content: string }
	| { kind: "blocked"; reason: string };

const NAV_TIMEOUT_MS = 30_000;
const HYDRATE_POLL_MS = 500;
const HYDRATE_TIMEOUT_MS = 12_000;
/** innerText cap — a thread page can carry very long comment trees. */
const MAX_TEXT_CHARS = 30_000;

const EXTRACTOR = String.raw`
  (function() {
    var text = document.body ? document.body.innerText : '';
    text = text.replace(/\n{3,}/g, '\n\n').slice(0, ${MAX_TEXT_CHARS});
    return JSON.stringify({ title: document.title || '', text: text });
  })()
`;

interface CdpReadDeps {
	/** Test seam: liveness probe. Defaults to the shared CDP probe. */
	isAvailable?: () => Promise<boolean>;
	/** Test seam: WebSocket URL resolver. */
	wsUrl?: () => Promise<string>;
}

export async function fetchRedditPostViaCdp(
	url: string,
	deps: CdpReadDeps = {},
): Promise<RedditCdpRead | null> {
	const isAvailable = deps.isAvailable ?? (() => cdpIsAvailable());
	const resolveWs = deps.wsUrl ?? (() => resolveCdpWsUrl());
	if (!(await isAvailable().catch(() => false))) return null;

	let cdp: CDPClient | undefined;
	let targetId: string | undefined;
	let sessionId: string | undefined;
	try {
		const wsUrl = await resolveWs().catch(() => null);
		if (!wsUrl) return null;
		cdp = new CDPClient(wsUrl);
		await cdp.connect(5_000);

		const created = await cdp.send("Target.createTarget", {
			url: "about:blank",
		});
		targetId = created?.targetId;
		if (!targetId) return null;
		const attached = await cdp.send("Target.attachToTarget", {
			targetId,
			flatten: true,
		});
		sessionId = attached?.sessionId;
		if (!sessionId) return null;
		await cdp.send("Page.enable", {}, sessionId);
		// Same shared stealth script the search lane registers (see
		// reddit_search.ts): registered before navigation so it runs on
		// the new document; best-effort.
		if (STEALTH_SCRIPT) {
			await cdp
				.send("Page.addScriptToEvaluateOnNewDocument", {
					source: STEALTH_SCRIPT,
				}, sessionId)
				.catch(() => {});
		}

		const loadEvent = cdp.waitForEvent("Page.loadEventFired", NAV_TIMEOUT_MS);
		try {
			const nav = await cdp.send(
				"Page.navigate",
				{ url },
				sessionId,
			);
			if (nav?.errorText) return null;
			await loadEvent.promise;
		} finally {
			loadEvent.cancel();
		}

		// Poll until the post hydrates or Reddit refuses the page. The
		// block check runs each iteration so a js_challenge redirect is
		// reported immediately instead of after the full settle window.
		const deadline = Date.now() + HYDRATE_TIMEOUT_MS;
		let hydrated = false;
		while (Date.now() < deadline) {
			const probe = await cdp.send(
				"Runtime.evaluate",
				{
					expression: buildBlockReason(),
					returnByValue: true,
				},
				sessionId,
			);
			const reason = redditBlockReason(probe?.result?.value);
			if (reason) return { kind: "blocked", reason };
			const count = await cdp.send(
				"Runtime.evaluate",
				{
					expression: `document.querySelector('shreddit-post') ? 1 : 0`,
					returnByValue: true,
				},
				sessionId,
			);
			if (Number(count?.result?.value) > 0) {
				hydrated = true;
				break;
			}
			await new Promise((r) => setTimeout(r, HYDRATE_POLL_MS));
		}
		if (!hydrated) return null;

		const raw = await cdp.send(
			"Runtime.evaluate",
			{ expression: EXTRACTOR, returnByValue: true },
			sessionId,
		);
		const parsed = JSON.parse(String(raw?.result?.value ?? "")) as {
			title?: string;
			text?: string;
		};
		const text = (parsed.text ?? "").trim();
		if (!text) return null;
		const rawTitle = (parsed.title ?? "").split(" : r/")[0]?.trim();
		const title =
			rawTitle ||
			text.split("\n").find((line) => line.trim())?.trim() ||
			url;
		return { kind: "ok", title, content: text };
	} catch {
		return null;
	} finally {
		if (cdp && targetId) {
			await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
		}
		if (sessionId) clearMainContext(sessionId);
		cdp?.close();
	}
}
