// The live view of a running search in pi's terminal (#97 UX): one row per
// provider, changed as each lane settles and sent again with every tick so the
// view animates. The text the agent gets is not affected.

import type { EngineStatusMap } from "../search-status.ts";
import {
	providerFromEngineStatus,
	SPINNER_INTERVAL_MS,
	type SearchProviderProgress,
} from "./search-render.ts";
import type { BrowserLane, LaneResults, SearchRun } from "./websearch-lanes.ts";

const HTTP_ENGINES = ["ddg", "brave", "yahoo", "bing"] as const;

type OnSearchUpdate = (update: {
	content: { type: "text"; text: string }[];
	details: Record<string, unknown>;
}) => void;

export interface SearchProgress {
	readonly rows: SearchProviderProgress[];
	/** Change one provider's row and show it. */
	setProvider(id: string, update: Partial<SearchProviderProgress>): void;
	/** Fill the rows of the HTTP engines from what each of them measured. */
	setHttpEngines(engineStatus: EngineStatusMap | undefined): void;
	/** Stop updating. Needed once the answer is known: the timer runs until then. */
	stop(): void;
	/** Mark lanes that are still running as timed out, for the final view. */
	markUnsettled(results: LaneResults): void;
}

export function startSearchProgress(
	run: SearchRun,
	google: BrowserLane,
	reddit: BrowserLane,
	onUpdate: OnSearchUpdate | undefined,
): SearchProgress {
	const { brave, tinyfish, parallel } = run.has;
	const engineNames = [
		"DDG",
		...(brave ? ["Brave"] : []),
		"Yahoo",
		"Bing",
		...(tinyfish ? ["TinyFish"] : []),
		"FireCrawl",
		...(parallel ? ["Parallel"] : []),
		...(google.wanted ? ["Google"] : []),
		...(reddit.enabled ? ["Reddit"] : []),
	];
	const row = (
		id: string,
		label: string,
		runs = true,
		whyNot?: string,
	): SearchProviderProgress => ({
		id,
		label,
		status: runs ? "running" : "skipped",
		detail: runs ? undefined : whyNot,
	});
	const rows = [
		row("ddg", "DDG"),
		row("brave", "Brave", brave, "no API key"),
		row("yahoo", "Yahoo"),
		row("bing", "Bing"),
		row("google", "Google", google.enabled, "disabled"),
		row("reddit", "Reddit", reddit.enabled, "disabled"),
		row("tinyfish", "TinyFish", tinyfish, "no API key"),
		row("firecrawl", "FireCrawl"),
		row("parallel", "Parallel", parallel, "no API key"),
	];
	let spinnerTick = 0;
	let elapsedMs = 0;
	let finished = false;
	const send = () =>
		onUpdate?.({
			content: [
				{
					type: "text",
					text: `Searching "${run.query}" via ${engineNames.join(", ")}...`,
				},
			],
			details: {
				query: run.query,
				providers: rows.map((p) => ({ ...p })),
				spinnerTick,
				elapsedMs,
				responseTargetMs: run.budget.responseTargetMs,
			},
		});
	const update = () => {
		if (finished) return;
		elapsedMs = Date.now() - run.startedAt;
		try {
			send();
		} catch {
			// A throwing host callback must never escape into the interval
			// tick (uncaughtException) or a lane observer (unhandled rejection).
		}
	};
	let spinnerTimer: ReturnType<typeof setInterval> | undefined;
	if (onUpdate) {
		spinnerTimer = setInterval(() => {
			spinnerTick += 1;
			update();
		}, SPINNER_INTERVAL_MS);
		spinnerTimer.unref?.();
	}
	send();

	return {
		rows,
		setProvider(id, change) {
			const found = rows.find((p) => p.id === id);
			if (found) Object.assign(found, change);
			update();
		},
		setHttpEngines(engineStatus) {
			for (const id of HTTP_ENGINES) {
				const found = rows.find((p) => p.id === id);
				if (found)
					Object.assign(
						found,
						providerFromEngineStatus(id, found.label, engineStatus?.[id]),
					);
			}
			update();
		},
		stop() {
			finished = true;
			clearInterval(spinnerTimer);
		},
		markUnsettled(results) {
			for (const p of rows) {
				if (p.status !== "running" || results[p.id as keyof LaneResults]) continue;
				p.status = "timeout";
				p.detail = "missed response budget";
			}
		},
	};
}
