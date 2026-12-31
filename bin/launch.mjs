#!/usr/bin/env node
// launch.mjs — start a dedicated Chrome instance for GreedySearch
//
// This Chrome instance uses --disable-features=DevToolsPrivacyUI which suppresses
// the "Allow remote debugging?" dialog entirely. It runs on port 9222 so it doesn't
// conflict with your main Chrome session (which may use port 9223).
//
// search.mjs passes CDP_PROFILE_DIR so cdp.mjs targets this dedicated Chrome
// without ever touching the user's main Chrome DevToolsActivePort file.
//
// Usage:
//   node launch.mjs          — launch (or report if already running)
//   node launch.mjs --headless — launch in headless mode (no GUI window)
//   node launch.mjs --kill   — stop and restore original DevToolsActivePort
//   node launch.mjs --status — check if running
//
// Environment:
//   GREEDY_SEARCH_VISIBLE=1  — Show Chrome window (disables headless mode)
//   CHROME_PATH              — Path to Chrome executable

import { execFileSync, execSync, spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
	closeSync,
	openSync,
	writeSync,
} from "node:fs";
import http from "node:http";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { chromeProfileDir, socketDir } from "./chrome-profile.mjs";

const PORT = 9222;
const PROFILE_DIR = chromeProfileDir();
const ACTIVE_PORT = join(PROFILE_DIR, "DevToolsActivePort");

/**
 * State dir for pid/mode/lock records. Defaults to tmpdir (keeps Google
 * cookies and transient state out of persistent storage). GREEDYSEARCH_STATE_DIR
 * overrides it for tests and probe hygiene so test runs never touch the real
 * records of a concurrently running GreedySearch Chrome (luna-5.6 review
 * finding #3, 2026-11-14).
 */
const STATE_DIR = (() => {
	const override = process.env.GREEDYSEARCH_STATE_DIR;
	return override && override.trim() ? override.trim() : tmpdir();
})();
const PID_FILE = join(STATE_DIR, "greedysearch-chrome.pid");
const MODE_FILE = join(STATE_DIR, "greedysearch-chrome-mode");
const LOCK_FILE = join(STATE_DIR, "greedysearch-chrome.lock");

function findChrome() {
	const os = platform();
	const candidates =
		os === "win32"
			? [
					"C:/Program Files/Google/Chrome/Application/chrome.exe",
					"C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
				]
			: os === "darwin"
				? [
						"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
						"/Applications/Chromium.app/Contents/MacOS/Chromium",
					]
				: [
						"/usr/bin/google-chrome",
						"/usr/bin/google-chrome-stable",
						"/usr/bin/chromium-browser",
						"/usr/bin/chromium",
						"/snap/bin/chromium",
					];
	return candidates.find(existsSync) || null;
}

const isHeadless = () => process.env.GREEDY_SEARCH_VISIBLE !== "1";

const BASE_CHROME_FLAGS = [
	`--remote-debugging-port=${PORT}`,
	"--disable-features=DevToolsPrivacyUI",
	"--no-first-run",
	"--no-default-browser-check",
	"--disable-default-apps",
	// Anti-detection: suppress the AutomationControlled flag that exposes CDP usage.
	// Must be set for BOTH headless and visible — Cloudflare / DataDome detect it.
	"--disable-blink-features=AutomationControlled",
	`--user-data-dir=${PROFILE_DIR}`,
	"--profile-directory=Default",
	"--window-size=1920,1080",
	"--lang=en-US",
	"--force-color-profile=srgb",
	// NOTE: --no-sandbox is appended conditionally in buildChromeFlags().
	// Passing it unconditionally triggers Chrome's "unsupported command-line
	// flag" infobar on normal desktops; it is only needed when running as
	// root or in containers without user namespaces.
];

/**
 * --no-sandbox is only needed when running as root (Chrome refuses the
 * setuid sandbox) or in minimal containers. Opt in explicitly with
 * PI_WEBAIO_NO_SANDBOX=1, opt out with =0. Defaults to root auto-detect.
 */
function needsNoSandbox() {
	const env = process.env.PI_WEBAIO_NO_SANDBOX;
	if (env === "1") return true;
	if (env === "0") return false;
	try {
		if (typeof process.getuid === "function" && process.getuid() === 0)
			return true;
	} catch {}
	return false;
}

