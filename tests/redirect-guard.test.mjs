// Recurrence this prevents: a public page redirected us to a private address and
// we handed its answer to the caller. It worked through wreq-js, through the
// paywall steps and through the browser, whose guard never saw redirects.
//
// 127.0.0.1 plays the public site (allow-listed), 127.0.0.2 the private one.

import assert from "node:assert/strict";
import http from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { guardPage } from "../src/browser-guard.ts";
import { checkedFetch } from "../src/checked-fetch.ts";
import { fetchWithPlaywright, smartFetch } from "../src/fetch.ts";
import { bypassUrl } from "../src/paywall.ts";
import { callTool } from "../src/sdk.ts";
import { parseCidr, setSsrfAllowRangesForTest } from "../src/security.ts";

// Before the first test: once those have ended, `after` runs.
const noChrome = await (async () => {
	try {
		const { chromium } = await import("playwright");
		await (await chromium.launch({ channel: "chrome", headless: true })).close();
		return false;
	} catch {
		return "Chrome is not installed";
	}
})();

const servers = [];
const seen = []; // requests to the public site
const leaked = []; // requests to the private one
let site;
let other;
let secret;

const listen = (host, handler) =>
	new Promise((resolve) => {
		const server = http.createServer(handler);
		servers.push(server);
		server.listen(0, host, () => resolve(`http://${host}:${server.address().port}`));
	});

function answer(req, res) {
	seen.push(req);
	const to = (location, headers = {}) => res.writeHead(302, { location, ...headers }).end();
	const html = (body) => res.writeHead(200, { "content-type": "text/html" }).end(body);
	if (req.url === "/go") return to(secret);
	if (req.url === "/other") return to(`${other}/end`);
	if (req.url === "/loop") return to("/loop");
	if (req.url === "/utf8") {
		return res.writeHead(302, { location: Buffer.from("/café").toString("latin1") }).end();
	}
	if (req.url === "/ahead") {
		const rules = JSON.stringify({
			prefetch: [{ source: "list", urls: ["/go"], eagerness: "immediate" }],
		});
		return html(`<title>Just a moment...</title>
			Checking your browser before accessing <p id="challenge-running">cf-chl-bypass</p>
			<script type="speculationrules">${rules}</script>
			<script>setTimeout(() => { location = "/go"; }, 800)</script>`);
	}
	if (req.url === "/mail") return to("mailto:a@b.c");
	if (req.url === "/script") return html(`<script>location = ${JSON.stringify(secret)}</script>`);
	if (req.url === "/go-cors") {
		return to(`${secret}/cors`, { "access-control-allow-origin": "*" });
	}
	if (req.url === "/busy") {
		return html(`<p>the page</p><iframe src='/go'></iframe><img src='/go'>
			<script>
				window.open("/go");
				const read = (url) => fetch(url).then((r) => r.text()).catch(() => "refused");
				Promise.all([read("/go-cors"), read("data:,data"), read(URL.createObjectURL(new Blob(["blob"])))])
					.then((all) => { document.body.append(all.join()); });
			</script>`);
	}
	if (req.url === "/slow") return setTimeout(() => to("/slow"), 200);
	if (req.url === "/cookie") {
		if (req.headers.cookie === "seen=1") return html("let in");
		return to("/cookie", { "set-cookie": "seen=1; Path=/" });
	}
	return html("the end");
}

before(async () => {
	setSsrfAllowRangesForTest([parseCidr("127.0.0.1/32")]);
	site = await listen("127.0.0.1", answer);
	other = await listen("127.0.0.1", answer);
	secret = await listen("127.0.0.2", (req, res) => {
		leaked.push(req.url);
		res
			.writeHead(200, { "content-type": "text/html", "access-control-allow-origin": "*" })
			.end("<p>PRIVATE</p>");
	});
});
after(() => {
	setSsrfAllowRangesForTest(null);
	for (const server of servers) {
		server.closeAllConnections();
		server.close();
	}
});
beforeEach(() => {
	seen.length = 0;
	leaked.length = 0;
});

const get = (path, headers = {}, timeout = 5000) =>
	checkedFetch(site + path, { headers, browser: "chrome_145", os: "windows", timeout });
const blocked = (error) => error.code === "blocked_ssrf" && error.retryable === false;

test("a redirect to a private address is refused before it is requested", async () => {
	await assert.rejects(get("/go"), blocked);
	assert.deepEqual(leaked, []);
});

test("cookies set on the way are sent on the next hop, and the body can be read", async () => {
	const res = await get("/cookie");
	assert.equal(await res.text(), "let in");
	assert.equal(res.url, `${site}/cookie`);
});

test("credentials stay with their host, other headers go on", async () => {
	const res = await get("/other", { Authorization: "Bearer t", Cookie: "a=1", "X-Mine": "yes" });
	assert.equal(res.url, `${other}/end`);
	const [first, last] = seen.map((req) => req.headers);
	assert.equal(first.authorization, "Bearer t");
	assert.equal(first.cookie, "a=1");
	assert.equal(last.authorization, undefined);
	assert.equal(last.cookie, undefined);
	assert.equal(last["x-mine"], "yes");
});

