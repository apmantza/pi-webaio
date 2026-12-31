/**
 * What every tool call goes through and what it hands back.
 *
 * `runToolCall` is the one place a call's signal and policy are applied, so the
 * pi extension, the MCP server, the CLI and the SDK cannot differ. The result
 * helpers give each tool's typed `structuredContent` its shared shape: `ok`,
 * and on failure `error` with a stable code.
 */
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import {
	CallAbortedError,
	callAborted,
	paywallBypassAllowed,
	raceAbort,
	runInCallContext,
	throwIfAborted,
} from "../call-context.ts";
import { redactSecrets } from "../redact.ts";
import {
	classifyError,
	type FetchError,
	type FetchErrorCode,
} from "./fetch-error.ts";
import type { ToolOutputs, ToolName } from "./output-schemas.ts";

export type ToolErrorCode =
	| FetchErrorCode
	/** No engine could answer; an engine that answered "nothing" is not this. */
	| "search_unavailable"
	/** The host's policy forbids what the call asked for. */
	| "policy_blocked"
	/** Research ran, but not one source could be read. */
	| "no_sources"
	/** The tool itself broke; nothing more precise is known. */
	| "tool_error";

export interface ToolError {
	code: ToolErrorCode;
	message: string;
	retryable: boolean;
}

type Execute = (
	toolCallId: string,
	params: unknown,
	signal?: AbortSignal,
	onUpdate?: (update: AgentToolResult<unknown>) => void,
) => Promise<AgentToolResult<unknown>>;

/** The caller passed arguments the tool does not take. */
export class InvalidArgumentsError extends Error {
	readonly code = "invalid_option";
	constructor(message: string) {
		super(message);
		this.name = "InvalidArgumentsError";
	}
}

/** The most page text one call hands to a script, across all its pages. */
const MAX_CONTENT_BYTES = 1024 * 1024;

export class PolicyBlockedError extends Error {
	readonly code = "policy_blocked";
	constructor(message: string) {
		super(message);
		this.name = "PolicyBlockedError";
	}
}

function enforcePolicy(params: unknown): void {
	const { bypass, bypassStrategies } = (params ?? {}) as {
		bypass?: unknown;
		bypassStrategies?: unknown;
	};
	const asksForBypass =
		Boolean(bypass) ||
		(Array.isArray(bypassStrategies) && bypassStrategies.length > 0);
	if (asksForBypass && !paywallBypassAllowed()) {
		throw new PolicyBlockedError(
			"Paywall bypass is turned off by the host for this call.",
		);
	}
}

/**
 * Run a tool's `execute` for one call. A cancelled call always rejects with
 * the same error, at once, whatever the tool was doing. `aio-webpull` is the
 * exception: it stops by itself and returns the pages it already saved.
 */
export function runToolCall(name: string, execute: Execute): Execute {
	return (toolCallId, params, signal, onUpdate) =>
		runInCallContext({ signal }, async () => {
			throwIfAborted();
			enforcePolicy(params);
			const report =
				onUpdate &&
				((update: AgentToolResult<unknown>) => {
					if (!callAborted()) onUpdate(update);
				});
			const work = execute(toolCallId, params, signal, report);
			try {
				return plainResult(
					await (name === "aio-webpull" ? work : raceAbort(work)),
				);
			} catch (err) {
				if (callAborted()) throw new CallAbortedError();
				// Hosts print a thrown value with `String(err)`, which turns a plain
				// FetchError into "[object Object]". As an Error it keeps its fields.
				if (isFetchError(err) && !(err instanceof Error)) {
					throw Object.assign(new Error(err.message), err);
				}
				throw err;
			}
		});
}

/**
 * Reduce the typed result to plain JSON: pi's code mode, an MCP client and a
 * plugin host all pass it on as JSON, and an `undefined` field fails there.
 */
function plainResult(
	result: AgentToolResult<unknown>,
): AgentToolResult<unknown> {
	const typed = result?.structuredContent;
	return typed === undefined
		? result
		: { ...result, structuredContent: JSON.parse(JSON.stringify(typed)) };
}

/** The frozen object `createFetchError` builds, which some layers throw. */
function isFetchError(err: unknown): err is FetchError {
	const e = err as Partial<FetchError> | null | undefined;
	return (
		typeof e === "object" &&
		typeof e?.code === "string" &&
		typeof e.phase === "string" &&
		typeof e.retryable === "boolean"
	);
}

/** Describe anything a tool threw. */
export function toolErrorFrom(err: unknown): ToolError {
	if (isFetchError(err)) {
		const { code, message, retryable } = err;
		return { code, message: redactSecrets(message), retryable };
	}
	const message = redactSecrets(
		err instanceof Error ? err.message : String(err),
	);
	if (err instanceof PolicyBlockedError) {
		return { code: "policy_blocked", message, retryable: false };
	}
	if (err instanceof InvalidArgumentsError) {
		return { code: "invalid_option", message, retryable: false };
	}
	const { code, retryable } = classifyError(err, { url: "" });
	return code === "unknown"
		? { code: "tool_error", message, retryable: false }
		: { code, message, retryable };
}

/** `runToolCall` makes it plain JSON before any host sees it. */
type Structured = AgentToolResult<unknown>["structuredContent"];
type Fields<N extends ToolName> = Omit<ToolOutputs[N], "ok" | "error">;

/** Typed output of a call that worked. */
export function succeeded<N extends ToolName>(_tool: N, fields: Fields<N>) {
	return { structuredContent: { ok: true, ...fields } as Structured };
}

/** Typed output of a call that failed as a whole, flagged as an error. */
export function failed<N extends ToolName>(
	_tool: N,
	error: ToolError,
	fields: Fields<N> = {} as Fields<N>,
) {
	return {
		isError: true,
		structuredContent: { ok: false, error, ...fields } as Structured,
	};
}

/**
 * What `succeeded()` and `failed()` make. Name it as the return type of an
 * exported function: the inferred type refers to a package that a linked install
 * keeps elsewhere, and the build then fails (TS2883).
 */
export type ToolOutcome = ReturnType<typeof succeeded> | ReturnType<typeof failed>;

/** Hands out page text until the call's limit is used up. */
export function contentBudget(limit = MAX_CONTENT_BYTES) {
	let left = limit;
	return (text: string): { content: string; truncated: boolean } => {
		const bytes = Buffer.from(text, "utf8");
		if (bytes.length <= left) {
			left -= bytes.length;
			return { content: text, truncated: false };
		}
		// Step back to a character boundary: continuation bytes are 10xxxxxx.
		let end = left;
		while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
		left = 0;
		return { content: bytes.toString("utf8", 0, end), truncated: true };
	};
}
