// Process crash guard (issue #125 — "pi agent shouldn't crash in timeout").
//
// Recurrence this prevents: Node's default unhandled-rejection mode kills the
// whole host process when any promise rejects without a handler — e.g. a
// background search lane that settles (or times out) after its tool call has
// already returned. The user's pi session died this way more than once
// (#125: "when a timeout happens it raises exception and isn't catching pi
// agent to crash … extension could reach timeout but not crash agent").
//
// It must only hold back our errors: a pi that hides its own, or another
// extension's, goes on in a broken state.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";

/** Spawn a node child running `script` as an ESM module with TS stripping. */
function spawnNode(script, extraArgs = []) {
	return new Promise((resolve) => {
		const child = spawn(
			process.execPath,
			["--experimental-strip-types", "--input-type=module", "-e", script, ...extraArgs],
			{
				cwd: process.cwd(),
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => (stdout += chunk));
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.on("close", (code) => resolve({ code, stdout, stderr }));
	});
}

test("baseline: without the guard a stray rejection kills the host (issue #125 recurrence)", async () => {
	// Documents the defect shape the guard exists for: on pre-fix code there
	// is no guard anywhere in the host process, so this exact script — a
	// promise that rejects after its caller detached, the shape of a late
	// timeout lane — crashes the process under Node's default mode.
	// Asserted version-independently: the host must die before printing ALIVE
	// (Node's default mode prints the bare error, not an ERR_ code name).
	const { code, stdout, stderr } = await spawnNode(
		`new Promise((_, reject) => setTimeout(() => reject(new Error("stray timeout rejection")), 10));` +
			`setTimeout(() => { console.log("ALIVE"); process.exit(0); }, 500);`,
	);
	assert.notEqual(code, 0, "host must crash without the guard (documents the defect)");
	assert.doesNotMatch(stdout, /ALIVE/, "host must die before reaching the survival marker");
	assert.match(stderr, /stray timeout rejection/, "the rejection reason must reach stderr");
});

test("guard keeps the host alive through stray rejection + timer throw and records both", async () => {
	const script = `
		const guard = await import("./src/crash-guard.ts");
		guard.installCrashGuard();
		const { runInCallContext, runDetached } = await import("./src/call-context.ts");
		runInCallContext({}, () => {
			// Shape 1: background lane rejects after its caller detached (issue #125).
			new Promise((_, reject) => setTimeout(() => reject(new Error("stray timeout rejection")), 10));
			// Shape 2: synchronous throw inside a timer callback.
			runDetached(() => setTimeout(() => { throw new Error("timer boom"); }, 20));
		});
		setTimeout(() => {
			console.log("ALIVE");
			console.log(JSON.stringify({
				records: guard.crashGuardRecords().map((r) => ({ kind: r.kind, message: r.message })),
			}));
			process.exit(0);
		}, 500);
	`;
	const { code, stdout, stderr } = await spawnNode(script);
	assert.equal(code, 0, `host must survive with the guard; stderr: ${stderr}`);
	assert.match(stdout, /ALIVE/);
	const payload = JSON.parse(stdout.match(/\{.*\}/s)[0]);
	const kinds = payload.records.map((r) => r.kind).sort();
	assert.deepEqual(kinds, ["uncaughtException", "unhandledRejection"]);
	assert.ok(payload.records.some((r) => /stray timeout rejection/.test(r.message)));
	assert.ok(payload.records.some((r) => /timer boom/.test(r.message)));
	// Bounded observability: the first record writes one stderr line even
	// without PI_WEBAIO_DEBUG so a silent survival is still reportable (#125
	// arrived with no evidence at all).
	assert.match(stderr, /\[pi-webaio:crash-guard\] suppressed a fatal process error/);
});

test("guard records are bounded: first 5 keep stacks, the rest collapse into a counter", async () => {
	// Runs in a child process: node:test attributes stray rejections inside a
	// test to the test itself (failureType: 'unhandledRejection') even when
	// another listener also records them, so the in-process shape cannot pass
	// under the runner. The child exercises the same real seam.
	const script = `
		const guard = await import("./src/crash-guard.ts");
		guard.installCrashGuard({ ownsProcess: true });
		guard.installCrashGuard(); // idempotent: no duplicate handlers
		for (let i = 0; i < 7; i++) {
			// Deliberately unhandled: only the guard's listener receives these.
			void Promise.reject(new Error(\`stray-\${i}\`));
		}
		setTimeout(() => {
			console.log(JSON.stringify({
				records: guard.crashGuardRecords().map((r) => ({
					message: r.message,
					stackLength: r.stack?.length ?? 0,
					stackFirstLine: (r.stack ?? "").split("\\n")[0],
				})),
				suppressed: guard.crashGuardSuppressedCount(),
			}));
			process.exit(0);
		}, 100);
	`;
	const { code, stdout, stderr } = await spawnNode(script);
	assert.equal(code, 0, `child must survive; stderr: ${stderr}`);
	const payload = JSON.parse(stdout.trim().split("\n").pop());
	assert.equal(payload.records.length, 5, "records capped at 5");
	assert.match(payload.records[0].message, /stray-0/);
	assert.equal(payload.suppressed, 2, "excess events counted, not recorded");
	// Each record keeps a bounded stack so the first events stay debuggable.
	assert.ok(payload.records[0].stackLength > 0 && payload.records[0].stackLength <= 2000);
	assert.match(payload.records[0].stackFirstLine, /stray-0/);
});

const INSTALL = 'const guard = await import("./src/crash-guard.ts"); guard.installCrashGuard();';
const ALIVE = 'setTimeout(() => { console.log("ALIVE", guard?.crashGuardRecords().length); process.exit(0); }, 200);';
const FOREIGN = {
	rejection: 'Promise.reject(new Error("not ours"));',
	exception: 'setTimeout(() => { throw new Error("not ours"); }, 5);',
};

for (const [kind, raise] of Object.entries(FOREIGN)) {
	test(`a foreign ${kind} ends the process as it does without the guard`, async () => {
		const [without, guarded] = await Promise.all([
			spawnNode(`let guard; ${ALIVE} ${raise}`),
			spawnNode(`${INSTALL} ${ALIVE} ${raise}`),
		]);
		assert.equal(without.code, 1);
		assert.equal(guarded.code, 1);
		assert.equal(guarded.stdout, "");
		assert.match(guarded.stderr, /Error: not ours/);
		assert.doesNotMatch(guarded.stderr, /crash-guard\]/);
	});

	test(`a foreign ${kind} is left to the host's own handler`, async () => {
		const { code, stdout } = await spawnNode(
			`${INSTALL} for (const e of ["unhandledRejection", "uncaughtException"]) process.on(e, (err) => console.log("host saw", e, err.message)); ${ALIVE} ${raise}`,
		);
		assert.equal(code, 0);
		assert.equal(stdout, `host saw ${kind === "rejection" ? "unhandledRejection" : "uncaughtException"} not ours\nALIVE 0\n`);
	});
}

