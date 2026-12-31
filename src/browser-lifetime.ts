/**
 * One place to close every browser process this package keeps between calls:
 * the warm Playwright browser and the Google lane's broker. Each keeps a Node
 * program running, so whoever owns the program closes them when it ends. Their
 * modules register here when they load, so closing loads neither.
 */

const closers = new Set<() => Promise<void>>();
let ended = false;

export function onBrowsersClose(close: () => Promise<void>): void {
	closers.add(close);
}

/** Close what is open. A later call that needs a browser starts a new one. */
export async function closeBrowsers(): Promise<void> {
	// One that fails to close must not keep the others open.
	await Promise.allSettled([...closers].map((close) => close()));
}

/**
 * Close for good, for a program that is ending: work still running in the
 * background (a prefetch, a search lane that came too late) must not start
 * another browser that keeps the program alive.
 */
export async function endBrowsers(): Promise<void> {
	ended = true;
	await closeBrowsers();
}

export function browsersEnded(): boolean {
	return ended;
}
