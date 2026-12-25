// ─── Pure glob/wildcard matcher ──────────────────────────────────────
// Shared by lifecycle hooks and the session router. Implemented as a
// token-level dynamic-programming match instead of building a RegExp from
// the pattern: dynamic RegExp construction from config patterns is flagged
// by opengrep's detect-non-literal-regexp and can backtrack catastrophically
// (ReDoS). This matcher is polynomial, bounded by tokens × input length.
//
// Tokens:
// - `*`   matches any run of characters (optionally excluding `/`)
// - `**`  matches any run of characters including `/`
// - every other character is matched literally.
//
// When `consumeSlashAfterGlobstar` is set, a `/` immediately following `**`
// is absorbed by the globstar (legacy hooks semantics: `**/docs` matches
// `/docs` and `/a/docs`). When `singleStarExcludesSlash` is false, single
// `*` crosses `/` (legacy session-router semantics).

export interface GlobMatchOptions {
	/** `*` does not match `/` (standard glob semantics when true). */
	singleStarExcludesSlash?: boolean;
	/** A `**` token consumes an immediately following `/` as part of the globstar. */
	consumeSlashAfterGlobstar?: boolean;
}

const TOKEN_SINGLE_STAR = -1;
const TOKEN_GLOBSTAR = -2;
const SLASH_CODE = 47;
const STAR_CODE = 42;

function tokenizeGlob(
	pattern: string,
	consumeSlashAfterGlobstar: boolean,
): number[] {
	const tokens: number[] = [];
	for (let i = 0; i < pattern.length; ) {
		const code = pattern.charCodeAt(i);
		if (code === STAR_CODE) {
			if (i + 1 < pattern.length && pattern.charCodeAt(i + 1) === STAR_CODE) {
				tokens.push(TOKEN_GLOBSTAR);
				i += 2;
				if (
					consumeSlashAfterGlobstar &&
					i < pattern.length &&
					pattern.charCodeAt(i) === SLASH_CODE
				) {
					i++;
				}
			} else {
				tokens.push(TOKEN_SINGLE_STAR);
				i++;
			}
		} else {
			tokens.push(code);
			i++;
		}
	}
	return tokens;
}

/**
 * Match `input` against a `*`/`**` glob `pattern` without RegExp.
 * O(tokens × input.length) time, O(input.length) memory.
 */
export function matchGlob(
	pattern: string,
	input: string,
	options: GlobMatchOptions = {},
): boolean {
	const singleStarExcludesSlash = options.singleStarExcludesSlash === true;
	const tokens = tokenizeGlob(
		pattern,
		options.consumeSlashAfterGlobstar === true,
	);
	const inputLength = input.length;
	let prev = new Uint8Array(inputLength + 1);
	let cur = new Uint8Array(inputLength + 1);
	prev[0] = 1;
	let prevHasMatch = true;

	for (const token of tokens) {
		if (!prevHasMatch) return false;
		cur.fill(0);
		let curHasMatch = false;
		if (token === TOKEN_GLOBSTAR) {
			if (prev[0] === 1) {
				cur[0] = 1;
				curHasMatch = true;
			}
			for (let j = 1; j <= inputLength; j++) {
				if (prev[j] === 1 || cur[j - 1] === 1) {
					cur[j] = 1;
					curHasMatch = true;
				}
			}
		} else if (token === TOKEN_SINGLE_STAR) {
			if (prev[0] === 1) {
				cur[0] = 1;
				curHasMatch = true;
			}
			for (let j = 1; j <= inputLength; j++) {
				if (prev[j] === 1) {
					cur[j] = 1;
					curHasMatch = true;
				} else if (
					cur[j - 1] === 1 &&
					(!singleStarExcludesSlash ||
						input.charCodeAt(j - 1) !== SLASH_CODE)
				) {
					cur[j] = 1;
					curHasMatch = true;
				}
			}
		} else {
			for (let j = 1; j <= inputLength; j++) {
				if (prev[j - 1] === 1 && input.charCodeAt(j - 1) === token) {
					cur[j] = 1;
					curHasMatch = true;
				}
			}
		}
		const swap = prev;
		prev = cur;
		cur = swap;
		prevHasMatch = curHasMatch;
	}
	return prev[inputLength] === 1;
}
