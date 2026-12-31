<!-- markdownlint-disable MD013 MD024 MD060 -->

# Tools Reference

Registered pi tools and parameters provided by pi-webaio.

## Tools

| Tool             | Description                                                                                                                                                                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `aio-websearch`  | Search the web using DDG, Yahoo, Bing, **Brave** (API key), **TinyFish** (API key), **FireCrawl Keyless** (no key), and **Parallel** (API key) plus Google by default and an opt-in Reddit CDP companion (`reddit: true`, requires Chrome). Returns results with title, URL, snippet, and a per-result `sourceType`, ranked by cross-engine consensus, source type, and optional goggles. Open-web searches have a hard 3.5s response deadline with deterministic partial results; a `source` search has none. TinyFish, FireCrawl, and Parallel run as parallel providers alongside the HTTP engines. Brave uses its Search API when a key is configured (`brave.apiKey` or `BRAVE_API_KEY`). |
| `aio-webfetch`   | Fetch a single URL (or batch of URLs) and convert to markdown with anti-bot TLS fingerprinting. Long content gets a frugal outline + largest-section preview by default; pass `summarize: true` for an AI summary via Google AI Mode. Full file always saved. `tinyfish: true` delegates to TinyFish Fetch API (requires API key). `firecrawl: true` delegates to FireCrawl Keyless Scrape API (no key needed). `parallel: true` delegates to Parallel Extract API (requires API key, returns markdown). `query` activates answer mode (top-k relevant chunks); `urls` + `query` gives a multi-source cited answer; `outline: true` returns just a heading outline. Detects PDFs, GitHub repos, and Next.js RSC. Supports `format: "markdown\|html\|text\|json\|raw"`, `chunks` for RAG, auto escalation, and opt-in paywall bypass.     |
| `aio-webcontent` | Retrieve previously fetched content from session storage by URL. Gives up to 10,000 tokens and says when it shortened the page; of such a page, `query` picks what is kept and `budgetTokens` sets another ceiling. Typed results (`callTool`, CLI `--json`, Pi Roam) carry the whole page. Supports `diff: true` for a section-level diff vs the previous cached version.                                                                                                                                                |
| `aio-webmap`     | Discovery-only tool — finds pages via robots.txt, sitemaps, navigation links, and llms.txt without fetching content. Returns structured URL list.                                                                                                                                                                                     |
| `aio-webresult`  | Retrieve a previously fetched result by persistent response ID. Survives restarts. Shows recent results if ID not found.                                                                                                                                                                                                              |
| `aio-webpull`    | Pull any public website or docs site into local markdown files. Discovers pages via sitemap, navigation links, or crawling. Rewrites internal links to relative `.md` paths. Supports `routes` for per-pattern routing, `resume` for checkpoint resume, and `bypass` for opt-in paywall bypass on every page. Automatically builds a BM25 index for offline search. |
| `aio-webquery`   | BM25 full-text search over a corpus pulled by `aio-webpull`. No re-fetching — purely local, offline retrieval. Returns top-k chunks with source file, original URL, and heading breadcrumb. Requires running `aio-webpull` first to build the index.                                                                                   |
| `aio-webresearch`| Single-round research orchestrator: fans out `aio-websearch` over a query (and optional sub-queries), ranks/dedupes sources, fetches the top-N through the webfetch pipeline, builds a local BM25 corpus, and writes an auditable bundle (`STATUS.md`, `reports/`, `sources/`, `data/`) under `.pi/webaio-research/`. Deterministic retrieval + bookkeeping only — no LLM calls inside the tool; the calling agent writes `reports/CLAIMS.md`. Single-round MVP; iterative loop is a follow-up. |

### Tool Parameters

#### `aio-websearch`

