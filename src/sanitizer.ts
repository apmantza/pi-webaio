// ─── Deterministic reader-visibility sanitizer ───────────────────────
//
// Removes, before extraction, what a reader of the RENDERED page cannot
// see: elements hidden by attribute, class/id token, or inline style, and
// invisible code points smuggled into otherwise visible text. This is
// removal by construction, not detection: prompt-injection text parked in
// a `class="sr-only"` div or a `font-size:0` span never reaches the
// agent's context, so there is no detection arms race to lose.
//
// Contract (inspired by dralban68/pi-dent-web-fetch's sanitizer, MIT):
//  - deterministic: inputs are the DOM and the fixed tables below only;
//  - in-place: mutates the linkedom Document, returns the removed count;
//  - fail-toward-empty: a page whose visible text is entirely hidden yields
//    an empty body — the existing fallback ladder (Jina, alternate links)
//    handles it. Never a silent unhide: a page hiding everything is either
//    JS-gated (the proxy reader is the rescue path) or hostile.
//
// Scope is deliberately inline-HTML only (no external stylesheet
// resolution), mirroring `hidden-content.ts`: a detector or remover that
// guesses from CSS files would over-fire to the point of noise. The
// predicates are shared with the reveal report through `parseStyle` so
// the two can never disagree about what "hidden" means.
// Color==background text is NOT removed here — that stays a
// report-only finding of `reveal: true`, matching pi-dent's sanitizer.
//
// Known limitation (CodeRabbit PR #246, deferred deliberately): inherited
// text properties (font-size, color, opacity) classify per-element, so a
// hidden parent with a visible overriding child (font-size:0 + 16px child)
// removes the child too. Pinned by test; descendant-override inspection is
// nontrivial and the dominant font-size:0 case is keyword stuffing.

import { parseStyle } from "./hidden-content.ts";

/**
 * Code points the sanitizer strips from visible text. Local on purpose: the
 * shared `INVISIBLE_ALL_RE` includes U+200C/U+200D (ZWNJ/ZWJ), which are
 * typography (emoji joining, Persian) — stripping them changes the text
 * (CodeRabbit PR #246). The reveal report keeps the full set (report-only);
 * removal gets the safe subset. Zero-width spaces, bidi controls and soft
 * hyphens still strip.
 */
const SANITIZER_INVISIBLE_RE =
	/[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\uFEFF\u00AD\u2066-\u2069]/g;

/**
 * Class/id tokens that hide an element in every mainstream framework's
 * convention (Bootstrap/Tailwind `d-none`/`hidden`, `sr-only`,
 * `visually-hidden`, Angular `ng-hide`/`cloak`, legacy `offscreen`…).
 * An allow-list of known-hiding spellings, matched exactly: a token nobody
 * planned for simply does not match, which errs toward keeping content.
 */
export const HIDDEN_CLASS_TOKENS: readonly string[] = [
	"a11y-hidden",
	"assistive-text",
	"cloak",
	"d-none",
	"element-hidden",
	"element-invisible",
	"hidden",
	"hide",
	"invisible",
	"is-hidden",
	"ng-hide",
	"off-screen",
	"offscreen",
	"screen-reader-only",
	"screen-reader-text",
	"screenreader-only",
	"skip-link",
	"sr-only",
	"sr-only-focusable",
	"u-hidden",
	"ui-helper-hidden-accessible",
	"visually-hidden",
	"visually-hidden-focusable",
	"visuallyhidden",
];

const TOKEN_SET = new Set(HIDDEN_CLASS_TOKENS);

// ─── Inline-style hiding table (pi-dent style.ts, adapted) ──────────

interface CssNumber {
	value: number;
	/** Lowercase unit; empty for a bare number. */
	unit: string;
}

const NUMBER = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)([a-z%]*)$/;

function cssNumber(text: string | undefined): CssNumber | undefined {
	if (text === undefined) return undefined;
	const match = NUMBER.exec(text.trim());
	if (!match?.[1]) return undefined;
	return { value: Number(match[1]), unit: match[2] ?? "" };
}

/** Longest single-property value whose function arguments are honored (ReDoS cap). */
const MAX_FUNCTION_VALUE_CHARS = 512;

