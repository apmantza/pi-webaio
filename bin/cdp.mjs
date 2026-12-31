#!/usr/bin/env node

// cdp - lightweight Chrome DevTools Protocol CLI (no Puppeteer)
// Forked from https://github.com/pasky/chrome-cdp-skill with Windows fixes:
//   - getWsUrl() uses platform-aware DevToolsActivePort path
//   - SOCK_PREFIX / PAGES_CACHE use os.tmpdir() instead of hardcoded /tmp
//
// Per-tab persistent daemon: page commands go through a daemon that holds
// the CDP session open. Chrome's "Allow debugging" modal fires once per
// daemon (= once per tab). Daemons auto-exit after 20min idle.

import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	linkSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import net from "node:net";
import { homedir, platform, tmpdir } from "node:os";
import { socketDir } from "./chrome-profile.mjs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const TIMEOUT = 90000;
const NAVIGATION_TIMEOUT = 30000;
const IDLE_TIMEOUT = 20 * 60 * 1000;
const DAEMON_CONNECT_RETRIES = 20;
const DAEMON_CONNECT_DELAY = 300;
const MIN_TARGET_PREFIX_LEN = 8;
// Session-owner coupling (#96): daemons are spawned detached from a
// short-lived CLI process (its parent exits after each command), so the
// daemon's own ppid is useless for parent-death detection. Instead the pi
// session host passes its pid down through the extractor/CLI env; the daemon
// polls that owner and exits within seconds of it dying, instead of
// accumulating as an orphan. When a later session reuses the daemon, its
// command re-parents the daemon to the new owner.
const SESSION_PID_ENV = "PI_WEBAIO_SESSION_PID";
const OWNER_POLL_INTERVAL_MS = 5000;

const _tmpdir = tmpdir().replaceAll("\\", "/");
const PAGES_CACHE = `${_tmpdir}/cdp-pages.json`;

function parseJson(text, context = "JSON response") {
	try {
		return JSON.parse(text);
	} catch (error) {
		throw new Error(`Invalid ${context}`, { cause: error });
	}
}

function sockPath(targetId) {
	// Windows: use named pipes (reliable cross-platform IPC in Node.js)
	if (platform() === "win32") return `\\\\.\\pipe\\cdp-${targetId}`;
	return `${socketDir()}/cdp-${targetId}.sock`;
}

function getDevToolsActivePortPath() {
	const os = platform();
	if (os === "win32")
		return join(
			homedir(),
			"AppData",
			"Local",
			"Google",
			"Chrome",
			"User Data",
			"DevToolsActivePort",
		);
	if (os === "darwin")
		return join(
			homedir(),
			"Library",
			"Application Support",
			"Google",
			"Chrome",
			"DevToolsActivePort",
		);
	return join(homedir(), ".config", "google-chrome", "DevToolsActivePort");
}

function readPortFile(p) {
	const lines = readFileSync(p, "utf8").trim().split("\n");
	return `ws://localhost:${lines[0]}${lines[1]}`;
}

// Bounded repair budget: launch.mjs waits up to ~30s for Chrome readiness on
// a fresh launch, so the child must be allowed at least that long. execFileSync
// kills the child at the cap, so the repair can never hang the CDP lane.
const REPAIR_TIMEOUT_MS = 45000;

const _defaultRepairRun = (launchPath) =>
	execFileSync(process.execPath, [launchPath], {
		timeout: REPAIR_TIMEOUT_MS,
		stdio: "ignore",
	});

/**
 * Self-heal for the dedicated GreedySearch Chrome: the profile port file can
 * be missing while a stale Chrome from a DIFFERENT profile dir still holds
 * port 9222 (env drift in PI_WEBAIO_CHROME_PROFILE_DIR, or a pid file swept
 * from /tmp while its Chrome kept running — a 5-day-old orphan was found
 * holding the port on 2026-11-14). Running launch.mjs reaps that ghost (its
 * isRunning now validates the profile dir) and (re)writes the port file for
 * the profile THIS environment resolves. One bounded attempt, then the
 * original fail-closed error — never a fallback to the user's main Chrome.
 * Opt out with PI_WEBAIO_CDP_REPAIR=0 (consumers that manage their own Chrome
 * lifecycle); tests pass a fake `run` instead of spawning anything.
 */
export function _repairGreedyChrome(
	run = _defaultRepairRun,
	launchPath = fileURLToPath(new URL("./launch.mjs", import.meta.url)),
) {
	run(launchPath);
}

