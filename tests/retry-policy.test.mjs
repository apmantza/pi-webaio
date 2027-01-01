// ─── When to ask again, and how long to wait ─────────────────────────
//
// Recurrence prevented: each client had its own list of retryable statuses and
// its own reading of `Retry-After`. Page fetches gave up on a 408 or 425 that
// the error called retryable, Parallel ignored the header, and a GitHub
// `Retry-After: 3600` made a call hang for an hour.
//
// Offline: `wreq-js`, `unpdf` and the global fetch are stubbed at their boundary.

import { strict as assert } from "node:assert";
import { after, beforeEach, mock, test } from "node:test";

process.env.PARALLEL_API_KEY = "test-key";
process.env.GITHUB_TOKEN = "test-token";
process.env.PI_WEBAIO_404_BROWSER_ESCALATION = "0";

/** Set per test: how the stubbed network answers. */
let network;
let requests = 0;
const answer = async (url) => {
	requests += 1;
	return network(String(url));
};
mock.module("wreq-js", {
	namedExports: {
		fetch: answer,
		getProfiles: () => ["chrome_145"],
		createSession: async () => ({ fetch: answer, close: async () => {} }),
	},
});
/** Set per test: what reading the PDF does. */
let readPdf;
let destroyed = 0;
mock.module("unpdf", {
	namedExports: {
		getResolvedPDFJS: async () => ({
			getDocument: () => ({
				promise: Promise.resolve({ numPages: 1, getPage: async () => readPdf() }),
				destroy: async () => {
					destroyed += 1;
					throw new Error("worker already gone");
				},
			}),
		}),
	},
});
const realFetch = globalThis.fetch;
globalThis.fetch = answer;
after(() => {
	globalThis.fetch = realFetch;
});

const { smartFetch } = await import("../src/fetch.ts");
const { runInCallContext } = await import("../src/call-context.ts");
const { ghFetch } = await import("../src/github-api.ts");
const { pullPageEnhanced } = await import("../src/content.ts");
const { isParallelRateLimited, resetParallelRateLimit, searchParallel } = await import(
	"../src/parallel.ts"
);

beforeEach(() => {
	requests = 0;
	destroyed = 0;
	resetParallelRateLimit();
});

for (const status of [408, 425, 503]) {
	test(`a page that answers ${status} once is asked again`, async () => {
		network = () =>
			requests === 1
				? new Response("later", { status })
				: new Response("<p>here</p>", { headers: { "content-type": "text/html" } });
		const page = await smartFetch("https://93.184.216.34/page", { disableFallbacks: true });
		assert.equal(page.status, 200);
		assert.equal(requests, 2);
	});
}

/** Seconds Parallel is left alone after a 429 with these hints. */
async function parallelPause(t, headers, body) {
	t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
	network = () => Response.json(body, { status: 429, headers });
	await searchParallel("q");
	let seconds = 0;
	while (isParallelRateLimited() && seconds <= 86_400) {
		t.mock.timers.tick(1000);
		seconds += 1;
	}
	return seconds;
}

for (const [name, headers, body, expected] of [
	["the Retry-After header first", { "Retry-After": "30" }, { retry_after: 300 }, 30],
	["then the body field", {}, { retry_after: 90 }, 90],
	["a body field sent as text", {}, { retry_after: "30" }, 30],
	["10 minutes for a hint that is not a wait", {}, { retry_after: "soon" }, 600],
	["10 minutes for a body that is null", {}, null, 600],
	["a day at most", {}, { retry_after: 1e12 }, 86_400],
]) {
	test(`Parallel's pause after a 429: ${name}`, async (t) => {
		assert.equal(await parallelPause(t, headers, body), expected);
	});
}

test("GitHub's short Retry-After is waited out", async () => {
	network = () =>
		requests === 1
			? new Response("", { status: 429, headers: { "Retry-After": "2" } })
			: Response.json({ ok: 1 });
	const before = Date.now();
	assert.deepEqual(await ghFetch("/repos/a/b"), { ok: 1 });
	assert.ok(Date.now() - before >= 1900);
});

// The body of the 504 reads like a network error, which is retried on its own terms.
for (const [status, text] of [[429, "slow down"], [504, "Gateway Timeout"]]) {
	test(`GitHub's hour-long Retry-After on a ${status} fails the call at once`, async () => {
		network = () => new Response(text, { status, headers: { "Retry-After": "3600" } });
		// Bounded and cancelled, so waiting shows as a failure rather than a hang.
		await assert.rejects(
			runInCallContext({ signal: AbortSignal.timeout(1000) }, () => ghFetch("/repos/a/b")),
			{ message: `GitHub API ${status}: ${text}` },
		);
		assert.equal(requests, 1);
	});
}

const PDF = Buffer.from("%PDF-1.4 stub");
const pdfDeps = {
	smartFetch: async (url) => ({
		text: "",
		url,
		status: 200,
		headers: new Headers({ "content-type": "application/pdf" }),
	}),
	fetchBuffer: async (url) => ({ buffer: PDF, url, status: 200 }),
	fetchWithPlaywright: async () => null,
};

// Recurrence prevented: every PDF read left its parsed document in memory.
for (const [name, read] of [
	["read", async () => ({
		getViewport: () => ({ convertToViewportPoint: (x, y) => [x, y] }),
		getTextContent: async () => ({
			items: [{ str: "The lever is red.", transform: [1, 0, 0, 1, 0, 0], width: 90, height: 12 }],
		}),
		cleanup() {},
	})],
	["that cannot be read", async () => Promise.reject(new Error("bad xref"))],
]) {
	test(`a PDF ${name} is released`, async () => {
		readPdf = read;
		const page = await pullPageEnhanced("https://example.com/a.pdf", {}, 0, pdfDeps);
		assert.equal(destroyed, 1);
		if (name === "read") assert.match(page.content, /The lever is red\./);
	});
}
