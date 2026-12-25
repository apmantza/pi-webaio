// ─── Tests for the observability "small wins" ──────────────────────
// Covers the P1 batch defensive backstops (src/tools/webfetch.ts) and the
// P6 user-vertical load-failure warning (src/verticals/registry.ts) from
// docs/observability-gaps.md. All tests are offline and deterministic.

import assert from "node:assert";
import test from "node:test";

import {
	backfillMissingResults,
	detectErrorMisattribution,
} from "../src/tools/webfetch.ts";
import {
	initUserExtractors,
	getUserExtractors,
} from "../src/verticals/registry.ts";
import { fetchBuffer } from "../src/fetch.ts";

// ─── P1(a): backfillMissingResults ─────────────────────────────────

test("backfillMissingResults: all slots present → unchanged", () => {
	const targets = ["https://a.example/", "https://b.example/"];
	const results = [
		{ ok: true, url: "https://a.example/", title: "A" },
		{ ok: false, url: "https://b.example/", error: "boom" },
	];
	const out = backfillMissingResults(results, targets);
	assert.strictEqual(out.length, targets.length);
	assert.deepStrictEqual(out, results);
});

test("backfillMissingResults: one undefined slot → explicit error for that target", () => {
	const targets = ["https://a.example/", "https://b.example/"];
	const results = [
		{ ok: true, url: "https://a.example/", title: "A" },
		undefined,
	];
	const out = backfillMissingResults(results, targets);
	assert.strictEqual(out.length, targets.length);
	assert.strictEqual(out[0].ok, true);
	assert.strictEqual(out[1].ok, false);
	assert.strictEqual(out[1].url, "https://b.example/");
	assert.match(out[1].error, /no result recorded/);
});

test("backfillMissingResults: length always === targets.length", () => {
	const targets = [
		"https://a.example/",
		"https://b.example/",
		"https://c.example/",
	];
	// Shorter results array (a URL was dropped entirely).
	const out = backfillMissingResults(
		[{ ok: true, url: "https://a.example/" }],
		targets,
	);
	assert.strictEqual(out.length, targets.length);
	assert.strictEqual(out[1].ok, false);
	assert.strictEqual(out[1].url, "https://b.example/");
	assert.strictEqual(out[2].ok, false);
	assert.strictEqual(out[2].url, "https://c.example/");
});

// ─── P1(b): detectErrorMisattribution ──────────────────────────────

test("detectErrorMisattribution: matching URL → false", () => {
	assert.strictEqual(
		detectErrorMisattribution(
			"https://bad.invalid/page",
			"Blocked request to private/internal URL: https://bad.invalid/page [blocked_ssrf]",
		),
		false,
	);
});

test("detectErrorMisattribution: different URL in text → true", () => {
	assert.strictEqual(
		detectErrorMisattribution(
			"https://example.com/",
			"Blocked request to private/internal URL: https://bad.invalid/page [blocked_ssrf]",
		),
		true,
	);
});

test("detectErrorMisattribution: no URL in text → false", () => {
	assert.strictEqual(
		detectErrorMisattribution("https://example.com/", "Fetch failed: timeout"),
		false,
	);
});

test("detectErrorMisattribution: empty inputs → false", () => {
	assert.strictEqual(
		detectErrorMisattribution(undefined, "https://x.example/"),
		false,
	);
	assert.strictEqual(
		detectErrorMisattribution("https://x.example/", undefined),
		false,
	);
});

test("detectErrorMisattribution: http→https auto-upgrade is NOT mis-attribution", () => {
	// The tool upgrades http→https internally, so a blocked http:// URL's error
	// legitimately names its https:// form — this must not flag (was a false
	// positive on every blocked http:// URL).
	assert.strictEqual(
		detectErrorMisattribution(
			"http://169.254.169.254/latest/meta-data/",
			"Blocked request to private/internal URL: https://169.254.169.254/latest/meta-data/ [blocked_ssrf]",
		),
		false,
	);
});

test("detectErrorMisattribution: trailing-slash difference is NOT mis-attribution", () => {
	assert.strictEqual(
		detectErrorMisattribution(
			"https://example.com",
			"Server responded with HTTP 404: https://example.com/",
		),
		false,
	);
});

// ─── P6: throwing loader stays silent unless PI_WEBAIO_DEBUG=1 ────

