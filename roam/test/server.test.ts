// The web tools' settings, keys and keyed requests on the server.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, defineFacet, type PiRoamPrincipal, type PluginFacet, until, withTicks } from "@earendil-works/pi-roam/v1";
import { FileVaultKind } from "@earendil-works/pi-roam/v1/secrets";
import { OneThing, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { builtInPlugin, ids, type KindServer, kindServer, pluginFacet, refused, standInConfig, within } from "@earendil-works/pi-roam/v1/testing";
import { DEFAULT_OPTIONS, WebToolsKind } from "../contract.ts";
import server from "../server.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const KEY = "key-4711";
const EXTRACT = { provider: "parallel", url: "https://api.parallel.ai/v1beta/extract", method: "POST", headers: {} } as const;

let n: KindServer<typeof WebToolsKind>;
let place: Awaited<ReturnType<typeof n.workspace>>;
let dir: string;
let sent: { url: string; init: RequestInit }[];
let reply: () => Response;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "webaio-server-"));
	const dataDir = join(dir, "data");
	await mkdir(dataDir, { mode: 0o700 });
	/** What the vault reads of the server: its data directory. */
	const runtime: PluginFacet<PiRoamPrincipal> = {
		name: "pi.server",
		facet: defineFacet((host) =>
			host.serve(ServerRuntime, {
				compose: () =>
					({ machine: { user: "ann", hostname: "test" }, config: standInConfig(), dataDir }) as unknown as ServerRuntime,
			}),
		),
	};
	n = await kindServer({ name: "webaio", root, server }, WebToolsKind, context, [
		runtime,
		await pluginFacet(builtInPlugin("secrets"), "server", context),
	]);
	const vault = await n.host.get(OneThing, { kind: FileVaultKind.name }, context);
	await until(vault.thing, (thing) => thing !== "", within("the vault", context));
	vault.release();
	place = await n.workspace(ids.session("s1"));
	sent = [];
	reply = () => Response.json({ ok: true });
	mock.method(globalThis, "fetch", async (url: string | URL, init: RequestInit) => {
		sent.push({ url: String(url), init });
		return reply();
	});
});

afterEach(async () => {
	mock.restoreAll();
	await n.close();
	await rm(dir, { recursive: true, force: true });
});

describe("the web tools on the server", () => {
	it("keep what a make gives and change one setting at a time", async () => {
		const tools = await n.thingIn(place, "Web", { disabled: ["research", "search"], chrome: false });
		const kim = await n.person("Kim");
		await n.holding(kim, place, tools, async (ref, ctx) => {
			const edit = withTicks(ref, "edit")!;
			assert.deepEqual(edit.disabled.value, ["search", "research"]);
			assert.deepEqual(edit.options.value, { ...DEFAULT_OPTIONS, chrome: false });
			// Two at once: a read of the old value before the write would lose one.
			await Promise.all([
				edit.switchTool({ tool: "map", on: false }, ctx),
				edit.switchTool({ tool: "search", on: true }, ctx),
				edit.configure({ results: 3 }, ctx),
				edit.configure({ paywallBypass: true }, ctx),
			]);
		});
		await n.holding(kim, place, tools, async (ref) => {
			const read = withTicks(ref, "read")!;
			assert.deepEqual(read.disabled.value, ["map", "research"]);
			assert.deepEqual(read.options.value, { ...DEFAULT_OPTIONS, chrome: false, results: 3, paywallBypass: true });
		});
	});

	it("let a viewer read them and change nothing", async () => {
		const tools = await n.thingIn(place, "Web", { disabled: [] });
		const leo = await n.person("Leo");
		await n.role(n.pi, n.pi, { kind: "person", person: leo.person }, "viewer");
		await n.holding(leo, place, tools, async (ref) => {
			assert.deepEqual(withTicks(ref, "read")?.disabled.value, []);
			assert.equal(withTicks(ref, "edit"), undefined);
			assert.equal(withTicks(ref, "credentials"), undefined);
			assert.equal(withTicks(ref, "use"), undefined, "a person has no use for the keyed requests");
		});
	});
});

describe("a service's key", () => {
	/** Tools with `KEY` saved for Parallel, and `fn` run as the session's agent. */
	async function asAgent<T>(
		fn: (ref: NonNullable<ReturnType<typeof useOf>>, ctx: Parameters<Parameters<typeof n.holding>[3]>[1]) => Promise<T>,
	): Promise<T> {
		const tools = await n.thingIn(place, "Web", { disabled: [] });
		const kim = await n.person("Kim");
		await n.holding(kim, place, tools, async (ref, ctx) => {
			assert.deepEqual(await withTicks(ref, "credentials")!.setKey({ provider: "parallel", key: ` ${KEY}\n` }, ctx), [
				"parallel",
			]);
		});
		return n.giving({ session: ids.session("s1"), workspace: place }, [tools], (_part, ctx, [held]) =>
			fn(useOf(held!.ref)!, ctx),
		);
	}
	const useOf = (ref: Parameters<Parameters<typeof n.holding>[3]>[0]) => withTicks(ref, "use");

	it("goes to its service in its header, and no answer shows it", async () => {
		reply = () => new Response("slow down", { status: 429, headers: { "retry-after": "7", "set-cookie": "a=b" } });
		await asAgent(async (use, ctx) => {
			assert.deepEqual(use.keys.value, ["parallel"]);
			const answer = await use.send({ ...EXTRACT, headers: { "X-Api-Key": "mine" }, body: "{}" }, ctx);
			assert.deepEqual(answer, {
				status: 429,
				headers: { "content-type": "text/plain;charset=UTF-8", "retry-after": "7" },
				body: "slow down",
			});
		});
		assert.equal(sent.length, 1);
		assert.equal(new Headers(sent[0]!.init.headers).get("x-api-key"), KEY);
		assert.equal(sent[0]!.init.redirect, "error");
	});

	// An agent writes the address: a prefix check would send the key to `api.parallel.ai.evil.example`.
	it("goes to no other address", async () => {
		await asAgent(async (use, ctx) => {
			for (const url of [
				"https://api.parallel.ai.evil.example/x",
				"https://api.parallel.ai@evil.example/x",
				"http://api.parallel.ai/x",
				"https://api.parallel.ai:8443/x",
				"https://api.firecrawl.dev/x",
				"nonsense",
			]) {
				await refused(use.send({ ...EXTRACT, url }, ctx), "forbidden");
			}
			await refused(use.send({ ...EXTRACT, provider: "brave" }, ctx), "forbidden");
		});
		assert.deepEqual(sent, []);
	});

	it("is refused when it is no header value, and gone when removed", async () => {
		const tools = await n.thingIn(place, "Web", { disabled: [] });
		const kim = await n.person("Kim");
		await n.holding(kim, place, tools, async (ref, ctx) => {
			const credentials = withTicks(ref, "credentials")!;
			await refused(credentials.setKey({ provider: "brave", key: "two\nlines" }, ctx), "invalid", "badKey");
			await credentials.setKey({ provider: "brave", key: "one" }, ctx);
			assert.deepEqual(await credentials.setKey({ provider: "tinyfish", key: "two" }, ctx), ["brave", "tinyfish"]);
			assert.deepEqual(await credentials.clearKey({ provider: "brave" }, ctx), ["tinyfish"]);
		});
	});

	it("stops an answer that is too large", async () => {
		reply = () => new Response(new Uint8Array(8 * 1024 * 1024 + 1));
		await asAgent((use, ctx) => refused(use.send(EXTRACT, ctx), "invalid"));
	});
});
