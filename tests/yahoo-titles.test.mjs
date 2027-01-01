// ─── Yahoo titles + cross-engine dedup key (issue #165, F1) ───
//
// On the current Yahoo SERP the `<li>`'s first `<a>` wraps the WHOLE citation
// block — favicon, site span, breadcrumb URL, then `<h3 class="title">`. Reading
// `a.textContent` therefore produced, for every Yahoo result:
//
//   "zustand.sitehttps://zustand.site › en › docsPersist Middleware - Zustand - …"
//
// Polluted titles defeat the title-overlap matching in
// `dropGoogleRedirectDuplicates`, mislead `classifySourceType`'s title
// heuristics, and waste tokens on every search Yahoo contributes to.
//
// Second half: `canonicalizeUrl` is documented as "only ever a dedup key", but
// it keyed on `u.host`, so `www.foo.com/a` (DDG) and `foo.com/a` (Brave) were
// two buckets — cross-engine corroboration was diluted for the single most
// common spelling difference between engines.
//
// Recurrence prevented: Yahoo results arriving with the citation block glued to
// the title, and a page found by two engines scoring as two separate findings.
import assert from "node:assert";
import test from "node:test";
import {
	canonicalizeUrl,
	dropGoogleRedirectDuplicates,
} from "../src/search-dedup.ts";
import { parseYahooResults } from "../src/search-engines.ts";
import { buildResultBuckets } from "../src/search-ranking.ts";

// Shape captured from the live SERP (2026-10-31, query "zustand persist
// middleware migrate version"). Real anchor textContent was:
//   "zustand.sitehttps://zustand.site › en › docsPersist Middleware - Zustand - …"
// and every organic result carried the clean title in `h3.title`. The href form
// is Yahoo's own `/RU=<encoded>/RK=2/RS=…` path encoding (no query string).
const SERP = `
<div id="web"><ol class="vi01Th">
  <li class="dd algo wa-Pr">
    <div class="ca">
      <div class="c-20q">
        <div class="c-title">
          <a class="d-20q" href="https://r.search.yahoo.com/_ylt=Awr;_ylu=Y29sbw/RV=2/RE=1794661149/RO=10/RU=https%3a%2f%2fzustand.site%2fen%2fdocs%2f/RK=2/RS=Wm6KnQaRsUFTm5-">
            <div class="thumb"><img src="/favicon.ico" alt="" width="32" height="32"/></div>
            <div class="meta">
              <div class="title"><span class="title">zustand.site</span></div>
              <div class="url">https://zustand.site › en › docs</div>
            </div>
            <h3 class="title"><span>Persist Middleware - Zustand - Simple and Scalable State</span></h3>
          </a>
        </div>
        <div class="c-paragraph">The persist middleware helps you store changes in your Zustand store.</div>
      </div>
    </div>
  </li>
  <li class="dd algo wa-Pr">
    <div class="ca">
      <div class="c-title">
        <a href="https://r.search.yahoo.com/_ylt=Q1/RV=2/RE=1/RO=10/RU=https%3a%2f%2fgithub.com%2fpmndrs%2fzustand/RK=2/RS=Edk_">
          <div class="meta">
            <div class="title"><span class="title">github.com</span></div>
            <div class="url">https://github.com › pmndrs › zustand</div>
          </div>
          <h3 class="title"><span>pmndrs/zustand: Bear hooks for state</span></h3>
        </a>
        <div class="c-paragraph">A small, fast and scalable bearbones state management.</div>
      </div>
    </div>
  </li>
</ol></div>`;

test("F1: Yahoo titles are the h3.title text, not the whole citation block", () => {
	const results = parseYahooResults(SERP);
	assert.equal(results.length, 2, `expected 2 results, got ${results.length}`);

	const titles = results.map((r) => r.title);
	assert.deepEqual(titles, [
		"Persist Middleware - Zustand - Simple and Scalable State",
		"pmndrs/zustand: Bear hooks for state",
	]);

	// The exact defect shapes, asserted positively so a layout drift fails loudly.
	for (const t of titles) {
		assert.ok(!t.includes("›"), `breadcrumb URL leaked into the title: ${t}`);
		assert.ok(!/zustand\.sitehttps|github\.comhttps/.test(t), `citation glued to title: ${t}`);
		assert.ok(!t.startsWith("zustand.site"), `site name prefixed the title: ${t}`);
	}
});

test("F1: the Yahoo /RU= path redirect is still resolved", () => {
	const results = parseYahooResults(SERP);
	assert.equal(results[0].url, "https://zustand.site/en/docs/");
	assert.equal(results[1].url, "https://github.com/pmndrs/zustand");
});

test("F1: a SERP without h3.title still yields a title (no regression)", () => {
	// Older / alternate Yahoo markup: the anchor text IS the title.
	const html = `<div id="web"><ol><li>
		<a href="https://r.search.yahoo.com/X/RV=2/RU=https%3a%2f%2fexample.com%2fpage/RK=2/RS=Z/">
			Plain legacy title
		</a>
		<div class="c-paragraph">Snippet.</div>
	</li></ol></div>`;
	const results = parseYahooResults(html);
	assert.equal(results.length, 1);
	assert.equal(results[0].title, "Plain legacy title");
	assert.equal(results[0].url, "https://example.com/page");
});

// ─── Dedup key: the www spelling must not split a bucket ───

test("F1: www and apex spellings share one canonical key", () => {
	assert.equal(
		canonicalizeUrl("https://www.react.dev/reference/react"),
		canonicalizeUrl("https://react.dev/reference/react"),
	);
	assert.equal(
		canonicalizeUrl("http://WWW.Example.COM/a/"),
		canonicalizeUrl("http://example.com/a"),
	);
});

