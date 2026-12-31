// The Pi Roam plugin's manifest against the package it ships in. The plugin's own tests need Node 26 and
// Pi Roam: `npm run test:pi-roam`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));

// A release that bumps package.json alone: Pi Roam refuses to install a plugin whose two versions differ.
test("roam/plugin.json has the package's version", () => {
	assert.equal(read("roam/plugin.json").version, read("package.json").version);
});