| Parameter | Type      | Default | Description                                                                       |
| --------- | --------- | ------- | --------------------------------------------------------------------------------- |
| `query`   | `string`  | —       | Search query (e.g. 'React Server Components RFC')                                 |
| `max`     | `number`  | `8`     | Max results, best first after merging all engines (at most 25). Also the number asked of each engine. Values above ~10 make the Google broker paginate the SERP (slower; avoids CAPTCHA exposure — see issue #111). |
| `google`  | `boolean` | `true`  | Also search Google via headless Chrome CDP. Set to `false` to skip Google. |
| `reddit`  | `boolean` | `false` | Also search Reddit via headless Chrome CDP. Opt-in since v1.0.1 — pass `reddit: true` to include the Reddit lane. |
| `compact` | `boolean` | `false` | One line per result (`title — url [sourceType]`), no snippet. For URL scouting.   |
| `prefetch`| `boolean \| number` | `false` | Opt-in speculative prefetch: background-fetch the top result URLs into the session cache. `true` prefetches the top 3, or pass a number. |
| `goggles` | `string \| object \| object[]` | — | Rerank results additively. Built-in presets: `docs-first`, `research`, `news-balanced`; or a path / inline-JSON / object of custom rules. |
| `source`  | `"github" \| "reddit" \| "x" \| "grep.app"` | — | Search a platform's own index instead of the open web. When set, cross-engine search, Google, and the bonus lanes are skipped. `grep.app` is keyless public code search. |
| `type`    | `"repositories" \| "issues" \| "code" \| "posts"` | `repositories` (github) | Result shape for the chosen `source`. `code` requires GitHub authentication. |
| `subreddit` | `string` | — | Scope for `source: "reddit"` (with or without `r/`). Enables the keyless Arctic Shift archive fallback when the CDP lane is unavailable or blocked. |

##### Platform-native search (`source`)

Cross-engine search discovers pages, but a platform's own index is authoritative
for that platform. `source` routes to a vertical provider instead of the general
web:

| `source` | Backend | Coverage | Notes |
| -------- | ------- | -------- | ----- |
| `github` | GitHub REST Search API (`ghFetch`, so it inherits the `GITHUB_TOKEN` → `GH_TOKEN` → `gh auth token` chain) | `full` | `type`: `repositories` (sorted by stars), `issues` (includes PRs, each marked), or `code` (requires authentication — unauthenticated code search is rejected upstream). |
| `reddit` | Chrome CDP (the same lane as `reddit: true`) | `full` | A missing CDP instance is reported as *unavailable*, which is a different answer from *no results*. When CDP is unavailable/blocked **and** `subreddit` is set, the query falls back to the Arctic Shift public archive (backend `reddit-arctic-shift`, coverage `partial` — an archive, not Reddit's live index; the archive only answers subreddit-scoped queries). A successful-but-empty CDP answer never falls back. Reading a Reddit post with `aio-webfetch` likewise falls back to the CDP Chrome when the `.json` endpoint is blocked. |
| `x` | Web index filtered to `x.com` / `twitter.com` | `partial` | X has no keyless search API. Indexed public posts only — protected accounts, full reply threads, and uncrawled posts are missing. |
| `grep.app` | grep.app public search API through the fingerprinted `smartFetch` tier (a plain HTTP client gets a bot challenge) | `full` | Keyless code search across public repositories, no GitHub auth needed. Query is a code pattern; `repo:` and `language:`/`lang:` qualifiers map to grep.app facet filters (`f.repo` / `f.repo.pattern` / `f.lang`). The API returns 10 hits per page, so `max` > 10 walks up to 5 pages. A bot-challenge body or malformed payload fails closed with the HTTP error, never as "no results". |

Every vertical result carries `coverage` (`full` / `partial`), `backend`, and an
optional `caveat`, and the rendered output repeats them. Treat a `partial`
result set as discovery, never as complete search:

```ts
aio-websearch({ query: "mcp server", source: "github" })                       // repositories, sorted by stars
aio-websearch({ query: "stalled stream", source: "github", type: "issues" })     // issues + PRs
aio-websearch({ query: "pi coding agent", source: "x" })                        // partial: indexed posts
aio-websearch({ query: "strict mode", source: "reddit", subreddit: "typescript" }) // CDP live; archive fallback if blocked
aio-websearch({ query: "useSyncExternalStore repo:vercel/next.js language:TypeScript", source: "grep.app" }) // keyless code search
```

Reading a single X post is different from searching X: `aio-webfetch` on an
`x.com/.../status/...` (or `twitter.com`) URL uses the FxTwitter vertical
(keyless public JSON: text, author, metrics, media, quoted post).

#### `aio-webfetch`

| Parameter         | Type       | Default      | Description                                                                                           |
| ----------------- | ---------- | ------------ | ----------------------------------------------------------------------------------------------------- |
| `url`             | `string \| string[]` | — | URL to fetch. Accepts a single URL string OR an array of URLs (additive — `urls` still works and takes precedence if both are given). |
| `urls`            | `string[]` | —            | Multiple URLs to fetch in parallel. Takes precedence over `url` if both are given. With `query`, returns a multi-source cited answer. |
| `out`             | `string`   | auto-derived | Output file path under temp (for single url only)                                                     |
| `format`          | `string`   | `markdown`   | Output format: `markdown` (saves to disk) \| `html` \| `text` \| `json` \| `raw` (all in-memory)    |
| `chunks`          | `boolean`  | `false`      | Split markdown into paragraph-bounded chunks for RAG. Only applies to `format: "markdown"`.            |
| `maxTokens`       | `number`   | `512`        | Soft target size per chunk in tokens.                                                                  |
| `overlapTokens`   | `number`   | `50`         | Tail-overlap from the previous chunk prepended to each chunk after the first.                          |
| `mode`            | `string`   | `auto`       | Scrape mode: `auto` (escalates), `fast`, `fingerprint`, or `browser`                                  |
| `browser`         | `string`   | latest       | Browser profile for TLS fingerprinting. Options: `chrome_145`, `firefox_147`, `safari_26`, `edge_145` |
| `os`              | `string`   | `windows`    | OS profile for fingerprinting. Options: `windows`, `macos`, `linux`, `android`, `ios`                 |
| `proxy`           | `string`   | —            | Proxy URL (`http://user:pass@host:port` or `socks5://host:port`). Supports HTTP, HTTPS, SOCKS5.       |
| `cacheTtlSeconds` | `number`   | —            | How long `aio-webresult` can return the stored result, in seconds (default 24 hours, `0` for no limit). Does not affect fetching.                                                  |
| `compile`         | `boolean`  | `false`      | Compile batch results into a single context package                                                   |
| `prune`           | `number`   | —            | Prune markdown to token budget (e.g. 3000). Score-based relevance pruning; query-aware when `query` is set. |
| `query`           | `string`   | —            | Relevance query for answer mode or query-aware pruning. Without `prune`, activates answer mode: returns only the top-k BM25-ranked chunks with heading breadcrumbs. Full content still cached. |
| `topChunks`       | `number`   | `5`          | Max top-scoring chunks to return in answer mode (`query` set, `prune` absent). Min 1.                  |
| `outline`         | `boolean`  | `false`      | Return ONLY a compact heading outline (total + per-section word counts, ~50 tokens) instead of the body. Full content still saved + cached. `format: "markdown"`. |
| `summarize`       | `boolean`  | `false`      | Opt-in AI summarization for long content (via Google AI Mode). Default off: long content returns the frugal outline + largest-section preview. Full content always saved + cached. |
| `budgetTokens`    | `number`   | —            | Hard token ceiling for the returned content. Heading structure preserved, lowest-value sections dropped first (BM25-scored when `query` set). Min 100. |
| `diff`            | `boolean`  | `false`      | Fetch fresh and return a section-level diff vs the cached version. Reports `unchanged` on a 304 / identical content; falls back to a full fetch with no baseline. |
| `localCheck`      | `boolean`  | `false`      | Opt-in local-knowledge pre-check: BM25-search any pulled corpus for the URL's hostname before fetching; surfaces `details.localKnowledge` on a match. Never blocks the fetch. |
| `interactive`     | `boolean`  | `false`      | Extract interactive elements as numbered refs                                                         |
| `reveal`          | `boolean`  | `false`      | Append a `## Hidden content` section to the markdown output: HTML comments, hidden inputs/elements, inline color==background text, invisible/bidi chars. Hidden text is wrapped in untrusted markers, passed through the prompt-injection policy, and secret-named hidden inputs are masked. `details.hidden` carries the structured list and `details.hiddenStatus` is `inspected` or `not-inspected`: `hidden: []` with `not-inspected` (e.g. `tinyfish: true`, `parallel: true`, or an API-delegated non-HTML format) means no inline HTML source was available — do not read it as a clean result. The reveal section is returned in the response only, not persisted to the shared cache, diff baseline, or saved file. For other formats inspect `details.hidden`; `html`/`raw` include hidden markup when source HTML is retained (except `tinyfish: true`, where formats other than markdown/html/json fall back to markdown). |
| `start_index`     | `number`   | `0`          | Return content starting from this character index (0-based). Use with `max_length` for pagination.    |
| `max_length`      | `number`   | unlimited    | Maximum characters to return. Use with `start_index` for pagination.                                  |
| `bypass`          | `boolean`  | `false`      | If a paywall is detected, run a strategy chain (`archive` → bot UAs → `block_js` → `cookies`) to bypass. Opt-in. |
| `bypassStrategies`| `string[]` | —            | Custom strategy chain order. Options: `archive`, `ua:googlebot`, `ua:bingbot`, `ua:facebookbot`, `referer:google`, `block_js`, `cookies`. |
| `tinyfish`        | `boolean`  | `false`      | Use TinyFish Fetch API instead of the normal extraction pipeline. Requires `TINYFISH_API_KEY` in `~/.piwebaio/config`, `~/.piwebaio/.env`, or env var. |
| `firecrawl`       | `boolean`  | `false`      | Use FireCrawl Keyless Scrape API instead of the normal extraction pipeline. No API key needed — works out of the box (1k free credits/month). Firecrawl may serve a cached copy up to 2 days old. |
| `parallel`        | `boolean`  | `false`      | Use Parallel Extract API instead of the normal extraction pipeline. Requires `PARALLEL_API_KEY` in `~/.piwebaio/config`, `~/.piwebaio/.env`, or env var. Handles JS pages and PDFs server-side, returns markdown full content. |

#### `aio-webcontent`

| Parameter | Type     | Default | Description                       |
| --------- | -------- | ------- | --------------------------------- |
| `url`     | `string` | —       | URL of previously fetched content |
| `budgetTokens` | `number` | 10,000 for a longer page | Hard token ceiling for the returned content (heading structure preserved, lowest-value sections dropped first). Min 100. |
| `query`   | `string` | —       | Relevance query for budget-aware pruning (sections scored by BM25 when used with `budgetTokens`). |
| `diff`    | `boolean`| `false` | Return a section-level diff of the URL's current cached content against its previous version. |

#### `aio-webmap`

| Parameter | Type     | Default   | Description                            |
| --------- | -------- | --------- | -------------------------------------- |
| `url`     | `string` | —         | URL to discover pages for              |
| `max`     | `number` | `100`     | Max URLs to discover                   |
| `browser` | `string` | latest    | Browser profile for TLS fingerprinting |
| `os`      | `string` | `windows` | OS profile for fingerprinting          |

#### `aio-webresult`

| Parameter | Type     | Default | Description                               |
| --------- | -------- | ------- | ----------------------------------------- |
| `id`      | `string` | —       | Response ID from a previous webfetch call |

#### `aio-webpull`

| Parameter | Type      | Default      | Description                                                                                           |
| --------- | --------- | ------------ | ----------------------------------------------------------------------------------------------------- |
| `url`     | `string`  | —            | URL to pull (e.g. <https://docs.example.com>)                                                           |
| `out`     | `string`  | `<hostname>` | Output directory under temp                                                                           |
| `max`     | `number`  | `100`        | Max pages to pull                                                                                     |
| `mode`    | `string`  | `auto`       | Scrape mode: `auto` (escalates), `fast`, `fingerprint`, or `browser`                                  |
| `browser` | `string`  | latest       | Browser profile for TLS fingerprinting. Options: `chrome_145`, `firefox_147`, `safari_26`, `edge_145` |
| `os`      | `string`  | `windows`    | OS profile for fingerprinting. Options: `windows`, `macos`, `linux`, `android`, `ios`                 |
| `proxy`   | `string`  | —            | Proxy URL (`http://user:pass@host:port` or `socks5://host:port`). Supports HTTP, HTTPS, SOCKS5.       |
| `compile` | `boolean` | `false`      | Compile pulled pages into a single context package                                                    |
| `bypass`  | `boolean` | `false`      | If a paywall is detected on any page, run the per-domain strategy chain to bypass. Opt-in.            |
| `resume`  | `boolean` | `true`       | Resume from previous pull (auto-detected from output directory). Set `false` to force a fresh pull.   |
| `routes`  | `object[]`| —            | URL pattern → fetcher mode routing. Each: `{ pattern: string, mode?: string, browser?: string, os?: string, extractor?: string }`. Pattern supports substring, glob (`*/docs/*`), or regex (`/^\/api\//`). First match wins. |

#### `aio-webquery`

| Parameter | Type     | Default              | Description                                                                                         |
| --------- | -------- | -------------------- | --------------------------------------------------------------------------------------------------- |
| `query`   | `string` | —                    | Search query to run against the local corpus                                                        |
| `dir`     | `string` | platform cache dir (`$PI_WEBAIO_CACHE_DIR`) | Directory containing a pulled corpus (output of `aio-webpull`). Defaults to the web-aio cache directory. |
| `topK`    | `number` | `8`                  | Number of top-ranked chunks to return                                                               |

#### `aio-webresearch`

| Parameter     | Type       | Default | Description                                                                                     |
| ------------- | ---------- | ------- | ------------------------------------------------------------------------------------------------- |
| `query`       | `string`   | —       | Primary research question or topic.                                                              |
| `queries`     | `string[]` | —       | Optional agent-supplied sub-queries fanned out alongside `query` (capped at 6 total).             |
| `maxSources`  | `number`   | `6`     | Max ranked sources to fetch and include in the bundle. From 3 to 12.                              |
| `outDir`      | `string`   | `.pi/webaio-research/<timestamp>_<slug>/` | Output directory for the bundle, resolved relative to cwd.                  |
| `writeBundle` | `boolean`  | `true`  | Write the bundle to disk. Set `false` to only search/fetch/rank in memory.                        |