test("F1: the www collapse is a KEY change only — display URL is untouched", () => {
	const buckets = buildResultBuckets(
		[
			{ title: "Docs", url: "https://www.react.dev/a", snippet: "s", domain: "www.react.dev" },
			{ title: "Docs", url: "https://react.dev/a", snippet: "s", domain: "react.dev" },
		],
		"brave",
	);
	assert.equal(buckets.size, 1, "the two spellings should corroborate into one bucket");
	const bucket = [...buckets.values()][0];
	assert.equal(bucket.length, 2);
	// Display/fetch must keep the original spellings, per the canonicalizer's contract.
	assert.deepEqual(
		bucket.map((e) => e.result.url).sort(),
		["https://react.dev/a", "https://www.react.dev/a"],
	);
});

test("F1: only the literal www label collapses — subdomains stay distinct", () => {
	// `docs.example.com` and `example.com` are genuinely different pages and must
	// stay in separate buckets.
	assert.notEqual(
		canonicalizeUrl("https://docs.example.com/a"),
		canonicalizeUrl("https://example.com/a"),
	);
	// `www.` is a label, not a host, so it strips at any depth — that is the same
	// rule, applied consistently, and it is what the assertion used to get wrong.
	assert.equal(
		canonicalizeUrl("https://www.sub.example.com/a"),
		canonicalizeUrl("https://sub.example.com/a"),
	);
	// A host that merely CONTAINS "www." is untouched.
	assert.notEqual(
		canonicalizeUrl("https://notwww.example.com/a"),
		canonicalizeUrl("https://example.com/a"),
	);
});

test("F1: a bare www host keeps a usable key", () => {
	assert.equal(
		canonicalizeUrl("https://www.example.com/"),
		canonicalizeUrl("https://example.com/"),
	);
});

// ─── Sibling seam: the Google-redirect dedup compares raw domains ───
//
// `dropGoogleRedirectDuplicates` matches a `/goto` redirect against a direct
// result by (domain, title). Engines disagree on the `www` label — one reports
// `www.w3schools.com` from the `<cite>`, another reports `w3schools.com` — and
// the comparison lowercased but never www-stripped, so the www-asymmetric pair
// survived as two results. Same defect shape as the canonicalizeUrl fix, a
// seam that seam's own test file named in its header.
test("F1: a goto redirect is dropped when only the www label differs", () => {
	const goto = {
		url: "https://www.google.com/goto?url=CAEScgHrOzAVdQioe0VY4Q-JJDex7trRrlyDqPUd",
		domain: "www.w3schools.com",
		title: "Python pathlib Module",
		snippet: "",
	};
	const direct = {
		url: "https://www.w3schools.com/python/ref_module_pathlib.asp",
		domain: "w3schools.com",
		title: "Python pathlib Module - W3Schools",
		snippet: "",
	};
	const out = dropGoogleRedirectDuplicates([goto, direct]);
	assert.equal(out.length, 1, `www-asymmetric redirect survived: ${JSON.stringify(out.map((r) => r.domain))}`);
	assert.equal(out[0].url, direct.url, "the direct URL must be the survivor");
});

test("F1: the www asymmetry is symmetric — either side may carry the label", () => {
	const goto = {
		url: "https://www.google.com/goto?url=CAEScgHrOzAVdQioe0VY4Q-JJDex7trRrlyDqPUd",
		domain: "w3schools.com",
		title: "Python pathlib Module",
		snippet: "",
	};
	const direct = {
		url: "https://www.w3schools.com/python/ref_module_pathlib.asp",
		domain: "www.w3schools.com",
		title: "Python pathlib Module - W3Schools",
		snippet: "",
	};
	assert.equal(dropGoogleRedirectDuplicates([goto, direct]).length, 1);
});

test("F1: a genuinely different site is never dropped by the www fold", () => {
	const goto = {
		url: "https://www.google.com/goto?url=CAEScgHrOzAVdQioe0VY4Q-JJDex7trRrlyDqPUd",
		domain: "python.org",
		title: "pathlib — Operating system pathways",
		snippet: "",
	};
	const direct = {
		url: "https://www.w3schools.com/python/ref_module_pathlib.asp",
		domain: "w3schools.com",
		title: "Python pathlib Module - W3Schools",
		snippet: "",
	};
	assert.equal(dropGoogleRedirectDuplicates([goto, direct]).length, 2);
});

// Recurrence prevented: Yahoo moved its results from <li> to <div> and to another redirect host,
// and every search said "Yahoo: returned 0 results". Shape captured live on 2026-12-31.
test("Yahoo results in plain divs are read, each once", () => {
	const item = (path, title) => `<div class="dd algo algo-sr relsrch Sr"><div class="compTitle">
		<a href="https://rd.search.yahoo.com/_ylt=A2/RV=2/RO=10/RU=https%3a%2f%2fwww.example.org%2f${path}/RK=0/RS=x-">
		<span>https://www.example.org</span><h3 class="title"><span>${title}</span></h3></a></div>
		<div class="compText aAbs"><p>About ${title}.</p></div><ul><li class="yprops-item"><a href="https://noise.example/">x</a></li></ul></div>`;
	const page = `<div id="web"><ol><li>${item("a", "First")}</li><li>${item("b", "Second")}</li></ol></div>`;
	assert.deepEqual(
		parseYahooResults(page).map(({ title, url, snippet }) => [title, url, snippet]),
		[
			["First", "https://www.example.org/a", "About First."],
			["Second", "https://www.example.org/b", "About Second."],
		],
	);
});
