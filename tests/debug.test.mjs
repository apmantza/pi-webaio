import assert from "node:assert";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { debug, debugEnabled } from "../src/debug.ts";
import { blankCommentsAndStrings } from "./helpers.mjs";

// ─── Central debug() helper (observability audit P8) ──────────────────────

test("debugEnabled reflects PI_WEBAIO_DEBUG lazily", () => {
	const prev = process.env.PI_WEBAIO_DEBUG;
	try {
		delete process.env.PI_WEBAIO_DEBUG;
		assert.equal(debugEnabled(), false);
		process.env.PI_WEBAIO_DEBUG = "1";
		assert.equal(debugEnabled(), true);
		process.env.PI_WEBAIO_DEBUG = "0";
		assert.equal(debugEnabled(), false);
		process.env.PI_WEBAIO_DEBUG = "true";
		assert.equal(debugEnabled(), false, "only the literal '1' enables it");
	} finally {
		if (prev === undefined) delete process.env.PI_WEBAIO_DEBUG;
		else process.env.PI_WEBAIO_DEBUG = prev;
	}
});

test("debug is a safe no-op when disabled", () => {
	const prev = process.env.PI_WEBAIO_DEBUG;
	delete process.env.PI_WEBAIO_DEBUG;
	try {
		assert.doesNotThrow(() => debug("test", "hello", { a: 1 }, null));
	} finally {
		if (prev !== undefined) process.env.PI_WEBAIO_DEBUG = prev;
	}
});

test("debug writes a namespaced line to stderr when enabled", () => {
	const prev = process.env.PI_WEBAIO_DEBUG;
	process.env.PI_WEBAIO_DEBUG = "1";
	const origErr = console.error;
	let captured = "";
	console.error = (...a) => {
		captured += a.map(String).join(" ");
	};
	try {
		debug("search", "cooled down", 42);
		assert.match(captured, /\[pi-webaio:search\]/);
		assert.match(captured, /cooled down/);
		assert.match(captured, /42/);
	} finally {
		console.error = origErr;
		if (prev === undefined) delete process.env.PI_WEBAIO_DEBUG;
		else process.env.PI_WEBAIO_DEBUG = prev;
	}
});

// ─── No runtime module may print to the terminal directly ──────────────
//
// Recurrence prevented: 2026-12-14, every failed fetch printed
// `[FETCH] All 3 attempts failed for …` to the host terminal because
// src/fetch.ts called console.error unconditionally (seen in pi-smoke.log and
// interleaved in MCP/pi transcripts). Runtime diagnostics must go through
// debug(), which is gated on PI_WEBAIO_DEBUG=1; src/debug.ts is the only
// sanctioned console.* sink. Scans run over comment-and-string-blanked text
// so a comment quoting `console.error` neither trips nor hides a real call.

const SRC_DIR = fileURLToPath(new URL("../src", import.meta.url));
const INDEX_TS = fileURLToPath(new URL("../index.ts", import.meta.url));

function runtimeSourceFiles(dir = SRC_DIR) {
	const out = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...runtimeSourceFiles(p));
		else if (entry.name.endsWith(".ts")) out.push(p);
	}
	return out;
}

test("runtime sources never call console.* directly (only src/debug.ts may)", async () => {
	const hits = [];
	for (const file of [INDEX_TS, ...runtimeSourceFiles()]) {
		const rel = file === INDEX_TS ? "index.ts" : file.slice(SRC_DIR.length + 1);
		if (rel === "debug.ts") continue;
		const code = await blankCommentsAndStrings(file);
		code.split("\n").forEach((line, i) => {
			if (/\bconsole\s*\.\s*(log|warn|error|info|debug|trace)\b/.test(line)) {
				hits.push(`${rel}:${i + 1}: ${line.trim()}`);
			}
		});
	}
	assert.deepEqual(
		hits,
		[],
		`route runtime diagnostics through debug() (PI_WEBAIO_DEBUG-gated), not console.*:\n${hits.join("\n")}`,
	);
});
