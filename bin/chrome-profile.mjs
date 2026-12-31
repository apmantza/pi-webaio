// Single seam for the CDP Chrome profile directory (issue #127).
//
// The dir was forked as string literals across 9 sites in 6 files
// (launch.mjs, google-cdp-broker.mjs, google-ai.ts ×4, reddit_search.ts,
// _cdp-shared.ts ×2). All of them must resolve the SAME directory: Chrome
// writes DevToolsActivePort into its user-data-dir, and bin/cdp.mjs's
// getWsUrl refuses to fall back to the user's main Chrome when the path
// does not match. A missed site surfaced as "DevToolsActivePort not found".
//
// Why two implementations (see tests/chrome-profile.test.mjs, which pins
// them equal): bin scripts must run on older Node (the compiled extension
// supports it), where importing a .ts is unavailable; and src/*.ts cannot
// statically import bin/ because the relative path shifts between the
// source and dist layouts. src/chrome-profile.ts mirrors this rule for the
// TS world; the parity test makes drift a CI failure.
//
// Override contract (opt-in, issue #127):
//   PI_WEBAIO_CHROME_PROFILE_DIR unset or blank → legacy tmpdir default
//     (unchanged behavior; tmpdir keeps Google cookies out of persistent
//     storage unless the user opts in);
//   absolute path → honored (trimmed);
//   relative or garbage → throws. Fail closed: a half-applied override
//     would point children at a directory Chrome was not launched with.
import { isAbsolute, join } from "node:path";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { homedir, platform, tmpdir } from "node:os";

export const CHROME_PROFILE_DIR_ENV = "PI_WEBAIO_CHROME_PROFILE_DIR";

/** Legacy default — byte-identical to the pre-#127 literals. */
function defaultChromeProfileDir() {
	return join(tmpdir(), "greedysearch-chrome-profile");
}

export function chromeProfileDir(env = process.env) {
	const override = env[CHROME_PROFILE_DIR_ENV];
	if (override === undefined) return defaultChromeProfileDir();
	let candidate = override.trim();
	if (candidate === "") return defaultChromeProfileDir();
	// Leading ~ expands to the home directory (shells expand it, but env set
	// via systemd units / CI / APIs does not). Only bare ~ and ~/ or ~\ 
	// prefixes expand — ~user is deliberately not supported.
	if (candidate === "~" || candidate.startsWith("~/") || candidate.startsWith("~\\")) {
		candidate = join(homedir(), candidate.slice(1).replace(/^[/\\]+/, ""));
	}
	if (!isAbsolute(candidate)) {
		throw new Error(
			`${CHROME_PROFILE_DIR_ENV} must be an absolute path (got: "${override}"); ` +
				"unset it to use the default tmpdir profile",
		);
	}
	return candidate;
}

/** The longest socket path: 107 bytes on Linux, 103 on macOS. */
const MAX_SOCKET_PATH = 103;
/** `pi-webaio-google-cdp-<24 characters>.sock`; Chrome's own needs 44. */
const LONGEST_SOCKET_NAME = 50;

/**
 * Where sockets go: the temp directory, or a private one under /tmp when paths
 * in it would be too long. Agents and CI often set a long TMPDIR; Chrome then
 * ends at once ("Socket path too long"), and our own sockets cannot be opened.
 */
export function socketDir(dir = tmpdir(), uid = process.getuid?.()) {
	if (
		platform() === "win32" ||
		Buffer.byteLength(dir) + 1 + LONGEST_SOCKET_NAME <= MAX_SOCKET_PATH
	) {
		return dir;
	}
	const hash = createHash("sha256").update(dir).digest("hex").slice(0, 8);
	const short = `/tmp/pi-webaio-${hash}`;
	try {
		mkdirSync(short, { mode: 0o700 });
	} catch {
		// It exists, or cannot be made. The check below tells.
	}
	try {
		// Another user could have made it first, to listen in.
		const found = lstatSync(short);
		if (found.isDirectory() && found.uid === uid) return short;
	} catch {
		// Not there.
	}
	return dir;
}
