/**
 * Keeps an error of ours that nobody caught from ending the host (issue #125).
 *
 * Node ends the process when a promise rejects without a handler or a timer
 * throws. Our searches, browsers and prefetches can settle after the tool call
 * that started them has returned, and pi must survive that.
 *
 * An error is ours when it was raised by work a tool call started, or directly
 * by our code. pi's own errors, and those of other extensions, are left alone:
 * they end the process as they would without us. Hiding them would keep a broken
 * pi running.
 *
 * Limits: interactive pi has an exception handler that exits before ours is
 * asked, so there we only hold back rejections. Our rethrow ends the process
 * also under `--unhandled-rejections=warn` and `none`, and after a host's
 * `once` listener, which Node has removed by the time we look. An installed
 * version of ours up to 1.2.0 still holds back every error.
 *
 * The first MAX_RECORDS errors are kept, later ones only counted. The first also
 * writes a line to stderr, so that it can be reported.
 */
import { insideCall } from "./call-context.ts";
import { debug } from "./debug.ts";
import { fileURLToPath } from "node:url";

export type CrashGuardKind = "unhandledRejection" | "uncaughtException";

export interface CrashRecord {
	kind: CrashGuardKind;
	message: string;
	/** Capped at MAX_STACK_CHARS so a pathological stack cannot balloon memory. */
	stack?: string;
	at: number;
}

/** Events that keep full detail before collapsing into the counter. */
const MAX_RECORDS = 5;
/** Per-record stack cap (bounded along both axes: count and size). */
const MAX_STACK_CHARS = 2000;

interface CrashGuardState {
	records: CrashRecord[];
	suppressed: number;
}

const state: CrashGuardState = {
	records: [],
	suppressed: 0,
};

function describe(error: unknown): { message: string; stack?: string } {
	if (error instanceof Error) {
		return {
			message: error.message,
			stack: error.stack?.slice(0, MAX_STACK_CHARS),
		};
	}
	return { message: String(error) };
}

function record(kind: CrashGuardKind, error: unknown): void {
	// The guard must never become the crash it guards against: the whole body
	// is defensive because it runs in the two contexts where arbitrary state
	// corruption is already assumed.
	try {
		const { message, stack } = describe(error);
		if (state.records.length < MAX_RECORDS) {
			state.records.push({ kind, message, stack, at: Date.now() });
			if (state.records.length === 1) {
				try {
					process.stderr.write(
						`[pi-webaio:crash-guard] suppressed a fatal process error (${kind}): ${message} — the process goes on; set PI_WEBAIO_DEBUG=1 to trace\n`,
					);
				} catch {
					// stderr may be closed or redirected; survival matters more.
				}
			}
		} else {
			state.suppressed += 1;
		}
		debug("crash-guard", kind, message, stack ?? "(no stack)");
	} catch {
		// Intentionally ignored: recording must never throw.
	}
}

const OUR_CODE = new URL(".", import.meta.url).href;
const OUR_PATHS = [OUR_CODE, fileURLToPath(OUR_CODE)];
/** A stack frame of Node (`node:fs`) or of the language (`JSON.parse`). */
const BUILT_IN = /node:|<anonymous>\)$/;

function isOurs(error: unknown): boolean {
	if (insideCall()) return true;
	if (!(error instanceof Error) || typeof error.stack !== "string") return false;
	// The code that raised it. Ours further down only called that code, as with
	// pi's progress callback; and the message may quote any path.
	const raisedAt = error.stack
		.split("\n")
		.find((line) => line.startsWith("    at ") && !BUILT_IN.test(line));
	return OUR_PATHS.some((path) => raisedAt?.includes(path));
}

/**
 * One guard serves the process: pi can load this module twice (a global and a
 * project install), and two guards would each leave a foreign error to the other.
 * Each copy adds its own test, because each knows only its own calls.
 */
const SHARED = Symbol.for("pi-webaio.crash-guard");
type Shared = typeof globalThis & {
	[SHARED]?: Set<(error: unknown) => boolean>;
};

/**
 * Install the guard; a second call does nothing. A program that is all ours,
 * like the MCP server, sets `ownsProcess` to survive every error.
 */
export function installCrashGuard({ ownsProcess = false } = {}): void {
	const isOwn = ownsProcess ? () => true : isOurs;
	const shared = (globalThis as Shared)[SHARED];
	if (shared) {
		shared.add(isOwn);
		return;
	}
	const tests = new Set([isOwn]);
	(globalThis as Shared)[SHARED] = tests;
	const isHeldBack = (error: unknown) => [...tests].some((test) => test(error));

	// Node does nothing by itself once there is a listener. If we are the only
	// one, do for a foreign error what Node would have done without us.
	const onRejection = (reason: unknown): void => {
		if (isHeldBack(reason)) {
			record("unhandledRejection", reason);
		} else if (process.listenerCount("unhandledRejection") === 1) {
			throw reason;
		}
	};
	const onException = (error: unknown): void => {
		if (isHeldBack(error)) {
			record("uncaughtException", error);
		} else if (process.listenerCount("uncaughtException") === 1) {
			// Throwing here would exit with another code and message.
			process.off("uncaughtException", onException);
			process.nextTick(() => {
				throw error;
			});
		}
	};
	process.on("unhandledRejection", onRejection);
	process.on("uncaughtException", onException);
}

/** Snapshot of the records captured so far (bounded; test/diagnostic seam). */
export function crashGuardRecords(): readonly CrashRecord[] {
	return state.records;
}

/** Events dropped after the record cap (bounded; test/diagnostic seam). */
export function crashGuardSuppressedCount(): number {
	return state.suppressed;
}

/** Test seam: clear captured records/counter without touching the handlers. */
export function resetCrashGuardForTests(): void {
	state.records = [];
	state.suppressed = 0;
}
