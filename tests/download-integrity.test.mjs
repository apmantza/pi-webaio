// ─── Binary download integrity (EEXIST + allocation + mode + sanitize) ──
//
// Recurrence: two downloads with the same basename (same URL, downloaded
// twice) used to overwrite each other's file. Same-name downloads from
// different URLs collided silently. Files were written with the process
// default mode (0644).
//
// Covered here: exclusive naming, 0600 mode, mode/content match, filename* +
// filename*-plain handling, exhaustion refusal, sanitize invariants. Not
// covered: the partial-file cleanup branch (a non-EEXIST write failure cannot
// be forced through the public seam without a fault-injection seam, and adding
// one for a LOW finding is speculative mechanism — recorded as an accepted
// residual, not silently skipped). All assertions run against a pinned cache
// root — the real user cache is never touched.

import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, rmSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";

const _testCacheRoot = mkdtempSync(join(tmpdir(), "webaio-download-test-"));
process.env.PI_WEBAIO_CACHE_DIR = _testCacheRoot;

const { pullPageEnhanced } = await import("../src/content.ts");

after(() => {
	rmSync(_testCacheRoot, { recursive: true, force: true });
	delete process.env.PI_WEBAIO_CACHE_DIR;
});

const PNG_BYTES = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
	0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function fakeDeps(body, opts = {}) {
	return {
		smartFetch: async (url) => ({
			text: opts.pdf ? "PDF-ish body" : "text/plain",
			url,
			status: 200,
			headers: new Headers(opts.headers ?? { "content-type": "text/plain" }),
			downloadedBytes: body.length,
			contentLength: body.length,
			elapsedMs: 1,
		}),
		fetchBuffer: async (url) => ({
			buffer: body,
			url,
			status: 200,
		}),
		fetchWithPlaywright: async () => null,
	};
}

test("binary download: exclusive naming, mode 0600, no overwrite", async () => {
	const url = "https://example.com/report.bin";
	const deps = fakeDeps(PNG_BYTES);
	const r1 = await pullPageEnhanced(url, {}, 0, deps);
	const r2 = await pullPageEnhanced(url, {}, 0, deps);

	assert.ok(r1.ok, `first download failed: ${r1.error}`);
	assert.ok(r2.ok, `second download failed: ${r2.error}`);
	assert.ok(r1.filePath, "first download must carry a file path");
	assert.ok(r2.filePath, "second download must carry a file path");
	assert.notEqual(
		r1.filePath,
		r2.filePath,
		"a same-basename download must not overwrite the first file",
	);

	for (const r of [r1, r2]) {
		assert.ok(existsSync(r.filePath), `expected file at ${r.filePath}`);
		const mode = statSync(r.filePath).mode & 0o777;
		assert.equal(mode, 0o600, "download files must be mode 0600");
		assert.deepEqual(readFileSync(r.filePath), PNG_BYTES);
	}

	// The two files are distinct artifacts under the pinned downloads dir.
	const downloadsDir = join(_testCacheRoot, "downloads");
	assert.ok(r1.filePath.startsWith(downloadsDir));
	assert.ok(r2.filePath.startsWith(downloadsDir));
});

test("PDF download: RFC 5987 filename* decoded, deburred, sanitized", async () => {
	// Non-PDF body so extractPDF fails and the download path runs.
	const fakePdfBody = Buffer.from("definitely-not-a-pdf-body");
	const url = "https://example.com/download-link";
	const deps = fakeDeps(fakePdfBody, {
		pdf: true,
		headers: {
			"content-type": "application/pdf",
			"content-disposition": `attachment; filename*=UTF-8''résumé%20final.pdf`,
		},
	});

	// The smartFetch fake returns a PDF content-type; binPeek must not see an
	// obviously-binary buffer (otherwise it short-circuits to the binary
	// branch) — return plain-text content via fetchBuffer for this test.
	deps.fetchBuffer = async (u) => ({
		buffer: fakePdfBody,
		url: u,
		status: 200,
	});

	const r = await pullPageEnhanced(url, {}, 0, deps);

	assert.ok(r.ok, `expected ok result, got: ${r.error}`);
	assert.ok(r.filePath, "expected a file path");
	assert.ok(
		r.filePath.endsWith("resume_final.pdf"),
		`expected sanitized filename, got: ${r.filePath}`,
	);
	assert.ok(existsSync(r.filePath));
	assert.deepEqual(readFileSync(r.filePath), fakePdfBody);
});

test("PDF download: plain filename= is byte-literal (no percent-decoding)", async () => {
	const fakePdfBody = Buffer.from("definitely-not-a-pdf-body");
	const url = "https://example.com/download-plain";
	const deps = fakeDeps(fakePdfBody, {
		pdf: true,
		headers: {
			"content-type": "application/pdf",
			"content-disposition": `attachment; filename="report%20final.pdf"`,
		},
	});
	deps.fetchBuffer = async (u) => ({ buffer: fakePdfBody, url: u, status: 200 });

	const r = await pullPageEnhanced(url, {}, 0, deps);

	assert.ok(r.ok, `expected ok result, got: ${r.error}`);
	// Byte-literal: the literal "%" is preserved as a sanitized underscore,
	// NOT decoded into a space and NOT produced as report final.pdf.
	assert.ok(
		r.filePath.endsWith("report_20final.pdf"),
		`expected byte-literal filename, got: ${r.filePath}`,
	);
});

