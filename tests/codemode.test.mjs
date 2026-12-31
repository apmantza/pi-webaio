// ─── Our tools from inside pi's own code mode ────────────────────────
//
// Recurrence prevented: code mode hands a script a tool's `structuredContent`
// only when the tool registered an `outputSchema`; without either, a script got
// the text meant for the model, and a failed fetch looked like a page. This runs
// the real pi session, the real `codemode` tool and the real extension entry
// (`index.ts`); only the model and the provider's network reply are fake.

import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "webaio-codemode-"));
process.env.HOME = home;
process.env.PI_WEBAIO_CACHE_DIR = join(home, "cache");
process.env.PI_CODING_AGENT_DIR = join(home, "agent");
process.env.PARALLEL_API_KEY = "test-key";

const PAGE = "https://93.184.216.34/guide";
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
	const url = String(input?.url ?? input);
	if (url !== "https://api.parallel.ai/v1/extract") {
		throw new Error(`unexpected request: ${url}`);
	}
	const { urls } = JSON.parse(init.body);
	return Response.json(
		urls[0] === PAGE
			? { results: [{ url: PAGE, title: "Guide", full_content: "# Guide\n\nTurn the widget left." }] }
			: { results: [], errors: [{ url: urls[0], error_type: "http_error", http_status_code: 404 }] },
	);
};
after(() => {
	globalThis.fetch = realFetch;
	rmSync(home, { recursive: true, force: true });
});

const {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} = await import("@earendil-works/pi-coding-agent");
const { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } =
	await import("@earendil-works/pi-ai");
const { default: webaio } = await import("../index.ts");
const { getSharedBrowserPool } = await import("../src/browser-pool.ts");

/** Run one code mode script in a fresh session and return the tool's result. */
async function runScript(code, beforeEnd = () => {}) {
	const faux = fauxProvider();
	const modelRuntime = await ModelRuntime.create({
		authPath: join(home, "auth.json"),
		modelsPath: null,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const settingsManager = SettingsManager.inMemory({
		defaultTools: ["+codemode"],
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd: home,
		agentDir: join(home, "agent"),
		settingsManager,
		extensionFactories: [createCodemodeExtension({ mode: "on" }), webaio],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: home,
		agentDir: join(home, "agent"),
		model: faux.getModel(),
		modelRuntime,
		resourceLoader,
		settingsManager,
		sessionManager: SessionManager.inMemory(),
	});
	try {
		await session.bindExtensions({});
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxText("done")]),
		]);
		await session.prompt("go");
		const reply = session.messages.find((m) => m.role === "toolResult");
		assert.ok(reply, "the codemode tool ran");
		await beforeEnd(session);
		return reply.content.map((c) => c.text ?? "").join("\n");
	} finally {
		session.dispose();
	}
}

test("a script reads typed fields, not the text shown to the model", async () => {
	const out = await runScript(`
		const r = await tools.aio_webfetch({ url: ${JSON.stringify(PAGE)}, parallel: true });
		text("ok=" + r.ok + " title=" + r.pages[0].title + " body=" + r.pages[0].content.includes("Turn the widget left."));
	`);
	assert.match(out, /ok=true title=Guide body=true/);
});

test("a failed fetch reaches the script as ok:false with a code", async () => {
	const out = await runScript(`
		const r = await tools.aio_webfetch({ url: "https://93.184.216.34/missing", parallel: true });
		text("ok=" + r.ok + " code=" + typeof r.error.code + " page=" + r.pages[0].ok);
	`);
	assert.match(out, /ok=false code=string page=false/);
});

test("every tool is callable from a script and declares its result", async () => {
	const out = await runScript(`
		text(Object.keys(tools).filter((n) => n.startsWith("aio_")).sort().join(","));
		const missing = await tools.aio_webresult({ id: "nope" });
		text("missing=" + missing.ok);
	`);
	assert.match(
		out,
		/aio_webcontent,aio_webfetch,aio_webmap,aio_webpull,aio_webquery,aio_webresearch,aio_webresult,aio_websearch/,
	);
	assert.match(out, /missing=false/);
});

// Recurrence prevented: nothing closed the browser kept warm between fetches when a pi session ended.
test("the end of a pi session closes the warm browser", async () => {
	const pool = getSharedBrowserPool();
	await runScript(`text("hi")`, async (session) => {
		assert.equal(pool.closed, false);
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	});
	assert.equal(pool.closed, true);
});