test("the MCP server's own process survives any stray error", async () => {
	const { code, stdout, stderr } = await spawnNode(
		`await import("./src/mcp-server.ts"); setTimeout(() => { console.log("ALIVE"); process.exit(0); }, 50); ${FOREIGN.rejection} ${FOREIGN.exception}`,
	);
	assert.equal(code, 0, stderr);
	assert.equal(stdout, "ALIVE\n");
});

test("an error with our code in its stack is ours outside a call too", async () => {
	const { code, stdout } = await spawnNode(
		`${INSTALL} const { requireChromeAllowed, runInCallContext } = await import("./src/call-context.ts"); let error; try { runInCallContext({ policy: { chrome: false } }, requireChromeAllowed); } catch (err) { error = err; } ${ALIVE} Promise.reject(error);`,
	);
	assert.equal(code, 0);
	assert.equal(stdout, "ALIVE 1\n");
});

// Recurrence: a second copy of the package left every foreign error to the first,
// and the first to the second.
test("two copies of the package share one guard", async () => {
	const COPY = `const { mkdtempSync, cpSync, rmSync, symlinkSync } = await import("node:fs"); const { tmpdir } = await import("node:os"); const { pathToFileURL } = await import("node:url");
		const dir = mkdtempSync(tmpdir() + "/webaio copy-"); process.on("exit", () => rmSync(dir, { recursive: true }));
		for (const f of ["src/crash-guard.ts", "src/call-context.ts", "src/debug.ts", "src/content-hash.ts", "package.json"]) cpSync(f, dir + "/" + f);
		const second = await import(pathToFileURL(dir + "/src/crash-guard.ts").href); second.installCrashGuard();`;
	const foreign = await spawnNode(`${INSTALL} ${COPY} ${ALIVE} ${FOREIGN.rejection}`);
	assert.equal(foreign.code, 1);
	assert.match(foreign.stderr, /Error: not ours/);
	const own = await spawnNode(
		`${INSTALL} ${COPY} const { runInCallContext } = await import(pathToFileURL(dir + "/src/call-context.ts").href); ${ALIVE} runInCallContext({}, () => { ${FOREIGN.rejection} });`,
	);
	assert.equal(own.code, 0, own.stderr);
	assert.equal(own.stdout, "ALIVE 1\n");
	// Outside a call the copy knows its own code by path, also with a space in it.
	const raised = await spawnNode(
		`${INSTALL} ${COPY} const { hashContent } = await import(pathToFileURL(dir + "/src/content-hash.ts").href); ${ALIVE} (async () => hashContent(1))();`,
	);
	assert.equal(raised.code, 0, raised.stderr);
});

