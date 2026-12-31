/**
 * pi-webaio SDK — the single shared tool runtime for the pi extension, the MCP
 * server, and the CLI.
 *
 * This module is the "everything-as-an-SDK" surface: it exposes all eight
 * aio-* tools as callable functions with the exact same business logic the pi
 * extension runs (no forking). The three surfaces differ only in how they
 * invoke `runTool` / render the returned text:
 *
 *   - pi extension  → registerLazyTools (lazy registration + TUI renderers)
 *   - MCP server    → runTool() wrapped in the MCP JSON-RPC protocol
 *   - CLI           → runTool() behind an argv parser
 *
 * Token economy is inherited, not re-engineered: `runTool` returns the execute
 * output text verbatim, and every tool's execute already shapes it (frugal
 * preview over long webfetch content, answer mode via `query`, `budgetTokens`
 * hard caps, `compact` search lines, `outline` mode). Consumers wanting a
 * tighter budget pass the same params they would to the pi extension.
 *
 * Startup is lazy: tool implementation graphs are imported only on first
 * `runTool`/`listTools` call, and `initRuntime()` warms the session caches and
 * user-defined verticals (parity with the pi extension's startup path).
 */
import {
	lazyTools,
	loadRegisteredTool,
	LAZY_TOOL_NAMES,
} from "./tools/lazy.ts";
import type { RegisteredTool, ToolAnnotations } from "./tools/lazy.ts";
import {
	runInCallContext,
	type CallPolicy,
	type ProviderTransport,
} from "./call-context.ts";
import {
	OUTPUT_SCHEMAS,
	type ToolName,
	type ToolOutputs,
} from "./tools/output-schemas.ts";
import type { ToolParams } from "./tools/params.ts";
import { failed, toolErrorFrom } from "./tools/tool-result.ts";

// ─── Runtime state ──────────────────────────────────────────────────────────
// Caches are warmed once (idempotent); tool modules are loaded + captured once
// per name on first use. `_loading` separates the in-flight promise from the
// resolved runtime so a failure is retryable on the next call.

let _ready: Promise<void> | undefined;
const _runtimes = new Map<string, RegisteredTool>();
const _loading = new Map<string, Promise<RegisteredTool>>();

export interface RunToolResult {
	/** The token-shaped execute output — identical to what the pi TUI renders. */
	text: string;
	/** Structured metadata (results, sources, stats, hashes, …) when the tool emits it. */
	details: Record<string, unknown> | undefined;
}

export interface RunToolOptions {
	/** Cancels the call: it rejects at once and the work below it stops. */
	signal?: AbortSignal;
	onUpdate?: (update: unknown) => void;
	/**
	 * Sends requests to the keyed providers for the tool, adding the key. With
	 * one set, keys on this machine are ignored.
	 */
	providers?: ProviderTransport;
	/** Limits this call must keep. */
	policy?: CallPolicy;
	/** Where relative paths start (research bundles, a `goggles` file). Default: the program's directory. */
	cwd?: string;
}

export interface CallToolResult<N extends ToolName> {
	/** The same text `runTool` returns. */
	text: string;
	/** The typed result. Check `ok` first; on failure `error` says why. */
	result: ToolOutputs[N];
	details: Record<string, unknown> | undefined;
}

export interface ToolInfo {
	name: string;
	label: string;
	description: string;
	promptSnippet: string;
	promptGuidelines: string[];
	/** What a call does to its surroundings, as MCP and pi describe it. */
	annotations: ToolAnnotations;
	/** Clean JSON Schema (no TypeBox $schema/$id metadata). */
	parameters: Record<string, unknown>;
	/** JSON Schema of the typed result `callTool` returns. */
	outputSchema: Record<string, unknown>;
}

/**
 * Warm the session caches and load user-defined vertical extractors, exactly
 * as the pi extension does at startup. Idempotent — safe to call repeatedly.
 */
export async function initRuntime(): Promise<void> {
	_ready ??= (async () => {
		// Loaded here, not at import: a host may still choose the cache directory
		// (`PI_WEBAIO_CACHE_DIR`), which these modules read once as they load.
		const [store, { initUserExtractors }] = await Promise.all([
			import("./session-store.ts"),
			import("./verticals/registry.ts"),
		]);
		await Promise.all([
			store.loadSearchCacheFromDisk(),
			store.loadContentCacheFromDisk(),
		]);
		await initUserExtractors();
		setInterval(
			store.cleanupSessionCache,
			store.SESSION_CACHE_CLEANUP_MS,
		).unref();
	})();
	return _ready;
}