export function getWsUrl(opts = {}) {
	const profileDir = opts.profileDir ?? process.env.CDP_PROFILE_DIR;
	// If CDP_PROFILE_DIR is set (by search.mjs), prefer that profile's port file
	// so GreedySearch targets its own Chrome, not the user's main session.
	if (profileDir) {
		const p = `${profileDir.replaceAll("\\", "/")}/DevToolsActivePort`;
		if (
			!existsSync(p) &&
			opts.repair !== false &&
			process.env.PI_WEBAIO_CDP_REPAIR !== "0"
		) {
			try {
				_repairGreedyChrome(opts.run);
			} catch {
				// Bounded: fall through to the fail-closed error below.
			}
		}
		if (existsSync(p)) {
			return readPortFile(p);
		}
		throw new Error(
			`GreedySearch DevToolsActivePort not found at ${p}. Refusing to fall back to the main Chrome session.`,
		);
	}
	const portFile = getDevToolsActivePortPath();
	return readPortFile(portFile);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Daemon registry — durable record of running daemons. Named pipes on
// Windows are not enumerable as filesystem entries, so `cdp stop` needs a
// per-daemon JSON file to discover them. All registry IO is best-effort:
// failures must never break daemon startup or CLI commands.
// ---------------------------------------------------------------------------

const DAEMON_REGISTRY_DIR = `${_tmpdir}/pi-cdp-daemons`;
// Orphaned `.tmp` files from _writeDaemonRegistry's atomic write (a hard
// crash between writeFileSync and renameSync) are swept once older than this.
const REGISTRY_TMP_MAX_AGE_MS = 10 * 60 * 1000;
// Unix socket discovery only performs a bounded maintenance slice; the next
// invocation rotates the slice so a large historical registry cannot turn a
// hot command path into an unbounded PID/filesystem scan.
const MAX_REGISTRY_MAINTENANCE_RECORDS = 128;

function _daemonRegistryPath(targetId) {
	return join(DAEMON_REGISTRY_DIR, `${targetId}.json`);
}

/**
 * Parse the session-owner pid from an env (default: process.env). Returns
 * null when unset/garbage — a daemon with no owner relies on the idle TTL
 * backstop instead of owner polling.
 */
function _ownerPidFromEnv(env = process.env) {
	const pid = Number.parseInt(env?.[SESSION_PID_ENV] ?? "", 10);
	return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function _writeDaemonRegistry(targetId, ownerPid = _ownerPidFromEnv()) {
	try {
		mkdirSync(DAEMON_REGISTRY_DIR, { recursive: true, mode: 0o700 });
		// Atomic write: compose in a temp file and rename into place so a
		// concurrent lister can never observe a torn/partial record. A torn
		// read previously surfaced as a JSON parse failure, which the lister
		// treated as "stale by definition" and DELETED a live daemon's entry.
		const finalPath = _daemonRegistryPath(targetId);
		const tmpPath = `${finalPath}.${process.pid}.tmp`;
		writeFileSync(
			tmpPath,
			JSON.stringify({
				targetId,
				socketPath: sockPath(targetId),
				pid: process.pid,
				ownerPid,
				startedAt: Date.now(),
			}),
			{ mode: 0o600 },
		);
		renameSync(tmpPath, finalPath);
	} catch {
		// Best-effort: a registry failure must not kill the daemon.
		try {
			unlinkSync(`${_daemonRegistryPath(targetId)}.${process.pid}.tmp`);
		} catch {}
	}
}

function _removeDaemonRegistryFile(path) {
	try {
		unlinkSync(path);
	} catch {}
}

function _removeDaemonRegistry(targetId) {
	_removeDaemonRegistryFile(_daemonRegistryPath(targetId));
}

/**
 * True when the registry entry for `targetId` names this process — i.e. no
 * successor generation has taken over the socket since we bound it. Guards
 * shutdown cleanup so an idling predecessor cannot unlink a live successor's
 * socket or delete its registry entry (tla/CdpDaemon.tla).
 *
 * Fail closed: when the entry is missing or unparseable, ownership is
 * unprovable, so the caller must release nothing. A stale socket left behind
 * is reaped by the next generation's startup unlink, and listers already
 * skip dead-pid entries — while stealing a live successor has no backstop.
 */
function _ownsRegistryEntry(targetId) {
	try {
		const record = JSON.parse(readFileSync(_daemonRegistryPath(targetId), "utf8"));
		return !!record && record.pid === process.pid;
	} catch {
		return false;
	}
}

/**
 * Remove a stale registry record without deleting a replacement written by a
 * daemon restart. Rename the observed path to a private quarantine, verify the
 * moved bytes still match, and preserve the quarantine on any ambiguity.
 */
function _removeDaemonRegistryIfCurrent(path, expectedRaw) {
	const quarantine = `${path}.stale-${process.pid}-${randomUUID()}`;
	try {
		renameSync(path, quarantine);
	} catch {
		return false;
	}
	let movedRaw;
	try {
		movedRaw = readFileSync(quarantine, "utf8");
	} catch {
		// The moved record is safer preserved than deleted when it cannot be
		// verified. A later sweep can retry it.
		return false;
	}
	if (movedRaw !== expectedRaw) {
		try {
			// linkSync is no-clobber: if a replacement already occupies path,
			// restoration fails without overwriting it. Remove the quarantine
			// only after the replacement is known to remain in place.
			linkSync(quarantine, path);
			unlinkSync(quarantine);
		} catch {
			if (existsSync(path)) {
				try {
					unlinkSync(quarantine);
				} catch {}
			}
		}
		return false;
	}
	try {
		unlinkSync(quarantine);
		return true;
	} catch {
		return false;
	}
}

function _sweepStaleRegistryTmpFiles(entries) {
	// Best-effort cleanup of orphaned atomic-write temp files left behind by
	// a crash between writeFileSync and renameSync in _writeDaemonRegistry.
	// Fresh `.tmp` files may belong to a writer mid-rename — only remove
	// clearly stale ones, and never let this break daemon listing.
	const cutoff = Date.now() - REGISTRY_TMP_MAX_AGE_MS;
	for (const file of entries) {
		if (!file.endsWith(".tmp")) continue;
		const path = join(DAEMON_REGISTRY_DIR, file);
		let mtimeMs;
		try {
			mtimeMs = statSync(path).mtimeMs;
		} catch {
			// Unstat-able: skip it rather than delete on a guess.
			continue;
		}
		if (mtimeMs >= cutoff) continue; // fresh — writer may be mid-rename
		_removeDaemonRegistryFile(path);
	}
}

function _sweepStaleRegistryQuarantines(entries) {
	const cutoff = Date.now() - REGISTRY_TMP_MAX_AGE_MS;
	for (const file of entries) {
		const marker = ".stale-";
		const markerIndex = file.indexOf(marker);
		if (markerIndex === -1) continue;
		const quarantine = join(DAEMON_REGISTRY_DIR, file);
		const original = join(DAEMON_REGISTRY_DIR, file.slice(0, markerIndex));
		// A quarantine with no replacement may be the only surviving registry
		// record after an ambiguous race; preserve it until a replacement exists.
		if (!existsSync(original)) continue;
		try {
			if (statSync(quarantine).mtimeMs < cutoff)
				_removeDaemonRegistryFile(quarantine);
		} catch {
			// Best effort only; a concurrent writer may be moving the record.
		}
	}
}

function _isPidAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM means the process exists but is not ours to signal.
		return error?.code === "EPERM";
	}
}

function _probeSocket(socketPath) {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (ok) => {
			if (settled) return;
			settled = true;
			resolve(ok);
		};
		let conn;
		try {
			conn = net.connect(socketPath);
		} catch {
			return finish(false);
		}
		const timer = setTimeout(() => {
			try {
				conn.destroy();
			} catch {}
			finish(false);
		}, 1000);
		conn.on("connect", () => {
			clearTimeout(timer);
			try {
				conn.destroy();
			} catch {}
			finish(true);
		});
		conn.on("error", () => {
			clearTimeout(timer);
			finish(false);
		});
	});
}

