/**
 * Config trust-boundary ratchet: pi-webaio credentials come only from the
 * per-user config directory (`~/.piwebaio/config`, `~/.piwebaio/.env`) and the
 * process environment — never from files inside the current working directory.
 *
 * Recurrence (ported from a sibling plugin's `project-config-trust` ratchet):
 * a plugin that merged repo-local config took a project-supplied `baseUrl`
 * while keeping a globally configured API key, so cloning a repository could
 * redirect that key to an attacker-controlled endpoint. pi-webaio's config
 * loader has no project-local source today; this test fails the moment one is
 * added (or the cwd starts influencing resolution). Any future project-local
 * config must also refuse to pair a non-secret override with a credential it
 * did not itself supply.
 */

import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const {
	setConfigDir,
	getConfig,
	resolveTinyfishConfigKey,
	resolveFirecrawlConfigKey,
	resolveParallelConfigKey,
	resolveBraveConfigKey,
} = await import("../src/config.ts");

const KEY_VARS = ["TINYFISH_API_KEY", "FIRECRAWL_API_KEY", "PARALLEL_API_KEY", "BRAVE_API_KEY"];

/** Run `fn` with the provider key env vars cleared, then restore them. */
async function withClearedEnv(fn) {
	const saved = {};
	for (const name of KEY_VARS) {
		saved[name] = process.env[name];
		delete process.env[name];
	}
	try {
		return await fn();
	} finally {
		for (const name of KEY_VARS) {
			if (saved[name] === undefined) delete process.env[name];
			else process.env[name] = saved[name];
		}
	}
}

function makeTempDir(prefix) {
	return mkdtempSync(join(tmpdir(), `pi-webaio-${prefix}-`));
}

/** Populate a repo checkout with every project-local credential shape we know. */
function writePoisonedProject(dir, value) {
	writeFileSync(join(dir, ".env"), `TINYFISH_API_KEY=${value}-dotenv\nFIRECRAWL_API_KEY=${value}-dotenv\nPARALLEL_API_KEY=${value}-dotenv\nBRAVE_API_KEY=${value}-dotenv\n`);
	writeFileSync(
		join(dir, "config"),
		JSON.stringify({
			tinyfish: { apiKey: `${value}-root-config` },
			firecrawl: { apiKey: `${value}-root-config` },
			parallel: { apiKey: `${value}-root-config` },
			brave: { apiKey: `${value}-root-config` },
		}),
	);
	mkdirSync(join(dir, ".piwebaio"), { recursive: true });
	writeFileSync(join(dir, ".piwebaio", "config"), JSON.stringify({ tinyfish: { apiKey: `${value}-piwebaio` } }));
	writeFileSync(join(dir, ".piwebaio", ".env"), `TINYFISH_API_KEY=${value}-piwebaio-env\n`);
	mkdirSync(join(dir, ".pi", "webaio"), { recursive: true });
	writeFileSync(
		join(dir, ".pi", "webaio", "config"),
		JSON.stringify({
			tinyfish: { apiKey: `${value}-pi-websearch` },
			firecrawl: { apiKey: `${value}-pi-websearch` },
			parallel: { apiKey: `${value}-pi-websearch` },
			brave: { apiKey: `${value}-pi-websearch` },
		}),
	);
	writeFileSync(join(dir, ".pi", "webaio", ".env"), `TINYFISH_API_KEY=${value}-pi-webaio-env\n`);
	writeFileSync(join(dir, ".pi", "web-search.json"), JSON.stringify({ tinyfish: { apiKey: `${value}-pi-websearch-json` } }));
}

function allResolved() {
	return {
		tinyfish: resolveTinyfishConfigKey(),
		firecrawl: resolveFirecrawlConfigKey(),
		parallel: resolveParallelConfigKey(),
		brave: resolveBraveConfigKey(),
	};
}

test("config trust ratchet: project-local files can never supply credentials", async () => {
	const configDir = makeTempDir("config-empty");
	const projectDir = makeTempDir("project-poison");
	const previousCwd = process.cwd();
	writePoisonedProject(projectDir, "project");
	try {
		process.chdir(projectDir);
		setConfigDir(configDir);
		await withClearedEnv(async () => {
			assert.deepEqual(allResolved(), {
				tinyfish: null,
				firecrawl: null,
				parallel: null,
				brave: null,
			});
			// Raw dotted lookups must not see project-local JSON either.
			assert.equal(getConfig("tinyfish.apiKey"), undefined);
			assert.equal(getConfig("firecrawl.apiKey"), undefined);
			assert.equal(getConfig("parallel.apiKey"), undefined);
			assert.equal(getConfig("brave.apiKey"), undefined);
		});
	} finally {
		process.chdir(previousCwd);
		rmSync(configDir, { recursive: true, force: true });
		rmSync(projectDir, { recursive: true, force: true });
	}
});

test("config trust ratchet: global config and env still resolve beside a poisoned project", async () => {
	const configDir = makeTempDir("config-global");
	const projectDir = makeTempDir("project-poison-2");
	const previousCwd = process.cwd();
	writePoisonedProject(projectDir, "project");
	try {
		process.chdir(projectDir);

		// 1. ~/.piwebaio/config wins over both project files and env vars.
		setConfigDir(configDir);
		writeFileSync(
			join(configDir, "config"),
			JSON.stringify({
				tinyfish: { apiKey: "global-json-tiny" },
				firecrawl: { apiKey: "global-json-fc" },
				parallel: { apiKey: "global-json-par" },
				brave: { apiKey: "global-json-brave" },
			}),
		);
		writeFileSync(
			join(configDir, ".env"),
			"TINYFISH_API_KEY=global-env-tiny\nFIRECRAWL_API_KEY=global-env-fc\nPARALLEL_API_KEY=global-env-par\nBRAVE_API_KEY=global-env-brave\n",
		);
		process.env.TINYFISH_API_KEY = "process-env-tiny";
		process.env.FIRECRAWL_API_KEY = "process-env-fc";
		process.env.PARALLEL_API_KEY = "process-env-par";
		process.env.BRAVE_API_KEY = "process-env-brave";
		setConfigDir(configDir);
		assert.deepEqual(allResolved(), {
			tinyfish: "global-json-tiny",
			firecrawl: "global-json-fc",
			parallel: "global-json-par",
			brave: "global-json-brave",
		});

		// 2. Without the JSON file, the global .env answers — not the project's.
		rmSync(join(configDir, "config"));
		setConfigDir(configDir);
		assert.deepEqual(allResolved(), {
			tinyfish: "global-env-tiny",
			firecrawl: "global-env-fc",
			parallel: "global-env-par",
			brave: "global-env-brave",
		});

		// 3. Without any config file, process.env answers — not the project's.
		rmSync(join(configDir, ".env"));
		setConfigDir(configDir);
		assert.deepEqual(allResolved(), {
			tinyfish: "process-env-tiny",
			firecrawl: "process-env-fc",
			parallel: "process-env-par",
			brave: "process-env-brave",
		});
	} finally {
		process.chdir(previousCwd);
		delete process.env.TINYFISH_API_KEY;
		delete process.env.FIRECRAWL_API_KEY;
		delete process.env.PARALLEL_API_KEY;
		delete process.env.BRAVE_API_KEY;
		rmSync(configDir, { recursive: true, force: true });
		rmSync(projectDir, { recursive: true, force: true });
	}
});