function getChromeVersion(chromePath) {
	// Primary: versioned sub-directory inside the Chrome Application folder.
	// Chrome always creates one (e.g. "148.0.7778.168") — works on all platforms,
	// avoids launching the GUI process just to read a version string.
	try {
		const appDir = join(chromePath, "..");
		const entries = readdirSync(appDir);
		const ver = entries.find((e) =>
			/^\d{1,10}\.\d{1,10}\.\d{1,10}\.\d{1,10}$/.test(e),
		);
		if (ver) return ver.split(".")[0];
	} catch {}

	// Fallback: `chrome --version` — works on macOS/Linux where Chrome is a CLI process.
	// execFileSync (no shell) so a chromePath containing shell metacharacters cannot
	// be interpreted (CWE-78).
	try {
		const out = execFileSync(chromePath, ["--version"], {
			encoding: "utf8",
			timeout: 5000,
		}).trim();
		const m = out.match(/(\d{1,10})\.\d{1,10}\.\d{1,10}/);
		if (m) return m[1];
	} catch {}

	return null;
}

function buildChromeFlags(chromePath) {
	const flags = [...BASE_CHROME_FLAGS];
	if (needsNoSandbox()) flags.push("--no-sandbox");
	if (isHeadless()) {
		flags.push("--headless=new");
		const major = getChromeVersion(chromePath) || "136";
		flags.push(
			`--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
		);
	}
	flags.push("about:blank");
	return flags;
}

const isVisible = () => process.env.GREEDY_SEARCH_VISIBLE === "1";

/** Check if the running Chrome was launched headless from the mode marker file */
function isModeFileHeadless() {
	try {
		if (!existsSync(MODE_FILE)) return true; // default: assume headless
		return readFileSync(MODE_FILE, "utf8").trim() === "headless";
	} catch {
		return true;
	}
}

// ---------------------------------------------------------------------------
// CDP Window Minimization
// ---------------------------------------------------------------------------

async function minimizeViaCDP() {
	if (isHeadless()) return;

	try {
		// Get browser WebSocket URL
		const version = await new Promise((resolve, reject) => {
			http
				.get(`http://localhost:${PORT}/json/version`, (res) => {
					let body = "";
					res.on("data", (d) => (body += d));
					res.on("end", () => resolve(JSON.parse(body)));
				})
				.on("error", reject);
		});

		const wsPath = new URL(version.webSocketDebuggerUrl).pathname;

		const WebSocket = globalThis.WebSocket;
		if (!WebSocket) return;

		const ws = new WebSocket(`ws://localhost:${PORT}${wsPath}`);
		let requestId = 0;
		const pending = new Map();

		ws.onopen = () => {
			// Step 1: Get targets
			const id = ++requestId;
			pending.set(id, {
				resolve: (result) => {
					const targets = result.targetInfos || [];
					const pageTarget = targets.find((t) => t.type === "page");
					if (!pageTarget) {
						ws.close();
						return;
					}

					// Step 2: Get windowId for target
					const winId = ++requestId;
					pending.set(winId, {
						resolve: (winResult) => {
							const windowId = winResult.windowId;
							// Step 3: Minimize window
							const minId = ++requestId;
							pending.set(minId, { resolve: () => {}, reject: () => {} });
							ws.send(
								JSON.stringify({
									id: minId,
									method: "Browser.setWindowBounds",
									params: { windowId, bounds: { windowState: "minimized" } },
								}),
							);
							setTimeout(() => ws.close(), 500);
						},
						reject: () => ws.close(),
					});
					ws.send(
						JSON.stringify({
							id: winId,
							method: "Browser.getWindowForTarget",
							params: { targetId: pageTarget.targetId },
						}),
					);
				},
				reject: () => ws.close(),
			});
			ws.send(JSON.stringify({ id, method: "Target.getTargets", params: {} }));
		};

		ws.onmessage = (event) => {
			const msg = JSON.parse(event.data);
			if (msg.id && pending.has(msg.id)) {
				const { resolve, reject } = pending.get(msg.id);
				pending.delete(msg.id);
				if (msg.error) reject?.(msg.error);
				else resolve?.(msg.result);
			}
		};

		setTimeout(() => ws.close(), 5000);
	} catch {
		// Best-effort
	}
}

// ---------------------------------------------------------------------------
// Chrome process management
// ---------------------------------------------------------------------------

/**
 * Normalize raw cmdline output: null means "unavailable — skip validation,
 * never kill". Empty or whitespace-only output (PowerShell emits blank lines
 * when Win32_Process.CommandLine is null; `ps` can emit blank output for a
 * zombie/protected process) is UNAVAILABLE, not "foreign" — treating "" as a
 * mismatch would kill a live process whose command line we simply could not
 * read (luna-5.6 review finding #1, 2026-11-14).
 */
