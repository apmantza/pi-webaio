import { isGoogleRedirectUrl } from "./client-redirect.ts";
import { extractDomain } from "./domain.ts";
import { classifySourceType } from "./source-type.ts";
import type { SearchResult } from "./types.ts";

// ─── Result rendering (UX3 compact mode) ───────────────────────────
// The per-result rendering used to live inline in the websearch tool,
// which made it untestable offline. This pure helper renders just the
// numbered result list so compact vs default output can be asserted
// without touching the network or the TUI.

const MAX_SNIPPET_CHARS = 300;

/** One line, without the engine's "Read more" link text, cut at a word. */
export function tidySnippet(snippet: string | undefined): string {
	const text = (snippet ?? "")
		.replace(/\s+/g, " ")
		.replace(/(?:\s*(?:\.\.\.|…))?\s*Read more$/i, "…")
		.trim();
	if (text.length <= MAX_SNIPPET_CHARS) return text === "…" ? "" : text;
	// Text without spaces (Chinese, a long address) is cut where the limit falls.
	return `${text.slice(0, MAX_SNIPPET_CHARS).replace(/\s+\S{0,40}$/, "")}…`;
}

/**
 * Render the numbered result list portion of a search response (UX3).
 *
 * Default (`compact` false/omitted): bold title with its engines when several
 * agree, then the URL, then the snippet if there is one.
 *
 * Compact mode renders ONE line per result with just title + URL +
 * sourceType and no snippet body, for agents that are only scouting URLs
 * to fetch. The source type falls back to a fresh classification when a
 * result did not carry one (e.g. a Google-sourced result).
 */
export function renderSearchResults(
	results: SearchResult[],
	options: { compact?: boolean } = {},
): string {
	const compact = options.compact === true;
	return results
		.map((r, i) => {
			if (compact) {
				const sourceType =
					r.sourceType ??
					classifySourceType(r.domain || extractDomain(r.url) || "", r.title, r.url);
				return `${i + 1}. **${r.title}** — ${r.url} [${sourceType}]`;
			}
			// Only an opaque Google link needs its site named; other links show it.
			const domainTag =
				r.domain && isGoogleRedirectUrl(r.url) ? ` *(${r.domain})*` : "";
			const srcTag =
				r.sources && r.sources.length > 1 ? ` — ${r.sources.join("+")}` : "";
			return `${i + 1}. **${r.title}**${domainTag}${srcTag}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`;
		})
		.join("\n");
}
