/**
 * retry-policy.ts: when a request may be repeated, and how long to wait first.
 *
 * One place for the retryable statuses, the `Retry-After` reading and the
 * cooldown a rate-limited provider goes into, so every client agrees.
 */

import { debug } from "./debug.ts";

/** Statuses that a later identical request can get past. */
export const RETRYABLE_STATUS: ReadonlySet<number> = new Set([
	408, 425, 429, 500, 502, 503, 504,
]);

/** Longest wait a server hint may ask for. */
const MAX_HINT_SECONDS = 24 * 60 * 60;

/** A usable wait in seconds, or undefined when the server's hint is not one. */
function validWait(value: unknown): number | undefined {
	const seconds = Number(value);
	return seconds > 0 ? Math.min(seconds, MAX_HINT_SECONDS) : undefined;
}

/** Read a `Retry-After` header: seconds or an HTTP date. */
export function retryAfterSeconds(headers: Headers): number | undefined {
	const value = headers.get("retry-after");
	if (!value) return undefined;
	return validWait(
		Number.isNaN(Number(value))
			? Math.ceil((Date.parse(value) - Date.now()) / 1000)
			: value,
	);
}

/** The pause a provider takes after a 429, kept in memory. */
export interface Cooldown {
	/** True while requests should be skipped. */
	active(): boolean;
	/**
	 * Start the pause for a 429. Its length comes from the `Retry-After`
	 * header, then the provider's body field, then 10 minutes.
	 */
	start(res: Response): Promise<void>;
	/** End the pause (used by tests). */
	reset(): void;
}

const DEFAULT_COOLDOWN_SECONDS = 600;

/** `bodyField` names the seconds-to-wait field in the provider's 429 body. */
export function createCooldown(provider: string, bodyField: string): Cooldown {
	let until = 0;
	return {
		active: () => Date.now() < until,
		async start(res) {
			let seconds = retryAfterSeconds(res.headers);
			if (seconds === undefined) {
				try {
					const body = (await res.json()) as Record<string, unknown>;
					seconds = validWait(body[bodyField]);
				} catch {
					/* no JSON object: use the default */
				}
			}
			seconds ??= DEFAULT_COOLDOWN_SECONDS;
			until = Date.now() + seconds * 1000;
			debug(
				provider,
				`rate-limited for ${seconds}s (until ${new Date(until).toISOString()})`,
			);
		},
		reset() {
			until = 0;
		},
	};
}
