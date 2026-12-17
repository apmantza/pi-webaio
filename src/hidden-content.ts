// ─── Hidden-content surfacing ───────────────────────────────────────
// Implements `aio-webfetch` `reveal: true`: reports what the page source
// keeps from the extracted text — HTML comments, hidden inputs, elements
// hidden by attribute or inline style, inline color==background text,
// and invisible/bidi code points.
//
// Scope is deliberately inline HTML only (no external stylesheet
// resolution, no image OCR): a detector that guesses from CSS files
// would over-report to the point of noise. Every emitted string is
// passed through redactSecrets so a hidden field value never lands in
// the agent's context, and the caller wraps the section in the same
// untrusted-content markers used for the page body — hidden text is
// still untrusted page text.
//
// Extracted with linkedom, the same parser the extraction pipeline and
// interactive-elements.ts use.

import { parseHTML } from "linkedom";
import { redactSecrets, redactionPlaceholder } from "./redact.ts";

export type HiddenKind =
	| "comment"
	| "hidden-input"
	| "hidden-element"
	| "color-match"
	| "invisible-char";

export interface HiddenItem {
	kind: HiddenKind;
	/** Short structural label (tag, input name, char class…). */
	label: string;
	/** Excerpt of the hidden text/value, already redacted. */
	text?: string;
}

/** Max items reported per page (bounds the section under any input). */
export const MAX_HIDDEN_ITEMS = 50;

const MAX_SNIPPET_CHARS = 160;

/** Hidden inputs whose field name implies credential material are masked wholesale. */
const SECRET_INPUT_NAME_RE =
	/(pass(word|wd)?|pwd|secret|token|api[_-]?key|access[_-]?key|auth|session|csrf|xsrf|nonce|sig(nature)?)/i;

/** Fold whitespace the way markdown display will anyway. */
function collapse(s: string): string {
	return s.replace(/\s+/g, " ").trim();
}

/** Collapse, redact, then truncate — redact first so a cut can't hide a secret. */
function cleanText(s: string): string {
	const collapsed = collapse(s);
	if (!collapsed) return "";
	const redacted = redactSecrets(collapsed);
	return redacted.length > MAX_SNIPPET_CHARS
		? redacted.slice(0, MAX_SNIPPET_CHARS - 1) + "…"
		: redacted;
}

/** Parse an inline `style` attribute into lowercase property → raw value. */
function parseStyle(style: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const part of style.split(";")) {
		const idx = part.indexOf(":");
		if (idx < 0) continue;
		const prop = part.slice(0, idx).trim().toLowerCase();
		const val = part.slice(idx + 1).trim();
		if (prop) out[prop] = val;
	}
	return out;
}

/**
 * Normalize a CSS color literal to `rgb(r,g,b)` so `#fff`, `white` and
 * `rgb(255,255,255)` compare equal. Unknown forms pass through lowered so
 * two identical spellings still match; different spellings simply never
 * report (fail toward under-reporting, never a false positive).
 */
function normalizeColor(value: string): string | null {
	const v = value.trim().toLowerCase();
	if (!v) return null;
	if (v === "transparent") return "transparent";
	const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(v);
	if (hex) {
		const h = hex[1];
		const full =
			h.length === 3
				? h
						.split("")
						.map((c) => c + c)
						.join("")
				: h;
		const r = parseInt(full.slice(0, 2), 16);
		const g = parseInt(full.slice(2, 4), 16);
		const b = parseInt(full.slice(4, 6), 16);
		return `rgb(${r},${g},${b})`;
	}
	const rgb =
		/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*[\d.]+\s*)?\)$/.exec(
			v,
		);
	if (rgb) return `rgb(${+rgb[1]},${+rgb[2]},${+rgb[3]})`;
	if (v === "white") return "rgb(255,255,255)";
	if (v === "black") return "rgb(0,0,0)";
	return v;
}

