/**
 * MCP stdio server adapter for pi-webaio.
 *
 * Exposes all eight aio-* tools to any MCP client (Claude Code, Claude Desktop, etc.)
 * without requiring the pi coding-agent runtime. All tool logic is shared with the
 * pi extension via the SDK runtime (src/sdk.ts) — no forking of business logic.
 *
 * stdout is the MCP protocol channel. All diagnostics go to stderr.
 */
import { createRequire } from "node:module";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
	ListToolsRequestSchema,
	CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { initRuntime, isTool, listTools, runToolFull, type ToolInfo } from "./sdk.ts";
import { endBrowsers } from "./browser-lifetime.ts";
import { redactSecrets } from "./redact.ts";
import { installCrashGuard } from "./crash-guard.ts";

// Same last-resort net as the pi extension entry (issue #125): the MCP server
// is a long-lived host process whose tool lanes also settle in the
// background; a stray late rejection must not terminate it mid-session.
installCrashGuard();

// ─── Tool runtime ───────────────────────────────────────────────────────────
// The MCP adapter is a thin JSON-RPC wrapper over the shared SDK runtime
// (src/sdk.ts): it enumerates tools via listTools() and dispatches calls via
// runToolFull(), so the exact business logic the pi extension runs is reused
// with no forking. Tool modules are loaded lazily on first call, and
// initRuntime() warms the session caches AND user-defined verticals — the
// pi-extension startup parity this adapter previously skipped.

/**
 * Strip TypeBox-specific metadata and Symbol keys from a schema object so
 * MCP clients receive clean JSON Schema. We only remove `$schema` and
 * `$id` at the root — other keywords (title, description, default, minimum,
 * etc.) are useful and preserved.
 */
function sanitizeJsonSchema(
	schema: Record<string, unknown>,
): Record<string, unknown> {
	const cleaned: Record<string, unknown> = {};
	for (const key of Object.keys(schema)) {
		if (key === "$schema" || key === "$id") continue;
		const value = schema[key];
		if (value !== null && typeof value === "object" && !Array.isArray(value)) {
			cleaned[key] = sanitizeJsonSchema(value as Record<string, unknown>);
		} else if (Array.isArray(value)) {
			cleaned[key] = value.map((v) =>
				v !== null && typeof v === "object"
					? sanitizeJsonSchema(v as Record<string, unknown>)
					: v,
			);
		} else {
			cleaned[key] = value;
		}
	}
	return cleaned;
}

/**
 * Read the package version for serverInfo. The compiled file lives at
 * dist/src/mcp-server.js (two levels below the root) while the source lives at
 * src/mcp-server.ts (one level), so try both relative locations.
 */
function readPackageVersion(): string {
	const req = createRequire(import.meta.url);
	for (const rel of ["../package.json", "../../package.json"]) {
		try {
			const pkg = req(rel) as { name?: string; version?: string };
			if (pkg.name === "pi-webaio" && typeof pkg.version === "string") {
				return pkg.version;
			}
		} catch {
			// try next location
		}
	}
	return "0.0.0";
}

/**
 * What pi puts in its system prompt, for the client to put in its own. MCP has no
 * per-tool place for it.
 */
function instructionsOf(tools: ToolInfo[]): string {
	return tools.flatMap((t) => t.promptGuidelines).join("\n");
}

/**
 * Turns a tool's updates into MCP progress. The protocol wants a number that grows
 * with each message, so spinner ticks and updates that count nothing are left out.
 */
function progressReporter(
	send: (progress: { progress: number; total: number; message?: string }) => void,
): (update: unknown) => void {
	let last = 0;
	return (update) => {
		const { content, details } = update as {
			content?: Array<{ text?: string }>;
			details?: Record<string, unknown>;
		};
		const { ok, err, completed, total, items } = details ?? {};
		const done =
			typeof ok === "number" && typeof err === "number" ? ok + err : completed;
		const of = typeof total === "number" ? total : Array.isArray(items) ? items.length : undefined;
		if (typeof done !== "number" || of === undefined || done <= last) return;
		last = done;
		const message = content?.[0]?.text?.split("\n", 1)[0];
		send({ progress: done, total: of, ...(message ? { message: redactSecrets(message) } : {}) });
	};
}

// ─── MCP server ────────────────────────────────────────────────────────────

export async function startMcpServer(): Promise<void> {
	// Shared SDK runtime startup — warms session caches AND loads user-defined
	// verticals (the pi-extension parity this adapter previously skipped).
	await initRuntime();

	const infos = listTools();
	const typed = process.env.PI_WEBAIO_MCP_STRUCTURED === "1";
	const tools = infos.map((t) => ({
		name: t.name,
		description: t.description,
		inputSchema: sanitizeJsonSchema(t.parameters),
		annotations: { title: t.label, ...t.annotations },
		...(typed ? { outputSchema: t.outputSchema } : {}),
	}));

	const server = new Server(
		{ name: "pi-webaio", version: readPackageVersion() },
		{ capabilities: { tools: {} }, instructions: instructionsOf(infos) },
	);

	// tools/list — enumerate all eight tools with their JSON Schema.
	server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

	// tools/call — dispatch to the matching tool's execute function.
	server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
		const name = request.params.name;
		if (!isTool(name)) {
			return {
				isError: true,
				content: [{ type: "text", text: `Unknown tool: ${name}` }],
			};
		}

		const params = request.params.arguments ?? {};

		try {
			const token = request.params._meta?.progressToken;
			const result = (await runToolFull(name, params, {
				signal: extra.signal,
				...(token === undefined
					? {}
					: {
							onUpdate: progressReporter((progress) => {
								extra
									.sendNotification({
										method: "notifications/progress",
										params: { progressToken: token, ...progress },
									})
									.catch(() => {}); // the client is gone; the call ends with it
							}),
						}),
			})) as {
				content: Array<{ type: "text"; text: string }>;
				isError?: boolean;
				structuredContent?: Record<string, unknown>;
			};
			return {
				content: result.content,
				...(result.isError ? { isError: true } : {}),
				...(typed && result.structuredContent
					? { structuredContent: result.structuredContent }
					: {}),
			};
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : String(err);
			// Sanitization parity with the pi-extension path: fetch-error.ts /
			// render-result.ts run redactSecrets() over error messages so a
			// credential echoed in a thrown error never reaches the agent. The
			// MCP path must do the same, or it would leak secrets the TUI path
			// masks. redactSecrets is idempotent and non-destructive to
			// secret-free text.
			return {
				isError: true,
				content: [
					{ type: "text", text: redactSecrets(`Tool error (${name}): ${msg}`) },
				],
			};
		}
	});

	// The transport does not notice that its client left. Closing the server
	// cancels the calls still running; a warm browser would keep the process up.
	server.onclose = () => {
		void endBrowsers();
	};
	process.stdin.once("end", () => {
		server.close().catch(() => {});
	});

	const transport = new StdioServerTransport();
	await server.connect(transport);
	// Server now runs until stdin closes — do not print anything to stdout.
}
