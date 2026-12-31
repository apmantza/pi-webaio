// Keeps the headless browser away from private addresses.
//
// Playwright's `page.route` never reports a redirect, so a public page could
// redirect the browser to a private address. Chrome's own Fetch domain, asked
// for the whole browser, reports requests before they are sent: redirects,
// popups, frames, workers.
//
// It does not report what a page has Chrome load ahead (speculation rules).
// Such a request can still go out. To keep its answer from being shown as the
// page, every address the page ends up on is checked as well. A private address
// that redirects on to a public one goes unnoticed there.
//
// Also not covered: WebSockets, WebRTC, and a host that answers our lookup and
// Chrome's differently (only a browser started for one page is pinned).

import {
	type SsrfValidation,
	ssrfVerdictToFetchError,
	validateUrlForSsrf,
} from "./security.ts";
import type { FetchError } from "./tools/fetch-error.ts";

const VERDICT_MS = 30_000;
const MAX_VERDICTS = 500;

type Judge = (url: string) => Promise<SsrfValidation>;

interface Guard {
	judge: Judge;
	/** The guarded pages by main frame, with what was refused to each. */
	pages: Map<string, { refused?: FetchError }>;
}

const guards = new WeakMap<object, Promise<Guard>>();

/** `validateUrlForSsrf`, asked once per site: a page requests many files from each. */
function createJudge(): Judge {
	const verdicts = new Map<string, { at: number; verdict: Promise<SsrfValidation> }>();
	return (url) => {
		const origin = URL.parse(url)?.origin ?? url;
		const known = verdicts.get(origin);
		if (known && Date.now() - known.at < VERDICT_MS) return known.verdict;
		if (verdicts.size >= MAX_VERDICTS) verdicts.clear();
		const verdict = validateUrlForSsrf(url).then((result) => {
			// A failed lookup may work the next time.
			if (result.dangerous) verdicts.delete(origin);
			return result;
		});
		verdicts.set(origin, { at: Date.now(), verdict });
		return verdict;
	};
}

async function guardBrowser(browser: any): Promise<Guard> {
	const guard: Guard = { judge: createJudge(), pages: new Map() };
	const cdp = await browser.newBrowserCDPSession();
	cdp.on("Fetch.requestPaused", async ({ requestId, request, resourceType, frameId }: any) => {
		const verdict = await guard.judge(request.url);
		const page = guard.pages.get(frameId);
		if (verdict.dangerous && resourceType === "Document" && page) {
			page.refused = ssrfVerdictToFetchError(request.url, verdict);
		}
		await cdp
			.send(
				verdict.dangerous ? "Fetch.failRequest" : "Fetch.continueRequest",
				verdict.dangerous ? { requestId, errorReason: "BlockedByClient" } : { requestId },
			)
			.catch(() => {}); // the page has closed meanwhile
	});
	await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
	return guard;
}

/**
 * Guard a page, and the browser it is in. Call it before the page goes
 * anywhere. It throws when it cannot: do not use the page then.
 *
 * Call what it returns after reading the page's content, and before using it:
 * it says what was refused to the page itself, if anything.
 */
export async function guardPage(page: any): Promise<() => Promise<FetchError | undefined>> {
	const browser = page.context().browser();
	let pending = guards.get(browser);
	if (!pending) {
		pending = guardBrowser(browser);
		guards.set(browser, pending);
		pending.catch(() => guards.delete(browser));
	}
	const { judge, pages } = await pending;
	const cdp = await page.context().newCDPSession(page);
	const { frameTree } = await cdp.send("Page.getFrameTree");
	const state: { refused?: FetchError } = {};
	pages.set(frameTree.frame.id, state);
	page.once("close", () => pages.delete(frameTree.frame.id));
	const visited = new Set<string>();
	page.on("framenavigated", (frame: any) => {
		if (frame === page.mainFrame() && /^https?:/i.test(frame.url())) visited.add(frame.url());
	});
	return async () => {
		for (const url of visited) {
			if (state.refused) break;
			const verdict = await judge(url);
			if (verdict.dangerous) state.refused = ssrfVerdictToFetchError(url, verdict);
		}
		return state.refused;
	};
}