test("initUserExtractors: a throwing loader traces via debug() and leaves registry empty", async () => {
	const warnings = [];
	const prevDebug = process.env.PI_WEBAIO_DEBUG;
	const origError = console.error;
	process.env.PI_WEBAIO_DEBUG = "1";
	console.error = (...args) => warnings.push(args.join(" "));
	try {
		await initUserExtractors(undefined, async () => {
			throw new Error("bad path or syntax error");
		});
	} finally {
		console.error = origError;
		if (prevDebug === undefined) delete process.env.PI_WEBAIO_DEBUG;
		else process.env.PI_WEBAIO_DEBUG = prevDebug;
	}
	assert.strictEqual(getUserExtractors().length, 0);
	assert.ok(
		warnings.some(
			(w) =>
				w.includes("[pi-webaio:user-verticals]") &&
				w.includes("bad path or syntax error"),
		),
		`expected a user-verticals debug trace, got: ${JSON.stringify(warnings)}`,
	);
});

test("initUserExtractors: a throwing loader prints nothing when PI_WEBAIO_DEBUG is unset", async () => {
	const captured = [];
	const prevDebug = process.env.PI_WEBAIO_DEBUG;
	const origError = console.error;
	const origWarn = console.warn;
	delete process.env.PI_WEBAIO_DEBUG;
	console.error = (...args) => captured.push(args.join(" "));
	console.warn = (...args) => captured.push(args.join(" "));
	try {
		await initUserExtractors(undefined, async () => {
			throw new Error("bad path or syntax error");
		});
	} finally {
		console.error = origError;
		console.warn = origWarn;
		if (prevDebug !== undefined) process.env.PI_WEBAIO_DEBUG = prevDebug;
	}
	assert.strictEqual(getUserExtractors().length, 0);
	assert.deepStrictEqual(
		captured,
		[],
		`expected no terminal output, got: ${JSON.stringify(captured)}`,
	);
});

test("initUserExtractors: a successful loader registers without warning", async () => {
	const warnings = [];
	const origWarn = console.warn;
	const origError = console.error;
	console.warn = (...args) => warnings.push(args.join(" "));
	console.error = (...args) => warnings.push(args.join(" "));
	try {
		await initUserExtractors(undefined, async () => [
			{
				name: "custom",
				filePath: "/tmp/custom.mjs",
				matchUrl: () => false,
				extract: async () => null,
			},
		]);
	} finally {
		console.warn = origWarn;
		console.error = origError;
		// Reset registry so we don't leak a fake extractor into other suites.
		await initUserExtractors(undefined, async () => []);
	}
	assert.strictEqual(warnings.length, 0);
});

// ─── Runtime logs must not leak to the terminal by default ─────────

test("fetchBuffer: exhausted retries print nothing when PI_WEBAIO_DEBUG is unset", async () => {
	const prevDebug = process.env.PI_WEBAIO_DEBUG;
	delete process.env.PI_WEBAIO_DEBUG;
	const captured = [];
	const origError = console.error;
	const origWarn = console.warn;
	console.error = (...args) => captured.push(args.join(" "));
	console.warn = (...args) => captured.push(args.join(" "));
	try {
		const res = await fetchBuffer("https://1.1.1.1/doc.bin", {
			maxRetries: 0,
			wreqSession: {
				fetch: async () => {
					throw new Error("fetch failed: ECONNRESET");
				},
			},
		});
		assert.strictEqual(res, null);
	} finally {
		console.error = origError;
		console.warn = origWarn;
		if (prevDebug === undefined) delete process.env.PI_WEBAIO_DEBUG;
		else process.env.PI_WEBAIO_DEBUG = prevDebug;
	}
	assert.deepStrictEqual(
		captured,
		[],
		`expected no terminal output, got: ${JSON.stringify(captured)}`,
	);
});

test("fetchBuffer: exhausted retries trace through debug() when PI_WEBAIO_DEBUG=1", async () => {
	const prevDebug = process.env.PI_WEBAIO_DEBUG;
	process.env.PI_WEBAIO_DEBUG = "1";
	const captured = [];
	const origError = console.error;
	console.error = (...args) => captured.push(args.join(" "));
	try {
		const res = await fetchBuffer("https://1.1.1.1/doc.bin", {
			maxRetries: 0,
			wreqSession: {
				fetch: async () => {
					throw new Error("fetch failed: ECONNRESET");
				},
			},
		});
		assert.strictEqual(res, null);
	} finally {
		console.error = origError;
		if (prevDebug === undefined) delete process.env.PI_WEBAIO_DEBUG;
		else process.env.PI_WEBAIO_DEBUG = prevDebug;
	}
	assert.ok(
		captured.some(
			(l) => l.includes("[pi-webaio:fetch]") && l.includes("attempts failed"),
		),
		`expected a debug trace, got: ${JSON.stringify(captured)}`,
	);
});