export function _normalizeCmdline(raw) {
	if (raw === null || raw === undefined) return null;
	const trimmed = String(raw).trim();
	return trimmed === "" ? null : trimmed;
}

/**
 * OS-agnostic command line of a pid, or null when unavailable/unreadable.
 *
 * Linux reads /proc directly (no child process). macOS uses `ps -p ... -o
 * command=`. Windows uses PowerShell Get-CimInstance (wmic is deprecated and
 * being removed from newer Windows builds). `pid` is an integer validated by
 * the caller, so interpolation into the PowerShell filter is safe. Every
 * source failing → null: callers skip validation rather than guess (the
 * profile check is an optimization over the old pid-file semantics, never a
 * reason to kill a Chrome we cannot identify).
 */
export function cmdlineOf(pid) {
	const p = String(pid);
	const os = platform();
	try {
		if (os === "linux") {
			return _normalizeCmdline(
				readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " "),
			);
		}
		if (os === "darwin") {
			return _normalizeCmdline(
				execFileSync("ps", ["-p", p, "-o", "command="], {
					encoding: "utf8",
					timeout: 5000,
				}),
			);
		}
		if (os === "win32") {
			return _normalizeCmdline(
				execFileSync(
					"powershell",
					[
						"-NoProfile",
						"-Command",
						`(Get-CimInstance Win32_Process -Filter "ProcessId=${p}").CommandLine`,
					],
					{ encoding: "utf8", timeout: 8000 },
				),
			);
		}
	} catch {
		return null;
	}
	return null;
}

export function isRunning() {
	if (!existsSync(PID_FILE)) return false;
	const pid = Number.parseInt(readFileSync(PID_FILE, "utf8").trim(), 10);
	if (!pid) return false;
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	// Profile validation: the pid file lives in /tmp, is shared across profile
	// dirs, and can be swept while its Chrome keeps running. So an alive pid is
	// not enough — a Chrome launched with a DIFFERENT --user-data-dir (env drift
	// in PI_WEBAIO_CHROME_PROFILE_DIR, or a pid file outlived by /tmp cleaning)
	// counted as "already running" and pointed the CDP lane at a
	// DevToolsActivePort that never appears in THIS profile. Both surfaced as
	// an outage on 2026-11-14: a 5-day-old foreign-profile Chrome held port
	// 9222 while extractors looked in the default tmpdir profile. Reap it and
	// drop the stale record so cleanupGhostChrome clears the port and a fresh
	// Chrome is launched for THIS profile. Non-Linux has no /proc: validation
	// is skipped there (pid-file semantics unchanged).
	const cmdline = cmdlineOf(pid);
	if (cmdline !== null && !cmdline.includes(PROFILE_DIR)) {
		// The system may have given the pid to an unrelated program since.
		if (cmdline.includes("--remote-debugging-port=")) killProcess(pid);
		try {
			unlinkSync(PID_FILE);
		} catch {}
		try {
			unlinkSync(ACTIVE_PORT);
		} catch {}
		try {
			unlinkSync(MODE_FILE);
		} catch {}
		return false;
	}
	return pid;
}

// Exported for tests (underscore = not part of the CLI contract).
export const _pidFile = PID_FILE;
export const _activePort = ACTIVE_PORT;
export const _modeFile = MODE_FILE;
export const _profileDir = PROFILE_DIR;
export const _lockFile = LOCK_FILE;
export const _stateDir = STATE_DIR;

// ---------------------------------------------------------------------------
// Single-flight launch lock
// ---------------------------------------------------------------------------

const _isPidAlive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/**
 * One launcher at a time. Two concurrent launch.mjs runs (e.g. two cdp
 * commands whose port file is missing) both passed the old checks and raced
 * on spawn + pid-file write; a healthy Chrome mid-boot (pid file not yet
 * written) was also invisible to cleanupGhostChrome in a second launcher.
 * O_EXCL create gives atomic ownership; a dead holder's lock is stolen;
 * an alive holder is waited out (bounded — past the deadline we proceed
 * with the old unserialized behavior and say so). Written into STATE_DIR,
 * not the profile dir, so it does not confuse Chrome. (luna-5.6 review
 * finding #2, 2026-11-14.)
 */
