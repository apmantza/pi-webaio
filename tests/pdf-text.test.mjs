// The text of a PDF: lines, table columns and page marks.
//
// Recurrence prevented: the plain text that `unpdf` offers joins table columns
// with a space or nothing ("2026U.S. Individual"), so tables and forms lose
// their columns. We lay the text out ourselves; this pins the result.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createStaticWebFetcher } from "../src/webfetch-api.ts";

/** A PDF with one content stream per page. */
function pdf(...pages) {
	const kids = pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ");
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		...pages.flatMap((text, i) => [
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
			`<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
		]),
	];
	let out = "%PDF-1.4\n";
	const offsets = objects.map((body, i) => {
		const at = out.length;
		out += `${i + 1} 0 obj\n${body}\nendobj\n`;
		return at;
	});
	const xref = out.length;
	out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const at of offsets) out += `${String(at).padStart(10, "0")} 00000 n \n`;
	out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
	return new TextEncoder().encode(out);
}
const at = (x, y, text) => `BT /F1 12 Tf ${x} ${y} Td (${text}) Tj ET`;

function read(body) {
	const fetchPage = createStaticWebFetcher({
		validateUrl: async () => ({ dangerous: false, pinnedIps: ["93.184.216.34"] }),
		createTransport: async () => ({ async close() {} }),
		request: async (url) => ({
			url,
			status: 200,
			statusText: "OK",
			ok: true,
			headers: new Headers({ "content-type": "application/pdf" }),
			body: new Blob([body]).stream(),
		}),
	});
	return fetchPage("https://example.test/file.pdf", { format: "text" });
}

test("a PDF keeps its lines, table columns and page marks", async () => {
	const result = await read(
		pdf(
			[
				at(50, 700, "Plain line"),
				// Forms often draw the right column first.
				at(300, 680, "ZIP code"),
				at(50, 680, "State"),
				at(50, 600, "After a gap"),
			].join("\n"),
			at(50, 700, "Second page"),
		),
	);
	assert.equal(result.ok, true, JSON.stringify(result));
	assert.equal(
		result.content.trim(),
		"Plain line\nZIP code\tState\nAfter a gap\n\n-- 1 of 2 --\n\nSecond page\n\n-- 2 of 2 --",
	);
});

test("a small raised note stays on its line, and a line ends where the next one starts", async () => {
	const result = await read(
		pdf(
			[
				at(50, 700, "The owner"),
				"BT /F1 7 Tf 105 706 Td (1) Tj ET",
				"BT /F1 12 Tf 14 TL 50 600 Td (first) Tj T* (second) Tj ET",
			].join("\n"),
		),
	);
	assert.equal(result.content.trim(), "The owner1\nfirst\nsecond\n\n-- 1 of 1 --");
});

test("a broken PDF is a parse error, not a crash", async () => {
	const result = await read(new TextEncoder().encode("%PDF-1.4\nnot really"));
	assert.equal(result.ok, false);
	assert.equal(result.error.code, "parse_error");
	assert.equal(result.error.retryable, false);
});
