import { callAborted } from "./call-context.ts";
import { debug } from "./debug.ts";
import type { EngineHealthRecord } from "./types.ts";

// ─── Engine health tracking ────────────────────────────────────────

const ENGINE_HEALTH_COOLDOWN_MS = 10 * 60 * 1000; // 10 min cooldown
const ENGINE_FAILURE_THRESHOLD = 2; // consecutive failures before cooldown

// Google is the first-class citizen — be extra lenient before disabling it.
const GOOGLE_FAILURE_THRESHOLD = 6; // vs 2 for HTTP engines — life-depends leniency
const GOOGLE_HEALTH_COOLDOWN_MS = 60 * 1000; // 1 min vs 10 min — quick retry for Google

export const sessionEngineHealth = new Map<string, EngineHealthRecord>();

function getOrCreateEngineHealth(engine: string): EngineHealthRecord {
	const existing = sessionEngineHealth.get(engine);
	if (existing) return existing;

	const created: EngineHealthRecord = {
		successes: 0,
		failures: 0,
		consecutiveFailures: 0,
		totalLatencyMs: 0,
		samples: 0,
	};
	sessionEngineHealth.set(engine, created);
	return created;
}

export function recordEngineSuccess(engine: string, latencyMs: number): void {
	const record = getOrCreateEngineHealth(engine);
	record.successes += 1;
	record.consecutiveFailures = 0;
	record.coolDownUntil = undefined;
	record.lastSuccessAt = Date.now();
	record.lastLatencyMs = latencyMs;
	record.totalLatencyMs += latencyMs;
	record.samples += 1;
}

export function recordEngineFailure(engine: string, reason: string): void {
	// A cancelled call says nothing about whether the other side works.
	if (callAborted()) return;
	const record = getOrCreateEngineHealth(engine);
	record.failures += 1;
	record.consecutiveFailures += 1;
	record.lastFailureAt = Date.now();
	record.lastFailureReason = reason;

	if (record.consecutiveFailures >= ENGINE_FAILURE_THRESHOLD) {
		record.coolDownUntil = Date.now() + ENGINE_HEALTH_COOLDOWN_MS;
		debug(
			"search",
			`${engine} cooled down for ${ENGINE_HEALTH_COOLDOWN_MS}ms after ${record.consecutiveFailures} consecutive failures (${reason})`,
		);
	}
}

export function isEngineAvailable(engine: string): boolean {
	const record = sessionEngineHealth.get(engine);
	if (!record?.coolDownUntil) return true;
	if (Date.now() >= record.coolDownUntil) {
		record.coolDownUntil = undefined;
		record.consecutiveFailures = 0;
		return true;
	}
	// Google is more lenient — require more failures before considered unavailable
	const threshold =
		engine === "google" ? GOOGLE_FAILURE_THRESHOLD : ENGINE_FAILURE_THRESHOLD;
	return record.consecutiveFailures < threshold;
}

// Backward-compatible aliases
export function isProviderAvailable(provider: string): boolean {
	return isEngineAvailable(provider);
}

function recordProviderCooldown(
	provider: string,
	reason: string,
	ttlMs: number,
): void {
	// A cancelled call says nothing about whether the other side works.
	if (callAborted()) return;
	const record = getOrCreateEngineHealth(provider);
	record.failures += 1;
	record.consecutiveFailures += 1;
	record.lastFailureAt = Date.now();
	record.lastFailureReason = reason;
	// Google is more lenient — only cool down after threshold, and for shorter duration
	if (provider === "google") {
		if (record.consecutiveFailures >= GOOGLE_FAILURE_THRESHOLD) {
			record.coolDownUntil = Date.now() + GOOGLE_HEALTH_COOLDOWN_MS;
			debug(
				"search",
				`${provider} cooled down for ${GOOGLE_HEALTH_COOLDOWN_MS}ms after ${record.consecutiveFailures} consecutive failures (${reason})`,
			);
		} else {
			debug(
				"search",
				`${provider} failure ${record.consecutiveFailures}/${GOOGLE_FAILURE_THRESHOLD} (not yet cooled down): ${reason}`,
			);
		}
		return;
	}
	record.coolDownUntil = Date.now() + ttlMs;
	debug("search", `${provider} cooled down for ${ttlMs}ms (${reason})`);
}

export function recordProviderNetworkFailure(
	provider: string,
	msg: string,
): void {
	const lower = msg.toLowerCase();
	const isConnFailure =
		lower.includes("econnrefused") ||
		lower.includes("ehostunreach") ||
		lower.includes("enetunreach") ||
		lower.includes("connection refused") ||
		lower.includes("connection reset") ||
		lower.includes("fetch failed") ||
		lower.includes("enotfound") ||
		lower.includes("getaddrinfo");
	// Google gets a shorter cooldown and is threshold-gated in recordProviderCooldown
	let ttlMs: number;
	if (provider === "google") {
		ttlMs = GOOGLE_HEALTH_COOLDOWN_MS;
	} else if (isConnFailure) {
		ttlMs = 2 * 60 * 1000;
	} else {
		ttlMs = 10 * 60 * 1000;
	}
	recordProviderCooldown(provider, msg, ttlMs);
}

export function isQuotaError(status: number, body: string): boolean {
	return (
		status === 429 ||
		status === 402 ||
		status === 403 ||
		status === 1015 ||
		/rate limit|quota|credits|limit reached|monthly limit/i.test(body)
	);
}
