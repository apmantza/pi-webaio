// The web tools in a real session: a scripted model calls them from code mode, over a network of the test's own.

import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	type Ctx,
	type PiRoamPrincipal,
	type Reference,
	until,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { makeThing, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import {
	builtInPlugin,
	ids,
	owner,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { PROVIDERS, type WebToolsId, WebToolsKind } from "../contract.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const SITE = "https://docs.example.com";
const PAGES: Record<string, string> = {
	"/": "The start page links to the other pages and says little about anything else.",
	"/tokens": "A token lives for ninety minutes. Afterwards the client asks for another one.",
	"/colors": "The palette has eleven colours, and each of them has a dark and a light shade.",
};

/** Every address asked for, by either of the two ways out. */
let asked: string[];
/** Set by a test that answers an address itself. */
let answer: ((url: string, init: RequestInit) => Response | undefined | Promise<Response | undefined>) | undefined;

const page = (path: string) => `<!doctype html><html><head><title>Page ${path}</title></head><body><main><article>
<h1>Page ${path}</h1><p>${`${PAGES[path]} `.repeat(12)}</p></article>
<nav>${Object.keys(PAGES).map((to) => `<a href="${SITE}${to}">${to}</a>`).join(" ")}</nav></main></body></html>`;

async function network(url: string, init: RequestInit = {}): Promise<Response> {
	// A `Response` made here has no address of its own, and pages are filed by it.
	return Object.defineProperty(await answered(url, init), "url", { value: url });
}

async function answered(url: string, init: RequestInit): Promise<Response> {
	asked.push(url);
	const own = await answer?.(url, init);
	if (own !== undefined) return own;
	const { origin, pathname } = new URL(url);
	if (origin === SITE && pathname in PAGES) {
		return new Response(page(pathname), { headers: { "content-type": "text/html" } });
	}
	if (url === `${SITE}/sitemap.xml`) {
		const urls = Object.keys(PAGES).map((path) => `<url><loc>${SITE}${path}</loc></url>`);
		return new Response(`<?xml version="1.0"?><urlset>${urls.join("")}</urlset>`, {
			headers: { "content-type": "application/xml" },
		});
	}
	return new Response("no such page", { status: 404 });
}

mock.module("wreq-js", {
	namedExports: {
		fetch: network,
		getProfiles: () => ["chrome_145", "firefox_147", "safari_26", "edge_145"],
		createSession: async () => ({ fetch: network, close: async () => {} }),
	},
} as never);
// A browser that never starts: a real one would ask the live address.
let browsers = 0;
mock.module("playwright", {
	namedExports: {
		chromium: {
			launch: async () => {
				browsers++;
				throw new Error("no browser here");
			},
		},
	},
} as never);
mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) =>
	network(input instanceof Request ? input.url : String(input), init),
);

// The test's sites are in no DNS: without this, each test would need a resolver that makes an address up.
const lookup = dns.lookup;
mock.method(dns, "lookup", async (host: string, options: object) =>
	host.endsWith(".example.com") ? [{ address: "93.184.215.14", family: 4 }] : lookup(host, options),
);
syncBuiltinESMExports();
// Nor may a 404 of the test's site be tried again in a real browser, which would ask the live address.
process.env.PI_WEBAIO_404_BROWSER_ESCALATION = "0";

let t: TestServer;
let h: TestHarness;
let folder: string;
let tools: WebToolsId;

before(async () => {
	folder = await realpath(await mkdtemp(join(tmpdir(), "webaio-worker-")));
	await mkdir(join(folder, "work"));
	asked = [];
	t = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, context);
	const machine = await t.host.root(async (ctx) => {
		const one = await ctx.get(OneThing, { kind: ThisDevice.name });
		return ids.thing(await until(one.thing, (id) => id !== "", within("this device", ctx)), ThisDevice);
	}, context);
	h = await testHarness(t, { plugins: [root, builtInPlugin("environments")], location: { machine, folder: ids.folder(join(folder, "work")) } }, context);
	tools = await make({ chrome: false });
});

after(async () => {
	await h?.close(context);
	await t?.close(context);
	await rm(folder, { recursive: true, force: true });
});

beforeEach(() => {
	asked = [];
	answer = undefined;
});

