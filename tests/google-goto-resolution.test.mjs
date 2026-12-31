/**
 * Tests for Google /goto redirect resolution (issue #237).
 *
 * Recurrence pinned: Google-lane results carried opaque
 * `google.com/goto?url=CAES…` URLs — session-bound, un-dedupable against
 * direct hits, and attributed to domain `google.com`. Resolution follows
 * the redirect with a GET (HEAD returns another /goto interstitial,
 * probed live) and keeps the goto URL on any failure.
 */

import { strict as assert } from "node:assert";
import { test } from "node:test";

const { resolveGoogleGotoUrls, googleSearchWithDependencies } =
  await import("../src/google-ai.ts");
const { isGoogleRedirectUrl } = await import("../src/client-redirect.ts");

const GOTO = (tag) => `https://www.google.com/goto?url=CAES${tag}&gsessionid=x`;
/** What is left of a link Google did not resolve: no session id. */
const LEFT = (tag) => GOTO(tag).replace("&gsessionid=x", "");
const FINAL = "https://pi.dev/packages/pi-lens";

/** Stub globalThis.fetch; handler(url) → fake response or throws. */
function stubFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET" });
    return handler(String(url), init);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

/** Google's answer: a redirect naming the next address, or a page without one. */
function fakeResponse(location) {
  return new Response(null, location ? { status: 302, headers: { location } } : { status: 200 });
}

const result = (url, extra = {}) => ({
  title: "pi-lens · Packages",
  url,
  snippet: "snip",
  cite: "https://pi.dev › packages",
  ...extra,
});

test("isGoogleRedirectUrl: only google /goto and /url wrappers", () => {
  assert.equal(isGoogleRedirectUrl(GOTO("a")), true);
  assert.equal(isGoogleRedirectUrl("https://www.google.com/url?q=https://example.com"), true);
  assert.equal(isGoogleRedirectUrl("https://www.google.com/search?q=x"), false);
  assert.equal(isGoogleRedirectUrl("https://pi.dev/packages"), false);
  assert.equal(isGoogleRedirectUrl("not a url"), false);
});

test("resolveGoogleGotoUrls: resolves goto to canonical, leaves direct hits untouched", async () => {
  const stub = stubFetch(async () => fakeResponse(FINAL));
  try {
    const out = await resolveGoogleGotoUrls([
      result(GOTO("a")),
      result("https://example.com/direct"),
    ]);
    assert.equal(out[0].url, FINAL);
    assert.equal(out[0].title, "pi-lens · Packages");
    assert.equal(out[1].url, "https://example.com/direct");
    assert.equal(stub.calls.length, 1, "only the goto URL is fetched");
    assert.equal(stub.calls[0].method, "GET");
  } finally {
    stub.restore();
  }
});

test("resolveGoogleGotoUrls: fetch failure keeps the goto URL", async () => {
  const stub = stubFetch(async () => {
    throw new Error("network down");
  });
  try {
    const input = [result(GOTO("a"))];
    const out = await resolveGoogleGotoUrls(input);
    assert.equal(out[0].url, LEFT("a"));
  } finally {
    stub.restore();
  }
});

test("resolveGoogleGotoUrls: a redirect that only leads to more gotos is not adopted", async () => {
  const stub = stubFetch(async () => fakeResponse(GOTO("other")));
  try {
    const out = await resolveGoogleGotoUrls([result(GOTO("a"))]);
    assert.equal(out[0].url, LEFT("a"));
  } finally {
    stub.restore();
  }
});

// Recurrence: following the link loaded the target page, which often took longer
// than the time allowed, so most results kept their opaque address.
test("resolveGoogleGotoUrls: reads the target from the redirect without visiting it", async () => {
  const stub = stubFetch(async (url, init) => {
    assert.equal(init.redirect, "manual");
    return fakeResponse(
      url.startsWith("https://google.com/") ? url.replace("//", "//www.") : FINAL,
    );
  });
  try {
    const bare = GOTO("a").replace("www.", "");
    const out = await resolveGoogleGotoUrls([result(bare)]);
    assert.equal(out[0].url, FINAL);
    assert.deepEqual(stub.calls.map((c) => c.url), [bare, GOTO("a")]);
  } finally {
    stub.restore();
  }
});

test("resolveGoogleGotoUrls: a page without a redirect, or an odd target, keeps the goto URL", async () => {
  for (const answer of [undefined, "javascript:alert(1)"]) {
    const stub = stubFetch(async () => fakeResponse(answer));
    try {
      const out = await resolveGoogleGotoUrls([result(GOTO("a"))]);
      assert.equal(out[0].url, LEFT("a"));
    } finally {
      stub.restore();
    }
  }
});

test("resolveGoogleGotoUrls: duplicate goto URLs resolve with one fetch", async () => {
  const stub = stubFetch(async () => fakeResponse(FINAL));
  try {
    const out = await resolveGoogleGotoUrls([result(GOTO("a")), result(GOTO("a"))]);
    assert.equal(stub.calls.length, 1);
    assert.deepEqual(out.map((r) => r.url), [FINAL, FINAL]);
  } finally {
    stub.restore();
  }
});

test("resolveGoogleGotoUrls: expired deadline means no fetch at all", async () => {
  const stub = stubFetch(async () => fakeResponse(FINAL));
  try {
    const input = [result(GOTO("a"))];
    const out = await resolveGoogleGotoUrls(input, { deadlineAt: Date.now() - 1 });
    assert.equal(stub.calls.length, 0);
    assert.deepEqual(out, [result(LEFT("a"))]);
  } finally {
    stub.restore();
  }
});

test("googleSearchWithDependencies: broker results are canonicalized end-to-end", async () => {
  const prev = process.env.PI_WEBAIO_CDP_BROKER;
  delete process.env.PI_WEBAIO_CDP_BROKER;
  const stub = stubFetch(async () => fakeResponse(FINAL));
  try {
    const out = await googleSearchWithDependencies("pi-lens", {}, {
      connectBroker: async () => ({
        search: async () => ({
          query: "pi-lens",
          url: "https://www.google.com/search?q=pi-lens",
          results: [result(GOTO("zzz"))],
        }),
        close: () => {},
      }),
    });
    assert.equal(out.results[0].url, FINAL);
  } finally {
    stub.restore();
    if (prev === undefined) delete process.env.PI_WEBAIO_CDP_BROKER;
    else process.env.PI_WEBAIO_CDP_BROKER = prev;
  }
});

// Recurrence prevented: Google's check became the address of a result, ranked before the unopened links.
test("resolveGoogleGotoUrls: Google's own check is not a result's address", async () => {
  for (const check of ["https://www.google.com/sorry/index?continue=x", "https://consent.google.com/ml?continue=x"]) {
    const stub = stubFetch(async () => fakeResponse(check));
    try {
      const out = await resolveGoogleGotoUrls([result(GOTO("a"))]);
      assert.equal(out[0].url, LEFT("a"), check);
    } finally {
      stub.restore();
    }
  }
});