test("PDF download: \u201cpercent-encoded non-ASCII star\u201d is decoded, deburred, sanitized", async () => {
	const fakePdfBody = Buffer.from("definitely-not-a-pdf-body");
	const url = "https://example.com/download-nonascii";
	const deps = fakeDeps(fakePdfBody, {
		pdf: true,
		headers: {
			"content-type": "application/pdf",
			"content-disposition": `attachment; filename*=UTF-8''r%C3%A9sum%C3%A9%20final2.pdf`,
		},
	});
	deps.fetchBuffer = async (u) => ({ buffer: fakePdfBody, url: u, status: 200 });

	const r = await pullPageEnhanced(url, {}, 0, deps);

	assert.ok(r.ok, `expected ok result, got: ${r.error}`);
	// r%C3%A9sum%C3%A9%20final.pdf → "résumé final.pdf" → resume_final.pdf
	assert.ok(
		r.filePath.endsWith("resume_final2.pdf"),
		`expected decoded+sanitized filename, got: ${r.filePath}`,
	);
});

test("PDF download: language-bearing filename* prefix is stripped, payload decoded", async () => {
	const fakePdfBody = Buffer.from("definitely-not-a-pdf-body");
	const url = "https://example.com/download-star-lang";
	const deps = fakeDeps(fakePdfBody, {
		pdf: true,
		headers: {
			"content-type": "application/pdf",
			// RFC 5987 language tag: the prefix must not survive into the filename.
			"content-disposition": `attachment; filename*=UTF-8'en'r%C3%A9sum%C3%A9%20final3.pdf`,
		},
	});
	deps.fetchBuffer = async (u) => ({ buffer: fakePdfBody, url: u, status: 200 });

	const r = await pullPageEnhanced(url, {}, 0, deps);

	assert.ok(r.ok, `expected ok result, got: ${r.error}`);
	assert.ok(
		r.filePath.endsWith("resume_final3.pdf"),
		`expected language-prefixed filename* decoded to "resume_final3.pdf", got: ${r.filePath}`,
	);
});

test("PDF download: non-UTF-8 charset prefix is stripped (payload kept raw)", async () => {
	const fakePdfBody = Buffer.from("definitely-not-a-pdf-body");
	const url = "https://example.com/download-iso8859";
	const deps = fakeDeps(fakePdfBody, {
		pdf: true,
		headers: {
			"content-type": "application/pdf",
			// Non-UTF-8 charset: only the prefix is stripped — payload staying raw is the accepted residual.
			"content-disposition": `attachment; filename*=ISO-8859-1''caf%E9.pdf`,
		},
	});
	deps.fetchBuffer = async (u) => ({ buffer: fakePdfBody, url: u, status: 200 });

	const r = await pullPageEnhanced(url, {}, 0, deps);

	assert.ok(r.ok, `expected ok result, got: ${r.error}`);
	assert.ok(
		r.filePath.endsWith("caf_E9.pdf"),
		`expected charset prefix stripped, payload kept raw; got: ${r.filePath}`,
	);
});

test("binary download: allocation exhaustion refuses rather than overwrite", async () => {
	const downloadsDir = join(_testCacheRoot, "downloads");
	const url = "https://example.com/report.bin";
	// Pre-create all 20 candidate names: report.bin, report-1.bin … report-19.bin.
	const { mkdirSync, writeFileSync } = await import("node:fs");
	mkdirSync(downloadsDir, { recursive: true });
	writeFileSync(join(downloadsDir, "report.bin"), "preexisting");
	for (let i = 1; i <= 19; i++) {
		writeFileSync(join(downloadsDir, `report-${i}.bin`), "preexisting");
	}

	const deps = fakeDeps(PNG_BYTES);
	await assert.rejects(
		pullPageEnhanced(url, {}, 0, deps),
		/Could not allocate a unique download filename/,
	);
	// Every pre-existing file is untouched.
	for (const name of ["report.bin", ...Array.from({ length: 19 }, (_, i) => `report-${i + 1}.bin`)]) {
		assert.equal(
			readFileSync(join(downloadsDir, name), "utf8"),
			"preexisting",
			`${name} must not be overwritten`,
		);
	}
});

test("sanitizeDownloadFilename: diacritics, separators, leading dashes", async () => {
	const { sanitizeDownloadFilename } = await import("../src/content.ts");
	assert.equal(sanitizeDownloadFilename("résumé final.pdf"), "resume_final.pdf");
	// Path traversal cannot survive: no separators, no leading dot/space runs.
	const traversal = sanitizeDownloadFilename("../evil/../path.bin");
	assert.ok(!/[\/]/.test(traversal), `separator survived: ${traversal}`);
	assert.ok(!traversal.startsWith("."), `leading dot survived: ${traversal}`);
	assert.ok(!/[\/]/.test(traversal), "no directory components");
	assert.equal(sanitizeDownloadFilename("---"), "download");
	assert.equal(sanitizeDownloadFilename(""), "download");
	assert.equal(sanitizeDownloadFilename("normal-file_1.2.pdf"), "normal-file_1.2.pdf");
});