async function _listDaemonSocketsFromRegistry({
	probeSockets = true,
	maxRecords = undefined,
} = {}) {
	let files;
	try {
		files = readdirSync(DAEMON_REGISTRY_DIR);
	} catch {
		return [];
	}
	_sweepStaleRegistryTmpFiles(files);
	_sweepStaleRegistryQuarantines(files);
	files = files.filter((f) => f.endsWith(".json"));
	if (
		!probeSockets &&
		Number.isInteger(maxRecords) &&
		maxRecords > 0 &&
		files.length > maxRecords
	) {
		const limit = maxRecords;
		const offset = Math.floor(Date.now() / 1000) % files.length;
		files = Array.from(
			{ length: limit },
			(_, index) => files[(offset + index) % files.length],
		);
	}
	const live = [];
	for (const file of files) {
		const path = join(DAEMON_REGISTRY_DIR, file);
		let raw;
		let record;
		try {
			raw = readFileSync(path, "utf8");
			record = JSON.parse(raw);
		} catch {
			// Unreadable/torn entry: skip it but DO NOT delete. Deleting on
			// parse failure could remove a live daemon's entry if a writer
			// and this reader ever raced. A genuinely stale entry is removed
			// by the dead-pid check below instead.
			continue;
		}
		const valid =
			record &&
			typeof record.targetId === "string" &&
			typeof record.socketPath === "string" &&
			Number.isInteger(record.pid);
		if (!valid) {
			// Structurally invalid, but still do not delete on the read path;
			// only the dead-pid check below may remove entries.
			continue;
		}
		if (!_isPidAlive(record.pid)) {
			_removeDaemonRegistryIfCurrent(path, raw); // stale entry, best-effort CAS removal
			continue;
		}
		// #96 reaping: the daemon's session owner is gone. The daemon polls
		// and exits on its own within seconds, but prune the registry entry
		// now so `cdp list` does not advertise an orphaned daemon.
		if (record.ownerPid && !_isPidAlive(record.ownerPid)) {
			_removeDaemonRegistryIfCurrent(path, raw);
			continue;
		}
		if (!probeSockets) continue;
		if (!(await _probeSocket(record.socketPath))) {
			// Daemon process is alive but not accepting connections (yet or
			// anymore). Skip it but keep the entry — deleting could race a
			// daemon that is still starting up.
			continue;
		}
		live.push({ targetId: record.targetId, socketPath: record.socketPath });
	}
	return live;
}

async function listDaemonSockets() {
	if (platform() !== "win32") {
		// Unix: socket files are enumerable — keep this as the primary source.
		const tmp = socketDir();
		try {
			const found = readdirSync(tmp)
				.filter((f) => f.startsWith("cdp-") && f.endsWith(".sock"))
				.map((f) => ({
					targetId: f.slice(4, -5),
					socketPath: join(tmp, f),
				}));
			if (found.length > 0) {
				// Socket enumeration is authoritative for Unix discovery, but do not
				// bypass registry maintenance just because one socket exists. A dead
				// registry entry may belong to a daemon whose socket disappeared.
				await _listDaemonSocketsFromRegistry({
					probeSockets: false,
					maxRecords: MAX_REGISTRY_MAINTENANCE_RECORDS,
				});
				return found;
			}
		} catch {
			// Fall through to the registry.
		}
	}
	// Windows (named pipes are not enumerable) and the Unix fallback.
	return _listDaemonSocketsFromRegistry();
}

function resolvePrefix(prefix, candidates, noun = "target", missingHint = "") {
	const upper = prefix.toUpperCase();
	const matches = candidates.filter((candidate) =>
		candidate.toUpperCase().startsWith(upper),
	);
	if (matches.length === 0) {
		const hint = missingHint ? ` ${missingHint}` : "";
		throw new Error(`No ${noun} matching prefix "${prefix}".${hint}`);
	}
	if (matches.length > 1) {
		throw new Error(
			`Ambiguous prefix "${prefix}" — matches ${matches.length} ${noun}s. Use more characters.`,
		);
	}
	return matches[0];
}

function getDisplayPrefixLength(targetIds) {
	if (targetIds.length === 0) return MIN_TARGET_PREFIX_LEN;
	const maxLen = Math.max(...targetIds.map((id) => id.length));
	for (let len = MIN_TARGET_PREFIX_LEN; len <= maxLen; len++) {
		const prefixes = new Set(
			targetIds.map((id) => id.slice(0, len).toUpperCase()),
		);
		if (prefixes.size === targetIds.length) return len;
	}
	return maxLen;
}

// ---------------------------------------------------------------------------
// CDP WebSocket client
// ---------------------------------------------------------------------------

class CDP {
	#ws;
	#id = 0;
	#pending = new Map();
	#eventHandlers = new Map();
	#closeHandlers = new Set();
	#closeNotified = false;
	#closed = false;