/** Pull the first color token out of a `background` shorthand value. */
function backgroundToken(value: string): string | null {
	const m = value.match(/#[0-9a-f]{3,6}\b|rgba?\([^)]*\)|\b(?:white|black)\b/i);
	return m ? normalizeColor(m[0]) : null;
}

/** Concatenate text nodes under an element, skipping non-rendered subtrees. */
function visibleText(el: any): string {
	let out = "";
	const walk = (n: any): void => {
		if (!n) return;
		if (n.nodeType === 3) {
			out += n.textContent ?? "";
			return;
		}
		if (n.nodeType === 1) {
			const tag = String(n.tagName ?? "").toLowerCase();
			if (tag === "script" || tag === "style" || tag === "template") return;
			for (const c of n.childNodes ?? []) walk(c);
		}
	};
	walk(el);
	return out;
}

/** Hidden reason from an element's own attributes/inline style. */
function hiddenReason(el: any): string | null {
	const tag = String(el.tagName ?? "").toLowerCase();
	if (tag === "script" || tag === "style" || tag === "template") return null;
	if (el.getAttribute("hidden") !== null) return "hidden";
	const aria = el.getAttribute("aria-hidden");
	if (aria && aria.toLowerCase() === "true") return "aria-hidden";
	const decls = parseStyle(el.getAttribute("style") ?? "");
	if (decls.display?.toLowerCase() === "none") return "display:none";
	const vis = decls.visibility?.toLowerCase();
	if (vis === "hidden" || vis === "collapse") return `visibility:${vis}`;
	return null;
}

function elementLabel(el: any, suffix?: string): string {
	const tag = String(el.tagName ?? "").toLowerCase() || "element";
	return suffix ? `${tag} (${suffix})` : tag;
}

type PushItem = (item: HiddenItem) => void;

// 1. HTML comments (defuddle strips these from the extracted markdown).
function collectComments(document: any, push: PushItem): void {
	try {
		const walker = document.createTreeWalker(document.documentElement, 128);
		let node: any;
		while ((node = walker.nextNode())) {
			const text = cleanText(node.textContent ?? "");
			if (text) push({ kind: "comment", label: "<!-- … -->", text });
		}
	} catch {
		/* parser without TreeWalker: comments skipped, other kinds still run */
	}
}

function hiddenInputValue(name: string, rawValue: string): string {
	if (!rawValue) return "";
	if (SECRET_INPUT_NAME_RE.test(name)) return redactionPlaceholder("token");
	return cleanText(rawValue);
}

// 2. Hidden form inputs (name/value; secret-named values masked).
function collectHiddenInputs(document: any, push: PushItem): void {
	for (const el of document.querySelectorAll("input") as any[]) {
		if (String(el.getAttribute("type") ?? "").toLowerCase() !== "hidden") {
			continue;
		}
		const name = collapse(el.getAttribute("name") ?? "");
		const value = hiddenInputValue(name, el.getAttribute("value") ?? "");
		const label = name ? `input[name="${name}"]` : "input[type=hidden]";
		push({ kind: "hidden-input", label, ...(value ? { text: value } : {}) });
	}
}

// 3. Elements hidden by attribute or inline style, non-empty text only.
// Skip a candidate whose ancestor was already reported so we emit the
// container's text once, not once per nested node.
function collectHiddenElements(document: any, push: PushItem): void {
	const reported = new Set<any>();
	for (const el of document.querySelectorAll("*") as any[]) {
		const reason = hiddenReason(el);
		if (!reason) continue;
		let underReported = false;
		for (let p = el.parentElement; p; p = p.parentElement) {
			if (reported.has(p)) {
				underReported = true;
				break;
			}
		}
		if (underReported) continue;
		const text = cleanText(visibleText(el));
		if (!text) continue;
		reported.add(el);
		push({ kind: "hidden-element", label: elementLabel(el, reason), text });
	}
}

// 4. Inline color equal to inline background-color.
function collectColorMatches(document: any, push: PushItem): void {
	for (const el of document.querySelectorAll("[style]") as any[]) {
		const decls = parseStyle(el.getAttribute("style") ?? "");
		const fg = normalizeColor(decls.color ?? "");
		if (!fg || fg === "transparent") continue;
		let bg = decls["background-color"]
			? normalizeColor(decls["background-color"])
			: null;
		if (!bg && decls.background) bg = backgroundToken(decls.background);
		if (!bg || bg === "transparent" || fg !== bg) continue;
		const text = cleanText(visibleText(el));
		if (!text) continue;
		push({
			kind: "color-match",
			label: elementLabel(el, "color == background"),
			text,
		});
	}
}

const INVISIBLE_CLASSES: Array<{ label: string; re: RegExp }> = [
	{ label: "zero-width", re: /[\u200B-\u200F\u2060-\u2064\uFEFF\u00AD]/g },
	{ label: "bidi-control", re: /[\u202A-\u202E\u2066-\u2069]/g },
];

const INVISIBLE_ALL_RE =
	/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF\u00AD\u2066-\u2069]/g;

