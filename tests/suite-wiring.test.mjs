// ─── A test suite that never runs is not a detector ───────────────────
//
// Recurrence prevented (#173): suites were added but missing from the
// hand-written `test:all` list, so CI was green while they never ran. `test:all`
// is a pattern now. What is left to guard: a suite the pattern leaves out must
// run in a CI step of its own, and a script must not name a file that is gone
// (`node --test` ignores a missing path and exits 0).

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, globSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const { scripts } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

/** The test paths and patterns a script hands to `node --test`. */
const testArgs = (script) => (script ?? "").match(/tests\/[^\s"]+/g) ?? [];

/** The `npm run <script>` calls CI executes. A commented-out step is not one. */
function ciScripts(yaml) {
	const executed = yaml
		.split("\n")
		.map((line) => line.replace(/(^|\s)#.*$/, ""))
		.join("\n");
	return new Set([...executed.matchAll(/npm run ([\w:-]+)/g)].map((m) => m[1]));
}

test("CI runs every tests/*.test.mjs", () => {
	const yaml = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
	const ran = new Set(
		[...ciScripts(yaml)]
			.flatMap((name) => testArgs(scripts[name]))
			.flatMap((pattern) => globSync(pattern, { cwd: ROOT }))
			.map((path) => path.replaceAll("\\", "/")),
	);
	const never = readdirSync(join(ROOT, "tests"))
		.filter((name) => name.endsWith(".test.mjs") && !ran.has(`tests/${name}`));
	assert.deepEqual(never, [], "give each its own CI step, or let test:all's pattern match it");
});

test("a commented-out workflow step does not count as run", () => {
	const yaml = [
		"      - run: npm run test:all",
		"      # npm run test:cli",
		"      - run: echo done # npm run test:models",
	].join("\n");
	assert.deepEqual([...ciScripts(yaml)], ["test:all"]);
});

test("every test file a script names exists", () => {
	const missing = Object.entries(scripts).flatMap(([name, script]) =>
		testArgs(script)
			.filter((path) => !/[*!?]/.test(path) && !existsSync(join(ROOT, path)))
			.map((path) => `${name} -> ${path}`),
	);
	assert.deepEqual(missing, []);
});