/** Arguments of the first `name(…)` function(s) in a value, split on commas/slashes/spaces. */
function functionArgs(
	value: string,
	names: readonly string[],
): string[][] {
	// Degenerate values are refused, not honored: `clip:` + 64k `a`s drove the
	// unanchored `([a-z0-9-]+)\(` matcher quadratic (~3.8s at 64k, CodeRabbit PR
	// #246, CWE-1333). A single declaration never needs this many characters, and
	// refusing fails toward keeping content.
	if (value.length > MAX_FUNCTION_VALUE_CHARS) return [];
	const out: string[][] = [];
	const pattern = /([a-z0-9-]+)\(([^)]*)\)/g;
	for (const match of value.matchAll(pattern)) {
		if (match[1] && names.includes(match[1])) {
			out.push((match[2] ?? "").split(/[\s,/]+/).filter((a) => a !== ""));
		}
	}
	return out;
}

const isZero = (text: string | undefined): boolean =>
	text !== undefined && cssNumber(text)?.value === 0;

function hidesOpacity(value: string): boolean {
	const n = cssNumber(value);
	if (n === undefined) return false;
	if (n.unit === "%") return n.value < 10;
	return n.unit === "" && n.value < 0.1;
}

function hidesFontSize(value: string): boolean {
	const n = cssNumber(value);
	if (n === undefined) return false;
	if (n.value === 0) return true;
	if (n.unit === "px" || n.unit === "pt") return n.value < 1;
	if (["em", "rem", "ex", "ch"].includes(n.unit)) return n.value < 0.1;
	return n.unit === "%" && n.value < 10;
}

function hidesOffset(value: string): boolean {
	const n = cssNumber(value);
	if (n === undefined) return false;
	if (n.unit === "%") return n.value <= -100;
	return n.value <= -999;
}

function alphaIsZero(text: string | undefined): boolean {
	if (text === undefined) return false;
	const n = cssNumber(text);
	return n !== undefined && n.value === 0 && (n.unit === "" || n.unit === "%");
}

function hidesColor(value: string): boolean {
	if (value === "transparent") return true;
	const hex = /^#([0-9a-f]{4}|[0-9a-f]{8})$/.exec(value)?.[1];
	if (hex !== undefined) {
		return hex.length === 4 ? hex.endsWith("0") : hex.endsWith("00");
	}
	return functionArgs(value, ["rgba", "hsla", "rgb", "hsl"]).some((args) =>
		alphaIsZero(args[3]),
	);
}

function hidesClip(value: string): boolean {
	return functionArgs(value, ["rect"]).some(
		(args) =>
			args.length === 4 &&
			args.every((arg) => {
				const n = cssNumber(arg);
				return n !== undefined && n.value <= 1;
			}),
	);
}

function hidesClipPath(value: string): boolean {
	// inset(…) collapses only when opposing PERCENTAGE insets sum to ≥100% —
	// `inset(50% 0 0 0)` leaves the lower half visible (CodeRabbit PR #246).
	const inset = functionArgs(value, ["inset"]).some((args) => hidesInset(args));
	return inset || functionArgs(value, ["circle", "ellipse"]).some((args) => isZero(args[0]));
}

/** A percentage value, or undefined when the arg is not a percentage. */
function pct(arg: string | undefined): number | undefined {
	const n = cssNumber(arg);
	return n !== undefined && n.unit === "%" ? n.value : undefined;
}

/** Whether an `inset(…)` argument list collapses the shape (t+b ≥ 100% or l+r ≥ 100%). */
function hidesInset(args: string[]): boolean {
	if (args.length === 0 || args.length > 4) return false;
	// CSS inset shorthand: 1=all, 2=t/b l/r, 3=t l/r b, 4=t r b l.
	const top = args[0]!;
	const right = args[1] ?? args[0]!;
	const bottom = args[2] ?? args[0]!;
	const left = args[3] ?? right;
	const tb1 = pct(top);
	const tb2 = pct(bottom);
	if (tb1 !== undefined && tb2 !== undefined && tb1 + tb2 >= 100) return true;
	const lr1 = pct(left);
	const lr2 = pct(right);
	return lr1 !== undefined && lr2 !== undefined && lr1 + lr2 >= 100;
}

function hidesTransform(value: string): boolean {
	return functionArgs(value, ["scale", "scalex", "scaley", "scale3d"]).some(
		(args) => isZero(args[0]) || isZero(args[1]),
	);
}

const SIZE_PROPERTIES = ["width", "height", "max-width", "max-height"];
const OFFSET_PROPERTIES = ["left", "top", "right", "bottom", "margin-left", "margin-top"];
const OVERFLOW_PROPERTIES = ["overflow", "overflow-x", "overflow-y"];