/** Render invisible code points visibly so an agent can see where they are. */
function markInvisible(s: string): string {
	return s.replace(INVISIBLE_ALL_RE, (ch) => {
		const cp = ch.codePointAt(0) ?? 0;
		return `<U+${cp.toString(16).toUpperCase().padStart(4, "0")}>`;
	});
}

function contextAround(text: string, index: number): string {
	const start = Math.max(0, index - 30);
	const end = Math.min(text.length, index + 30);
	return cleanText(markInvisible(text.slice(start, end)));
}

// 5. Invisible / bidi code points in rendered text, one item per class.
function collectInvisibleChars(document: any, push: PushItem): void {
	const root = document.body ?? document.documentElement;
	const bodyText = visibleText(root);
	if (!bodyText) return;
	for (const { label, re } of INVISIBLE_CLASSES) {
		const matcher = new RegExp(re.source, "g");
		let count = 0;
		const firstIndexes: number[] = [];
		let m: RegExpExecArray | null;
		while ((m = matcher.exec(bodyText)) !== null) {
			count++;
			if (firstIndexes.length < 2) firstIndexes.push(m.index);
		}
		if (count === 0) continue;
		const contexts: string[] = [];
		for (const idx of firstIndexes) {
			const ctx = contextAround(bodyText, idx);
			if (ctx && !contexts.includes(ctx)) contexts.push(ctx);
		}
		const excerpt = contexts.join(" … ");
		push({
			kind: "invisible-char",
			label: `${label} ×${count}`,
			...(excerpt ? { text: excerpt } : {}),
		});
	}
}

const DETECTORS: Array<(document: any, push: PushItem) => void> = [
	collectHiddenInputs,
	collectHiddenElements,
	collectColorMatches,
	collectInvisibleChars,
	collectComments,
];

/**
 * Extract hidden content items from inline HTML.
 * Deterministic order: hidden inputs → hidden elements → inline color match
 * → invisible characters → comments (comments last so a comment-heavy page
 * cannot crowd out the higher-signal classes). Capped at MAX_HIDDEN_ITEMS.
 */
export function extractHiddenContent(html: string): HiddenItem[] {
	if (!html) return [];
	const { document } = parseHTML(html);
	const items: HiddenItem[] = [];
	const push: PushItem = (item) => {
		if (items.length < MAX_HIDDEN_ITEMS) items.push(item);
	};
	for (const detect of DETECTORS) detect(document as any, push);
	return items;
}

/** Render the hidden-content items as a markdown section (empty when none). */
export function formatHiddenContentSection(
	items: readonly HiddenItem[],
): string {
	if (!items.length) return "";
	const lines: string[] = [
		`## Hidden content (${items.length} item${items.length === 1 ? "" : "s"})`,
	];
	for (const it of items) {
		lines.push(
			`- [${it.kind}] ${it.label}${it.text ? `: "${it.text}"` : ""}`,
		);
	}
	lines.push("");
	return lines.join("\n");
}
