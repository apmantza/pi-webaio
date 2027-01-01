// ─── Per-engine status (observability P2/P5) ───────────────────────
// `searchWeb` historically returned only result counts, so a down,
// rate-limited, or cooled-down engine was indistinguishable from one that
// legitimately found nothing — the TUI drops any engine with a zero count.
// This map records *why* each engine contributed what it did (plus the
// already-measured latency, P5) so callers can surface a compact note instead
// of a silent zero.

type EngineId =
	| "ddg"
	| "brave"
	| "yahoo"
	| "bing"
	| "reddit"
	| "tinyfish"
	| "firecrawl"
	| "parallel";

/**
 * Outcome of a single engine in one search round. `http_<code>` covers any
 * non-quota HTTP ≥ 400 (e.g. `http_429`, `http_503`).
 */
export type EngineStatus =
	| "ok"
	| "empty"
	| "quota"
	| "cooled_down"
	| "error"
	| "timeout"
	| "disabled"
	| `http_${number}`;

interface EngineStatusEntry {
	/** Number of results this engine contributed (0 when it failed/skipped). */
	count: number;
	status: EngineStatus;
	/** Wall time for this engine's request, in milliseconds (P5). */
	latencyMs: number;
}

export type EngineStatusMap = Record<EngineId, EngineStatusEntry>;

const ENGINE_DISPLAY_NAMES: Record<EngineId, string> = {
	ddg: "DDG",
	brave: "Brave",
	yahoo: "Yahoo",
	bing: "Bing",
	reddit: "Reddit",
	tinyfish: "TinyFish",
	firecrawl: "FireCrawl",
	parallel: "Parallel",
};

const ENGINE_IDS: readonly EngineId[] = [
	"ddg",
	"brave",
	"yahoo",
	"bing",
	"reddit",
	"tinyfish",
	"firecrawl",
	"parallel",
];

/**
 * A single engine's observed outcome, as collected by `searchWeb`. `httpStatus`
 * is null when no usable response arrived (network error / cooled-down skip);
 * `skipReason` carries the pre-response cause when one applies.
 */
export interface EngineOutcome {
	id: EngineId;
	httpStatus: number | null;
	count: number;
	latencyMs: number;
	/** True when the response body looked like a quota/rate-limit error. */
	quota?: boolean;
	skipReason?: "cooled_down" | "error" | "disabled" | "timeout";
}

/** Reduce one engine outcome to its coarse status label. */
export function classifyEngineStatus(outcome: EngineOutcome): EngineStatus {
	if (outcome.skipReason) return outcome.skipReason;
	if (outcome.httpStatus !== null && outcome.httpStatus >= 400) {
		return outcome.quota ? "quota" : `http_${outcome.httpStatus}`;
	}
	return outcome.count > 0 ? "ok" : "empty";
}

/**
 * Build the full four-engine status map from a list of outcomes. Engines with
 * no outcome (not attempted, e.g. a cache-served search) default to
 * `disabled` so the map shape is always complete.
 */
export function buildEngineStatusMap(
	outcomes: EngineOutcome[],
): EngineStatusMap {
	const map = {} as EngineStatusMap;
	for (const id of ENGINE_IDS) {
		map[id] = { count: 0, status: "disabled", latencyMs: 0 };
	}
	for (const o of outcomes) {
		map[o.id] = {
			count: o.count,
			status: classifyEngineStatus(o),
			latencyMs: o.latencyMs,
		};
	}
	return map;
}

/** Format a latency in milliseconds as a compact `1.2s` / `340ms` string. */
export function formatEngineLatency(ms: number): string {
	return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

/** Human-readable reason for a non-ok engine status. */
export function describeEngineStatus(status: EngineStatus): string {
	switch (status) {
		case "ok":
			return "ok";
		case "empty":
			return "returned 0 results";
		case "quota":
			return "rate-limited / quota exhausted";
		case "cooled_down":
			return "cooled down after recent failures";
		case "error":
			return "network error";
		case "timeout":
			return "timed out";
		case "disabled":
			return "not attempted";
		default:
			// `http_<code>`
			return `HTTP ${status.slice("http_".length)}`;
	}
}

/**
 * Compact `_(Engine: reason)_` notes for every engine that did not return
 * results normally (status neither `ok` nor `disabled`). Mirrors the
 * `googleStatus` note style so a down/rate-limited/empty engine stays visible
 * instead of vanishing from the result header (P2).
 */
export function engineStatusNotes(
	engineStatus: EngineStatusMap,
	/** What an engine itself said went wrong, shown instead of "network error". */
	errors: Partial<Record<keyof EngineStatusMap, string>> = {},
): string[] {
	const notes: string[] = [];
	for (const id of ENGINE_IDS) {
		const entry = engineStatus[id];
		if (!entry || entry.status === "ok" || entry.status === "disabled") continue;
		// A deadline cutoff carries the measured latency so the note reads
		// `_(Bing: timed out after 4.5s)_` rather than a bare "timed out" (P3).
		const reason =
			entry.status === "timeout" && entry.latencyMs > 0
				? `timed out after ${formatEngineLatency(entry.latencyMs)}`
				: ((entry.status === "error" && errors[id]) ||
					describeEngineStatus(entry.status));
		notes.push(`_(${ENGINE_DISPLAY_NAMES[id]}: ${reason})_`);
	}
	return notes;
}
