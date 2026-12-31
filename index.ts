import { recordStartupTiming } from "./src/startup-timing.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { debug } from "./src/debug.ts";
import { registerLazyTools } from "./src/tools/lazy.ts";
import { installCrashGuard } from "./src/crash-guard.ts";

// Issue #125: a promise that rejects after its caller detached (e.g. a
// background search lane timing out) or a throw inside a timer/listener must
// never kill the host agent. Installed before any tool can run; bounded
// observability contract in src/crash-guard.ts.
installCrashGuard();

/**
 * pi-webaio's entry point stays deliberately small. Fetching, extraction,
 * search, browser, and renderer dependencies are loaded by src/tools/lazy.ts
 * when the corresponding tool is first called rather than during pi startup.
 */
export default function (pi: ExtensionAPI) {
	const factoryStartedAt = performance.now();
	let userExtractorsReady: Promise<void> | undefined;
	const ensureUserExtractors = (): Promise<void> => {
		userExtractorsReady ??= import("./src/verticals/registry.ts")
			.then(({ initUserExtractors }) => initUserExtractors())
			.catch((err: unknown) => {
				debug(
					"user-verticals",
					`Failed to initialize user extractors: ${err instanceof Error ? err.message : String(err)}`,
				);
			});
		return userExtractorsReady;
	};

	// Cache warming is useful, but it should not extend the synchronous
	// extension-load window measured by pi. Tool calls that depend on a cache
	// await this promise, preventing a first-call miss while the disk scan runs.
	const cacheReady = import("./src/session-store.ts")
		.then(
			async ({
				loadContentCacheFromDisk,
				loadSearchCacheFromDisk,
				cleanupSessionCache,
				SESSION_CACHE_CLEANUP_MS,
			}) => {
				await Promise.all([loadSearchCacheFromDisk(), loadContentCacheFromDisk()]);
				setInterval(cleanupSessionCache, SESSION_CACHE_CLEANUP_MS).unref();
			},
		)
		.catch(() => {});

	// Tool execution awaits these promises, so custom verticals and persisted
	// caches are ready before the first dependent call without putting either
	// dependency graph on the synchronous extension import path.
	registerLazyTools(pi, ensureUserExtractors, cacheReady);

	// Close the browser processes with the session; a later call starts them again.
	pi.on("session_shutdown", async () => {
		const { closeBrowsers } = await import("./src/browser-lifetime.ts");
		await closeBrowsers();
	});

	recordStartupTiming(factoryStartedAt);
}
