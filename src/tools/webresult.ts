import { contentBudget, failed, succeeded } from "./tool-result.ts";
import { TOOL_METADATA } from "./lazy.ts";
import type {
	AgentToolResult,
	ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { getResult, listResults } from "../storage.ts";

export function registerWebresultTool(pi: ExtensionAPI): void {
	pi.registerTool({
		...TOOL_METADATA["aio-webresult"],
		async execute(_toolCallId, params): Promise<AgentToolResult<unknown>> {
			const stored = await getResult(params.id);
			if (!stored) {
				const recent = await listResults(undefined, 5);
				return {
					content: [
						{
							type: "text",
							text: `No result found for ID: ${params.id}\n\nRecent results:\n${recent.map((r) => `  - ${r.id}: ${r.url} (${r.source})`).join("\n") || "  (none)"}`,
						},
					],
					details: undefined,
					...failed(
						"aio-webresult",
						{
							code: "not_found",
							message: `No result found for ID: ${params.id}`,
							retryable: false,
						},
						{
							id: params.id,
							recent: recent.map(({ id, url, source }) => ({
								id,
								url,
								tool: source,
							})),
						},
					),
				};
			}
			const text = [
				`Retrieved result ${stored.id}`,
				`URL: ${stored.url}`,
				`Tool: ${stored.source}`,
				`Length: ${stored.content.length} chars`,
				"\n---\n",
				stored.content.length > 50000
					? stored.content.slice(0, 50000) + "\n\n[... truncated]"
					: stored.content,
			].join("\n");
			return {
				content: [{ type: "text", text }],
				details: {
					id: stored.id,
					url: stored.url,
					tool: stored.source,
					timestamp: stored.createdAt,
					length: stored.content.length,
				},
				...succeeded("aio-webresult", {
					id: stored.id,
					url: stored.url,
					tool: stored.source,
					...contentBudget()(stored.content),
				}),
			};
		},
	});
}