/** Makes web tools in the session's workspace, which then are the nearest. */
async function make(input: object): Promise<WebToolsId> {
	const { person } = await owner(t, context);
	const { thing } = await t.host.root(
		async (ctx) =>
			makeThing(
				await ctx.get(Things, {}),
				WebToolsKind,
				{ workspace: h.workspace, name: "Web", input: { disabled: [], ...input }, by: { kind: "person", person } },
				ctx,
			),
		context,
	);
	await h.held(thing, (held) => held.granted.has("use"), within("the web tools", context));
	return thing as WebToolsId;
}

const settingsOf = (ref: Reference<(typeof WebToolsKind)["contract"]>) => withTicks(ref, "edit", "credentials");

/** Runs `fn` with the web tools as their owner holds them. */
async function change<T>(
	fn: (ref: NonNullable<ReturnType<typeof settingsOf>>, ctx: Ctx<PiRoamPrincipal>) => Promise<T>,
): Promise<T> {
	return t.host.root(
		async (ctx) => {
			const ref = settingsOf(await ctx.get(WebToolsKind.contract, { workspace: h.workspace, thing: tools }));
			assert.ok(ref);
			return fn(ref, ctx);
		},
		context,
		{ principal: await owner(t, context) },
	);
}

/** The web tools the agent is offered now. */
async function offered(): Promise<string[]> {
	const { durable } = await h.harness(context);
	const { callable } = await (await durable.root(context)).agent(context);
	return callable.flatMap(({ name }) => (name.startsWith("webaio__tools__") ? [name.slice("webaio__tools__".length)] : []));
}

/** Runs `code` as the model's script; its text, and whether it failed. */
async function script(code: string): Promise<{ readonly text: string; readonly isError: boolean }> {
	h.respond([
		fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("ok")]),
	]);
	assert.equal((await h.ask("go", context)).status, "done");
	return h.results().filter(({ tool }) => tool === "codemode").at(-1)!;
}

/** The value `code` returns. */
async function value<T>(code: string): Promise<T> {
	const { text, isError } = await script(code);
	assert.equal(isError, false, text);
	return JSON.parse(text.slice(text.indexOf("Output:\n") + "Output:\n".length)) as T;
}