export async function acquireLaunchLock(timeoutMs = 45000) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			const fd = openSync(LOCK_FILE, "wx");
			writeSync(fd, String(process.pid));
			closeSync(fd);
			return true;
		} catch (error) {
			if (error?.code !== "EEXIST") {
				// Unwritable/missing STATE_DIR, or post-create write/close failure:
				// serialization silently degrades. Never silent — say so (luna-5.6
				// fix-verify finding). Proceeding keeps the old behavior for a
				// pathological state dir instead of bricking the launch.
				console.error(
					`Launch lock could not be acquired (${error?.code ?? error}) — proceeding unserialized.`,
				);
				return false;
			}
			let holder = null;
			try {
				holder =
					Number.parseInt(readFileSync(LOCK_FILE, "utf8").trim(), 10) || null;
			} catch {}
			if (!holder || !_isPidAlive(holder)) {
				// Dead or unreadable holder — steal the lock.
				try {
					unlinkSync(LOCK_FILE);
				} catch {}
				continue;
			}
			if (Date.now() >= deadline) {
				console.log(
					`Launch lock held by pid ${holder} past ${timeoutMs}ms — proceeding unserialized.`,
				);
				return false;
			}
			await new Promise((r) => setTimeout(r, 300));
		}
	}
}

/** Release the launch lock — only if WE hold it (never steal a successor's). */
export function releaseLaunchLock() {
	try {
		if (readFileSync(LOCK_FILE, "utf8").trim() === String(process.pid)) {
			unlinkSync(LOCK_FILE);
		}
	} catch {}
}

/** The process LISTENING on the port. Its clients have the port open too: killing "the pid on 9222" once ended our own MCP server. */
export function getPortPid(port) {
	try {
		const os = platform();
		// Numeric validation: port flows into shell-less arg arrays and regexes
		// below, so reject anything non-numeric up front (CWE-78 hardening).
		if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
		if (os === "win32") {
			const out = execSync(`netstat -ano -p TCP 2>nul`, { encoding: "utf8" });
			const regex = new RegExp(
				String.raw`TCP\s+[^\s]*:${port}\s+[^\s]*:0\s+LISTENING\s+(\d+)`,
				"i",
			);
			const match = out.match(regex);
			return match ? Number.parseInt(match[1], 10) : null;
		}
		// lsof first, then ss — no shell (execFileSync arg arrays), so a
		// hostile port value cannot reach a shell (CWE-78). The port is
		// already validated as a plain integer above.
		try {
			const lsofOut = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], {
				encoding: "utf8",
			}).trim();
			if (lsofOut) return Number.parseInt(lsofOut.split("\n")[0], 10) || null;
		} catch {
			// lsof absent or failed — fall through to ss.
		}
		const ssOut = execFileSync("ss", ["-tlnp"], { encoding: "utf8" })
			.split("\n")
			.find((line) => line.includes(`:${port} `));
		const match = ssOut?.match(/pid=(\d+)/);
		return match ? Number.parseInt(match[1], 10) : null;
	} catch {
		return null;
	}
}

function killProcess(pid) {
	try {
		if (platform() === "win32") {
			// taskkill via arg array — no shell, so pid cannot inject flags
			// or commands (CWE-78).
			execFileSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
				stdio: "ignore",
			});
		} else {
			process.kill(pid, "SIGTERM");
		}
		return true;
	} catch {
		return false;
	}
}

/** The pid of a debugging Chrome that holds the port; any other program there is not ours to stop. */
export function ghostChromePid(port) {
	const pid = getPortPid(port);
	const isChrome =
		pid && cmdlineOf(pid)?.includes(`--remote-debugging-port=${port}`);
	return isChrome ? pid : null;
}

function cleanupGhostChrome() {
	const portPid = ghostChromePid(PORT);
	if (!portPid) return;

	const trackedPid = isRunning();
	if (trackedPid && portPid === trackedPid) return;

	console.log(`Ghost Chrome on port ${PORT} (pid ${portPid}) — cleaning up...`);
	killProcess(portPid);
	try {
		unlinkSync(PID_FILE);
	} catch {}
	try {
		unlinkSync(ACTIVE_PORT);
	} catch {}
	try {
		unlinkSync(MODE_FILE);
	} catch {}
}

function httpGet(url, timeoutMs = 1000) {
	return new Promise((resolve) => {
		const req = http.get(url, (res) => {
			let body = "";
			res.on("data", (d) => (body += d));
			res.on("end", () => resolve({ ok: res.statusCode === 200, body }));
		});
		req.on("error", () => resolve({ ok: false }));
		req.setTimeout(timeoutMs, () => {
			req.destroy();
			resolve({ ok: false });
		});
	});
}

export function startChrome(exe, flags) {
	const proc = spawn(exe, flags, {
		detached: true,
		stdio: "ignore",
		env: { ...process.env, TMPDIR: socketDir() },
	});
	proc.on("error", (error) => (proc.startError = error.message));
	proc.unref();
	return proc;
}

