import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const temp = mkdtempSync(join(tmpdir(), "pi-webaio-webfetch-package-"));
let tarball;

function run(command, args, cwd, env = process.env) {
	return execFileSync(command, args, {
		cwd,
		env,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function filesBelow(directory, prefix = "") {
	const entries = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) entries.push(...filesBelow(join(directory, entry.name), relative));
		else entries.push(relative);
	}
	return entries.sort();
}

try {
	run(npm, ["run", "build:dist"], root);
	const pack = JSON.parse(run(npm, ["pack", "--json", "--ignore-scripts"], root));
	tarball = resolve(root, pack[0].filename);
	const consumer = join(temp, "consumer");
	const state = join(temp, "state");
	mkdirSync(consumer, { recursive: true });
	mkdirSync(state, { recursive: true });
	writeFileSync(
		join(consumer, "package.json"),
		JSON.stringify({ name: "pi-webaio-static-api-smoke", private: true, type: "module" }),
	);
	const isolatedEnv = {
		...process.env,
		HOME: state,
		TMPDIR: state,
		TEMP: state,
		TMP: state,
	};
	run(
		npm,
		["install", "--ignore-scripts", tarball],
		consumer,
		isolatedEnv,
	);

	// A plain install once brought pi with its AI SDKs and PDF.js with a native
	// drawing library: 371 MB, of which 285 MB was never used.
	for (const unused of ["@earendil-works", "pdfjs-dist", "@napi-rs"]) {
		assert.equal(existsSync(join(consumer, "node_modules", unused)), false, `${unused} is installed`);
	}
	const bin = join(consumer, "node_modules", "pi-webaio", "bin");
	assert.match(run(process.execPath, [join(bin, "pi-webaio-cli.mjs"), "list"], consumer, isolatedEnv), /aio-websearch/);
	const mcp = execFileSync(process.execPath, [join(bin, "pi-webaio-mcp.mjs")], {
		cwd: consumer,
		env: isolatedEnv,
		encoding: "utf8",
		timeout: 30_000,
		stdio: ["pipe", "pipe", "pipe"],
		input: [
			{ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
			{ method: "notifications/initialized" },
			{ id: 2, method: "tools/list" },
		].map((message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`).join(""),
	});
	assert.match(mcp, /"name":"aio-webfetch"/);

	// The static entrypoint must load without either browser implementation.
	// Keep wreq's platform binding installed.
	for (const browserPackage of ["playwright", "playwright-core"]) {
		rmSync(join(consumer, "node_modules", browserPackage), {
			recursive: true,
			force: true,
		});
		assert.equal(existsSync(join(consumer, "node_modules", browserPackage)), false);
	}
	const before = filesBelow(state);
	writeFileSync(
		join(consumer, "smoke.mjs"),
		`import assert from "node:assert/strict";
const before = new Set(process._getActiveHandles());
const api = await import("pi-webaio/webfetch");
assert.equal(typeof api.fetch, "function");
assert.equal(typeof api.fetchPage, "function");
assert.equal(api.createStaticWebFetcher, undefined);
await new Promise((resolve) => setImmediate(resolve));
const unexpected = process._getActiveHandles().filter((handle) =>
  !before.has(handle) && ![process.stdin, process.stdout, process.stderr].includes(handle),
);
assert.deepEqual(unexpected.map((handle) => handle.constructor?.name ?? "unknown"), []);
`,
	);
	run(process.execPath, ["smoke.mjs"], consumer, isolatedEnv);
	assert.deepEqual(filesBelow(state), before);
	console.log(`Static webfetch package smoke passed: ${basename(tarball)}`);
} finally {
	if (tarball) rmSync(tarball, { force: true });
	rmSync(temp, { recursive: true, force: true });
}