	async connect(wsUrl) {
		if (this.#closed) throw new Error("CDP connection is closed");
		return new Promise((resolve, reject) => {
			let settled = false;
			const fail = (error) => {
				if (settled) return;
				settled = true;
				reject(error);
			};
			this.#ws = new WebSocket(wsUrl);
			this.#ws.onopen = () => {
				if (settled) return;
				settled = true;
				resolve();
			};
			this.#ws.onerror = (e) => {
				const error = new Error(`WebSocket error: ${e.message || e.type}`);
				this.#closed = true;
				this.#rejectPending(error);
				this.#notifyClose();
				fail(error);
				try {
					this.#ws.close();
				} catch {}
			};
			this.#ws.onclose = () => {
				this.#closed = true;
				this.#rejectPending(new Error("CDP connection closed"));
				this.#notifyClose();
				fail(new Error("CDP connection closed"));
			};
			this.#ws.onmessage = (ev) => {
				let msg;
				try {
					msg = parseJson(ev.data, "CDP message");
				} catch {
					return;
				}
				if (msg.id && this.#pending.has(msg.id)) {
					const pending = this.#pending.get(msg.id);
					this.#pending.delete(msg.id);
					clearTimeout(pending.timer);
					if (msg.error) pending.reject(new Error(msg.error.message));
					else pending.resolve(msg.result);
				} else if (msg.method && this.#eventHandlers.has(msg.method)) {
					for (const handler of [...this.#eventHandlers.get(msg.method)]) {
						try {
							// Observe the return value so an async handler rejecting
							// after an await cannot become an unhandled rejection.
							void Promise.resolve(handler(msg.params || {}, msg)).catch(() => {});
						} catch {
							// Handler errors must not break the message loop.
						}
					}
				}
			};
		});
	}

	send(method, params = {}, sessionId) {
		const id = ++this.#id;
		return new Promise((resolve, reject) => {
			if (this.#closed || !this.#ws) {
				reject(new Error("CDP connection is closed"));
				return;
			}
			const timer = setTimeout(() => {
				if (this.#pending.has(id)) {
					this.#pending.delete(id);
					reject(new Error(`Timeout: ${method}`));
				}
			}, TIMEOUT);
			this.#pending.set(id, { resolve, reject, timer });
			const msg = { id, method, params };
			if (sessionId) msg.sessionId = sessionId;
			try {
				this.#ws.send(JSON.stringify(msg));
			} catch (error) {
				clearTimeout(timer);
				this.#pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	onEvent(method, handler) {
		if (!this.#eventHandlers.has(method))
			this.#eventHandlers.set(method, new Set());
		const handlers = this.#eventHandlers.get(method);
		handlers.add(handler);
		return () => {
			handlers.delete(handler);
			if (handlers.size === 0) this.#eventHandlers.delete(method);
		};
	}

	waitForEvent(method, timeout = TIMEOUT) {
		if (this.#closed) {
			// Already closed: reject immediately instead of waiting out the
			// full timeout.
			const promise = Promise.reject(new Error("CDP connection closed"));
			promise.catch(() => {});
			return { promise, cancel() {} };
		}
		let settled = false;
		let off;
		let offClose;
		let timer;
		let resolveWait;
		const finish = (settle, value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			off?.();
			offClose?.();
			settle(value);
		};
		const promise = new Promise((resolve, reject) => {
			resolveWait = resolve;
			off = this.onEvent(method, (params) => finish(resolve, params));
			offClose = this.onClose(() =>
				finish(reject, new Error("CDP connection closed")),
			);
			timer = setTimeout(
				() => finish(reject, new Error(`Timeout waiting for event: ${method}`)),
				timeout,
			);
		});
		promise.catch(() => {});
		return {
			promise,
			cancel() {
				if (!settled) finish(resolveWait, undefined);
			},
		};
	}

	onClose(handler) {
		if (this.#closeNotified) {
			// Already closed: fire immediately (once) so late registrants
			// still settle instead of hanging forever.
			try {
				void Promise.resolve(handler()).catch(() => {});
			} catch {
				// Close observers must not create an unhandled rejection.
			}
			return () => {};
		}
		this.#closeHandlers.add(handler);
		return () => this.#closeHandlers.delete(handler);
	}
	#notifyClose() {
		if (this.#closeNotified) return;
		this.#closeNotified = true;
		for (const handler of [...this.#closeHandlers]) {
			try {
				// Observe the return value so an async handler rejecting
				// after an await cannot become an unhandled rejection.
				void Promise.resolve(handler()).catch(() => {});
			} catch {
				// Close observers must not create an unhandled rejection.
			}
		}
	}
	#rejectPending(error) {
		for (const pending of this.#pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.#pending.clear();
	}
	close() {
		if (this.#closed) return;
		this.#closed = true;
		this.#rejectPending(new Error("CDP connection closed"));
		this.#notifyClose();
		try {
			this.#ws?.close();
		} catch {}
	}
}

// ---------------------------------------------------------------------------
// Command implementations — return strings, take (cdp, sessionId)
// ---------------------------------------------------------------------------

async function getPages(cdp) {
	const { targetInfos } = await cdp.send("Target.getTargets");
	return targetInfos.filter(
		(t) =>
			t.type === "page" &&
			(!t.url.startsWith("chrome://") || t.url === "chrome://newtab/"),
	);
}

function formatPageList(pages) {
	const prefixLen = getDisplayPrefixLength(pages.map((p) => p.targetId));
	return pages
		.map((p) => {
			const id = p.targetId.slice(0, prefixLen).padEnd(prefixLen);
			const title = p.title.substring(0, 54).padEnd(54);
			return `${id}  ${title}  ${p.url}`;
		})
		.join("\n");
}

function shouldShowAxNode(node, compact = false) {
	const role = node.role?.value || "";
	const name = node.name?.value ?? "";
	const value = node.value?.value;
	if (compact && role === "InlineTextBox") return false;
	return (
		role !== "none" &&
		role !== "generic" &&
		!(name === "" && (value === "" || value == null))
	);
}

function formatAxNode(node, depth) {
	const role = node.role?.value || "";
	const name = node.name?.value ?? "";
	const value = node.value?.value;
	const indent = "  ".repeat(Math.min(depth, 10));
	let line = `${indent}[${role}]`;
	if (name !== "") line += ` ${name}`;
	if (!(value === "" || value == null)) line += ` = ${JSON.stringify(value)}`;
	return line;
}

function orderedAxChildren(node, nodesById, childrenByParent) {
	const children = [];
	const seen = new Set();
	for (const childId of node.childIds || []) {
		const child = nodesById.get(childId);
		if (child && !seen.has(child.nodeId)) {
			seen.add(child.nodeId);
			children.push(child);
		}
	}
	for (const child of childrenByParent.get(node.nodeId) || []) {
		if (!seen.has(child.nodeId)) {
			seen.add(child.nodeId);
			children.push(child);
		}
	}
	return children;
}

async function snapshotStr(cdp, sid, compact = false) {
	const { nodes } = await cdp.send("Accessibility.getFullAXTree", {}, sid);
	const nodesById = new Map(nodes.map((node) => [node.nodeId, node]));
	const childrenByParent = new Map();
	for (const node of nodes) {
		if (!node.parentId) continue;
		if (!childrenByParent.has(node.parentId))
			childrenByParent.set(node.parentId, []);
		childrenByParent.get(node.parentId).push(node);
	}

	const lines = [];
	const visited = new Set();
	function visit(node, depth) {
		if (!node || visited.has(node.nodeId)) return;
		visited.add(node.nodeId);
		if (shouldShowAxNode(node, compact)) lines.push(formatAxNode(node, depth));
		for (const child of orderedAxChildren(node, nodesById, childrenByParent)) {
			visit(child, depth + 1);
		}
	}

	const roots = nodes.filter(
		(node) => !node.parentId || !nodesById.has(node.parentId),
	);
	for (const root of roots) visit(root, 0);
	for (const node of nodes) visit(node, 0);

	return lines.join("\n");
}

/**
 * Per-session main execution context cache.
 * Key = sessionId, value = main-world executionContextId.
 *
 * Why: Runtime.enable is the primary CDP detection vector — Cloudflare
 * and DataDome watch for Runtime.consoleAPICalled timing gaps that
 * only appear when the Runtime domain is enabled.  Chrome 146 also
 * exposes CDP activity through the navigator.modelContext API.
 *
 * Our fix: enable Runtime BRIEFLY at daemon startup (50-100ms) to
 * capture the main executionContextId, then immediately disable.
 * After that, ALL evals pass the explicit contextId so Runtime.enable
 * is never called again — the detection window is a one-shot ~100ms
 * blip at session open, not a persistent leak for the entire session.
 *
 * See: rebrowser.net — "Runtime.Enable CDP Detection"
 *      securityboulevard.com — V8 May 2025 patches
 */
const _mainCtx = new Map();

/**
 * Enable Runtime briefly, capture ALL execution contexts, then disable.
 * Returns the main-world contextId (the one with isDefault + type:default).
 */
async function captureMainContext(cdp, sid) {
	// Register listener BEFORE Runtime.enable — events may fire synchronously
	// in the same WebSocket frame batch as the enable response.
	const contexts = [];
	const off = cdp.onEvent("Runtime.executionContextCreated", (params) => {
		if (params?.context) contexts.push(params.context);
	});

	await cdp.send("Runtime.enable", {}, sid);

	// Short settle — events fire synchronously after Runtime.enable, 100ms
	// covers WebSocket latency for event delivery.
	await sleep(100);
	off();

	// Always disable Runtime after capturing
	await cdp.send("Runtime.disable", {}, sid).catch(() => {});

	// Get the root frame ID so we can prefer its context when multiple
	// isDefault contexts exist (e.g. Gemini embeds _/bscframe as a child
	// frame whose context fires first and would otherwise be picked instead).
	let rootFrameId = null;
	try {
		const ft = await cdp.send("Page.getFrameTree", {}, sid);
		rootFrameId = ft?.frameTree?.frame?.id ?? null;
	} catch {}

	const defaults = contexts.filter(
		(ctx) => ctx.auxData?.isDefault && ctx.auxData?.type === "default",
	);
	// Prefer the context whose frameId matches the root frame
	const main =
		(rootFrameId &&
			defaults.find((ctx) => ctx.auxData?.frameId === rootFrameId)) ||
		defaults[0] ||
		null;
	return main?.id ?? null;
}

/**
 * Evaluate a JS expression in the main execution context WITHOUT
 * persistent Runtime.enable.  Uses the contextId captured at daemon
 * startup via brief Runtime.enable → Runtime.disable.
 */
async function evalStr(cdp, sid, expression) {
	// Lazy capture: first eval after daemon start grabs the main context
	let contextId = _mainCtx.get(sid);
	if (contextId == null) {
		contextId = await captureMainContext(cdp, sid);
		if (contextId == null) {
			throw new Error(
				"Failed to capture main execution context — is the page loaded?",
			);
		}
		_mainCtx.set(sid, contextId);
	}

	async function _evalWith(cid) {
		const result = await cdp.send(
			"Runtime.evaluate",
			{
				expression,
				contextId: cid,
				returnByValue: true,
				awaitPromise: true,
			},
			sid,
		);
		if (result.exceptionDetails) {
			throw new Error(
				result.exceptionDetails.text ||
					result.exceptionDetails.exception?.description,
			);
		}
		const val = result.result.value;
		return typeof val === "object"
			? JSON.stringify(val, null, 2)
			: String(val ?? "");
	}

	// Fast path: cached context is still valid (the common case)
try {
		return await _evalWith(contextId);
	} catch {
		// Context was invalidated (e.g. page navigated to a new origin).
		// Clear stale cache, re-capture, retry once.
		_mainCtx.delete(sid);
		contextId = await captureMainContext(cdp, sid);
		if (contextId == null) {
			throw new Error("Failed to re-capture execution context after navigation");
		}
		_mainCtx.set(sid, contextId);
		return _evalWith(contextId);
	}
}

async function shotStr(cdp, sid, filePath) {
	let dpr = 1;
	try {
		const metrics = await cdp.send("Page.getLayoutMetrics", {}, sid);
		dpr = metrics.visualViewport?.clientWidth
			? metrics.cssVisualViewport?.clientWidth
				? Math.round(
						(metrics.visualViewport.clientWidth /
							metrics.cssVisualViewport.clientWidth) *
							100,
					) / 100
				: 1
			: 1;
		const { deviceScaleFactor } = await cdp
			.send("Emulation.getDeviceMetricsOverride", {}, sid)
			.catch(() => ({}));
		if (deviceScaleFactor) dpr = deviceScaleFactor;
	} catch {}
	if (dpr === 1) {
		try {
			const raw = await evalStr(cdp, sid, "window.devicePixelRatio");
			const parsed = Number.parseFloat(raw);
			if (parsed > 0) dpr = parsed;
		} catch {}
	}

	const { data } = await cdp.send(
		"Page.captureScreenshot",
		{ format: "png" },
		sid,
	);
	const out = filePath || join(tmpdir(), "screenshot.png");
	writeFileSync(out, Buffer.from(data, "base64"));

	const lines = [out];
	lines.push(`Screenshot saved. Device pixel ratio (DPR): ${dpr}`);
	lines.push(`Coordinate mapping:`);
	lines.push(
		`  Screenshot pixels → CSS pixels (for CDP Input events): divide by ${dpr}`,
	);
	lines.push(
		`  e.g. screenshot point (${Math.round(100 * dpr)}, ${Math.round(200 * dpr)}) → CSS (100, 200) → use clickxy <target> 100 200`,
	);
	if (dpr !== 1) {
		lines.push(
			`  On this ${dpr}x display: CSS px = screenshot px / ${dpr} ≈ screenshot px × ${Math.round(100 / dpr) / 100}`,
		);
	}
	return lines.join("\n");
}

async function htmlStr(cdp, sid, selector) {
	const expr = selector
		? `document.querySelector(${JSON.stringify(selector)})?.outerHTML || 'Element not found'`
		: `document.documentElement.outerHTML`;
	return evalStr(cdp, sid, expr);
}

async function waitForDocumentReady(cdp, sid, timeoutMs = NAVIGATION_TIMEOUT) {
	const deadline = Date.now() + timeoutMs;
	let lastState = "";
	let lastError;
	while (Date.now() < deadline) {
		try {
			const state = await evalStr(cdp, sid, "document.readyState");
			lastState = state;
			if (state === "complete") return;
		} catch (e) {
			lastError = e;
		}
		await sleep(200);
	}

	if (lastState) {
		throw new Error(
			`Timed out waiting for navigation to finish (last readyState: ${lastState})`,
		);
	}
	if (lastError) {
		throw new Error(
			`Timed out waiting for navigation to finish (${lastError.message})`,
		);
	}
	throw new Error("Timed out waiting for navigation to finish");
}

async function navStr(cdp, sid, url) {
	await cdp.send("Page.enable", {}, sid);
	const loadEvent = cdp.waitForEvent("Page.loadEventFired", NAVIGATION_TIMEOUT);
	try {
		const result = await cdp.send("Page.navigate", { url }, sid);
		if (result.errorText) throw new Error(result.errorText);
		if (result.loaderId) await loadEvent.promise;
		await waitForDocumentReady(cdp, sid, 5000);
		return `Navigated to ${url}`;
	} finally {
		// Page.navigate may reject before a load event is delivered. Always
		// cancel the waiter so its later timeout cannot reject unhandled.
		loadEvent.cancel();
	}
}

async function netStr(cdp, sid) {
	const raw = await evalStr(
		cdp,
		sid,
		`JSON.stringify(performance.getEntriesByType('resource').map(e => ({
    name: e.name.substring(0, 120), type: e.initiatorType,
    duration: Math.round(e.duration), size: e.transferSize
  })))`,
	);
	return parseJson(raw, "resource metrics")
		.map(
			(e) =>
				`${String(e.duration).padStart(5)}ms  ${String(e.size || "?").padStart(8)}B  ${e.type.padEnd(8)}  ${e.name}`,
		)
		.join("\n");
}

async function clickStr(cdp, sid, selector) {
	if (!selector) throw new Error("CSS selector required");
	const expr = `
    (function() {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { ok: false, error: 'Element not found: ' + ${JSON.stringify(selector)} };
      el.scrollIntoView({ block: 'center' });
      el.click();
      return { ok: true, tag: el.tagName, text: el.textContent.trim().substring(0, 80) };
    })()
  `;
	const result = await evalStr(cdp, sid, expr);
	const r = parseJson(result, "click result");
	if (!r.ok) throw new Error(r.error);
	return `Clicked <${r.tag}> "${r.text}"`;
}

async function clickXyStr(cdp, sid, x, y) {
	const cx = Number.parseFloat(x);
	const cy = Number.parseFloat(y);
	if (Number.isNaN(cx) || Number.isNaN(cy))
		throw new Error("x and y must be numbers (CSS pixels)");
	const base = { x: cx, y: cy, button: "left", clickCount: 1, modifiers: 0 };
	await cdp.send(
		"Input.dispatchMouseEvent",
		{ ...base, type: "mouseMoved" },
		sid,
	);
	await cdp.send(
		"Input.dispatchMouseEvent",
		{ ...base, type: "mousePressed" },
		sid,
	);
	await sleep(50);
	await cdp.send(
		"Input.dispatchMouseEvent",
		{ ...base, type: "mouseReleased" },
		sid,
	);
	return `Clicked at CSS (${cx}, ${cy})`;
}

async function typeStr(cdp, sid, text) {
	if (text == null || text === "") throw new Error("text required");
	await cdp.send("Input.insertText", { text }, sid);
	return `Typed ${text.length} characters`;
}

async function loadAllStr(cdp, sid, selector, intervalMs = 1500) {
	if (!selector) throw new Error("CSS selector required");
	intervalMs = Math.min(
		Math.max(Number.parseInt(intervalMs, 10) || 1500, 100),
		30000,
	);
	let clicks = 0;
	const deadline = Date.now() + 5 * 60 * 1000;
	while (Date.now() < deadline) {
		const exists = await evalStr(
			cdp,
			sid,
			`!!document.querySelector(${JSON.stringify(selector)})`,
		);
		if (exists !== "true") break;
		const clickExpr = `
      (function() {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        el.click();
        return true;
      })()
    `;
		const clicked = await evalStr(cdp, sid, clickExpr);
		if (clicked !== "true") break;
		clicks++;
		await sleep(intervalMs);
	}
	return `Clicked "${selector}" ${clicks} time(s) until it disappeared`;
}

async function evalRawStr(cdp, sid, method, paramsJson) {
	if (!method) throw new Error('CDP method required (e.g. "DOM.getDocument")');
	let params = {};
	if (paramsJson) {
		try {
			params = JSON.parse(paramsJson);
		} catch {
			throw new Error(`Invalid JSON params: ${paramsJson}`);
		}
	}
	const result = await cdp.send(method, params, sid);
	return JSON.stringify(result, null, 2);
}

// ---------------------------------------------------------------------------
// Per-tab daemon
// ---------------------------------------------------------------------------

async function runDaemon(targetId) {
	const sp = sockPath(targetId);

	const cdp = new CDP();
	try {
		await cdp.connect(getWsUrl());
	} catch (e) {
		process.stderr.write(`Daemon: cannot connect to Chrome: ${e.message}\n`);
		process.exit(1);
	}

	let sessionId;
	try {
		const res = await cdp.send("Target.attachToTarget", {
			targetId,
			flatten: true,
		});
		sessionId = res.sessionId;
	} catch (e) {
		process.stderr.write(`Daemon: attach failed: ${e.message}\n`);
		cdp.close();
		process.exit(1);
	}

	let alive = true;
	// Session-owner pid (#96): the daemon is spawned detached from a
	// short-lived CLI, so process.ppid is useless. The pi host passes its
	// pid via PI_WEBAIO_SESSION_PID; poll it and exit within seconds of
	// owner death. Re-parented by later sessions' commands (see
	// handleCommand), so a reused daemon tracks its most recent owner.
	let ownerPid = _ownerPidFromEnv();
	let ownerTimer = null;
	function scheduleOwnerPoll() {
		if (!ownerPid) return;
		clearTimeout(ownerTimer);
		ownerTimer = setTimeout(() => {
			if (!alive) return;
			if (!_isPidAlive(ownerPid)) {
				process.stderr.write(
					`Daemon: session owner ${ownerPid} exited; shutting down\n`,
				);
				shutdown();
				return;
			}
			scheduleOwnerPoll();
		}, OWNER_POLL_INTERVAL_MS);
	}

	function shutdown() {
		if (!alive) return;
		alive = false;
		clearTimeout(ownerTimer);
		// Release the socket path and registry entry only while they still
		// name this daemon. A successor generation may have bound the path
		// and re-registered after we became unreachable. Two separate calls
		// would steal its live socket: the explicit unlinkSync below, AND
		// server.close() itself — Node removes the socket path on close for
		// unix-domain servers, keyed by path rather than by our (stale) fd —
		// so the close must be skipped too when we no longer own the path.
		// An unguarded predecessor shutdown otherwise cascades a respawn
		// every idle timeout (tla/CdpDaemon.tla I2).
		// Fail closed when ownership is unprovable: a stale socket left
		// behind is reaped by the next generation's startup unlink, and
		// listers already skip dead-pid entries — while stealing a live
		// successor has no such backstop. process.exit() still reaps our
		// own fds either way.
		if (_ownsRegistryEntry(targetId)) {
			server.close();
			try {
				unlinkSync(sp);
			} catch {}
			_removeDaemonRegistry(targetId);
		}
		cdp.close();
		process.exit(0);
	}

	cdp.onEvent("Target.targetDestroyed", (params) => {
		if (params.targetId === targetId) shutdown();
	});
	cdp.onEvent("Target.detachedFromTarget", (params) => {
		if (params.sessionId === sessionId) shutdown();
	});
	cdp.onClose(() => shutdown());
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);

	let idleTimer = setTimeout(shutdown, IDLE_TIMEOUT);
	function resetIdle() {
		clearTimeout(idleTimer);
		idleTimer = setTimeout(shutdown, IDLE_TIMEOUT);
	}

	async function handleCommand({ cmd, args, ownerPid: clientOwnerPid }) {
		resetIdle();
		// Re-parent: the session issuing a command is the daemon's current
		// owner. Session B reusing session A's daemon adopts B as owner, so
		// the daemon exits when its most recent user's session dies (#96).
		if (Number.isInteger(clientOwnerPid) && clientOwnerPid > 0) {
			if (clientOwnerPid !== ownerPid) {
				ownerPid = clientOwnerPid;
				_writeDaemonRegistry(targetId, ownerPid);
			}
			scheduleOwnerPoll();
		}
		try {
			let result;
			switch (cmd) {
				case "list": {
					const pages = await getPages(cdp);
					result = formatPageList(pages);
					break;
				}
				case "list_raw": {
					const pages = await getPages(cdp);
					result = JSON.stringify(pages);
					break;
				}
				case "snap":
				case "snapshot":
					result = await snapshotStr(cdp, sessionId, true);
					break;
				case "eval":
					result = await evalStr(cdp, sessionId, args[0]);
					break;
				case "shot":
				case "screenshot":
					result = await shotStr(cdp, sessionId, args[0]);
					break;
				case "html":
					result = await htmlStr(cdp, sessionId, args[0]);
					break;
				case "nav":
				case "navigate":
					result = await navStr(cdp, sessionId, args[0]);
					break;
				case "net":
				case "network":
					result = await netStr(cdp, sessionId);
					break;
				case "click":
					result = await clickStr(cdp, sessionId, args[0]);
					break;
				case "clickxy":
					result = await clickXyStr(cdp, sessionId, args[0], args[1]);
					break;
				case "type":
					result = await typeStr(cdp, sessionId, args[0]);
					break;
				case "loadall":
					result = await loadAllStr(
						cdp,
						sessionId,
						args[0],
						args[1] ? Number.parseInt(args[1], 10) : 1500,
					);
					break;
				case "evalraw":
					result = await evalRawStr(cdp, sessionId, args[0], args[1]);
					break;
				case "stop":
					return { ok: true, result: "", stopAfter: true };
				default:
					return { ok: false, error: `Unknown command: ${cmd}` };
			}
			return { ok: true, result: result ?? "" };
		} catch (e) {
			return { ok: false, error: e.message };
		}
	}

	const server = net.createServer((conn) => {
		let buf = "";
		conn.on("error", () => {});
		const writeResponse = (response) => {
			try {
				const payload = `${JSON.stringify(response)}\n`;
				if (response.stopAfter) conn.end(payload, shutdown);
				else conn.write(payload);
			} catch {
				// The client may have disconnected while CDP work was pending.
			}
		};
		conn.on("data", (chunk) => {
			buf += chunk.toString();
			const lines = buf.split("\n");
			buf = lines.pop();
			for (const line of lines) {
				if (!line.trim()) continue;
				let req;
				try {
					req = JSON.parse(line);
				} catch {
					writeResponse({ ok: false, error: "Invalid JSON request", id: null });
					continue;
				}
				void handleCommand(req).then(
					(res) => writeResponse({ ...res, id: req.id }),
					(error) =>
						writeResponse({
							ok: false,
							error: error instanceof Error ? error.message : String(error),
							id: req.id,
						}),
				);
			}
		});
	});

	try {
		unlinkSync(sp);
	} catch {}
	server.on("error", (error) => {
		process.stderr.write(`Daemon: listen failed: ${error.message}\n`);
		process.exit(1);
	});
	server.listen(sp, () => {
		_writeDaemonRegistry(targetId);
		scheduleOwnerPoll();
	});
}

// ---------------------------------------------------------------------------
// CLI ↔ daemon communication
// ---------------------------------------------------------------------------

function connectToSocket(sp) {
	return new Promise((resolve, reject) => {
		const conn = net.connect(sp);
		conn.on("connect", () => resolve(conn));
		conn.on("error", reject);
	});
}

async function getOrStartTabDaemon(targetId) {
	const sp = sockPath(targetId);
	try {
		return await connectToSocket(sp);
	} catch {}
	try {
		unlinkSync(sp);
	} catch {}

	const child = spawn(process.execPath, [process.argv[1], "_daemon", targetId], {
		detached: true,
		stdio: "ignore",
	});
	child.unref();

	for (let i = 0; i < DAEMON_CONNECT_RETRIES; i++) {
		await sleep(DAEMON_CONNECT_DELAY);
		try {
			return await connectToSocket(sp);
		} catch {}
	}
	throw new Error("Daemon failed to start — did you click Allow in Chrome?");
}

function sendCommand(conn, req) {
	return new Promise((resolve, reject) => {
		let buf = "";
		let settled = false;

		const cleanup = () => {
			conn.off("data", onData);
			conn.off("error", onError);
			conn.off("end", onEnd);
			conn.off("close", onClose);
		};

		const onData = (chunk) => {
			buf += chunk.toString();
			const idx = buf.indexOf("\n");
			if (idx === -1) return;
			let response;
			try {
				response = parseJson(buf.slice(0, idx), "daemon response");
			} catch (error) {
				onError(error);
				return;
			}
			settled = true;
			cleanup();
			resolve(response);
			try {
				conn.end();
			} catch {}
		};

		const onError = (error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		};

		const onEnd = () => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(new Error("Connection closed before response"));
		};

		const onClose = () => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(new Error("Connection closed before response"));
		};

		conn.on("data", onData);
		conn.on("error", onError);
		conn.on("end", onEnd);
		conn.on("close", onClose);
		req.id = 1;
		try {
			conn.write(`${JSON.stringify(req)}\n`);
		} catch (error) {
			onError(error instanceof Error ? error : new Error(String(error)));
		}
	});
}

async function findAnyDaemonSocket() {
	const daemons = await listDaemonSockets();
	return daemons[0]?.socketPath || null;
}

// ---------------------------------------------------------------------------
// Stop daemons
// ---------------------------------------------------------------------------

async function stopDaemons(targetPrefix) {
	const daemons = await listDaemonSockets();

	if (targetPrefix) {
		const targetId = resolvePrefix(
			targetPrefix,
			daemons.map((d) => d.targetId),
			"daemon",
		);
		const daemon = daemons.find((d) => d.targetId === targetId);
		try {
			const conn = await connectToSocket(daemon.socketPath);
			await sendCommand(conn, { cmd: "stop" });
		} catch {
			try {
				unlinkSync(daemon.socketPath);
			} catch {}
		}
		return;
	}

	for (const daemon of daemons) {
		try {
			const conn = await connectToSocket(daemon.socketPath);
			await sendCommand(conn, { cmd: "stop" });
		} catch {
			try {
				unlinkSync(daemon.socketPath);
			} catch {}
		}
	}
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const USAGE = `cdp - lightweight Chrome DevTools Protocol CLI (no Puppeteer)

Usage: cdp <command> [args]

  list                              List open pages (shows unique target prefixes)
  snap  <target>                    Accessibility tree snapshot
  eval  <target> <expr>             Evaluate JS expression
  shot  <target> [file]             Screenshot; prints coordinate mapping
  html  <target> [selector]         Get HTML (full page or CSS selector)
  nav   <target> <url>              Navigate to URL and wait for load completion
  net   <target>                    Network performance entries
  click   <target> <selector>       Click an element by CSS selector
  clickxy <target> <x> <y>          Click at CSS pixel coordinates
  type    <target> <text>           Type text at current focus
  loadall <target> <selector> [ms]  Repeatedly click a "load more" button
  evalraw <target> <method> [json]  Send a raw CDP command; returns JSON result
  stop  [target]                    Stop daemon(s)
`;

const NEEDS_TARGET = new Set([
	"snap",
	"snapshot",
	"eval",
	"shot",
	"screenshot",
	"html",
	"nav",
	"navigate",
	"net",
	"network",
	"click",
	"clickxy",
	"type",
	"loadall",
	"evalraw",
]);

async function main() {
	const [cmd, ...args] = process.argv.slice(2);

	if (cmd === "_daemon") {
		await runDaemon(args[0]);
		return;
	}

	if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
		console.log(USAGE);
		process.exit(0);
	}

	if (cmd === "list" || cmd === "ls") {
		let pages;
		const existingSock = await findAnyDaemonSocket();
		if (existingSock) {
			try {
				const conn = await connectToSocket(existingSock);
				const resp = await sendCommand(conn, { cmd: "list_raw" });
				if (resp.ok) pages = JSON.parse(resp.result);
			} catch {}
		}
		if (!pages) {
			const cdp = new CDP();
			await cdp.connect(getWsUrl());
			pages = await getPages(cdp);
			cdp.close();
		}
		writeFileSync(PAGES_CACHE, JSON.stringify(pages));
		console.log(formatPageList(pages));
		setTimeout(() => process.exit(0), 100);
		return;
	}

	if (cmd === "stop") {
		await stopDaemons(args[0]);
		return;
	}

	if (!NEEDS_TARGET.has(cmd)) {
		console.error(`Unknown command: ${cmd}\n`);
		console.log(USAGE);
		process.exit(1);
	}

	const targetPrefix = args[0];
	if (!targetPrefix) {
		console.error('Error: target ID required. Run "cdp list" first.');
		process.exit(1);
	}

	let targetId;
	const daemonTargetIds = (await listDaemonSockets()).map((d) => d.targetId);
	const daemonMatches = daemonTargetIds.filter((id) =>
		id.toUpperCase().startsWith(targetPrefix.toUpperCase()),
	);

	if (daemonMatches.length > 0) {
		targetId = resolvePrefix(targetPrefix, daemonTargetIds, "daemon");
	} else {
		if (!existsSync(PAGES_CACHE)) {
			console.error('No page list cached. Run "cdp list" first.');
			process.exit(1);
		}
		const pages = parseJson(
			readFileSync(PAGES_CACHE, "utf8"),
			"cached page list",
		);
		targetId = resolvePrefix(
			targetPrefix,
			pages.map((p) => p.targetId),
			"target",
			'Run "cdp list".',
		);
	}

	const conn = await getOrStartTabDaemon(targetId);
	const cmdArgs = args.slice(1);

	if (cmd === "eval") {
		const expr = cmdArgs.join(" ");
		if (!expr) {
			console.error("Error: expression required");
			process.exit(1);
		}
		cmdArgs[0] = expr;
	} else if (cmd === "type") {
		const text = cmdArgs.join(" ");
		if (!text) {
			console.error("Error: text required");
			process.exit(1);
		}
		cmdArgs[0] = text;
	} else if (cmd === "evalraw") {
		if (!cmdArgs[0]) {
			console.error("Error: CDP method required");
			process.exit(1);
		}
		if (cmdArgs.length > 2) cmdArgs[1] = cmdArgs.slice(1).join(" ");
	}

	if ((cmd === "nav" || cmd === "navigate") && !cmdArgs[0]) {
		console.error("Error: URL required");
		process.exit(1);
	}

	const response = await sendCommand(conn, {
		cmd,
		args: cmdArgs,
		// Session-owner coupling (#96): the CLI is a child of the extractor
		// (which is a child of the pi host), so its env carries the host's
		// PI_WEBAIO_SESSION_PID. Forward it so the daemon re-parents to the
		// session actually using it and exits when that session dies.
		ownerPid: _ownerPidFromEnv(),
	});

	if (response.ok) {
		if (response.result) console.log(response.result);
	} else {
		console.error("Error:", response.error);
		process.exitCode = 1;
	}
}

// Run main() only when executed directly — tests import this module for its
// exported helpers without triggering the CLI.
const _isMainEntry = (() => {
	try {
		return (
			Boolean(process.argv[1]) &&
			import.meta.url === pathToFileURL(process.argv[1]).href
		);
	} catch {
		return false;
	}
})();

if (_isMainEntry) {
	main().catch((e) => {
		console.error(e.message);
		process.exit(1);
	});
}

// Internal helpers exported for tests (tests/cdp-lifecycle.test.mjs).
export {
	CDP,
	sockPath,
	_isPidAlive,
	_ownerPidFromEnv,
	_daemonRegistryPath,
	_writeDaemonRegistry,
	_removeDaemonRegistry,
	_removeDaemonRegistryIfCurrent,
	_ownsRegistryEntry,
	_listDaemonSocketsFromRegistry,
	listDaemonSockets,
};