/** Why Chrome is gone. Code 0 is no failure: it hands over to one that has the profile open. */
export const chromeEnded = (proc) => proc?.startError || proc?.exitCode || proc?.signalCode;

/** Wait for the browser to answer; false when it does not, or `proc` has ended. */
export async function writePortFile(timeoutMs = 15000, proc, port = PORT) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline && !chromeEnded(proc)) {
		const { ok, body } = await httpGet(
			`http://localhost:${port}/json/version`,
			1500,
		);
		if (ok) {
			try {
				const { webSocketDebuggerUrl } = JSON.parse(body);
				const wsPath = new URL(webSocketDebuggerUrl).pathname;
				writeFileSync(ACTIVE_PORT, `${port}\n${wsPath}`, "utf8");
				return true;
			} catch {
				/* ignore */
			}
		}
		await new Promise((r) => setTimeout(r, 400));
	}
	return false;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
	const arg = process.argv[2];

	if (arg === "--kill") {
		const pid = isRunning() || ghostChromePid(PORT);
		if (pid) {
			const ok = killProcess(pid);
			console.log(
				ok ? `Stopped Chrome (pid ${pid}).` : `Failed to stop pid ${pid}.`,
			);
		} else {
			console.log("GreedySearch Chrome is not running.");
		}
		try {
			unlinkSync(PID_FILE);
		} catch {}
		try {
			unlinkSync(ACTIVE_PORT);
		} catch {}
		try {
			unlinkSync(MODE_FILE);
		} catch {}
		return;
	}

	if (arg === "--status") {
		const pid = isRunning();
		if (pid) {
			console.log(`Running — pid ${pid}, port ${PORT}`);
		} else {
			console.log("Not running.");
		}
		return;
	}

	// Single-flight: cleanup + launch under the lock, so a second launcher
	// cannot ghost-kill a Chrome that is still booting (its pid record is not
	// written until after spawn), and concurrent repairs serialize on spawn.
	const locked = await acquireLaunchLock();
	try {
		cleanupGhostChrome();

		const existing = isRunning();
		if (existing) {
			// Mode check: if caller wants visible but Chrome is headless, kill and relaunch
			const isWantingVisible =
				process.env.GREEDY_SEARCH_VISIBLE === "1" &&
				!process.argv.includes("--headless");
			if (isWantingVisible && isModeFileHeadless()) {
				console.log(
					`Headless Chrome running (pid ${existing}) but visible requested — killing...`,
				);
				killProcess(existing);
				try {
					unlinkSync(PID_FILE);
				} catch {}
				try {
					unlinkSync(MODE_FILE);
				} catch {}
				// Fall through to fresh launch below
			} else {
				const ready = await writePortFile(5000);
				if (ready) {
					console.log(`GreedySearch Chrome already running (pid ${existing}).`);
					return;
				}
				console.log(`Stale PID ${existing} — launching fresh.`);
				try {
					unlinkSync(PID_FILE);
				} catch {}
			}
		}

		const CHROME_EXE = process.env.CHROME_PATH || findChrome();
		if (!CHROME_EXE) {
			console.error("Chrome not found. Set CHROME_PATH env var.");
			releaseLaunchLock();
			process.exit(1);
		}

		mkdirSync(PROFILE_DIR, { recursive: true });

		console.log(`Launching GreedySearch Chrome on port ${PORT}...`);
		if (isHeadless()) {
			console.log("Headless mode — no window will be shown");
		} else if (!isVisible()) {
			console.log("Window will be minimized");
		}

		const proc = startChrome(CHROME_EXE, buildChromeFlags(CHROME_EXE));
		if (proc.pid) writeFileSync(PID_FILE, String(proc.pid));
		// Write mode marker so ensureChrome() can detect headless vs visible
		writeFileSync(MODE_FILE, isHeadless() ? "headless" : "visible", "utf8");

		const portFileReady = await writePortFile(15000, proc);
		if (!portFileReady) {
			const end = chromeEnded(proc);
			console.error(
				end
					? `Chrome ended while starting (${end}). Run ${CHROME_EXE} by hand to see why.`
					: "Chrome did not become ready within 15s.",
			);
			releaseLaunchLock();
			process.exit(1);
		}

		if (isHeadless()) {
			// No window to minimize in headless mode
			console.log("Ready (headless).");
		} else {
			// Minimize window via CDP
			await minimizeViaCDP();
			console.log("Ready.");
		}
	} finally {
		if (locked) releaseLaunchLock();
	}
}

// Run only when executed directly (tests import the exported helpers).
if (
	Boolean(process.argv[1]) &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	main();
}