describe("the web tools in a session", () => {
	it("give a script a page's fields, without the path on the worker's disk", async () => {
		const got = await value<{ ok: boolean; page: Record<string, unknown> }>(
			`const r = await tools.webaio__tools__fetch({ urls: ["${SITE}/tokens"] }); return { ok: r.ok, page: r.pages[0] };`,
		);
		assert.equal(got.ok, true);
		assert.match(String(got.page.content), /lives for ninety minutes/);
		assert.equal("filePath" in got.page, false);
	});

	it("tell a script why a page could not be read", async () => {
		const { text } = await script(
			`return await tools.webaio__tools__fetch({ urls: ["http://169.254.169.254/latest/"] }).then((r) => r.error, (e) => ({ thrown: String(e), details: e }));`,
		);
		assert.match(text, /ssrf/i);
		assert.deepEqual(asked, []);
		// The call itself counts as failed too, for the transcript and for a script that stops later.
		const later = await script(
			`await tools.webaio__tools__fetch({ urls: ["http://169.254.169.254/latest/"] }); throw new Error("stopped");`,
		);
		assert.match(later.text, /webaio__tools__fetch \((?!ok)/);
	});

	// Recurrence prevented: a site that builds its pages by script came down empty, and nothing could be done about it.
	it("download a site through a browser when asked to", async () => {
		const pull = (more: string) => script(`return await tools.webaio__tools__pull({ url: "${SITE}/", max: 1${more} }).then((r) => r.ok, () => false);`);
		await pull("");
		assert.equal(browsers, 0);
		await pull(", render: true");
		assert.ok(browsers > 0);
	});

	it("download a site, save it on the session's machine and search it", async () => {
		const got = await value<{ site: string; files: string[]; hits: { url?: string; text?: string }[] }>(
			`const p = await tools.webaio__tools__pull({ url: "${SITE}/", max: 5, folder: ${JSON.stringify(join(folder, "work", "saved"))} });
const q = await tools.webaio__tools__query({ query: "how long does a token live", site: p.site });
return { site: p.site, files: p.files, hits: q.hits };`,
		);
		assert.match(got.site, /^docs\.example\.com-/);
		assert.equal(got.files.length, 3, String(got.files));
		assert.match(await readFile(got.files.find((file) => file.includes("tokens"))!, "utf8"), /ninety minutes/);
		assert.match(JSON.stringify(got.hits[0]), /ninety minutes/);
	});

	// Downloads by host held the pages `fetch` read there too, and a second one found the first done and added nothing.
	it("download only what a call asks for, each time anew", async () => {
		const got = await value<{ files: string[]; again: number }>(
			`await tools.webaio__tools__fetch({ urls: ["${SITE}/tokens"] });
const one = await tools.webaio__tools__pull({ url: "${SITE}/", max: 1, folder: ${JSON.stringify(join(folder, "work", "one"))} });
const more = await tools.webaio__tools__pull({ url: "${SITE}/", max: 5 });
return { files: one.files, again: more.succeeded };`,
		);
		assert.deepEqual(got.files.map((file) => basename(file)), ["index.md"]);
		assert.equal(got.again, 3);
	});

	it("save beside a page whose address ends in .md, and over no file of the reader's", async () => {
		answer = (url) =>
			url === `${SITE}/sitemap.xml`
				? new Response(`<urlset><url><loc>${SITE}/readme.md/more</loc></url></urlset>`, {
						headers: { "content-type": "application/xml" },
					})
				: url === `${SITE}/readme.md/more`
					? new Response(page("/tokens"), { headers: { "content-type": "text/html" } })
					: undefined;
		const to = join(folder, "work", "dotted");
		const pull = `return (await tools.webaio__tools__pull({ url: "${SITE}/", folder: ${JSON.stringify(to)} })).files;`;
		const files = await value<string[]>(pull);
		assert.ok(files.some((file) => file.includes("readme.md/")), String(files));
		await writeFile(join(to, "index.md"), "my own notes");
		asked = [];
		const { text, isError } = await script(pull);
		assert.equal(isError, true);
		assert.match(text, /not empty/);
		assert.deepEqual(asked, []);
		assert.equal(await readFile(join(to, "index.md"), "utf8"), "my own notes");
	});

	it("save a research report and its sources", async () => {
		await change((ref, ctx) => ref.setKey({ provider: "brave", key: "key-4711" }, ctx));
		answer = (url) =>
			url.startsWith("https://api.search.brave.com/")
				? Response.json({ web: { results: [{ url: `${SITE}/tokens`, title: "Tokens", description: "How long a token lives." }] } })
				: undefined;
		const to = join(folder, "work", "report");
		const got = await value<{ ok: boolean; bundleDir: string }>(
			`const r = await tools.webaio__tools__research({ question: "how long does a token live", folder: ${JSON.stringify(to)} }); return { ok: r.ok, bundleDir: r.bundleDir };`,
		);
		assert.deepEqual(got, { ok: true, bundleDir: to });
		assert.ok((await readdir(to, { recursive: true })).some((name) => name.startsWith("sources")));
	});

	// The tool drops what is over its six searches without a word, so a call that asks for more is refused.
	it("take no more sub-questions than it searches", async () => {
		const ask = (n: number) =>
			script(`return await tools.webaio__tools__research({ question: "q", subQuestions: ${JSON.stringify(Array.from({ length: n }, (_, i) => `part ${i}`))} });`);
		const refused = await ask(6);
		assert.equal(refused.isError, true);
		assert.match(refused.text, /subQuestions/);
		assert.deepEqual(asked, []);
	});

	// `site` once was a directory: a script could search any Markdown on the worker's machine.
	it("search no folder a script names", async () => {
		const { text, isError } = await script(
			`return await tools.webaio__tools__query({ query: "secret", site: "../../elsewhere" });`,
		);
		assert.equal(isError, true);
		assert.match(text, /not one `pull` gave/);
		const unknown = await script(`return await tools.webaio__tools__query({ query: "secret", site: "nope-12345678" });`);
		assert.equal(unknown.isError, true);
		assert.match(unknown.text, /not one `pull` gave/);
		assert.ok(!unknown.text.includes(process.env.PI_WEBAIO_CACHE_DIR!), unknown.text);
	});

	it("save over no file written while the site downloads", async () => {
		const to = join(folder, "work", "late");
		answer = async (url) => {
			if (url !== `${SITE}/tokens`) return undefined;
			await mkdir(to, { recursive: true });
			await writeFile(join(to, "index.md"), "my own notes");
			return undefined;
		};
		const { text, isError } = await script(
			`return await tools.webaio__tools__pull({ url: "${SITE}/", folder: ${JSON.stringify(to)} });`,
		);
		assert.equal(isError, true, text);
		assert.match(text, /not empty/);
		assert.equal(await readFile(join(to, "index.md"), "utf8"), "my own notes");
	});

	it("offer a tool no more once it is switched off, and refuse a call of it", async () => {
		assert.ok((await offered()).includes("map"));
		await change((ref, ctx) => ref.switchTool({ tool: "map", on: false }, ctx));
		const { text, isError } = await script(`return await tools.webaio__tools__map({ url: "${SITE}/" });`);
		assert.equal(isError, true, text);
		assert.deepEqual(asked, []);
		assert.equal((await offered()).includes("map"), false);
		await change((ref, ctx) => ref.switchTool({ tool: "map", on: true }, ctx));
	});

	// A script outlives the list of tools it began with.
	it("refuse a tool switched off while a script runs", async () => {
		answer = async (url) => {
			if (url.endsWith("/first")) await change((ref, ctx) => ref.switchTool({ tool: "fetch", on: false }, ctx));
			return undefined;
		};
		const { text, isError } = await script(
			`await tools.webaio__tools__fetch({ urls: ["${SITE}/first"] }); return await tools.webaio__tools__fetch({ urls: ["${SITE}/second"] });`,
		);
		assert.equal(isError, true, text);
		assert.ok(asked.includes(`${SITE}/first`));
		assert.ok(!asked.includes(`${SITE}/second`));
		await change((ref, ctx) => ref.switchTool({ tool: "fetch", on: true }, ctx));
	});

	it("send a keyed request through the server, which adds the key", async () => {
		await change((ref, ctx) => ref.setKey({ provider: "parallel", key: "key-4711" }, ctx));
		let headers: Headers | undefined;
		answer = (url, init) => {
			if (!url.startsWith("https://api.parallel.ai/")) return undefined;
			headers = new Headers(init.headers);
			return Response.json({
				results: [{ url: "https://found.example.com/", title: "Found by Parallel", excerpts: ["An excerpt."] }],
			});
		};
		const { text } = await script(
			'const r = await tools.webaio__tools__search({ query: "how long does a token live" }); return r.results.map((one) => one.title);',
		);
		assert.match(text, /Found by Parallel/);
		assert.equal(headers?.get("x-api-key"), "key-4711");
		assert.ok(!JSON.stringify([...h.results()]).includes("key-4711"));
	});

	// The server lists where a key may go; pi-webaio moving a service to another address would end its searches here.
	it("reach every service at the address pi-webaio uses", async () => {
		for (const provider of PROVIDERS) {
			await change((ref, ctx) => ref.setKey({ provider, key: `key-of-${provider}` }, ctx));
		}
		const keyed = new Set<string>();
		answer = (_url, init) => {
			const sent = [...new Headers(init.headers).values()].join(" ");
			for (const provider of PROVIDERS) if (sent.includes(`key-of-${provider}`)) keyed.add(provider);
			return undefined;
		};
		await script('return (await tools.webaio__tools__search({ query: "which palette has eleven colours" })).ok;');
		assert.deepEqual([...keyed].sort(), [...PROVIDERS].sort());
	});

	it("stop with the agent, and keep nothing half read", async () => {
		const started = Promise.withResolvers<void>();
		answer = (url, init) =>
			new Promise<Response>((_resolve, reject) => {
				init.signal?.addEventListener("abort", () => reject(init.signal!.reason));
				if (url.includes("/slow")) started.resolve();
			});
		h.respond([
			fauxAssistantMessage(
				[fauxToolCall("codemode", { code: `return await tools.webaio__tools__fetch({ urls: ["${SITE}/slow"] });` })],
				{ stopReason: "toolUse" },
			),
		]);
		const asking = h.ask("go", context);
		await started.promise;
		const { durable } = await h.harness(context);
		const conversation = await durable.root(context);
		await conversation.abort(context);
		assert.notEqual((await asking).status, "done");
		answer = undefined;
		const { text } = await script(
			`const r = await tools.webaio__tools__content({ url: "${SITE}/slow" }); return r.error.code;`,
		);
		assert.match(text, /not_found/);
	});

	it("keep what a session read in the session's own directory", async () => {
		const own = process.env.PI_WEBAIO_CACHE_DIR!;
		assert.equal(basename(own), "webaio");
		assert.ok((await readdir(own)).length > 0);
	});
});
