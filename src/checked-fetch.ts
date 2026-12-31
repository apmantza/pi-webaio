// The one way to fetch a caller's page through wreq-js.
//
// Left to itself, wreq-js follows redirects without asking us, so a public page
// could send it to a private address and hand us the answer. Here every address
// is checked before it is requested. The rest matches what wreq-js does itself:
// cookies last from hop to hop, credentials stay with the host they were meant
// for, and ten redirects are the limit.
//
// Not covered: wreq-js looks the name up again when it connects, so a host that
// answers our check and its connection differently still gets through.

import { createSession } from "wreq-js";
import { locationHeader } from "./http-text.ts";
import { ssrfVerdictToFetchError, validateUrlForSsrf } from "./security.ts";
import { createFetchError } from "./tools/fetch-error.ts";

const MAX_REDIRECTS = 10;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const CREDENTIAL_HEADERS = new Set(["authorization", "cookie", "proxy-authorization"]);

export interface CheckedFetchInit {
	headers: Record<string, string>;
	browser: string;
	os: string;
	/** For all hops together, in milliseconds. */
	timeout: number;
	proxy?: string;
	signal?: AbortSignal;
}

/** The address a response redirects to, or null when there is none to follow. */
function redirectTarget(res: any, from: string): string | null {
	if (!REDIRECT_STATUS.has(res.status)) return null;
	const location = locationHeader(res.headers);
	const target = location ? URL.parse(location, from) : null;
	return target?.protocol === "http:" || target?.protocol === "https:" ? target.href : null;
}

/**
 * GET `url`, following redirects. Throws the guard's FetchError when any
 * address on the way is not public. `session` is a wreq-js session shared by
 * several pages.
 */
export async function checkedFetch(
	url: string,
	init: CheckedFetchInit,
	session?: any,
): Promise<any> {
	const { browser, os, proxy, signal } = init;
	const deadline = Date.now() + init.timeout;
	let headers = init.headers;
	let current = url;
	let own: any;
	try {
		for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
			const verdict = await validateUrlForSsrf(current);
			if (verdict.dangerous) throw ssrfVerdictToFetchError(current, verdict);
			if (!session) {
				own ??= await createSession({
					browser: browser as any,
					os: os as any,
					...(proxy ? { proxy } : {}),
				});
			}
			const res = await (session ?? own).fetch(current, {
				...(session ? init : signal ? { signal } : {}),
				headers,
				redirect: "manual",
				timeout: Math.max(1, deadline - Date.now()),
			});
			const target = res && redirectTarget(res, current);
			if (!target) return res;
			await res.body?.cancel?.().catch(() => {});
			if (new URL(target).origin !== new URL(current).origin) {
				headers = Object.fromEntries(
					Object.entries(headers).filter(
						([name]) => !CREDENTIAL_HEADERS.has(name.toLowerCase()),
					),
				);
			}
			current = target;
		}
		throw createFetchError("redirect_loop", `Too many redirects (more than ${MAX_REDIRECTS})`, {
			url,
			finalUrl: current,
			phase: "headers",
		});
	} finally {
		// The answer's body stays readable after this.
		await own?.close().catch(() => {});
	}
}