async function loadTool(name: string): Promise<RegisteredTool> {
	await initRuntime();
	const cached = _runtimes.get(name);
	if (cached) return cached;
	let pending = _loading.get(name);
	if (!pending) {
		const def = lazyTools.find((t) => t.name === name);
		if (!def) throw new Error(`Unknown tool: ${name}`);
		pending = loadRegisteredTool(def.load)
			.then((tool) => {
				_runtimes.set(name, tool);
				return tool;
			})
			// A failed load must not be what every later call gets.
			.finally(() => _loading.delete(name));
		_loading.set(name, pending);
	}
	return pending;
}

/** Enumerate all eight tools with their metadata and clean JSON schemas. */
export function listTools(): ToolInfo[] {
	return lazyTools.map((t) => ({
		name: t.name,
		label: t.label,
		description: t.description,
		promptSnippet: t.promptSnippet,
		promptGuidelines: t.promptGuidelines,
		annotations: t.annotations,
		parameters: t.parameters,
		outputSchema: OUTPUT_SCHEMAS[t.name],
	}));
}

/** Clean JSON Schema for a single tool, or undefined if the name is unknown. */
export function getToolSchema(name: string): Record<string, unknown> | undefined {
	const t = lazyTools.find((t) => t.name === name);
	return t?.parameters;
}

export function isTool(name: string): name is ToolName {
	return lazyTools.some((t) => t.name === name);
}

async function execute(
	name: string,
	params: object,
	opts: RunToolOptions,
): Promise<unknown> {
	const tool = await loadTool(name);
	// Imported here: only a call needs the schema compiler.
	const { validParams } = await import("./tools/validate-params.ts");
	const valid = validParams(tool.name as ToolName, params);
	return runInCallContext(
		{ providers: opts.providers, policy: opts.policy, cwd: opts.cwd },
		() =>
			tool.execute(
				`sdk-${Date.now()}-${Math.random().toString(36).slice(2)}`,
				valid,
				opts.signal,
				opts.onUpdate,
			),
	);
}

function firstText(result: unknown): string {
	const content = (result as { content?: unknown }).content;
	if (!Array.isArray(content)) return "";
	const first = content.find(
		(item): item is { text: string } =>
			Boolean(item) &&
			typeof item === "object" &&
			typeof (item as { text?: unknown }).text === "string",
	);
	return first?.text ?? "";
}

/**
 * Run a tool by name with the given params, returning the token-shaped text
 * result plus structured details. Throws on unknown tool or tool error.
 */
export async function runTool(
	name: string,
	params: Record<string, unknown>,
	opts: RunToolOptions = {},
): Promise<RunToolResult> {
	const result = await execute(name, params, opts);
	return {
		text: firstText(result),
		details: (result as { details?: Record<string, unknown> }).details,
	};
}

/**
 * Run a tool and return the full execute result (content array + details) for
 * programmatic consumers that need more than the shaped text.
 */
export async function runToolFull(
	name: string,
	params: Record<string, unknown>,
	opts: RunToolOptions = {},
): Promise<unknown> {
	return execute(name, params, opts);
}

/**
 * Run a tool and get its typed result. A tool failure, a cancelled call and a
 * refused one all come back as `result.ok === false` with a code; only a name
 * that is not a tool throws.
 */
export async function callTool<N extends ToolName>(
	name: N,
	params: ToolParams[N],
	opts: RunToolOptions = {},
): Promise<CallToolResult<N>> {
	if (!isTool(name)) throw new Error(`Unknown tool: ${name}`);
	try {
		const full = (await execute(name, params, opts)) as {
			structuredContent?: ToolOutputs[N];
			details?: Record<string, unknown>;
		};
		if (!full.structuredContent) {
			throw new Error(`${name} returned no typed result`);
		}
		return {
			text: firstText(full),
			result: full.structuredContent,
			details: full.details,
		};
	} catch (err) {
		const error = toolErrorFrom(err);
		return {
			text: error.message,
			result: failed(name, error).structuredContent as ToolOutputs[N],
			details: undefined,
		};
	}
}

export { LAZY_TOOL_NAMES };
/**
 * Close the browser processes kept between calls. Until then they keep a Node
 * program running; a later call that needs one starts it again.
 */
export { closeBrowsers as closeBrowser } from "./browser-lifetime.ts";
export type {
	CallPolicy,
	ProviderId,
	ProviderRequest,
	ProviderResponse,
	ProviderTransport,
} from "./call-context.ts";
export type { ToolName, ToolOutputs } from "./tools/output-schemas.ts";
export type { ToolError, ToolErrorCode } from "./tools/tool-result.ts";
export type * from "./tools/params.ts";