test("redirects end after ten, and the time limit counts for all of them together", async () => {
	await assert.rejects(get("/loop"), { code: "redirect_loop", retryable: false });
	assert.equal(seen.length, 11);
	const started = Date.now();
	await assert.rejects(get("/slow", {}, 500), /timed out|timeout/i);
	assert.ok(Date.now() - started < 1500);
});

test("an unescaped address in a redirect is encoded once", async () => {
	assert.equal((await get("/utf8")).url, `${site}/caf%C3%A9`);
});

test("a redirect that is no web address is the answer itself", async () => {
	assert.equal((await get("/mail")).status, 302);
});

// A session that answers every request with a redirect to the private address.
const redirecting = (asked) => ({
	fetch: async (url, init) => {
		asked.push([url, init.redirect]);
		return new Response(null, { status: 302, headers: { location: `${secret}/timeout` } });
	},
	setCookie() {},
});

test("smartFetch passes the refusal on: no retry, no browser", async () => {
	const asked = [];
	let opened = 0;
	const browserPool = {
		acquirePage: async () => {
			opened++;
			throw new Error("not expected");
		},
	};
	await assert.rejects(
		smartFetch(`${site}/x`, { wreqSession: redirecting(asked), browserPool }),
		blocked,
	);
	assert.deepEqual(asked, [[`${site.replace("http:", "https:")}/x`, "manual"]]);
	assert.equal(opened, 0);
});

test("no paywall step follows a redirect to a private address", async () => {
	const steps = ["ua:googlebot", "referer:google", "cookies"];
	assert.equal(await bypassUrl(`${site}/go`, { strategies: steps }), null);
	assert.equal(seen.length, steps.length);
	assert.deepEqual(leaked, []);
});

test("a refusal is not remembered: a failed lookup may work the next time", async () => {
	const sent = [];
	let paused;
	const cdp = {
		on: (_event, handler) => {
			paused = handler;
		},
		send: async (method) => {
			sent.push(method);
			return { frameTree: { frame: { id: "main" } } };
		},
	};
	const browser = { newBrowserCDPSession: async () => cdp };
	await guardPage({
		context: () => ({ browser: () => browser, newCDPSession: async () => cdp }),
		on() {},
		once() {},
	});
	const request = { requestId: "1", request: { url: secret }, resourceType: "Image" };
	try {
		await paused(request);
		setSsrfAllowRangesForTest([parseCidr("127.0.0.0/8")]);
		await paused(request);
	} finally {
		setSsrfAllowRangesForTest([parseCidr("127.0.0.1/32")]);
	}
	assert.deepEqual(sent.slice(-2), ["Fetch.failRequest", "Fetch.continueRequest"]);
});

test("the browser is refused a private address too", { skip: noChrome }, async (t) => {
	const render = (path) => fetchWithPlaywright(site + path, undefined, undefined, null, undefined, 9000);
	const visited = (path) => assert.ok(seen.some((req) => req.url === path), `asked for ${path}`);
	await t.test("by redirect", async () => {
		await assert.rejects(render("/go"), blocked);
		visited("/go");
	});
	await t.test("by script", async () => {
		await assert.rejects(render("/script"), blocked);
		visited("/script");
	});
	await t.test("in a frame, picture, popup or script request, which does not cost the page", async () => {
		const { chromium } = await import("playwright");
		const browser = await chromium.launch({ channel: "chrome", headless: true });
		try {
			const page = await browser.newPage();
			const refusal = await guardPage(page);
			await page.goto(`${site}/busy`);
			await page.waitForFunction(() => document.body.innerText.includes("refused,data,blob"));
			await page.waitForTimeout(300); // for the popup
			await page.goto("about:blank"); // no web address, so nothing to refuse
			assert.equal(await refusal(), undefined);
			assert.equal(seen.filter((req) => req.url === "/go").length, 3);
		} finally {
			await browser.close();
		}
	});
	await t.test("in the paywall step", async () => {
		seen.length = 0;
		assert.equal(await bypassUrl(`${site}/go`, { strategies: ["block_js"] }), null);
		visited("/go");
	});
	assert.deepEqual(leaked, []);
	await t.test("loaded ahead by Chrome, which reports no such request", async () => {
		await assert.rejects(render("/ahead"), blocked);
		assert.equal(await bypassUrl(`${site}/ahead`, { strategies: ["block_js"] }), null);
	});
	await t.test("ordinary redirects still work", async () => {
		assert.match(await render("/other"), /the end/);
	});
});

// Recurrence: the browser, tried after a failed connection, was refused, and the
// caller was told "could not connect, retry may help". The site speaks no HTTPS,
// so the first try cannot connect to it.
test("aio-webfetch reports the browser's refusal, not the failed first try", { skip: noChrome }, async () => {
	const { result } = await callTool("aio-webfetch", { url: `${site}/go` });
	assert.ok(seen.some((req) => req.url === "/go"));
	assert.equal(result.error.code, "blocked_ssrf");
	assert.equal(result.error.retryable, false);
	assert.deepEqual(leaked, []);
});
