// aio-websearch with `source`: one platform's own index instead of the open web.

import {
	renderVerticalSearchResults,
	type runVerticalSearch,
	type VerticalSearchSource,
	type VerticalSearchType,
} from "../verticals/search-providers.ts";
import { failed, succeeded, type ToolOutcome } from "./tool-result.ts";
import { hostnameOf, type SearchRow } from "./websearch-output.ts";

/** Search one platform. It needs no browser and none of the web search's time limits. */
export async function runVerticalSearchMode(
	impl: typeof runVerticalSearch,
	source: VerticalSearchSource,
	query: string,
	options: {
		max: number;
		type?: VerticalSearchType;
		subreddit?: string;
		compact: boolean;
		signal?: AbortSignal;
	},
): Promise<
	{
		content: { type: "text"; text: string }[];
		details: Record<string, unknown>;
	} & ToolOutcome
> {
	const vertical = await impl(source, query, {
		max: options.max,
		type: options.type,
		subreddit: options.subreddit,
		signal: options.signal,
	});
	const text = renderVerticalSearchResults(vertical, {
		compact: options.compact,
		query,
	});
	return {
		content: [{ type: "text" as const, text }],
		details: {
			query,
			source,
			type: options.type,
			subreddit: options.subreddit,
			ok: vertical.ok,
			coverage: vertical.coverage,
			backend: vertical.backend,
			itemCount: vertical.items.length,
			// The TUI renderer counts/renders `details.results` (same shape
			// as the cross-engine path). Omitting it made every vertical
			// search display "0 results" in the TUI while the markdown
			// content listed real items (2026-12-14).
			results: vertical.items.map((item) => ({
				title: item.title,
				url: item.url,
				snippet: item.snippet,
				domain:
					typeof item.meta?.domain === "string"
						? item.meta.domain
						: hostnameOf(item.url),
			})),
			caveat: vertical.caveat,
			error: vertical.error,
		},
		...verticalOutput(query, source, vertical),
	};
}

function verticalOutput(
	query: string,
	source: VerticalSearchSource,
	vertical: Awaited<ReturnType<typeof runVerticalSearch>>,
) {
	const fields = {
		query,
		source,
		coverage: vertical.coverage,
		backend: vertical.backend,
		caveat: vertical.caveat,
		results: vertical.items.map(
			(item): SearchRow => ({
				title: item.title,
				url: item.url,
				snippet: item.snippet ?? "",
				domain: hostnameOf(item.url),
				metadata: item.meta,
			}),
		),
	};
	return vertical.ok || vertical.empty
		? succeeded("aio-websearch", fields)
		: failed(
				"aio-websearch",
				{
					code: "search_unavailable",
					message: vertical.error ?? `${source} search failed`,
					retryable: true,
				},
				fields,
			);
}
