// ─── hidden-content (`aio-webfetch` reveal: true) ──────────────────────
// Covers the five detectors, the item cap, secret masking, formatting, and
// the rawHtml propagation that makes reveal reach the common extraction paths.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
	extractHiddenContent,
	formatHiddenContentSection,
	MAX_HIDDEN_ITEMS,
} from "../src/hidden-content.ts";
import { preCleanHtml, runLocalExtraction } from "../src/content.ts";

const RICH_HTML = `<html><body>
<!-- build note: debug=true -->
<input type="hidden" name="csrf" value="tok-123">
<input type="hidden" name="form_id" value="abc123">
<input type="text" name="q" value="visible">
<div hidden>secret hidden div</div>
<span aria-hidden="true">aria hidden</span>
<p style="display:none">display none para</p>
<p style="visibility:hidden">visibility hidden para</p>
<p style="color:#fff;background-color:white">white on white</p>
<p style="color:#000;background-color:white">normal contrast</p>
<p>visible text zoo\u200Bkeep</p>
<p>visible bidi abc\u202Edef</p>
</body></html>`;

const ofKind = (items, kind) => items.filter((i) => i.kind === kind);

test("reveal reports each hidden class from inline HTML", () => {
	const items = extractHiddenContent(RICH_HTML);

	const comments = ofKind(items, "comment");
	assert.equal(comments.length, 1);
	assert.match(comments[0].text ?? "", /build note: debug=true/);

	const inputs = ofKind(items, "hidden-input");
	assert.equal(inputs.length, 2, "text input must not count as hidden");
	const csrf = inputs.find((i) => i.label.includes('name="csrf"'));
	assert.ok(csrf, "secret-named hidden input must report its name");
	assert.equal(
		csrf.text,
		"[REDACTED:token]",
		"a CSRF/session hidden input value must be masked, not echoed",
	);
	const formId = inputs.find((i) => i.label.includes('name="form_id"'));
	assert.ok(formId);
	assert.equal(formId.text, "abc123", "non-secret hidden state stays visible");

	const elements = ofKind(items, "hidden-element");
	const labels = elements.map((i) => i.label).sort();
	assert.deepEqual(labels, [
		"div (hidden)",
		"p (display:none)",
		"p (visibility:hidden)",
		"span (aria-hidden)",
	]);
	const byLabel = Object.fromEntries(elements.map((i) => [i.label, i.text]));
	assert.equal(byLabel["div (hidden)"], "secret hidden div");
	assert.equal(byLabel["span (aria-hidden)"], "aria hidden");
	assert.equal(byLabel["p (display:none)"], "display none para");
	assert.equal(byLabel["p (visibility:hidden)"], "visibility hidden para");

	const colors = ofKind(items, "color-match");
	assert.equal(colors.length, 1, "only the white-on-white paragraph matches");
	assert.equal(colors[0].text, "white on white");
	assert.ok(!items.some((i) => i.text?.includes("normal contrast")));

	const invisible = ofKind(items, "invisible-char");
	const zeroWidth = invisible.find((i) => i.label === "zero-width ×1");
	assert.ok(zeroWidth, "zero-width character must be counted");
	assert.match(zeroWidth.text ?? "", /<U\+200B>/);
	assert.match(zeroWidth.text ?? "", /zoo/);
	const bidi = invisible.find((i) => i.label === "bidi-control ×1");
	assert.ok(bidi, "bidi override must be counted");
	assert.match(bidi.text ?? "", /<U\+202E>/);
});

test("comments inside script strings and script text inside hidden elements stay out", () => {
	const html = `<html><body>
<script>var x = "<!-- not a comment -->";</script>
<div hidden>shown<script>var y="hidden-script-text";</script></div>
<p style="color:#ffffff;background-color:rgb(255,255,255)">hex-white</p>
</body></html>`;
	const items = extractHiddenContent(html);
	assert.equal(ofKind(items, "comment").length, 0);
	const hidden = ofKind(items, "hidden-element");
	assert.equal(hidden.length, 1);
	assert.equal(hidden[0].text, "shown");
	assert.ok(!hidden[0].text?.includes("hidden-script-text"));
	const colors = ofKind(items, "color-match");
	assert.equal(colors.length, 1, "#ffffff must normalize equal to rgb(255,255,255)");
});

test("a nested hidden element is reported once under its reported ancestor", () => {
	const items = extractHiddenContent(
		`<html><body><div hidden>outer <span hidden>inner</span></div></body></html>`,
	);
	const hidden = ofKind(items, "hidden-element");
	assert.equal(hidden.length, 1);
	assert.equal(hidden[0].text, "outer inner");
});

test("secret-shaped text in a comment is redacted too", () => {
	const jwt =
		"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
	const items = extractHiddenContent(
		`<html><body><!-- token ${jwt} --></body></html>`,
	);
	const comments = ofKind(items, "comment");
	assert.equal(comments.length, 1);
	assert.ok(!comments[0].text?.includes(jwt));
	assert.match(comments[0].text ?? "", /REDACTED/);
});

test("items are capped at MAX_HIDDEN_ITEMS", () => {
	const comments = Array.from(
		{ length: MAX_HIDDEN_ITEMS + 10 },
		(_, i) => `<!-- note ${i} -->`,
	).join("");
	const items = extractHiddenContent(`<html><body>${comments}</body></html>`);
	assert.equal(items.length, MAX_HIDDEN_ITEMS);
});

test("a clean page yields no items and an empty section", () => {
	assert.deepEqual(
		extractHiddenContent(
			"<html><body><p>plain visible text</p></body></html>",
		),
		[],
	);
	assert.deepEqual(extractHiddenContent(""), []);
	assert.equal(formatHiddenContentSection([]), "");
});

test("the section lists one line per item with pluralized count", () => {
	const section = formatHiddenContentSection([
		{ kind: "comment", label: "<!-- … -->", text: "note" },
		{ kind: "hidden-input", label: 'input[name="csrf"]', text: "[REDACTED:token]" },
	]);
	assert.equal(
		section,
		'## Hidden content (2 items)\n- [comment] <!-- … -->: "note"\n- [hidden-input] input[name="csrf"]: "[REDACTED:token]"\n',
	);
	const one = formatHiddenContentSection([
		{ kind: "comment", label: "<!-- … -->", text: "solo" },
	]);
	assert.match(one, /^## Hidden content \(1 item\)\n/);
});

test("local extraction hands rawHtml back on the RSC path (reveal depends on it)", async () => {
	// Pre-fix, runLocalExtraction's RSC branch omitted rawHtml, so reveal had
	// no HTML to inspect on Next.js pages. The branch condition is the exact
	// `__next_f.push` payload the probe used.
	const words = Array.from({ length: 120 }, (_, i) => `word${i}`).join(" ");
	const raw = `<html><head><title>RSC Title</title></head><body><!-- rsc-note --><script>self.__next_f.push([1,"0:{\\"children\\":\\"${words}\\"}"])</script></body></html>`;
	const result = await runLocalExtraction(
		preCleanHtml(raw),
		raw,
		"https://example.com/page",
		raw,
		null,
	);
	assert.equal(result.rawHtml, raw);
	assert.ok(
		extractHiddenContent(result.rawHtml ?? "").some(
			(i) => i.kind === "comment" && i.text === "rsc-note",
		),
	);
});
