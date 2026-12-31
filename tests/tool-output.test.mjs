// What the tools print: short, correctly labelled, nothing lost that the reader needs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { detectLoginRedirect } from "../src/bot-detection.ts";
import { chunkHeadings, chunkMarkdown } from "../src/chunker.ts";
import { readmeExcerpt } from "../src/github-map.ts";
import { llmsTxtUrls, renderGitHubMap, urlsBySite } from "../src/tools/webmap.ts";

const filler = (word, n) => Array.from({ length: n }, (_, i) => `${word}${i}`).join(" ");

// Recurrence prevented: "…or process. ## 2.2. Concurrency When a read…", a heading glued into the text.
test("splitting a long block keeps headings, lists and tables on their own lines", () => {
	const lines = [filler("one", 60), "## 2.2. Concurrency", filler("two", 40), "- a", "- b"];
	const text = chunkMarkdown(lines.join("\n"), { maxTokens: 80, overlapTokens: 0 })
		.map((c) => c.text)
		.join("\n");
	assert.match(text, /^## 2\.2\. Concurrency$/m);
	assert.match(text, /^- a\n- b$/m);
});

// Recurrence prevented: text of section 2.2 was shown under "1. Overview".
test("a chunk is labelled with the section its text starts in", () => {
	const code = "```sh\n# not a heading\n```";
	const page = ["# A", filler("a", 40), "## B", filler("b", 40), code, filler("c", 90)].join("\n\n");
	const chunks = chunkMarkdown(page, { maxTokens: 130, overlapTokens: 30 });
	const labels = chunkHeadings(chunks);
	const labelOf = (word) => labels[chunks.findIndex((c) => c.text.slice(c.overlapPrefix?.length ?? 0).includes(word))];
	assert.equal(labelOf("a0"), "A");
	assert.equal(labelOf("c89"), "B");
	const overlapPrefix = "## B\n\nb\n\n## C";
	const after = [{ text: overlapPrefix }, { text: `${overlapPrefix}\n\nmore of C`, overlapPrefix }];
	assert.equal(chunkHeadings(after)[1], "C", "repeated text of the chunk before does not count");
	assert.deepEqual(chunkHeadings([{ text: "intro\n\n# First", tokenCount: 1, index: 0 }]), [""]);
});

// Recurrence prevented: docs.anthropic.com, moved to another host with "Log in" in its menu, was "unreachable".
test("a page that moved to another host is a login page only by its own signs", () => {
	const from = "https://docs.old.example/guide";
	const detect = (to, html) => Boolean(detectLoginRedirect(from, to, html));
	const page = "<title>Guide</title><nav><a>Log in</a></nav><p>please sign in";
	assert.equal(detect("https://new.example/docs/guide", page), false, "menu link");
	const form = '<title>Acme</title><input name=p type="password">';
	assert.equal(detect("https://www.old.example/guide", form), false, "same page, with a login box");
	assert.equal(detect("https://new.example/", form), true, "password form");
	assert.equal(detect("https://new.example/x", "<title>Sign in · Acme</title>"), true, "title");
	assert.equal(detect("https://new.example/users/sign_in", ""), true, "path");
	assert.equal(detect("https://login.new.example/x", ""), true, "host");
	assert.equal(detect("https://new.example/oauth2/authorize", "<title>Welcome</title>"), true, "path");
	assert.equal(detect("https://new.example/x", "<title>Add Sign in with Google | Docs</title>"), false, "docs title");
	assert.equal(detect("https://new.example/x", "<title>Sign in with Google: setup</title>"), false, "guide title");
	for (const title of ["Single-Sign-In explained", "SSH: log in without a password", "Login form - UI Kit"]) {
		assert.equal(detect("https://new.example/x", `<title>${title}</title>`), false, title);
	}
	for (const title of ["Log into Foo", "Acme – Log In", "Log In &lsaquo; Blog", "Sign in with your Acme account", "Sign in to Acme"]) {
		assert.equal(detect("https://new.example/x", `<title>${title}</title>`), true, title);
	}
	const box = `<title>Hi</title><input class="[&>svg]:size-4" type = "password">`;
	assert.equal(detect("https://new.example/x", box), true, "attribute with >");
	assert.equal(detect("https://new.example/x", '<title>Hi</title><input type="text"><p type="password">'), false, "other tag");
	const code = '<title>Forms</title><pre>&lt;input type="password"&gt;</pre>';
	assert.equal(detect("https://new.example/docs/guide", code), false, "code sample");
	const between = (a, b, html) => Boolean(detectLoginRedirect(a, b, html));
	assert.equal(between("https://app.x.example/", "https://id.x.example/", "<title>Acme | Sign in</title>"), true, "home to login");
	const docs = "<title>Authentication | Docs</title>";
	assert.equal(between("https://old.example/guide/oauth-apps", "https://new.example/docs/oauth", docs), false, "docs about oauth");
	assert.equal(between("https://old.example/auth", "https://new.example/docs/auth", docs), false, "docs about auth");
});

// Recurrence prevented: a hostile page or llms.txt of 0.5 MB held the whole process for 16 s in one regex.
test("reading a large hostile page takes no time", () => {
	const started = Date.now();
	for (const part of ["<input ", 'type="password" ', "<title", "type="]) {
		detectLoginRedirect("https://a.example/x", "https://b.example/y", part.repeat(100_000));
	}
	for (const part of ["\n", " ", "](", "](<", "](a(", "[", "[a]:", "- "]) {
		llmsTxtUrls(part.repeat(200_000), "https://x.example/llms.txt");
	}
	llmsTxtUrls(`https://x.example/${")".repeat(100_000)}x`, "https://x.example/llms.txt");
	const took = Date.now() - started;
	assert.ok(took < 3_000, `${took} ms`);
});

// Recurrence prevented: 8 KB of README, starting with an empty logo box and badges, in every repo map.
test("a README excerpt has no layout or badge lines and ends cleanly", () => {
	const readme = [
		'<div align="center">\n\t<br>\n</div>',
		"[![CI](https://x.example/a.svg)](https://x.example) ![b](b.svg)",
		"# Tool",
		"```html\n<div>\n```",
		"```js",
		...Array.from({ length: 200 }, (_, i) => `line(${i}); // padding padding`),
		"```",
	].join("\n");
	const out = readmeExcerpt(readme, "https://github.com/o/r");
	assert.match(out, /^# Tool\n```html\n<div>\n```\n```js\n/);
	assert.ok(out.length < 2_800, String(out.length));
	assert.match(out, /padding\n```\n\n_\(README continues; aio-webfetch https:\/\/github\.com\/o\/r /);
	assert.equal(readmeExcerpt("Short.\n", "u"), "Short.");
	const oneLine = readmeExcerpt(`# T\n\n${"word ".repeat(800)}`, "u");
	assert.match(oneLine, /^# T\n\nword word .*…\n/);
});

// Recurrence prevented: about 40 full-length URLs, most of them already shown above.
test("a repo map writes the shared part of its URLs once and repeats no list", () => {
	const at = (path) => `https://github.com/o/r/${path}`;
	const text = renderGitHubMap({
		ok: true,
		summary: "map",
		treeMarkdown: `1. ${at("wiki/1")}`,
		sources: {
			"github-api:wiki": [at("wiki/1"), at("wiki/2")],
			"github-api:pulls": [7, 6, 5, 4, 3, 2, 1].map((n) => at(`pull/${n}`)),
			"github-api:releases": [at("releases/tag/v1")],
			"github-api:tags": [at("releases/tag/v1"), at("releases/tag/v0")],
			"github-api:tree": [at("blob/main/a.ts"), at("tree/main/src")],
			"github-api:issues": [],
		},
	});
	assert.equal(
		text.slice(text.indexOf("- ")),
		[
			"- pulls (7): https://github.com/o/r/pull/{7, 6, 5, 4, 3, …+2}",
			"- releases (1): https://github.com/o/r/releases/tag/v1",
			"- tags (2): https://github.com/o/r/releases/tag/{v1, v0}",
			"- tree (2): https://github.com/o/r/{blob/main/a.ts, tree/main/src}",
		].join("\n"),
	);
});

// Recurrence prevented: llms.txt lists Markdown links; only bare URLs were read, so it had "no entries".
test("llms.txt links are read as links", () => {
	const text = "# X\n- [A](https://x.example/a): about\n- [B](/b)\nhttps://x.example/c\n- [A](https://x.example/a)\n[m](mailto:a@x.example)";
	assert.deepEqual(llmsTxtUrls(text, "https://x.example/llms.txt"), [
		"https://x.example/a",
		"https://x.example/b",
		"https://x.example/c",
	]);
	const forms = [
		'[A](https://x.example/a "Title")', "[B](/Foo_(bar))", "[C](<https://x.example/c>)",
		"- https://x.example/d: about", "* <https://x.example/e>", "[F]: https://x.example/f", "2. https://x.example/g",
		"[^1]: This is a footnote", "[H](https://x.example/h\\_h?a=1&amp;b=2)", "https://x.example/i).",
	];
	assert.deepEqual(
		llmsTxtUrls(forms.join("\n"), "https://x.example/llms.txt").map((url) => url.slice("https://x.example/".length)),
		["a", "Foo_(bar)", "c", "d", "e", "f", "g", "h_h?a=1&b=2", "i"],
	);
});

// Recurrence prevented: a hundred pages of one site repeated its address a hundred times.
test("a page list writes a shared site once and keeps every page", () => {
	assert.deepEqual(
		urlsBySite(["https://a.example/", "https://b.example/docs", "https://b.example/docs/x?y=1#z", "not a url"]),
		["- https://a.example/", "On https://b.example:", "- /docs", "- /docs/x?y=1#z", "- not a url"],
	);
	const odd = ["https://B.example:443/a", "https://b.example"];
	assert.deepEqual(urlsBySite(odd), odd.map((url) => `- ${url}`));
});