test("only the code that raised an error makes it ours", async () => {
	const { code, stderr } = await spawnNode(
		`${INSTALL} ${ALIVE} Promise.reject(new Error("cannot parse " + process.cwd() + "/src/fetch.ts"));`,
	);
	assert.equal(code, 1);
	assert.doesNotMatch(stderr, /crash-guard\]/);
});

test("an error Node or the language raised for our code is ours", async () => {
	const { code, stdout, stderr } = await spawnNode(
		`${INSTALL} const { hashContent } = await import("./src/content-hash.ts"); ${ALIVE} (async () => hashContent(1))();`,
	);
	assert.equal(code, 0, stderr);
	assert.equal(stdout, "ALIVE 1\n");
	assert.match(stderr, /must be of type string/);
	const language = await spawnNode(
		`${INSTALL} const { extractWikipedia } = await import("./src/verticals/wikipedia.ts"); ${ALIVE} (async () => extractWikipedia("https://en.wikipedia.org/wiki/%E0%A4"))();`,
	);
	assert.equal(language.code, 0, language.stderr);
	assert.match(language.stderr, /URI malformed/);
});

test("an error with a stack that is no text is left to the host", async () => {
	const { code, stdout } = await spawnNode(
		`${INSTALL} process.on("unhandledRejection", () => console.log("host handled")); ${ALIVE} Promise.reject(Object.assign(new Error("odd"), { stack: 42 }));`,
	);
	assert.equal(code, 0);
	assert.match(stdout, /^host handled\n/);
});

test("the pi extension installs the guard", async () => {
	const { code, stdout, stderr } = await spawnNode(
		`await import("./index.ts"); const guard = await import("./src/crash-guard.ts"); const { runInCallContext } = await import("./src/call-context.ts"); ${ALIVE} runInCallContext({}, () => { ${FOREIGN.rejection} });`,
	);
	assert.equal(code, 0, stderr);
	assert.equal(stdout, "ALIVE 1\n");
});

for (const [when, start] of Object.entries({
	later: `setTimeout(() => { throw new Error("pi's renderer broke"); }, 1);`,
	"at once": `void (async () => { throw new Error("pi's renderer broke"); })();`,
})) test(`work pi starts on a progress update is not ours when it fails ${when}`, async () => {
	const { code, stderr } = await spawnNode(
		`const { default: register } = await import("./index.ts"); const guard = await import("./src/crash-guard.ts");
		const tools = {};
		register({ registerTool: (tool) => { tools[tool.name] = tool; }, on() {} });
		const onUpdate = () => { ${start} };
		await tools["aio-webresult"].execute("0", { id: "none" }); // no callback is fine too
		await tools["aio-webresearch"].execute("1", { query: "x", writeBundle: false }, undefined, onUpdate).catch(() => {});
		${ALIVE}`,
	);
	assert.equal(code, 1);
	assert.match(stderr, /pi's renderer broke/);
	assert.doesNotMatch(stderr, /crash-guard\]/);
});
