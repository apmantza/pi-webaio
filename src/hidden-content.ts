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
import { applyInjectionAction, detectPromptInjection } from "./injection.ts";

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

/** Max length of a single page-controlled label (tags/input names/comments). */
export const MAX_LABEL_CHARS = 80;

const MAX_SNIPPET_CHARS = 160;

/** `inspected` with `hidden: []` means clean; `not-inspected` is unknown. */
export type HiddenInspectionStatus = "inspected" | "not-inspected";

/** Hidden inputs whose field name implies credential material are masked wholesale. */
const SECRET_INPUT_NAME_RE =
	/(pass(word|wd)?|pwd|secret|token|api[_-]?key|access[_-]?key|auth|session|csrf|xsrf|nonce|sig(nature)?)/i;

/** Fold whitespace the way markdown display will anyway. */
function collapse(s: string): string {
	return s.replace(/\s+/g, " ").trim();
}

function truncate(text: string, limit: number): string {
	return text.length > limit ? text.slice(0, limit - 1) + "…" : text;
}

/** Collapse, redact, then truncate — redact first so a cut can't hide a secret. */
function cleanText(s: string): string {
	const collapsed = collapse(s);
	if (!collapsed) return "";
	return truncate(redactSecrets(collapsed), MAX_SNIPPET_CHARS);
}

/** Same as cleanText but bounded to MAX_LABEL_CHARS for page-controlled labels. */
function cleanLabel(s: string): string {
	const collapsed = collapse(s);
	if (!collapsed) return "";
	return truncate(redactSecrets(collapsed), MAX_LABEL_CHARS);
}

/**
 * Parse an inline `style` attribute into lowercase property → value, stripping
 * `!important` priority and honoring it when the same property repeats (an
 * `!important` declaration is not overridden by a later normal one).
 *
 * Exported for `sanitizer.ts`, which shares this exact grammar so the
 * report (`reveal: true`) and the removal pass can never disagree about
 * what a single declaration means.
 */
export function parseStyle(style: string): Record<string, string> {
	const out: Record<string, string> = {};
	const important: Record<string, boolean> = {};
	for (const part of style.split(";")) {
		const idx = part.indexOf(":");
		if (idx < 0) continue;
		const prop = part.slice(0, idx).trim().toLowerCase();
		if (!prop) continue;
		let val = part.slice(idx + 1).trim();
		const isImportant = /!\s*important\s*$/i.test(val);
		if (isImportant) val = val.replace(/!\s*important\s*$/i, "").trim();
		if (important[prop] && !isImportant) continue;
		out[prop] = val;
		important[prop] = isImportant;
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
	const hex = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(v);
	if (hex) {
		let h = hex[1];
		let alpha = "ff";
		if (h.length === 4) {
			alpha = h[3] + h[3];
			h = h.slice(0, 3);
		} else if (h.length === 8) {
			alpha = h.slice(6);
			h = h.slice(0, 6);
		}
		// Non-opaque colors depend on what is behind them; comparing them as
		// opaque can report visible text as hidden (e.g. rgba(0,0,0,0)).
		if (alpha !== "ff") return null;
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
		/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*([\d.]+)(%?)\s*)?\)$/.exec(
			v,
		);
	if (rgb) {
		if (rgb[4] !== undefined) {
			const raw = Number.parseFloat(rgb[4]);
			const alpha = rgb[5] === "%" ? raw / 100 : raw;
			if (!Number.isFinite(alpha) || alpha < 1) return null;
		}
		return `rgb(${+rgb[1]},${+rgb[2]},${+rgb[3]})`;
	}
	if (v === "white") return "rgb(255,255,255)";
	if (v === "black") return "rgb(0,0,0)";
	// CSS-wide keywords depend on context (a child inheriting both color and
	// background-color is not necessarily invisible). `currentcolor` is left
	// alone: color:currentcolor + background-color:currentcolor resolves to the
	// same color on both sides and is genuinely hidden.
	if (/^(inherit|initial|unset|revert|revert-layer)$/.test(v)) return null;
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
	const stack: any[] = [el];
	while (stack.length > 0) {
		const n = stack.pop();
		if (!n) continue;
		if (n.nodeType === 3) {
			out += n.textContent ?? "";
			continue;
		}
		if (n.nodeType === 1) {
			const tag = String(n.tagName ?? "").toLowerCase();
			if (tag === "script" || tag === "style" || tag === "template") continue;
			const kids = Array.from(n.childNodes ?? []) as any[];
			for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
		}
	}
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
	const tag = cleanLabel(String(el.tagName ?? "").toLowerCase()) || "element";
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
		// Classify secrets on the full name; only the displayed label is bounded.
		const value = hiddenInputValue(name, el.getAttribute("value") ?? "");
		const label = name
			? `input[name="${cleanLabel(name)}"]`
			: "input[type=hidden]";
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

/**
 * Every code point the reveal report treats as invisible. Exported so the
 * sanitizer strips exactly the set the report names — one grammar, two consumers.
 */
export const INVISIBLE_ALL_RE =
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
	// Redact BEFORE slicing contexts: a ±30-char window can cut off the
	// `api_key=` prefix and leak a value the field-level redactor would mask.
	const bodyText = redactSecrets(visibleText(root));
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

/**
 * Apply the same prompt-injection policy the extraction pipeline applies to the
 * visible body. Warning-severity hits pass through (like the body); redact /
 * block actions are applied, and if the normalized snippet cannot be located
 * literally the field is replaced outright (fail closed).
 */
function scrubInjectedField(value: string): string {
	const injection = detectPromptInjection(value);
	if (!injection.injected || injection.severity === "warning") return value;
	const actioned = applyInjectionAction(value, injection);
	// `applyInjectionAction` locates the snippet literally in the raw value; a
	// homoglyph/zero-width obfuscation matches the normalized text but not the
	// raw one, in which case the action only prepends a notice. Fail closed.
	if (detectPromptInjection(actioned).injected) {
		return `[REDACTED — ${injection.reason}]`;
	}
	return actioned;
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
	for (const item of items) {
		item.label = scrubInjectedField(item.label);
		if (item.text !== undefined) item.text = scrubInjectedField(item.text);
	}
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

/** Result of inspecting a fetch for hidden content (or the absence of source). */
export interface HiddenInspection {
	items: HiddenItem[];
	/** `not-inspected` means there was no inline HTML source — not "clean". */
	status: HiddenInspectionStatus;
	/** Ready-to-append section (unwrapped); empty when inspected and clean. */
	section: string;
}

const NOT_INSPECTED_SECTION =
	"## Hidden content\n_(not inspected: no inline HTML source for this extraction)_\n";

/**
 * Inspect inline HTML for hidden content. A missing/empty source is reported
 * explicitly as `not-inspected` instead of silently returning `[]`, so a
 * caller can tell "clean page" from "could not inspect".
 */
export function inspectHiddenContent(
	rawHtml: string | undefined | null,
): HiddenInspection {
	if (!rawHtml) {
		return {
			items: [],
			status: "not-inspected",
			section: NOT_INSPECTED_SECTION,
		};
	}
	const items = extractHiddenContent(rawHtml);
	return {
		items,
		status: "inspected",
		section: formatHiddenContentSection(items),
	};
}