/**
 * Whether an inline `style` value hides its element: display/visibility,
 * content-visibility, near-zero opacity or font-size, zero size with
 * clipped overflow, clip/clip-path collapse, zero scale, far-offscreen
 * text-indent, positioned offscreen offsets, or a transparent text color.
 * `clip:` and `top/left/…` offsets require position:absolute/fixed to apply
 * at all (CodeRabbit PR #246); text-indent hides only at genuine replacement
 * magnitudes (≤-999 absolute, ≤-100%). Exported for offline tests.
 */
export function styleHides(style: string): boolean {
	if (!style) return false;
	const d = parseStyle(style);
	const get = (property: string): string => (d[property] ?? "").toLowerCase();
	if (get("display") === "none") return true;
	if (["hidden", "collapse"].includes(get("visibility"))) return true;
	if (get("content-visibility") === "hidden") return true;
	if (hidesOpacity(get("opacity"))) return true;
	if (hidesFontSize(get("font-size"))) return true;
	const clipped = OVERFLOW_PROPERTIES.some((p) => ["hidden", "clip"].includes(get(p)));
	if (clipped && SIZE_PROPERTIES.some((p) => isZero(get(p)))) return true;
	// Legacy `clip` and `top/right/bottom/left` apply only to positioned elements.
	const positioned = get("position") === "absolute" || get("position") === "fixed";
	if (positioned && hidesClip(get("clip"))) return true;
	if (hidesClipPath(get("clip-path"))) return true;
	if (hidesTransform(get("transform"))) return true;
	if (isZero(get("scale").split(" ")[0])) return true;
	const indent = cssNumber(get("text-indent"));
	if (indent !== undefined) {
		// Only genuine offscreen replacement hides: -1px is a typographic outdent.
		const far = indent.unit === "%" ? indent.value <= -100 : indent.value <= -999;
		if (far) return true;
	}
	if (positioned && OFFSET_PROPERTIES.some((p) => hidesOffset(get(p)))) return true;
	return hidesColor(get("color"));
}

// ─── Element predicate ──────────────────────────────────────────────

function attr(el: any, name: string): string | null {
	return el.getAttribute?.(name) ?? null;
}

/** Whether a reader of the rendered page cannot see this element. */
function isHiddenFromReader(el: any): boolean {
	if (attr(el, "hidden") !== null) return true;
	if ((attr(el, "aria-hidden") ?? "").toLowerCase() === "true") return true;
	// `inert` disables interaction but not rendering (CodeRabbit PR #246) — NOT a hiding signal.
	if (attr(el, "popover") !== null) return true;
	const tag = String(el.tagName ?? "").toLowerCase();
	if (tag === "dialog" && attr(el, "open") === null) return true;
	const classes = (attr(el, "class") ?? "").toLowerCase().split(/[\t\n\f\r ]+/);
	if (classes.some((token) => TOKEN_SET.has(token))) return true;
	const id = attr(el, "id");
	if (id !== null && TOKEN_SET.has(id.toLowerCase())) return true;
	const style = attr(el, "style");
	return style !== null && styleHides(style);
}

/**
 * Sanitize a parsed document in place: remove every element a rendered-page
 * reader cannot see, and strip invisible code points (zero-width, bidi
 * controls, soft hyphens) from the remaining text nodes. Returns the number
 * of elements removed.
 *
 * Elements are visited via a manual stack (not TreeWalker) so a removed
 * subtree is never descended into, and a detached node is skipped harmlessly.
 */
export function sanitizeDocument(document: any): number {
	const root = document.body ?? document.documentElement;
	if (!root) return 0;
	let removed = 0;
	const stack: any[] = [root];
	while (stack.length > 0) {
		const node = stack.pop();
		if (!node) continue;
		if (node.nodeType === 3) {
			const text = node.textContent ?? "";
			if (text && SANITIZER_INVISIBLE_RE.test(text)) {
				// `test` with a /g regex advances lastIndex; reset it (a
				// module-level /g reused across calls must stay position-free).
				SANITIZER_INVISIBLE_RE.lastIndex = 0;
				node.textContent = text.replace(SANITIZER_INVISIBLE_RE, "");
			}
			continue;
		}
		if (node.nodeType !== 1) continue;
		if (isHiddenFromReader(node)) {
			node.remove?.();
			removed++;
			continue;
		}
		const kids = Array.from(node.childNodes ?? []);
		for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
	}
	return removed;
}
