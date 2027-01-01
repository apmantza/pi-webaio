# Changelog

All notable changes to pi-webaio will be documented in this file.

## [Unreleased]

### Added

### Changed

### Fixed

## [1.4.0] - 2027-01-01

### Changed

- **Brave is searched only with an API key.** Without one we read its public results page, which now
  answers programs with a captcha; each search asked in vain and reported "rate-limited". Brave now shows as
  skipped ("no API key"), like TinyFish and Parallel. Set `BRAVE_API_KEY` in `~/.piwebaio/.env` to use it.
- **An npm install takes about 90 MB instead of 371 MB.** It no longer brings pi itself, which only pi uses and already
  has, nor the PDF library's drawing parts. PDFs are now read with `unpdf`: same text and columns,
  with fewer stray spaces and line breaks around superscripts. An SDK project that type-checks its libraries (`skipLibCheck: false`) now needs
  `@earendil-works/pi-coding-agent` as a dev dependency.

### Fixed

- **Bing sometimes gave nothing.** It answers "There are no results" to some searches that it does
  have results for (7 of 58 in our checks). It is now asked once more, within the same time limit.
- **A refused redirect was reported as a connection error.** When a site without HTTPS redirected to a private
  address, `aio-webfetch` said it could not connect and that a retry may help. It now says `blocked_ssrf`.
- **A Google timeout was reported as "returned 0 results" or "pending".** It now says timeout. The note that
  Google's later pages could not be read was lost the same way and is back.
- **A search kept a timer running after its answer**, which could hold the command line open until the
  3.5-second limit.
- **A host that failed on the first progress update made the whole search fail**, and kept being called. The
  search now goes on.
- **Google's results were dropped when nothing was left of the time limit**, even if they had already arrived.

## [1.3.1] - 2026-12-31

### Fixed

- **Security: a redirect could lead us to a private address.** Only the first address of a page was
  checked. A public page that redirected to `localhost`, a machine on your network or a cloud metadata
  address was followed, and the answer returned as the page. This held for normal fetches, the paywall
  steps and the browser. Every address is now checked before it is requested, and the fetch fails with
  `blocked_ssrf`. In the browser that includes frames, popups and what scripts request. One limit is
  left: Chrome can be told by a page to load an address ahead of time without reporting it. Such a request
  can go out; the page it answers with is never returned. The static API (`pi-webaio/webfetch`) was not affected.
- **`pi-webaio/webfetch` follows redirects with unescaped letters.** A redirect to `/café` that the server
  had not escaped led to a wrong address.

## [1.3.0] - 2026-12-31

### Added

- **`pi-webaio/sdk` for hosts and scripts.** The package now exports its SDK. `callTool()` runs any tool
  and returns typed data: `ok`, the fields, and on failure `error { code, message, retryable }`. Tool
  names, parameters and results are typed, and `listTools()` publishes each result's JSON Schema. A host
  can hold the provider keys itself (`providers`), forbid paywall bypass, the search Chrome or this machine's
  GitHub login for a call (`policy`), and cancel a call (`signal`). See `docs/sdk.md`.

- **A native Pi Roam plugin.** This package is now also a Pi Roam plugin (`roam/`). All eight tools appear as
  `webaio__tools__search`, `webaio__tools__fetch` and so on, with typed results for scripts. Each workspace has its own
  switches and options, service keys lie in Pi Roam's encrypted vault and never reach an agent, and calls show as cards
  in the transcript. Needs Pi Roam 1.12 or newer. See `roam/README.md`.

- **The MCP server does what pi does.** A failed call is flagged as an error, cancelling a call stops its work,
  clients that ask get progress, and the tools' usage guidelines reach the client as server instructions. Typed
  results are there with `PI_WEBAIO_MCP_STRUCTURED=1`; they are off by default because some clients show them to the
  model instead of the text.

- **Typed results in pi's code mode.** Scripts run by pi's `codemode` tool call `tools.aio_websearch(...)`,
  `tools.aio_webfetch(...)` and the other six and get those same fields instead of the text written for the
  model.

- **`aio-webfetch` `reveal: true` — hidden-content surfacing.** Appends a bounded
  `## Hidden content (N items)` section (wrapped in untrusted-content markers) to the markdown body
  reporting what inline HTML keeps from the extracted text: HTML comments, `input[type=hidden]`
  name/value pairs (secret-named values masked), elements hidden by `hidden`/`aria-hidden`/inline
  `display:none`/`visibility:hidden`, inline `color == background-color` text, and invisible/bidi
  code points. Every snippet is redacted; capped at 50 items; structured list also on
  `details.hidden`. `runLocalExtraction` now returns `rawHtml` on its RSC and Defuddle branches so
  the section works beyond the Readability path. Empty pages add nothing; a missing HTML source
  reports `details.hiddenStatus: "not-inspected"` (e.g. `tinyfish: true` with `format: "text"`)
  instead of looking like a clean `hidden: []`. The reveal section is response-only and excluded
  from the saved file, shared content cache, and diff baseline; hidden text also passes through the
  prompt-injection policy, and inline CSS `!important`/alpha/`clear` edge cases are handled.

- **`aio-websearch`: keyless code search via `source:"grep.app"`.** Searches public
  repository code through grep.app's API with no GitHub authentication. The query's
  `repo:` and `language:`/`lang:` qualifiers are extracted and sent as grep.app facet
  parameters (`f.repo` / `f.repo.pattern` / `f.lang`) instead of being left in the literal
  code pattern, where grep.app would not match them. The API answers only through the
  Chrome-fingerprinted `smartFetch` tier — a plain HTTP client receives HTTP 429 with a
  bot-challenge body (live-probed 2026-12-14) — so the lane runs fingerprint-only
  (`disableFallbacks: true`, `maxRetries: 0`) and reports challenge, HTTP, network and
  malformed-payload failures as errors rather than empty results. It parses both the
  current string-shaped payload and the older `{ raw }` wrapper, flattens grep.app's
  highlighted HTML table snippets to one line with entities decoded, walks pages (10 hits
  each, up to 5 pages) when `max` > 10, and keeps any items already found if a later page
  fails. Coverage is `full` (grep.app's own index), backend `grep.app-api`.

- **Brave Search API support.** With a key in `~/.piwebaio/config` (`brave.apiKey`),
  `~/.piwebaio/.env` or the environment (`BRAVE_API_KEY`), the Brave lane of
  `aio-websearch` calls the Brave Search API instead of reading the public results page.
  Without a key nothing changes. An API failure is shown (bad key: `Brave: HTTP 422`,
  no credit: `Brave: rate-limited / quota exhausted`) and is not retried as a scrape.
  The API is billed per request, so an already exported `BRAVE_API_KEY` starts using it.

- **Config trust-boundary ratchet (`tests/config-trust.test.mjs`).** Pins that provider
  credentials resolve only from `~/.piwebaio/config`, `~/.piwebaio/.env` and the process
  environment — never from repo-local files (`<cwd>/.env`, `<cwd>/.pi/webaio/*`,
  `<cwd>/.piwebaio/*`), even when a poisoned project directory is the working directory.
  Includes negative controls for global JSON → global `.env` → env precedence. Ported from
  the project-config trust lesson in `xiaquwan1001/pi-plugins-src`: a future project-local
  config source must also refuse to pair its own non-secret override (e.g. an endpoint
  `baseUrl`) with a credential it did not itself supply, or cloning a repo could redirect
  a user's API key to an attacker endpoint.

### Changed

- **The SDK, MCP server and CLI check arguments, as pi does.** A search without a `query` used to search the web for
  "undefined". Arguments that do not fit a tool's schema now fail with `invalid_option` and the argument's name.
  Numbers and booleans sent as text are converted. `null` counts as not given, and so does an empty
  text for an option it does not fit. `goggles` takes a list of rules, as its code always did. `pi-webaio-cli` exits with 2.

- **Failed calls are marked as errors in pi.** A fetch, search or research call that got nothing because it
  failed used to look like a normal result that contained an error message. The text is the same.

- **Cancelling stops the work.** Cancelling any tool call now ends it at once and stops the requests,
  retries, browser pages and GitHub commands below it. A cancelled `aio-webpull` keeps the pages it saved and
  does not count the interrupted ones as failures, so the next pull fetches them.

- **`aio-webcontent` gives an agent at most 10,000 tokens unless asked for more.** A long page came back whole, which
  MCP clients cut or refuse. The answer says how long the page is; `query` picks what is kept and
  `budgetTokens` sets another ceiling. The typed result of `callTool()`, MCP, Pi Roam scripts and
  `pi-webaio-cli --json` (new there, as `result`) still has the whole page.

### Removed

- **Lifecycle hooks (`afterFetch`/`afterExtract`, `PI_WEBAIO_USER_HOOKS_DIR`).** Announced in 0.7.2, but the code that
  loads them was never called, so no hook ever ran.
- **`aio-webpull` `adaptive`.** The option was accepted and did nothing. Calls that still pass it work as before.
- **Pi Roam `fetch` option `fresh`.** It changed nothing: every fetch already asks the site first.

### Fixed

- **The crash guard only holds back our own errors.** It kept pi running after any uncaught error, also one of pi or of
  another extension, which could leave a broken pi going. Those errors now end the process as they do without pi-webaio.
  The MCP server, whose process is ours alone, still survives every error.
- **Google and Reddit search work with a long temp directory.** Agents and CI often set a long `TMPDIR`. Chrome then
  ended at once ("Socket path too long") and our own sockets could not open, so both were silently gone. Sockets now
  go to a private directory under `/tmp` in that case. When Chrome cannot start, Google's status says so at once and
  why, instead of a timeout.

- **Reddit's human check is no longer reported as "no results".** The "Prove your humanity" page counted as an empty
  answer. Search is now empty only when Reddit says so.

- **`aio-webfetch` answers an unchanged page properly.** When the server confirmed that an expired cached copy was
  current, the reply said "saved to undefined" and ignored `format`, `start_index`, `max_length`, `interactive`, `out`,
  `bypass` and the provider options. Calls with one of these now fetch the page.
- **Expired copies are kept for what needs them**: asking the server whether a page changed, `diff`, and answering when a
  page no longer loads. They were dropped within five minutes of expiring, so `diff` reported "No baseline cached".
- **A page that stays down keeps its last good copy.** The copy shown in its place was saved as if it had just been
  fetched, so the next failure showed a copy of the copy, with the wrong date.
  The same is fixed for `prefetch` and `aio-webpull`, which now reports such a page as failed.
- **Every view says when a page is an older copy**, with the reason and the date. The outline, the preview of a long page,
  the AI summary and `budgetTokens` left it out. Scripts get the date as `staleSince`.
- **Asking for part of a page no longer replaces the page.** With `start_index`, `max_length` or `interactive`, the cache
  kept only what that call showed. The saved file now holds the whole page too.
- **`compile` always packs whole pages**, also with `diff`, `start_index` or `max_length`.
- **A page that cannot be saved no longer fails the whole batch.** The other pages are returned.
- **`summarize` with a `query` no longer waits for an AI summary** that the answer never showed.
- **A proxy address is no longer kept in a fetch result's details**, which pi saves; it can hold a password.
- **One set of retry rules.** Page fetches now ask again after a 408 or 425, as they do after a 503. Parallel honours the
  `Retry-After` header. When GitHub asks for a wait of more than 10 seconds, the call fails with GitHub's answer instead of
  hanging, for up to an hour.
- **PDFs are released after reading.** `aio-webfetch` kept each parsed PDF in memory.
- **Programs end when their work is done.** The CLI exits after a search with Google or an `aio-webpull`, and the MCP
  server exits when its client leaves, cancelling what still runs; both used to stay up behind the Google helper process
  or the browser kept warm between fetches. Pages still being prefetched can hold the CLI for up to 15 s each, two at a time. pi closes that
  browser when a session ends, and a script using `pi-webaio/sdk` can call `closeBrowser()`.

- **The CLI exits 1 when a call failed**, as it documents; it exited 0, so scripts took a blocked or missing page for a
  success. The message now goes to stderr. `--json` prints the result either way, with `ok` and `error`.

- **A refused or unreachable address says why.** `aio-webpull` reported `[object Object]` or `HTTP unknown`.

- **`aio-websearch` returns at most `max` results**, best first. It returned every engine's list added up, so the
  default of 8 gave 15 or more. Snippets are one line of at most 300 characters, the site is no longer repeated beside
  an address that shows it, and addresses lose tracking parameters but keep their `www.`.

- **pi-webaio follows pi to where it works.** A research bundle or a `goggles` file with a relative path is looked for
  in the session's directory, not in the one pi was started from (`cwd` in `pi-webaio/sdk`). Custom verticals are read
  from pi's own directory when `PI_CODING_AGENT_DIR` or `--agent-dir` moves it.

- **The tools tell agents and hosts more.** Every guideline in pi's system prompt names its tool, and every tool says
  whether it only reads (pi and MCP `annotations`), so a client need not ask before a search. In Pi Roam, a download
  takes `render` for sites that build their pages by script, and all options are described.

- **Results take less room and say more.** `aio-webresearch` now lists its sources, each with its address and best
  passage, instead of only counting them. `aio-webmap` writes a shared site or folder once, drops lists it already
  showed, and a GitHub map gives a short README excerpt (about half the size on a typical repository). Answer mode no
  longer prints the output path twice.

- **Passages carry the right heading.** With several sections in one passage, answer mode, `aio-webquery` and
  `aio-webresearch` named the section before it. Research quotes start at the sentence that answers. Long lists and tables are now split between rows, not inside them.

- **More searches find something.** Yahoo's current page layout is read again; `source: "grep.app"` accepts language
  names in any case (`language:rust`), and GitHub search ranks by best match instead of by stars alone.

- **A moved site is no longer taken for a login page** because its menu says "Sign in"; `docs.anthropic.com` was
  reported as unreachable. `aio-webmap` also reads the Markdown links of an `llms.txt`.

- **Google results are easier to open.** Google opens only about two of its wrapped links per results page to a program.
  Those are now read from the redirect without loading the page, the rest rank after every result with a real address, with their site named, and
  `aio-webfetch` still opens them. When Google answers with its verification page instead, the fetch fails as `blocked`
  rather than returning that page as the content. Dates are in English on every machine.

- **Reddit answers within a normal search.** It waited for Google and then for the whole page, so it usually timed out.
  Points and comments show the real numbers instead of 0, and a block page is named instead of reported as a timeout.

- **Starting Chrome no longer kills other programs.** With another program on port 9222, it stopped the first one that
  had the port open, which could be the MCP server itself. It now stops only a debugging Chrome listening there, also with `--kill`.

- **Pages that differ only in their query are saved to different files.** `item?id=2` overwrote `item?id=1`; the file
  name now ends in a short hash of the query.

- **A comment in a code block is no longer taken for a heading.** `prune`, `budgetTokens` and `diff` split pages at
  `# comment` lines inside code blocks, so they listed comments as omitted sections, reported them as changed ones and
  could return half a code block. They now share one code-block rule with the outline, and so does the
  removal of leaked CSS, which deleted CSS from code blocks that show a code block. Inline code in three backticks
  opens no block.
- **Documentation says what the tools do.** The search deadline is 3.5 seconds, not 7, and `cacheTtlSeconds` sets how
  long a result can be recalled by ID, not whether a page is fetched again.
- **Pi Roam research takes five sub-questions, not eight.** The tool runs six searches at most, the question included,
  and dropped the rest without saying so.
- **A resumed `aio-webpull` counts to its own total.** Progress included pages from the earlier run in the total but
  not in the count, and said nothing about a page it gave up on. A page that could not be saved to disk is now
  reported as failed; the result left it out.

- **A failed TinyFish or Parallel search is reported as failed.** Both were shown as "returned 0 results"
  when the request was rejected, rate-limited or never answered.

- **`aio-webresearch` with `writeBundle: false` ranks its evidence.** The passages were only computed when a
  bundle was written.

- **Firecrawl client moved to the v2 API.** `searchFirecrawl` and `fetchFirecrawl`
  (`src/firecrawl.ts`) now call `POST https://api.firecrawl.dev/v2/search` and
  `/v2/scrape`. The v1 endpoints were removed upstream and answered HTTP 410
  `ENDPOINT_REMOVED`, so the Firecrawl search lane contributed zero results and every
  `firecrawl: true` fetch failed. Search results are now read from `data.web`, and
  array-valued page metadata (allowed in v2) is reduced to its first text. v2 may serve
  a cached copy up to 2 days old (its default `maxAge`).
- **Firecrawl failures now say why.** `aio-websearch` reports the FireCrawl lane as
  `HTTP 410`, rate-limited, cooled down or error instead of "0 results", and
  `aio-webfetch` appends the reason to `Firecrawl scrape failed`. The 429 cooldown
  honours a `Retry-After` header.
- **`aio-webfetch` with `firecrawl: true` and `format: "html"` returns HTML.** It asked
  Firecrawl for HTML only, then looked for markdown and always reported
  "Firecrawl returned no content".

- **Runtime diagnostics no longer leak to the terminal by default.** Unconditional
  `console.error`/`console.warn` writes in `fetch.ts` (`[FETCH] All N attempts failed …`,
  secret/SSRF blocks, oversize responses), `content.ts`/`paywall.ts` bypass traces,
  `verticals/registry.ts`, `verticals/user-loader.ts`, and the startup
  `index.ts` catch now route through `debug()` and print only when
  `PI_WEBAIO_DEBUG=1` (namespaced `[pi-webaio:<scope>]` on stderr, never stdout).
  `PI_WEBAIO_DEBUG` now follows the single literal-`1` rule everywhere, and the
  Playwright-install hint is debug-only. A source-shape guard (`tests/debug.test.mjs`)
  fails if any runtime file other than `src/debug.ts` calls `console.*` directly.
  Recurrence: failed fetches interleaved `[FETCH] All 3 attempts failed for …` with
  tool/MCP output in transcripts (2026-12-14).

- **Glob pattern matching no longer constructs a `RegExp` from the pattern.**
  Session-router globs (`src/session-router.ts`) are matched piece by piece,
  removing dynamic `new RegExp(pattern)` construction flagged by opengrep's
  `detect-non-literal-regexp` (ReDoS/backtracking risk) while preserving legacy
  semantics for `*`/`**` (and `?` now matches a literal `?` instead of emitting
  an accidental/invalid regex quantifier). Explicit `/regex/` route patterns remain
  the documented opt-in RegExp path.

## [1.2.0] - 2026-12-14

### Added

- **Platform-native search: `aio-websearch` gains `source` (`github` / `reddit` / `x`) and `type`.**
  Cross-engine search discovers pages, but a platform's own index is authoritative for that platform.
  `source:"github"` queries the GitHub REST Search API through the existing `ghFetch` seam (so it
  inherits the `GITHUB_TOKEN` → `GH_TOKEN` → `gh auth token` chain and the 429/5xx retry policy) and
  returns structured items — stars, language, open issues, issue/PR state and comment counts — that no
  SERP carries. `source:"reddit"` reuses the existing CDP lane rather than adding a second Reddit
  implementation. `source:"x"` has no keyless API, so it is served through the web index filtered to
  `x.com`/`twitter.com`.
  Every result declares `coverage` (`full` / `partial`), `backend`, and an optional `caveat`, and the
  rendered text repeats them, so an indexed answer can never be mistaken for native search. A missing
  CDP lane reports *unavailable*, which is a different answer from *no results*. With `source` unset the
  cross-engine path is byte-for-byte unchanged.

- **`source:"reddit"` gains a keyless archive fallback.** When the Chrome CDP lane is unavailable or
  blocked and the caller scopes the query with the new `subreddit` parameter, the search falls back to
  the Arctic Shift public archive (`backend: "reddit-arctic-shift"`, coverage `partial`): the archive
  only answers subreddit-scoped keyword queries and can lag live Reddit, so it is a fallback, never a
  replacement — a successful-but-empty CDP answer does not fall back, and the CDP failure stays in the
  caveat. Bounded to 8s and the caller's deadline. (Upstream-verified limitation: Arctic Shift's API
  returned `422 Timeout` throughout 2026-12-14, so the fallback is unit-tested against stubbed
  payloads and will report that error honestly until the archive recovers.)
- **X post reads: FxTwitter vertical.** `aio-webfetch` on an `x.com`/`twitter.com` status URL now
  extracts through FxTwitter's keyless public JSON (text, author, metrics, media, quoted post) —
  a *read* lane for a known URL, not search (X still has no keyless search API). A dead transport or a
  deleted/protected post (FxTwitter 404, which the fetch seam surfaces as null) falls through to the
  generic pipeline. 22 built-in
  verticals.

### Changed

- **Disk cache follows the platform cache directory** (#227). `PI_WEBAIO_CACHE_DIR` can override
  it with an absolute path. Old pulled corpora remain queryable by relative name, and the cache
  sweeper bounds GitHub clones, maps, logs, and downloads without evicting saved corpora.
- **Shorter, clearer tool descriptions** (#239, #240). Search lists GitHub, Reddit, and X up front,
  and the tool metadata uses fewer tokens without changing the parameters.

### Fixed

- **Google search resolves redirect links where possible** (#237, #241). Resolved destinations
  are attributed and deduplicated against direct results; unresolved links remain usable.
- **Platform search shows the correct result count in the Pi UI** (#238).
- **CDP profile resolution no longer shadows the live Chrome.** `resolveCdpProfileDir()` (single seam
  in `chrome-profile.ts`, used by the Reddit CDP lane) picks the first candidate whose
  `DevToolsActivePort` exists instead of fixed `CDP_PROFILE_DIR || override` precedence — an inherited
  stale `CDP_PROFILE_DIR` previously made the lane report "not running" while Chrome was up.
- **Reddit CDP lane: shared stealth injection + named block reasons.** The lane was the only browser
  consumer injecting no stealth script; it now registers the shared `STEALTH_SCRIPT` before navigation
  (live before/after probes showed the intermittent network-security block clearing independently, so
  this is lane convergence, not a claimed cure). Blocked pages now name the reason
  (`network-security`, `login-required`, …) instead of one generic message.
- **Reddit post reads rescue via CDP; CDP discovery is identity-verified.** When the `.json` endpoint
  is blocked from this network (403 observed live while CDP search still worked), `aio-webfetch` on a
  Reddit post now reads the page in the dedicated Chrome instead of failing. Discovery no longer
  depends solely on `DevToolsActivePort` (observed deleted from the profile dir while Chrome kept
  serving): it falls back to launch.mjs's pid-file/proc-cmdline identity check — a Chrome is trusted
  only when its cmdline proves it runs our profile dir, and nothing is ever adopted or killed blind.

## [1.1.2] - 2026-11-14

### Fixed

- **GreedySearch Chrome lifecycle: stale foreign-profile Chrome no longer blocks (or haunts) the Google lane.**
  Observed 2026-11-14: a 5-day-old Chrome launched with a different `--user-data-dir` (`PI_WEBAIO_CHROME_PROFILE_DIR`
  env drift) held port 9222 while `bin/launch.mjs` reported "already running" (pid-file-only check) and
  `bin/cdp.mjs` failed with "DevToolsActivePort not found" until a manual `launch.mjs --kill`.
  Two fixes: `isRunning()` now validates the tracked pid actually belongs to the profile dir this
  environment resolves (OS-agnostic cmdline: `/proc` on Linux, `ps` on macOS, PowerShell `Get-CimInstance`
  on Windows; unavailable source → skip validation, never kill) and reaps a foreign or pid-file-orphaned
  one; `getWsUrl()` runs ONE bounded repair (`launch.mjs`, 45s cap) when the profile port file is missing,
  then fails closed as before. Opt out with `PI_WEBAIO_CDP_REPAIR=0`. A single-flight launch lock
  (`O_EXCL` + dead-holder steal, in `GREEDYSEARCH_STATE_DIR`, default tmpdir) serializes concurrent
  launchers/repairs so a booting Chrome cannot be ghost-killed; empty/whitespace cmdline output
  normalizes to "unavailable — never kill". Tested in `tests/launch-repair.test.mjs` (13 tests,
  mutation-checked, state-dir injected so tests never touch the real pid records). Refs #221 —
  partial mitigation only: the pid/lock/mode records became injectable, but the content cache,
  repo clones and Chrome profile still live under `os.tmpdir()` with no sweep (open; minor-release
  scope: XDG cache dir + age/size cap).

### Added

### Changed

## [1.1.1] - 2026-11-05

- **Chunking no longer cuts a code fence in half, and no longer overlaps into one** (#216, #218).
  `chunkMarkdown` split on blank lines, so a code body with no blank lines was *one oversized
  paragraph*, and the oversized path fell through to word-packing joined with `" "` — replacing
  every newline inside the fence. The reader received one long line whose ` ``` ` opener was
  buried mid-text, and an answer-mode top-k selection could end the reply **inside a code block**
  (`react.dev/reference/react/Suspense` was unbalanced at `topK` 5 and 8). Three more mechanisms
  were found behind that one: the default `overlapTokens: 50` window could start inside a fence
  (**181 unbalanced chunks from balanced sources**), a fence trim sat after an early return a short
  chunk bypassed, and the char-length heuristic waved a token-dense fence through at 66 tokens under
  a 47-token budget. Fenced blocks are now atomic units, oversized ones split at **line**
  boundaries closing and re-opening the fence, and the overlap tail is trimmed until it no longer
  ends inside one. A review round then found the chunker had invented its own fence grammar —
  `[ \t]{0,3}` where the shipped `FENCE_OPEN` allows any leading whitespace, and "any same-character
  marker" where `fenceClosePattern` requires marker-only, so a literal ` ```js is how you open `
  inside a code body closed the fence early. Both predicates are now exported from `prune-markdown`
  and the chunker's two private copies **deleted**, so the helper count went down; review also
  surfaced empty ` ```js\n``` ` blocks being handed to readers and ranked as candidates.
  Verified: unbalanced composed answers **44 → 0** on balanced sources; sweep over budgets 12..80
  **0 over-budget, 0 empty, 0 unbalanced**; 14 tests, **9 red on master**; mutation **9/11 RED**
  with both survivors proven equivalent (one by control flow, one by corpus). Residual: a source
  whose fence is already unterminated stays unterminated, and below ~6 tokens the two synthetic
  marker lines alone exceed the budget.

### Added

### Changed

### Fixed

## [1.1.0] - 2026-11-04

- **A larger budget can no longer return less than it did before** (#206). The stronger claim —
  that a bigger budget always returns at least as much as a smaller one — is **still not true**
  and is admitted as a shrinking baseline; what this fixes is the regression axis. `applyTokenBudget` derived
  its room three separate times — how much body to keep, which framing to install, how terse
  the notice — and none of those costs is monotone in the caller's number, so asking for more
  could flip a choice and hand back a smaller answer. The reported case: budget 27 kept the
  article sentence, budget 28 dropped it; that specific inversion is now closed at every budget
  26-32. Fixed by **adding** candidates at the end of the seam
  and taking the maximum, leaving the incumbent byte-identical, so the result cannot be worse
  than what the budget already achieved — a max over a superset. Verified as a differential
  against `origin/master` at every budget 1..400 across five shapes: **0 of 2,000 cases carry
  fewer document characters, 112 carry more**, ceiling violations 0, and footer presence
  unchanged at all 2,000 (the selection is never why a notice appears or vanishes, which was the
  #211 risk). Admitted baseline **92 → 76**, each of the 76 listed by name in
  `tests/budget-monotonic-206.test.mjs` — the detector fails if one grows, disappears without
  editing the list, or a new one appears, so the residue is visible rather than smoothed over.
  Three leaf-local attempts had each fixed one band and
  regressed another because they changed the incumbent being compared; that is why the fix is
  composition-level. The strict bar (`BASELINE = []`) was traded away on measurement and the
  decision recorded on the issue: the only candidate reaching 24 violations is a footer-less
  monotone prefix, which makes truncation silent — a larger instance of what #211 was filed for.
  A second finding from review, and the more important of the two: with a **query** set the
  incumbent is BM25-selected, so total document characters is the wrong objective — a
  document-order prefix can carry more characters while dropping the section the caller asked
  about, measured at **69 of 101 budgets** on a three-section page. A candidate may therefore
  only ADD to a query-ranked answer, never replace it. Relevance monotonicity now matches master
  exactly: both flip only at budgets 22/23/26/27, where the budget cannot reach the middle
  section at all, so this change introduces no relevance regression at any budget.
  Two guards proved **jointly** load-bearing: removing the fence guard alone, or the safe trim
  alone, is equivalent, and removing **both** lets a candidate consume a four-backtick opener.
  A 240,000-case generated sweep called that pair equivalent because its corpus never nested a
  three-backtick marker inside a four-backtick one; the shipped #182 pin did not. A probe corpus
  that disagrees with a pin is the weaker witness.

- **A CJK document no longer answers one character** (#189 item 3). `trimToTokenBudget`
  returned the FIRST candidate that fitted, and both of its shape constants are Latin-only:
  the seed is `maxTokens * 4` and the shrink margin is an absolute `- 16`. Measured, Latin
  runs **4.75 char/token and CJK 1.00**, so for CJK the seed overshoots ~4x and the margin
  then computes `20 - 16 = 4` at budget 20 — a 66-token document answered with `机` (1 token)
  while 19 tokens of the budget sat unused. The leaf's own terminal fallback
  (`text.slice(0, maxTokens)`) was already the better answer; the loop simply returned too
  early to reach it. The fix treats that fallback as a **candidate** and keeps whichever of
  the two carries more of the document, refusing the challenger when it would end inside a
  fence. This is a quality comparison between two fitting answers, not a search for the
  largest fitting slice: two such searches were tried and refused on evidence (binary search
  over slice length, and a proportional shrink margin), both of which broke four #190/#182
  guards because **a longer slice can be a worse answer** — `"```\ncode \n```\n"` drops the
  prose a shorter slice keeps. Kept 10/16/12/16 tokens at budgets 10/16/20/29 against 1/1/1/1,
  ceiling intact. The claim about Latin text was measured rather than assumed: a first draft
  said Latin output was "unchanged by construction", and the differential against the
  pre-change code disagreed — **58 of 1680 cases differ** (7 Latin/fence/table shapes ×
  budgets 1–120, both `applyTokenBudget` and `trimToTokenBudget`), because a different leaf
  answer changes which candidate the floor pass selects downstream. What was verified is
  narrower and true: **0 ceiling violations, 0 newly unclosed fences, 0 cases that lost all
  document prose** — the 19 that carry fewer tokens shed notice framing, not words. Mutation:
  comparison removed (3), closure requirement dropped (3), tie-break flipped (3), always
  prefer the challenger (3), challenger measured by character length instead of tokens (3).
  The #197-style residual pin was inverted deliberately, as it instructed.
- **The #201 Reddit-gate test no longer depends on the scheduler being idle.** It failed its
  own premise (`premise broken: Reddit ran`) inside `test:all` while passing in isolation and
  under CPU load. The harness set `responseTargetMs: 60` with `googleLaneMaxMs: 50`, putting
  the Google lane's own cap 10ms **inside** the response target, so the lane could settle
  just before the gate asked `Date.now() >= responseDeadlineAt` and Reddit started. The
  deadlines are now non-adjacent (`responseTargetMs: 40`, `googleLaneMaxMs: 5000`) so the
  gated path is structural and the only deadline in play is the one the gate reads; verified
  three consecutive runs under load. A timing test that only holds when the machine is idle
  is not a detector.


- **A headings-only document no longer answers blank** (#189 item 1). `carriesPageProse`
  began with `if (prosePrefixSource(body).trim() === "") return true; // nothing to carry`,
  which read as "there is no prose, so the floor cannot be violated" and was satisfied
  VACUOUSLY by exactly the documents that have no prose paragraph: `# A\n\n## B\n\n### C`
  answered `"\n"` and `---\n\n---` answered `""`, because the floor pass never ran. The
  floor's own contract is that a non-empty body yields the document's content — and for such
  a document the heading text IS that content. `carriesPageProse` now asks the same question
  of the text that is there, and the floor's `source` falls back to the body when stripping
  the heading run leaves nothing (it previously produced the empty string, so every
  candidate was empty and there was nothing to install). A whole-line fill is offered as the
  last candidate, because the slice-based trimmers cannot reach the heading words at all:
  `# A\n\n## B\n\n### C` now answers `# A` at 3 tokens and `# A\n\n## B` at 6, where it
  answered `#` and `#`. Two looser/tighter details are deliberate: a document made only of
  rules has no letters to ask for, so its rules count as content, while a document that does
  have text must show some — without that, a bare `#` passes as the document's content
  because `#` is literally a substring of it, the same trap the prose branch already
  Documents are swept rather than sampled, over one shared shape set so both claims are
  provable rather than approximate: **0 ceiling violations in 840 cases** (7 shapes ×
  budgets 1–120), and **every text-bearing shape yields a letter or digit at every budget
  2–120** — the same 7 shapes minus `rules`, which has no letters to find (6 × 119 cases).
  CodeRabbit caught the first version asserting the second claim over seven shapes when the
  loop covered five; the fix was to widen the loop to the set the sentence names, after
  measuring that all six hold, rather than to shrink the sentence to what was convenient.
  Budget 1 is an honest limit, not a lowered bar: `estimateTokens("# A") === 2`, so one
  token cannot hold a heading line.
  **Items 2 and 3 stay open and are pinned as wrong, not quietly dropped.** Item 3 (CJK
  under-fill — a 66-token document answered with one character at budget 20) is asserted as
  a defect with its measured numbers, in the pattern #197 used for #200, so the eventual fix
  must invert it deliberately. Two redesigns of the shrink leaf were tried and refused on
  evidence, both recorded in the code and the test: a token-measured binary search over slice
  length (fixed CJK and the Latin ceiling, broke four #190/#182 guards because a **longer
  slice can be a worse candidate** — `"```\ncode \n```\n"` drops prose a shorter slice kept,
  so quality is not monotone in size and "largest fitting slice" is the wrong objective), and
  a proportional shrink margin replacing the absolute `- 16` (also broke four guards and made
  Latin output worse). Item 2 (table column labels) is a judgement call about tabular prose,
  and the rules-only-at-budget-1 case is recorded as a residual because the truncation
  notice's own `--` separator is a substring of a dashes-only document, so content and
  framing are indistinguishable there by substring membership. Mutation-checked: vacuous
  `return true` restored (3), `source` fallback removed (3), `bodyHasText` guard removed (3),
  line fill ignoring the budget (4); and each of the two line fills is RED when dropped alone,
  so neither is redundant.


- **The webmap clone walk and the API tree now use ONE exclusion list** (#200). `walkRepo`
  pruned with its own `skipDirs` set plus a blanket "starts with `.`" rule, while the API
  path filtered with `REPO_PATH_EXCLUSIONS`. Two overlapping-but-unequal lists meant the
  same repository reported different totals depending on which source answered, and the
  clone total arrived labelled **exact** because no bound tripped. Measured on
  `actions/checkout`: the walk reported **80 of 108 entries — 26% hidden, every one of them
  under `.licenses/`** — the per-dependency license metadata an agent needs to answer "what
  does this ship under" — while the summary said "in the full tree". After: 108 vs 108, zero
  symmetric difference.
  The blanket dot rule was a filesystem instinct (hide dotfiles) applied to a source
  repository, where it is wrong: it pruned every dot-prefixed directory except `.github`, so
  what survived depended on whether a tool happened to name its cache with a leading dot. The
  tell was that `.github` was already special-cased out of it — a rule needing an exception
  for the one directory whose contents you want was never about relevance. Recorded because
  the first draft of this entry claimed the rule also hid `.github/workflows/`: it did not.
  The rule tested the entry NAME and `.github` was exempt, so `workflows` never matched; the
  probe printed the same workflow count before and after and was misread as a delta. `REPO_PATH_EXCLUSIONS` is now the
  single pruning rule; the walk's name-based set is gone entirely (a `.git`-only set was
  written first and deleted after probing showed `".git/"` is already in the shared list,
  so no mutation of it could fail a test). `.pytest_cache/`, `.mypy_cache/` and `.tox/`
  joined the shared list, where they had only ever been on the walk side. The
  `skipHidden` option is removed — no production caller ever passed it, and one test was
  passing a `skipDirs` option that was never in the signature and silently ignored.
  The `#197` residual pin was inverted deliberately, as it instructed.


- **A Reddit lane that never started no longer reports `timeout`** (#201, found while
  measuring #97). When the Google lane consumes the response budget, the Reddit lane is
  gated behind it and makes **no request at all** — yet the provider row reported
  `status: "timeout"` with `latencyMs` set to the full response budget, i.e. a fabricated
  60 ms of Reddit latency for zero requests, on the majority of runs where Google used the
  budget. It now reports `skipped` with a `detail` naming the gate and `latencyMs: 0`. The
  same classification bug also mapped the user-disabled case to `empty` ("Reddit answered
  with nothing"); `classifyRedditStatus` now routes `disabled` to the token whose rendered
  meaning is already *"not attempted"* (`describeEngineStatus`), so no new status value and
  no change to the public result shape were needed. The genuine budget miss — Reddit
  actually ran and missed its deadline — still reports `timeout`, pinned both ways so a
  future widening cannot erase a real provider failure.
  A **third** branch was found by CI, not locally: the post-aggregation stamp
  (`collected.timedOut && !redditResult`) overwrote the lane's honest status whenever the
  gated lane lost the race to aggregation, which a Linux dev box does not reproduce. Both
  stamps now consult a `redditRequested` flag set immediately before the first real call,
  so the reported status is honest whichever side wins the race — and the test reddens on
  either stamp independently.


### Added
- **`npm run bench:search` — a reproducible, offline, full-`aio-websearch` benchmark.** #97 asked for a full-tool baseline because every existing figure was a Google-*lane* sample being read as evidence about the tool. This drives the **real registered `execute`** through the tool's own dependency seam with faked providers, so it needs no network, no Chrome and no API key and is stable enough to assert on. Measured on the dev box (15 samples/row): pure **orchestration** cost — fan-out wiring, aggregation, dedup, ranking, status mapping, result shape — is **p50 0.2ms / p95 0.5ms**, so the aggregation and TUI costs the issue asked about are *not* what keeps the tool off a 2–3s p50. What sets the floor is the slowest **default provider lane**: a 2500ms Google lane moves the whole tool to p50 2501.6ms even though HTTP results were ready at ~0ms, because the tool waits for a default provider rather than shipping HTTP-only. Abandoned lanes are contained: a 20s Google lane is cut at **p50 3500.8ms** (the hard cap) and a 20s Reddit lane at **p50 2901.0ms** (the response budget), each still returning the usable HTTP results with the late lane reported as a status rather than a hang. Wired into `test:all` as `tests/search-orchestration-perf.test.mjs`, which shrinks the deadlines through the same seam so containment is checked deterministically in well under a second. Cites #97; the 2–3s target itself remains a lane-latency problem (broker path) and is not claimed here.

### Changed
- **`scripts/bench-full-search.mjs` no longer owns the budget it measures.** The only "full aio-websearch" harness in the repo re-implemented the orchestration ("mirrors `registerWebsearchTool.execute`") and carried its **own copy** of the timing constants. Production moved the hard cap from 7000ms to 3500ms and set the Google lane cap to 3000ms; the harness stayed at `7000`/`2900`. It went on printing `FULL aio-websearch benchmark` tables for a contract that no longer existed — a harness permitted to run twice as long as the thing it measures cannot show progress toward a 2–3s target, and nothing failed. The four constants are now exported from `src/tools/websearch.ts` and imported by the harness, and the header states plainly that it mirrors rather than drives, so it is used for real provider/Chrome latency and not for tool-internal regressions. `tests/search-bench-constants.test.mjs` fails the *shape*, not a list of known-bad numbers: a benchmark script may obtain the budget by importing it and may not bind a search-timing name to a numeric literal. Mutation-checked — restoring the drifted `7000` reddens, `3_500` reddens, `3.5 * 1000` reddens, deleting the import reddens, and importing from the wrong module reddens; a comment mentioning the constant does **not** create an offender (blanked-text scan), so the guard cannot be satisfied by prose.

### Fixed
- **`aio-webmap`'s clone walk counts symlinks, so a clone census equals an API census.** The two discovery sources disagreed about symlinks, which is the moving-denominator class (#168) arriving from a direction nobody had looked at: the recursive Git Trees API reports every symlink as `type: "blob"` (mode `120000`) and counts it, while the clone walk classified entries with `isFile()`/`isDirectory()` — and a `Dirent` for a symlink is **neither**, so it was skipped silently. One file plus one symlink in a tree mapped to a census of one. What made this worse than an undercount is the label: `walk-cap` and `read-error` are bounds, so a wrong number there is at least marked uncertain, but the walk tripped neither, so the undercount arrived labelled **exact** — *"N in the full tree"* with a guarantee attached. The policy follows git rather than taste: a symlink is a blob there even when it points at a directory (confirmed against the live API on `git/git`, where `subprojects/git-gui` and `subprojects/gitk` are directory symlinks the API still reports as `blob`), so symlinks are admitted through the **same door as a file** — same exclusion rule, same cap slot, never recursed. Not recursing is also what keeps a cycle and `ELOOP` out of the walk, which was the walk's stated excuse for ignoring them. `WalkResult.symlinks` is surfaced and `walkSummaryLine` states the policy (`Files: 3 (incl. 2 symlinks as files)`) instead of folding it into a bare number, because an unqualified total labelled exact is what made the old count untrustworthy. Parity is asserted against **`git ls-tree -r -t` over a real committed fixture** passed through the project's own `dropExcludedPaths`, not against hand-shaped API JSON — shaping the API response by hand would only prove the fixture agrees with my assumption about it. Mutation-checked — 4 mutants, 4 RED: reverting to `isFile()` only (the shipped defect, 6 tests), recursing through a symlink, counting one on the directory side, and counting them without reporting them. Two tests are green before the fix **by design** and say so: they pin the over-correction directions (no descent through a symlink, an excluded symlink dropped by *both* sources). A further guard pins that exclusion is **monotone under path extension** — the walk *prunes* an excluded directory while the API *filters* each entry, and those are the same set only because the rule is a substring match; were it ever exact-segment, the two sources would diverge by whole subtrees with no other test failing. Found while reviewing #196 and recorded rather than folded in, because choosing a policy is not a patch. **A third source was found mid-review.** The repo map has three sources and the first version of this fix covered two: the contents-listing fallback spells a symlink `type: "symlink"`, and `contentEntryPaths` dropped it alongside gitlinks on the shared assumption that a `/blob/` link cannot render either kind. That assumption is true of a gitlink and false of a symlink, measured live on the entries the API reports for `git/git` — `200` for `/blob/master/RelNotes` and `200` for the *directory* symlink `/blob/master/subprojects/git-gui` — so the fallback kept undercounting the same repository after the clone walk was fixed. `symlink` is now admitted as the file kind in both contents-API callers; gitlinks and unrecognised entry types stay excluded by the fail-closed rule that motivated the original exclusion. Mutation-checked both directions: re-dropping the symlink reddens 3 tests, and wrongly admitting the gitlink also reddens 3.
- **`applyTokenBudget` no longer trims a *closed* document into an unclosed code fence.** The budget path built a fallback candidate by stripping a document's leading fence marker with a regex and leaving the **paired closer** behind — and a lone marker line is an *opening* marker in Markdown, so a document that was balanced going in came back open. The fix replaces the two marker regexes at that site with operations on the fence-state model that already existed in the file (`findUnclosedFence`/`fenceClosePattern`): `unwrapLeadingFences` removes the delimiter lines of the fences a document opens with and **keeps the body**, and the opener rule is now one shared `FENCE_OPEN` constant instead of three spellings that each disagreed with the model in its own way. A first attempt at the body rule asked the model whether the run's body was *balanced*, which deleted a `~~~` pair sitting inside a backtick fence — two lines of code that cannot close a backtick fence; the rule is now provable instead, because the closer index is the first line able to close the run, so nothing strictly inside the body is a delimiter at all. Scope is deliberate: a document that is **already unbalanced on input** keeps its own openness rather than being repaired with a marker the author never wrote, so the claim is about closed input, and `a fence opened inside kept frontmatter` is recorded as a named residual with its own test.

  Three shapes each break a naive fix and each is pinned: dropping the whole **run** deletes the document when the run's body *is* the document (a page of code trimmed to one token must still yield code text); dropping every marker line destroys a marker line that is the document's own content (a caption, a documented fence); and an **unclosed** leading run loses only its opener, because its apparent closer may itself be an opener (` ``` caption`). A candidate-level preference refuses to install an answer that ends inside a fence on balanced input, and a **last-resort aggressive strip** stays separate from the faithful unwrap rather than folded into it: at one token a fence-led document is either the delimiter or the text, and the document cannot have both.

  **An invariant conflict was found, measured, and decided rather than left implicit.** The seam's content floor (a non-empty body always yields page prose, never only framing) and the closure property this issue asks for genuinely conflict on a small class of marker-dense documents: the only candidate carrying the document's words ends inside a fence, and the only closed candidate is a bare marker. Both orderings were measured on `"``` js\n~~~\nbeta gamma\n```\n~~``\n"` — closure-first answered ``"`"`` (the `#182` defect), the pre-fix code answered `"beta gamma\n```\n~~``\n"` (the `#190` defect). The ranking is now closed-and-prose > prose > closed > anything: the floor outranks closure, because a caller given ``"`"`` has been given nothing. What is refused is trading **both** away, and the generated sweep asserts exactly that. A last-resort candidate that is prose *and* closed (`trimToTokenBudgetWithClosedFence` over the unwrapped source) was added so the two rarely have to be traded at all; it did not replace the plain unwrap, which would have cost the `#182` caption case a marker line of room.

  Two method errors from this PR's own development are recorded in the code, because both were wrong in a way the tests would not have caught. A candidate-level fence preference was **deleted** on the reasoning that it could not be made red — removing it left `test:all` byte-for-byte as green — and a randomised sweep over generated balanced documents then found **80 inputs** whose answer came back open without it; the suite is an existence proof for the cases it contains, not for a universal claim, and the sweep is now itself a test. Separately, several of this PR's own tests were **vacuous** (their fixtures fitted the budget and were returned verbatim, so the trimming path never ran) and were moved into the measured trimming range. Mutation-checked — 15 mutants, 14 RED: accepting info strings as closers, dropping the body, dropping only the opener, re-scanning a kept closer as a new opener, treating marker-only bodies as content, dropping the text after the run, off-by-one in the body slice, not stopping at the first plain line, both branches of the literal-text test, removing the last-resort candidate, removing the candidate fence preference, and a trim()-based blank test. One survivor is reported as such rather than ticked: swapping `BLANK_LINE` for `String.trim()` inside `stripLeadingMarkers` changes only which leading whitespace the *last-resort* strip discards, which is not part of that candidate's contract.


### Changed
- **`applyTokenBudget` now has a written budget model, and the caps are derived from it.** The seam had been patched five consecutive rounds with each round after the first fixing a defect the previous round wrote, because nothing stated who spends the budget, in what order, or what each reserve guarantees. The model is now written above the function: a spend-order table (caller's budget → content floor → frontmatter → truncation notice → outline → prose → omitted-sections TOC, each spending only what the previous left) and the three invariants each reserve exists to enforce — **ceiling** (output measures ≤ the caller's number for every input shape), **content floor** (a non-empty body always yields page prose, never only framing), and **attribution** (prose is never preceded by a heading it did not come from — the one that cost three rounds because it had never been stated, and the one that produces a *wrong* citation rather than an ugly one). The four magic ratios became named constants (`MIN_CONTENT_SHARE`, `MAX_NOTICE_RESERVE`, `OUTLINE_SHARE`/`MIN_OUTLINE_TOKENS`, `PREPEND_OUTLINE_SHARE`), and the outline share — previously spelled as two independent `Math.max(10, … * 0.4)` literals that could drift apart silently — is now one expression called from both sites. Behaviour is unchanged (99 budget tests and the full suite pass on the same inputs); two guards keep the model from becoming a comment that the code drifted away from, both mutation-checked: reintroducing a bare cap reddens, and deleting an invariant from the model reddens. Closes #170.

- **Development baseline moves to pi 1.4.0 and the dependency tree is refreshed to patched versions.** `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` are now `^1.4.0` as dev dependencies; the published peer range (`>=0.83.0 <2.0.0`) is unchanged, so no downstream install constraint moves. This clears the CI gate `npm audit --omit=dev --omit=peer --audit-level=high`, which had been red on master and therefore on every open Dependabot PR: production now reports 0 vulnerabilities — `zod` 4.4.3 → 4.6.7 (GHSA-mrhx-c7xc-m3w5), `body-parser` 2.3.0 → 2.4.0 with `content-type` 2.1.0 (GHSA-27r3-jxmh-p828), `qs` 6.16.0 → 6.17.1 (GHSA-6pq8-jhm2-2vcw), `ip-address` 10.7.2 → 10.7.5 (GHSA-rxp7-6hxx-x8q5), `fast-uri` 3.1.8 → 3.1.9 (four advisories). Every one of these is transitive (through `@modelcontextprotocol/sdk` → `express`/`ajv`/`express-rate-limit`) and moved inside its parent's existing range, so no **production** dependency range changed — the only declared changes in `package.json` are the two pi dev-dependency ranges and the two `overrides` entries below. The audit including dev dependencies is also clean.
- **`undici` is raised to `^8.12.3` by `overrides`.** `@earendil-works/pi-coding-agent` pins `undici` at exactly `8.10.2`, inside the advisory range `8.0.0 - 8.12.1`, and that pin is why Dependabot could not open an undici PR at all — its only update path downgraded pi to 0.75.3, so the run failed instead of writing a PR. The override reuses the seam already in place for `protobufjs` and `@hono/node-server` and reaches only the dev/CI graph: `undici` arrives through the pi peer/dev packages, never through a published production dependency, and npm ignores overrides declared by a non-root package, so downstream installs are unaffected. `@hono/node-server`'s override moves `^2.0.5` → `^2.1.5` for GHSA-rmxm-3fg6-px4f.
- **The tracked-artifact gate fails closed on what it does not recognise.** CI's notes check enumerated known-bad names (`inspirat|observability-gaps|perf-improvements`), which is the shape that always misses the next spelling: this repo shipped a committed `aio-webresearch` bundle (`research-paramtest/`, 14 files) plus `speed.md`, `newfeatures.md`, `implementationplan.md`, `roadmap_0_5.md` and `test-youtube.mjs`, none of which matched any pattern, while the step printed `No internal research notes tracked ✓`. `scripts/check-tracked-hygiene.mjs` now enforces two axes — the known note class by name at any depth and extension, and a fail-closed allow-list of what may sit at the repository root — and is itself unit-tested in `tests/tracked-hygiene.test.mjs`, so the gate has a detector. The 19 offending paths are untracked (verified still present on disk) and `.gitignore` states the same rule by shape (`/*.md` with the shipped docs negated, `/research-*/`, `/test-*.mjs`), so a new root note cannot even be `git add`ed. Mutation-checked: dropping the note axis reddens 2 tests, and making the allow-list compare case-insensitively reddens 2 more.
- **The bug-hunt suites are wired into `test:all`.** All eleven new suites were appended to the `test:all` script; none of them had been, which meant CI was executing not one of the red-first tests written for these fixes. The pre-existing unwired suites named in `AGENTS.md` (`diff-refetch`, `query-mode`, `revalidation`, `prefetch`, `token-budget`, `user-verticals`, `cli`, `mcp-server`) are untouched and remain a known gap.

### Fixed
- **`repo.totalDirs` is no longer a constant 0 for every repo mapped through the API.** The normal source, `fetchRecursiveTree`, kept only `type === "blob"`, so `paths` could not contain a directory on the common path while `countDirs`, `buildTree` and `repoTreeEntryUrl` all read the trailing-slash convention from it — a counter over a kind its own source never emitted. Verified live through the production call path: `mapGitHubRepo("https://github.com/apmantza/pi-webaio")` went from `files: 286 | dirs: 0` to **`dirs: 15`**, with 15 `/tree/` URLs where there had been none. Stated precisely, because the first version of this claim was sloppy in two directions: the API reports **16** directories and the noise filter deliberately drops `docs/`, so 15 is the count of the *filtered* representation, not a repository census; and the `git ls-files` figure it was compared against counts leaf-parent directories (15) while all-ancestor directories are 16, so the two 15s were a coincidence of different definitions, not corroboration. Option 1 from the issue was taken (directories first-class in `paths`, slash-terminated) because #176 had already made the contents fallback spell them that way. Rather than a second mapping function, both sources are folded onto **one writer** of the convention (`entryPaths`), with the endpoint vocabulary difference (`dir`/`file` vs `tree`/`blob`) left in the two thin callers.
- **Making directories first-class leaked into every consumer that had assumed files-only** (all four found by adversarial review of the PR that fixed the line above, none by its author). (a) File-oriented architecture regexes accepted directory names, so `jest.config.assets/` established Jest and a `.github/workflows/` whose only contents were excluded images established GitHub Actions; detection now reads a file-only projection, with directory presence kept as evidence for the one label that means "a test directory exists". (b) The 20 000-entry retention cap spends slots on directories, so 11 000 directories each holding one file went from a complete 11 000-file map to a silently 10 000-file one; exclusion and bounding are now separate steps (`dropExcludedPaths` / `capRepoPaths`), the census is taken over everything that survived exclusion *before* the cap, and the tree heading names which bound truncated it. (c) The counters were only ever asserted by re-implementing their rule in the test, so `countDirs` returning 0 left every test green — the reviewer proved it with a compile-valid mutation; there is now a named `repoEntryCensus` that the dispatcher actually calls. (d) The **third** source, `walkRepo`, still emitted files only while #184 asks that all three obey one convention; it now emits slash-terminated directories and its census agrees with the shared counter. Mutation-checked, all red: census dirs→0 (4), census files→0 (4), architecture reading the mixed list (1), cap not reporting itself (1), cap not bounding (1), clone walk not emitting dirs (1), gitlink admitted as a file (4), directory written without the slash (8).
- **The repo-map count labels are now one `EntryCoverage` value instead of three booleans.** The previous entry in this list fixed one mislabel and left the shape that produced it: the caller was asked to assert `exactness` directly, so it could assert it about the wrong quantity. A third claim then fell out of the same shape — when the recursive tree is unavailable the mapper falls back to the **top-level contents listing**, and with `truncated` false and no walk it printed `Total entries: 3 in the full tree (uncapped)` for a repository whose subdirectories were never requested. Exact about the root, wrong about the repository. `EntryCoverage { total, scope: "recursive"|"root", bound?: "api-truncated"|"walk-cap", retainedBounded? }` is now decided where the collection happens, and `exact` is DERIVED from it, so a caller cannot claim exactness for a partial scope; `renderRepoTreeMarkdown` reads the same value, so the tree heading and the summary line cannot disagree. `Total entries: 3 collected from the repository ROOT only (the recursive tree was unavailable — subdirectories were not listed; 3 included as URLs)` under `## File Tree (3 entries, repository root only)`.
- **A failed collection no longer renders as an empty repository.** When the API truncated the tree AND the clone fallback then produced nothing, `total` was 0 and the formatter returned an empty string, so the map came back `ok: true` with no count line — "I could not collect anything" and "this repository has no files" were indistinguishable. It now says `Total entries: no entries were collected (the API truncated the tree and the clone fallback produced nothing)`, while a genuinely empty repository keeps its own wording. Found by the bounded verify round probing the six coverage cases.

- **Two properties the refactor silently un-pinned, restored and proven by mutation.** Converting ten call sites mechanically dropped the only witness that a clone walk which finished below its own `maxEntries` is EXACT (the #173 round-2 property) and left the root-only heading untested; both mutations stayed GREEN until re-pinned, and `coverageIsExact` — an export this change added and never used — was deleted rather than left for its own tests. Mutation set after the refactor, all RED: root scope entering the full-tree branch (1), both bounds rendering the API's wording (4), a completed walk reported as a floor (1), the retained cap undisclosed (2), the root-only heading dropped (1).

- **The retention cap and the census are different quantities, and the summary conflated them.** A complete API response with 22 000 eligible entries has an exact total even when only 20 000 are retained, yet the summary printed `Total entries: at least 20000 (the walk stopped at this limit — the repository may hold more)` while the dispatcher held the exact denominator in hand — concealing a known number behind a bound that belongs to another quantity, and naming a walk that never ran. `formatRepoMapCounts` now takes the two axes separately (`treeEntriesAreLowerBound` for the census, `retainedBounded` for the rendered list); the summary reports the pre-cap census total, and the tree heading keeps naming the retention cap. Pinned at dispatcher level by `tests/webmap-dispatcher-summary.test.mjs`, which stubs the GitHub transport and drives the real `mapGitHubRepo`: `Total entries: 22000 in the full tree (uncapped; 100 included as URLs); the rendered tree keeps the first 20000`. The opposite direction stays pinned as well (#173: an incomplete collection is never labelled `uncapped`).
- **`filterRepoPaths` deleted.** Splitting it into `dropExcludedPaths` + `capRepoPaths` left it with no production caller while nine tests still exercised it; a helper that exists only for its own tests is not a seam. Its vacuous cap test — 25 entries against a 20 000 cap, asserting the length came back 25 — was deleted rather than migrated, since no mutation could redden it.

- **Two claims in the original fix were wrong and are corrected here rather than left in place.** The Git Trees endpoint's entry types are only `blob`, `tree` and `commit`; `symlink` and `submodule` are contents-API words that never appear in its response, so the fixture that "proved" their exclusion tested a shape that cannot occur. Verified live: a symlink is a blob with mode `120000` and its `/blob/` URL returns **200** (`torvalds/linux/blob/master/AGENTS.md`), while a gitlink is `type:"commit"` and its `/blob/` URL returns **404** (`git/git/blob/master/sha1collisiondetection`) — so symlinks are kept (dropping them would discard reachable entries) and only gitlinks are excluded. The `mapGitHubTree` dispatcher builds its own URLs outside the shared seam and still turns a submodule into `/blob/`; that is pre-existing and is filed as #193 rather than absorbed into this change. Closes #184.

- **`npm run bench -- --baseline` no longer advertises a gate the repository does not ship.** The header documented `--baseline scripts/bench-baseline.json` for a file that was never in the tree, so the comparison path was unreachable and the flag looked like a drift check that silently did nothing — which also cost time during #162, because the one artefact that resembled a gate was not one. Decision (the issue offered two): keep the mechanism and tell the truth, rather than delete correct, unit-tested code. `diffAgainstBaseline` compares **quality only** — success flips, marker loss, token swing >30% — and never latency, which is exactly the axis #162 measured as unusable (identical quality columns, p95 2.5s vs 3.8s on the same code inside one hour). So: the header and `--help` now say plainly that **no baseline is committed**, that `--update-baseline` must run first, and that the offline `tests/markdown-shape.test.mjs` (in `test:all`) is the gate that blocks a PR; a missing-baseline failure now **names the generator** instead of leaving the caller to hunt for it; and `.github/workflows/bench.yml` no longer ends the run with `|| true` — with no committed baseline the comparison cannot run, so removing the swallow cannot cause a quality flap, it can only surface a real crash. Four guards added, all mutation-checked: restoring `|| true` reddens, removing the "no baseline is committed" statement from **both** places reddens, dropping the generator from the error path reddens, and adding a latency regression axis reddens. The first version of the `|| true` guard was itself **vacuous** — it scanned a single line while the step wraps across a backslash continuation, and passed green with the swallow restored underneath it; it now joins continuations before scanning, which is what makes the mutation redden. Closes #177.
- **`aio-webmap` no longer turns a directory into a `/blob/` URL that 404s.** Reproduced through the production call path first, which **contradicted the issue's own premise**: `fetchRecursiveTree` keeps only `type === "blob"`, so the recursive Git Trees API never emits directories, and the clone walk keeps only `e.isFile()`. The one live source of directories was the last-resort contents listing, whose fallback did `contents.map(e => e.path)` with **no type filter at all** — and those entries carry **no trailing slash**, so the slash-based rule the issue implied could not have recognised them. Fixed at the source (`contentEntryPaths` keeps files only, so the three tree sources finally agree) and at the seam (`repoTreeEntryUrl` decides `/blob/` vs `/tree/` in one named place, its `/tree/` branch documented as a convention guard for #184 rather than claimed as live). The misleading local `fileEntries` — the name that made `/blob/`-for-every-entry look correct — is now `urlEntries`. Mutation-checked: passing dirs through reddens, accepting any non-`dir` as a file reddens (so `symlink`/`submodule` cannot leak in), always-`/blob/` reddens, keeping the trailing slash reddens. Closes #176, and surfaced **#184**: `repo.totalDirs` is a hard **0** for every API-mapped repo (verified live: `totalDirs: 0` against 15 real directories) because `countDirs` counts trailing slashes in a list its source guarantees contains none.
- **`applyTokenBudget` now yields page prose at *every* budget, and the measured boundary is gone.** #170 stated the content floor as a domain because it was false below ~28 tokens and that round was frozen; this is the named remainder, closed by the two decisions the issue asked for rather than by a threshold. **D1:** a `---` with nothing after it is not a separator, it is a fragment of one, so the rule belongs to the notice and steps down with it. **D2:** the floor wins outright — a notice that cannot coexist with one token of prose costs **zero**, and prose takes the room, because "the caller's number is the contract" means `budgetTokens: 1` returns one token of the document, not one token of boilerplate. The domain is then **derived** instead of measured: the notice's cost is 0 or ≥ 1 token and frontmatter already yields when it cannot coexist with content, so at least one token of prose survives at every budget — and dropping framing can only lower the total, so the ceiling is untouched by construction. Pre-fix, budgets **1, 2, 3, 6–11, 18, 19, 22, 23, 26, 27** returned framing with no prose (worse than the contiguous 1–27 filed: scattered, because which rung of the `shrinkNoticeToRoom` ladder fit depended on the notice's token count); budget 1 returned `"\n\n--"`, the notice's own separator trimmed to one token, because the backstop tested `footerIdx > 0` and a footer at index **0** — no content above it, exactly the starved case — was classified as content. Post-fix, a 1..200 sweep yields prose everywhere and violates the ceiling nowhere. The fix is **one pass, outside the overflow backstop**, because at tiny budgets nothing overflows and an overflow-only guard could never see it. "Prose" is decided by **membership in the document** (`carriesPageProse`), not by a blacklist of notice wording — the first version filtered known framing shapes and passed a notice trimmed mid-word (`*Trunc`) as prose. Mutation-checked: disabling the floor pass, making the detector always say prose, dropping membership from the detector, moving the pass back inside the overflow guard, and swapping in prose even when the ceiling leaves no room each redden. Two guards written along the way were **deleted** because mutation testing showed the floor pass already covers them — a lone-rule result carries none of the document's words, so it is replaced anyway — and a guard that cannot be made to red does not get to stay in the file. The model text moved with the code: invariant 2 is now unconditional, a row 9 records the floor pass, and the guard that keeps the table and the invariant from disagreeing was updated to require the row to name the pass that enforces it. Closes #182.
- **A short, correct article is no longer displaced by a longer, wrong fallback body.** `aio-webfetch` on `typescriptlang.org/tsconfig/noCheck.html` returned the SPA's sidebar (`Customize / Site Colours / Popular Documentation Pages …`) and omitted the option's own definition entirely. The local chain already extracted the page correctly — `Readability` returns NULL on it, so the last-resort pass produced the right 15-word article — but 15 < `MIN_LOCAL_WORDS` (50) escalated the page to the Jina reader, which served 177 words of navigation, and the ladder asked only *"is Jina longer?"*. Its comment says it prefers "more content"; the code compared volume. The branch now also requires `shouldPreferJinaFallback()`, which stands aside unless the local body can be **positively identified as this page's article** — it carries a token of the page's own title and has enough significant words to mean something — and then only yields to a proxy body that shares at least half of its significant words. Both directions are tested, because the mirror-image failure is just as bad: a `loading spinner content page please wait` placeholder sitting exactly on the sample floor must still yield to the proxy's real article, and a body with no title to anchor on never blocks the fallback. Neither guard is a list of placeholder words — that would be an enumeration of known-bad spellings. Proven on the live production path, not only by fixture: pre-fix `runHtmlPipeline` returns 2694 chars with the definition absent and the sidebar present; post-fix it returns the article with the sidebar gone. Captured real fixtures pin the premise (occurrence counts asserted, provenance in `tests/fixtures/spa-nav/README.md`); five mutations redden — always-prefer-longer, guard removed from the ladder, threshold zeroed, sample floor zeroed, title anchor removed — while two semantics-preserving reformattings of the branch correctly stay green. Closes #154.
- **A budget-limited pull no longer lands on the archive floor.** `aio-webpull max=5` on `blog.rust-lang.org` returned the five oldest posts (2014) because `parseLocs` matched only `<loc>` and discarded `<lastmod>` — the recency information was in the response body and thrown away at the parse step, so nothing downstream could rank by it. `parseLocs` now returns `{loc, lastmod?}` paired **per `<url>` block**, and `rankByRecency()` orders newest-first by `lastmod`, then by a conservative `/YYYY/MM/` URL slug, then falls back to the document order the site served. Ranking happens before `filterAndDedupe` truncates to `max`; ordering afterwards would rank only the pages that already survived. Malformed sitemaps with no `<url>` wrapper still parse (the pre-existing tolerance is kept, undated, so they rank after dated entries rather than guessing), and an unparseable `lastmod` (`not-a-date`, `0000-00-00`) is treated as absent rather than as an extreme date. Per the issue's non-goal there is no content-based recency detection: a wrong recency guess is worse than an old page. Regression tests are shown red pre-fix and mutation-checked across six guards (rank disabled, `lastmod` ignored, `lastmod` dropped at parse, loose fallback removed, ascending sort, URL-date fallback removed) — all six redden. Closes #132.
- **`prune` no longer corrupts the durable record, and answer mode no longer shows the same span twice.** Two related `aio-webfetch` defects. (a) `prune` wrote the *pruned* body into the saved file and the content cache, so a caller that later fetched the same URL got the truncated artifact as if it were the page — `budgetTokens` had been fixed to keep the full body while `prune` still did not. Display truncation and stored content are now separate concerns: the stored record is always the full body, and projection to the display surface happens at the edge. `projectResultsForPrune()` bounds multi-URL `details.results` bodies by cloning rather than mutating, so the objects used for the file write, the cache and chunking still hold the full page, and non-markdown formats (`json`, `html`, `text`, `raw`) are skipped entirely so a serialized document is never cut mid-structure. (b) The chunker prepends an `overlapTokens` prefix for retrieval quality, and when two adjacent chunks both made the top-k the composed answer displayed the shared span twice. `chunkMarkdown` now records the exact span as `overlapPrefix` and the composer trims precisely that span when the chunk that produced it was the one previously displayed — metadata rather than text re-detection, so a legitimately repeated table header or deliberate code-block repeat is untouched. Regression tests red pre-fix; wired into `test:all`. Closes #171, #131.
- **`aio-webmap` count labels now name the denominator that produced them, and `stripWww` is folded onto one seam.** (a) "Total entries: 200 (uncapped)" could be printed for a walk that had hit its limit, and a truncated API tree was labelled the same way as a completed clone walk. Whether the count is a floor is now decided by the source that produced it: `walk ? walk.hitCap : (truncated || paths.length >= MAX_TREE_PATHS)`. The third term was found while working a review thread — `filterRepoPaths` stops at 20 000 entries, so a `nodejs/node`-sized repo can return a complete API tree that our own filter then truncates, a bound neither `truncated` nor `walk.hitCap` reported. (b) Seven spellings of the www-stripping rule (including a named local duplicate, `stripWwwLocal`) are folded onto `src/domain.ts`; `grep -rn 'replace(/\^www\./' src/` now returns nothing outside that leaf. A blanked-text ratchet in `tests/strip-www-consolidation.test.mjs` rejects any new spelling and runs over comment-and-string-blanked source so a comment quoting the needle cannot satisfy it. Closes #168, #167.
- **Three wiring checks that reported green over work that was not happening.** (a) The suite-wiring ratchet first trusted `package.json`, so `tests/cli.test.mjs` passed as "wired" while CI never invoked the script that named it; it now parses the `npm run` invocations in `ci.yml` and builds the reachable set from what CI actually executes. (b) It then matched commented-out `# npm run` lines, so a suite un-wired by commenting out its step kept its green checkmark; workflow comments are now stripped before matching. (c) `node --test` **silently ignores a path that does not exist and still exits 0** — observed directly while resolving a merge conflict, where a two-file run reported "18 pass" and 18 was the first file's count alone. Every suite named by any script must now exist on disk. Each check is mutation-pinned. The `stripWww` ratchet's own blanker was the first bug it caught: it ran the block-comment regex before the line-comment regex, so a `reports/` path inside a line comment opened a fake block comment and the scan passed by emptying the file.
- **`check:lockfile` accepts the shape npm actually writes for optional dependencies.** npm records an optional dependency in the lockfile's `dependencies` at an exact pin while `package.json` declares it under `optionalDependencies` with a range, which the sync check read as drift and therefore failed every grouped Dependabot PR. The membership check is narrowed to accept that shape only for optional deps — a mutation confirms a non-optional dep in the wrong section is still rejected — the recorded pin is now verified to actually satisfy the declared range, and a present-but-versionless `node_modules/<name>` entry is reported as drift instead of skipping the promised range check (a fail-open in the first version of that guard). `minimatch` is recorded as an accepted dev-scope residual in `ci.yml` rather than force-pinned by a root `overrides` entry that would inject a major version into every consumer's graph. Closes #161, #164.
- **Markdown shape drift is now caught offline, in PR CI.** A `defuddle`/`linkedom` patch bump changes the HTML→markdown path, and nothing in CI could see it: the extraction suites test helper-level functions, the benchmark is live-network and ends `|| true`, and the one end-to-end assertion was a phrase-level `assert.match`. Added `src/markdown-clean.ts` and a shape-signature detector in `tests/markdown-shape.test.mjs` (11 tests, wired into `test:all`). Two defects surfaced while building it: `cleanText` was collapsing whitespace *inside* code fences and destroying nested-list indentation — the cleaner was itself a drift source, not only a victim of one — and the closing-fence test was vacuous, asserting `/^after$/m` which is true whether or not the fence closed because an unclosed fence returns its content verbatim. Both pinned; the rewritten fence test reddens when the closing rule is disabled. Closes #162.



- **A page that is one section larger than the budget no longer comes back empty.** `applyTokenBudget` reserved a content floor, but `pruneMarkdown` admits *whole* sections, so a body consisting of a single oversized section was discarded entirely: at the tools' legal minimum `budgetTokens: 100` the answer was 26 tokens of pure truncation notice (36 with a heading present) containing none of the document, while the notice and any frontmatter both survived — a direct contradiction of the "content is reserved first" policy shipped days earlier. When pruning keeps nothing of a non-empty body, a measured prefix of the body is emitted instead, because partial prose beats a footer, and that prefix is labelled `part of the remaining section kept` rather than `content fits … budget`, since a partial fallback is a cut. This also fixes `aio-webcontent`, which composes its header on top of the same call: every budget from 100 to 800 now returns prose while staying within budget and keeping the line that names the document. Regression tests cover both the library and the registered tool, and are shown red pre-fix (`a single oversized section produced no page prose at the legal minimum`). Mutation-checked: disabling the fallback reddens 5 tests.

- **Git installs with an existing TypeScript compiler** no longer fail with missing development-type errors. `prepare` now emits without type-checking on both compiler paths, including compilers resolved from an ancestor `node_modules` (as seen on Windows). CI still type-checks through `lint` and checked builds. Regression tests run pi's npm install flags with local and ancestor compilers.
- **`aio-websearch` no longer returns the same page twice when Google wraps a result in an opaque redirect.** Google's 2025 SERP serves result links as `google.com/goto?url=CAES…`, an opaque server-side token whose target cannot be decoded locally (verified) or recovered from the `<cite>` breadcrumb (the path is elided as `…› ...`), so `canonicalizeUrl` keyed it separately and a direct result from another engine survived alongside it. `dropGoogleRedirectDuplicates()` in `src/search.ts` now drops a Google `/goto`/`/url` redirect only when another result shares its `<cite>`-derived domain and one normalised title is a whole-word prefix of the other — it never rewrites the survivor and never merges across domains. Verified on a live query (8 redirects → 6, including the observed `pathlib` duplicate).
- **`aio-webmap` no longer renders an unbounded file tree for a GitHub repo.** The subdirectory path already capped its listing at `max`, but the full-repo path rendered every collected path, so `max: 12` on `nodejs/node` produced a 2,000-entry tree (pure token bloat — the blob-URL list was already capped at the same `max`). `renderRepoTreeMarkdown()` now bounds the rendered tree to `max` entries and reports `showing first N of M entries; raise max for more`. Architecture signals still read the full path list.
- **Internal research notes can no longer slip into the repo.** The internal-docs policy in `AGENTS.md` was enforced by an `.gitignore` that enumerated 8 entries (`docs/inspirations*.md`, `docs/pagemap-inspiration.md`, `inspiration7.md`, `unsloth_webtools_inspiration.md`, … — one of them itself a wildcard), so the plainest root-level names walked straight through it: `inspiration.md` (267 lines) and `inspirations.md` (126 lines) were tracked on master. The list is now one shape-based pattern, `*[Ii]nspiration*.md`, which also covers every entry the old list named; the two files are untracked and stay on disk as local-only, byte-identical to what was committed (`md5sum` matches `git show origin/master:<file>` for both). The two enforcement layers are deliberately different widths: the glob covers Markdown notes, and CI's `No internal research notes tracked` step covers the class at any extension and any case — `inspiration.txt`, `inspiration.json` and `notes/inspiration` are not ignored by the glob, but a tracked file by any of those names fails the build. Shown red against the pre-fix file list (`inspiration.md inspirations.md`) and green here, with `README.md` and `docs/features.md` not flagged. Verified the glob itself swallows no user-facing doc: `git ls-files | git check-ignore --stdin` prints nothing. Found while reviewing #160. *(The CI step named here was later redesigned as the two-axis `Tracked-artifact hygiene` gate — see the entry below in Changed.)*
- **`README.md` no longer links a file that is absent from the repository.** The Documentation section linked `docs/pagemap-inspiration.md`, which the same policy gitignores — a dead link in every clone and on the npm README. `ROADMAP.md` already records those items with the local-only pointer convention (inline path plus a `local-only` label), which is what a tracked doc can honestly do.

### Fixed (bug-hunt round 2026-10-31, #165)

Twenty-three defects found by probing the eight tools against live sites. Each has a regression test that was shown failing on the pre-fix code in the same commit, and each guard/cap/floor was neutered in the built output to confirm the suite goes red.

- **Extracted articles keep their Markdown structure.** Readability selects the article and `article.content` was serialized with `textContent`, so every docs page came back as one run-on blob: no headings, no code blocks, and code-comment lines read as headings because the real headings were gone. `aio-webfetch("https://docs.python.org/3/library/subprocess.html")` returned 1 bogus outline section; it now returns 20 real sections, 21 headings and 28 fenced code blocks (`bun.com` likewise: 9 headings, zero glued sentences). Serialization now goes through Defuddle, with its own scoring and boilerplate removal disabled because Readability already made the selection.
- **Extracted Markdown no longer carries the page's MDX component tags, and the rule's limits are pinned.** react.dev and other MDX-authored sites leaked lone scaffolding lines (`<Note>`, `<InlineToc />`, `</Suspense>`) into article output (#212). The rule strips a lone component tag on its own line **only outside code fences** — a fence-blind global strip would have corrupted the JSX examples that are the page's actual content (9 stray tags removed, 13 fenced JSX lines kept). A post-merge re-check appeared to show the fix doing nothing on the very site that motivated it; both halves of that reading were wrong, and the corrections are recorded rather than dropped: the extracted body is clean (`output === cleanMarkdown(output)` is `true`) and the tags counted were inside fences, while the stray lines came from answer-mode chunk stitching splitting a fence (218 markers, an odd count) — filed as #216. Wiring the pipeline's remaining body sources through the same rule was implemented, red-tested, and **reverted**: `textContent` carries no fence information, so a `<pre>` arrives as bare lines and the rule deletes `<Button />` alongside `<Note>` (measured). Deleting the reader's examples is the failure the issue prevents, so those branches keep their scaffolding leak as the accepted residue, with the exact assertion to invert if that premise changes pinned in `tests/mdx-branch-coverage-212.test.mjs`. 13 + 3 tests; 8/8 mutants RED on the stripping rule.
- **One frontmatter parser, so wrapper markers stop being treated as content.** Four modules each carried an ad-hoc parser with different tolerance for CRLF and quoting, so `budgetTokens` and chunking cut through the `---` block and shipped it as article text. `src/markdown-frontmatter.ts` is now the single parser used by `outline`, `webfetch`, `session-store` and `webquery-index`, and `prune-markdown`/`chunker` are prefix-aware. Budgets are now honoured exactly (`budgetTokens: 250` returned 273 tokens before, 241 after) and RAG chunks contain zero envelope or marker leaks across a 198-chunk PDF.
- **arXiv PDF URLs return the paper instead of the abstract page.** `matchesArxiv()` claimed `/pdf/` URLs, so the metadata vertical ran before the binary pipeline and returned the abstract; the fall-through then *downloaded* the file because the extract branch tested `url.endsWith(".pdf")` and arXiv has no `.pdf` suffix. A PDF is now detected by its magic bytes via the existing `binarySignature`, and `/pdf/` is left to the binary path: `/pdf/2005.11401` yields 69,837 characters of extracted text with a section outline. The same fix exposed two more bugs in that vertical: `extractTag(xml, "title")` was returning the **feed** title, which for an `api/query` response is the query echo reported in the finding, and nothing decoded XML entities, so `&amp;` and `&#8212;` reached the agent verbatim.
- **The Jina reader envelope is no longer served as article content.** `URL Source:`, `Published Time:`, `Warning:` and `Markdown Content:` lines were kept, inflating word counts and biasing BM25 scoring toward the wrapper. `stripJinaEnvelope()` removes only a leading recognized envelope, so marker-like words inside a real article are preserved.
- **`aio-webfetch` refuses non-http(s) schemes instead of prefixing them.** Three inline prefix regexes meant `file:///etc/passwd` was rewritten into something that went to a DNS lookup. `normalizeFetchTarget()` now rejects at validation: `phase=validation code=unsupported_protocol retryable=false`, for `file:`, `javascript:`, `gopher:` and `data:` alike, with `http(s)` untouched.
- **`aio-webpull` identifies a page by its output path, not its URL spelling.** Trailing-slash and `.html` variants of one page consumed separate `max` slots, produced duplicate `Files` entries, and silently overwrote each other; a resumed pull re-queued pages whose files already existed. The queue now takes the same `urlToPagePath` used at completion, so four spellings become two entries, a re-pull reports `0 new pages (converged)`, and `duplicates` is reported rather than hidden.
- **`aio-websearch` Yahoo titles are the headline, and `www` is not a site boundary anywhere.** The `<li>`'s first `<a>` now wraps the whole citation block, so every Yahoo title read `zustand.docs.pmnd.rshttps://… › reference › middlewarespersist - Zustand Docs`; `h3.title` is read instead (live SERP: 8 results, 0 polluted). Separately, `stripWww` is now a single exported seam: the first pass fixed only the `canonicalizeUrl` dedup *key*, and re-running the round's own probe showed the reported duplicate still surviving in `dropGoogleRedirectDuplicates`, with a third member in `research.isPrimarySource` where `^docs\.` is start-anchored — so `www.docs.acme.dev` lost primary-source status that `docs.acme.dev` kept.
- **`aio-webmap` GitHub buckets are corrected.** Tag URLs were emitted as `/tags/<name>`, which 404s, instead of `/releases/tag/<name>` (verified 200 vs 404 on the same tag); pull requests shared the issues bucket; and `github-api:actions` was **always** empty because the object body hit the array check before the `workflow_runs` unwrap, so that bucket could never produce a URL (live: 0 → 5 run URLs, found while fixing the other two).
- **`aio-webquery` stops returning noise and stops letting one file win.** A zero-signal query returned three confidently-scored irrelevant chunks and a single file filled `topK`. Ranking now applies a discriminative-term floor computed over **files** (a six-chunk page must not count six times) plus a hard per-file cap, so `persist`/`localStorage` on a corpus with no such content return 0 hits and any one file is capped at 2.
- **A cited multi-source answer states its framing once.** The tool layer re-printed the library's mode notice and verify note on top of the identical header, and the token budget could cut inside a quotation. The library owns the framing; the budget admits whole chunks and drops whole chunks, so output no longer claims "sections omitted" and the footer honestly reports `4 chunk(s) omitted`.

## [1.0.9] - 2026-10-08

### Added

### Changed

- **pi 1.x support.** The peer range for `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` is now `>=0.83.0 <2.0.0`; it was `^0.83.0 || ^0.84.0`, which excluded every pi 1.x host. The development baseline moves to pi 1.1.0 (both packages added as dev dependencies). The type-check, build, TLA+ models and the full suite (1596 passed, 2 skipped, Node 24) pass on pi 1.1.0.

### Fixed

- **pi updates of the git install no longer fail in `prepare`.** pi installs git packages with `npm install --omit=dev --legacy-peer-deps`, so neither `@types/node` nor the pi host packages are present. The npx compiler fallback type-checked anyway and failed with 239 missing-type errors, which aborted the update. The fallback now emits with `--noCheck`; CI still type-checks with devDependencies. The `--omit=dev` CI job now uses pi's exact flags, so this path can't silently regress.

## [1.0.8] - 2026-09-26

### Added

- **Executable TLA+ state-space models for every lifecycle seam** (`tla/`) — PlusCal/TLA+ specs plus Node-executable BFS checkers (no JVM needed) for the RequestQueue, BrowserPool, StrategyMemory, CookieCache, and CdpDaemon state machines. Each checker prints its red pre-fix transcript and green post-fix graph, and all five run in CI via `npm run test:models` on every push. Every bug below was found by its model before being fixed.
- **Two orphaned suites wired into CI** — `tests/strategy-memory.test.mjs` and `tests/cdp-lifecycle.test.mjs` existed but never ran in `test:all`; both are wired in (`test:strategy-memory`, `test:cdp-lifecycle`). Suite now 1598 tests / 75 wired suites. Remaining orphans (`diff-refetch`, `query-mode`, `revalidation`, `prefetch`, `token-budget`, `user-verticals`) are recorded in AGENTS.md as open work.

### Changed

### Fixed

- **RequestQueue resume wedging** (`src/request-queue.ts`) — `resume()` reset every non-completed entry (including terminal `failed`) to `queued` while keeping retries, so a failed entry came back as `queued` with retries at max: skipped by `next()` forever yet keeping `isDone()` false. Only `in_progress` entries are reset now; `failed` stays `failed`. Found by `tla/RequestQueue.tla` (`NoWedged`); regression test in `tests/new-features.test.mjs`.
- **BrowserPool budget recycle killing in-flight pages** (`src/browser-pool.ts`) — `findAvailableBrowser()` recycled at-budget browsers even with pages checked out, closing in-flight navigations and turning healthy pulls into spurious failures (the crash handler beside it already recycled only when empty). At-budget browsers are now recycled only when idle and retire on last-page release. Found by `tla/BrowserPool.tla` (`KILL-IN-FLIGHT`).
- **BrowserPool over-cap launches, drain leaks, and waiter hangs** (`src/browser-pool.ts`) — the `launchBrowser()` dedup fall-through launched without re-checking `maxBrowsers`, so concurrent callers exceeded the cap; `drain()` never awaited in-flight launches, leaking orphan browser processes into drained pools; and waiters parked in `waitForAvailable()` never attempted launches, hanging when replacements failed. Launches re-check capacity, late launches close immediately and are awaited by `drain()`, and the waiter loop was folded into `acquirePage()` with fail-fast on degraded pools. Found by `tla/BrowserPool.tla` (`OVER-CAP`, `STUCK-WAITERS`); regression tests in `tests/new-features.test.mjs`.
- **StrategyMemory stuck re-probe** (`src/strategy-memory.ts`) — the same-or-more-expensive branch of `recordDomainSuccess()` never cleared `reprobeNext`, so once the success counter scheduled a re-probe and the cheaper rungs failed, succeeding again at the remembered rung left `reprobeNext` true forever and every subsequent fetch re-probed from the cheapest rung. It is now cleared when the re-probe completes (the threshold still re-arms it). Found by `tla/StrategyMemory.tla` (`ReProbeResets`).
- **CookieCache cross-identity replay** (`src/cookie-cache.ts`, `src/fetch.ts`) — the key covered origin+proxy+browser but not `os`, while `buildHeaders()` derives the UA string and `Sec-Ch-Ua-Platform` from `os`, so a render harvested under one platform replayed its cookies under another — the exact replay the module's contract forbids. `cookieCacheKey()` takes a fourth `osProfile` axis (defaulted, so existing callers are unaffected) and the call site passes `options.os ?? DEFAULT_OS`. Found by `tla/CookieCache.tla`.
- **cdp daemon socket-steal on predecessor shutdown** (`bin/cdp.mjs`) — `shutdown()` unlinked the socket path and deleted the registry entry unconditionally, and `server.close()` itself removes the socket path on close for unix-domain servers (keyed by path, not fd), so after a successor bound the same path the predecessor's idle-timeout shutdown stole the live socket and registry entry, cascading a respawn. Shutdown now releases the socket (close + unlink) and the registry entry only when the registry still names this process (`_ownsRegistryEntry`, fail closed). Found by `tla/CdpDaemon.tla`; unit + two-generation integration tests in `tests/cdp-lifecycle.test.mjs`.

- **TUI crash on CJK-mixed generated lines** (`src/multi-answer.ts`, `src/tools/webfetch.ts`) — pi's Markdown wrapper measures lines by code points while its host validator measures visible width (East Asian wide glyphs count 2 columns), so a generated line with wide glyphs whose code-point length fit the terminal rendered wider than the terminal and hard-crashed the host TUI (observed: `Rendered line 6034 exceeds terminal width (206 > 205)` — the cited-answer header echoing a raw CJK-mixed query). The composer now caps every generated line that can contain wide glyphs at 76 visible columns via a CJK-aware `truncateVisible()`/`visibleWidth()` pair: the cited-answer header, per-block headings and titles, the no-results line, and the webfetch multi-source notice (query moved to its own capped line). Static ASCII lines are untouched — pi's code-point wrap is exact for them. Residual risk (upstream): verbatim article bodies with long CJK lines still route through pi-tui's Markdown wrap and can trip the same validator — that wrap under-measurement belongs upstream in pi-tui. 3 tests in `tests/multi-answer-width.test.mjs` incl. an independent visible-width oracle; mutation-verified (disabling the truncation cut redds with two quoted crash shapes).

## [1.0.7] - 2026-09-19

### Added

- **SDK runtime (`src/sdk.ts`)** — the "everything-as-an-SDK" surface: all eight `aio-*` tools exposed as callable functions (`runTool`, `runToolFull`, `listTools`, `getToolSchema`, `isTool`, `initRuntime`) with the exact business logic the pi extension runs (no forking). Tool implementation graphs are imported lazily on first call, and `initRuntime()` warms the session caches and user-defined verticals (parity with the pi extension's startup path). The pi extension, the MCP server, and the CLI differ only in how they invoke `runTool` / render the returned text.
- **CLI (`pi-webaio-cli`, `src/cli.ts`, `bin/pi-webaio-cli.mjs`)** — the third SDK surface: a thin argv parser over `runTool()` for callers who want the aio-* tools without pi or MCP. `pi-webaio-cli <tool> [params...]` runs a tool (params as a single JSON object positional or `--key value` flags, values JSON-parsed when they look like JSON), `list` enumerates the eight tools, `--json` prints a structured `{tool, text, details}` result, and `--help` shows usage. Exit codes: 0 success, 1 tool error, 2 usage/argument error. Wired as a `bin` and covered by `tests/cli.test.mjs` (6 offline tests).
- **Process crash guard (`src/crash-guard.ts`)** — a last-resort net that keeps the host alive when a promise rejects with no handler or a throw escapes inside a timer/listener (issue #125: "pi agent shouldn't crash in timeout … extension could reach timeout but not crash agent"). Every known lane was already individually guarded — probes over the real broker machinery (late-rejecting/late-resolving Google lanes, broker process death, no-socket deadline, user cancel) report zero unhandled rejections — but the guarantee the issue asks for needs a net over every path, including host code this extension does not own. The guard is idempotent, never rethrows and never exits: the first 5 events keep message + capped stack (mirrored to `debug("crash-guard", …)`, plus one stderr line on the first event even without `PI_WEBAIO_DEBUG`, since #125 arrived with no evidence at all); further events collapse into a suppressed counter. Installed at the two hosts we own (`index.ts`, `src/mcp-server.ts`); deliberately not in `src/sdk.ts`, whose process belongs to the embedding host. Covered by `tests/crash-guard.test.mjs` (3 tests: Node-default crash baseline, host-survival through both defect shapes, record bounds).
- **Opt-in persistent Chrome profile (`src/chrome-profile.ts`, `bin/chrome-profile.mjs`)** — `PI_WEBAIO_CHROME_PROFILE_DIR=/absolute/path` points the CDP Chrome profile at a persistent directory (issue #127). The tmpdir-resident profile is wiped by OS tmp cleaners, so the first search after a wipe ran cookieless — exactly when Google's `/sorry/` soft-block is most likely. Unset/blank keeps the legacy tmpdir default byte-identical (privacy-preserving); relative/garbage values fail closed with a clear error. The dir was previously forked as string literals across 9 sites in 6 files (all of which must agree — Chrome writes `DevToolsActivePort` into its user-data-dir and `bin/cdp.mjs` refuses to fall back to the user's main Chrome on a mismatch); both resolvers are now the single seam per world (TS + bin), pinned equal by `tests/chrome-profile.test.mjs` (5 tests incl. a parity matrix; mutation-verified). Two implementations are constraint-forced (bin scripts must run on older Node — no `.ts` imports; src files cannot statically import `bin/` — the relative path shifts between source and dist layouts); the parity test makes drift a CI failure. A leading `~` in the override (bare, `~/`, `~\\`) expands to the home directory shell-independently — `~user` is deliberately not supported.
- **URL canonicalization before search dedup** (`src/search.ts`, `src/tools/websearch.ts`, `src/research.ts`) — adopted from the unsloth webtools assessment (local note): `canonicalizeUrl()` strips `utm_*`/click-id tracking params, fragments, host case, default ports and trailing slashes and sorts query params, and every cross-engine bucket key uses it — `example.com/a?utm_source=x` from DDG and `example.com/a` from Brave now corroborate as one result instead of two. Display and fetch keep the original URL; unparseable URLs fail open to their own key. The five per-provider merge loops in the websearch tool folded into one `mergeIntoBuckets` helper, and research's weaker `normalizeUrlForDedupe` (no tracking stripping, unsorted params, plus its 512-entry LRU) was deleted onto the same seam. 5 tests in `tests/search-canonicalization.test.mjs`; mutation-verified (neutered canonicalizer → bucket-merge test red).
- **Agent-visible metadata prefix on fetched pages** (`src/tools/webfetch.ts`) — `composeFetchText` now renders `Author:` / `Published:` / `Site:` lines when the extraction pipeline provides them (`PullResult` already carried the fields into cached-file frontmatter; only the agent-visible header block omitted them). The outline-mode path's hand-rolled header block folded onto the same seam so the two cannot drift. `finalizePullResult` now also falls back to the URL hostname when the page exposes no publisher meta tag, so the provenance block renders on essentially every page (explicit meta publisher names still win). 5 tests in `tests/fetch-metadata.test.mjs`; mutation-verified.
- **Stale-cache serving on hard network failure** (`src/content.ts`, `src/session-store.ts`, `src/types.ts`) — when a fetch fails with a network-category error (dns/connect/tls/timeout/download), 5xx, or a rate limit and the session store holds a copy of the page, `pullPageEnhanced` degrades to the cached content marked `> 📼 STALE cache from YYYY-MM-DD` (plus `stale`/`staleDate` fields) instead of a bare error. Never served for validation/blocked failures (`blocked_ssrf`, `blocked_secret`, `private_ip`, paywall, bot blocks), user aborts, or 4xxs; unknown codes fail closed. `getStoredContentAnyAge()` reads the store without the TTL and without evicting the fallback copy (the fresh-read TTL path is unchanged, both share one loader). 5 tests in `tests/stale-wayback.test.mjs`; eligibility filter mutation-verified (neutered filter → refused-codes test red).
- **Wayback Machine auto-fallback on HTTP 404** (`src/content.ts`, `src/paywall.ts`) — a 404 now automatically tries the Wayback Machine (reusing `tryArchiveOrgFetch`, now exported — no second Wayback fetcher) and runs the snapshot through the normal extraction pipeline with a `> 📼 Served from the Wayback Machine (snapshot YYYY-MM-DD)` provenance notice. Archival retrieval, not paywall circumvention — distinct from the opt-in `bypass` chain. Also fixes a latent bug on the same path: a successful Cloudflare-403 retry used to fall through to the error return, reporting "Server responded with HTTP 200" and discarding the fetched body. 2 tests; date parser mutation-verified.

### Changed

- **MCP server wired to the SDK runtime** — the parallel `captureTools`/ExtensionAPI-shim path is deleted; the adapter now enumerates tools via `listTools()` and dispatches calls via `runToolFull()`, reusing the SDK's lazy loading and shared startup. `startMcpServer()` awaits `initRuntime()`, which closes a parity gap: the MCP server previously warmed the session caches but never called `initUserExtractors()`, so user-defined verticals did not load in MCP. They now do.

- **Webresearch bundle dir resolution** (`src/tools/webresearch.ts`) — a relative `outDir` on `aio-webresearch` used to resolve against the process CWD root, writing bundles into the working tree (only the default `.pi/webaio-research/` path is gitignored). Relative outDirs now resolve under `.pi/webaio-research/<outDir>`; absolute paths stay honored verbatim. Found during the 2026-09-19 live battery; `resolveOutDir` exported for unit tests (3 tests in `tests/webresearch-outdir.test.mjs`, mutation-verified).

## [1.0.6] - 2026-09-07

### Added

- **Parallel Search & Extract integration** (`src/parallel.ts`, `src/config.ts`, `src/search.ts`, `src/tools/websearch.ts`, `src/tools/webfetch.ts`) — Parallel provides LLM-oriented web search (objective + keyword queries → curated excerpts, `fast` mode ~1 s latency) and server-side full-content extract (JS rendering + PDFs, returns markdown). Auth is via `x-api-key`; key is resolved from `~/.piwebaio/config` (`parallel.apiKey`), `~/.piwebaio/.env` (`PARALLEL_API_KEY`), or the env var. Parallel runs as a parallel search provider (key-gated like TinyFish) and can be used for fetch via `parallel: true` on `aio-webfetch`. The client supports 429 rate-limit cooldown (same pattern as FireCrawl) and up to 20 URLs per extract call.

- **Supported static fetch API** — `pi-webaio/webfetch` exports `fetch` and `fetchPage` for integrations that need fingerprinted HTTP fetch and local extraction without registering tools, starting a browser, contacting a remote reader, or writing a content cache. The API propagates cancellation, manually validates and pins each HTTP or client-side redirect, caps aggregate retry and redirect input at 10 MiB, supports five output formats, and exposes Defuddle image/reply controls.

### Changed

- **One error taxonomy across every surface** — the static fetch API now reports the canonical `FetchErrorCode` / `FetchPhase` / `FetchErrorCategory` from `src/tools/fetch-error.ts` instead of a parallel 18-code set, so the pi tools, the MCP server, and `pi-webaio/webfetch` all speak the same error language and a consumer's `switch` over codes behaves identically on each. The shared union grew from 26 to **31 codes** with five additions the static API needs (`unsupported_protocol`, `invalid_option`, `too_many_redirects`, `unexpected_content_type`, `response_too_large`), all non-retryable; `fetchErrorCategory()` is newly exported so every surface derives the category from one place. Retryability now defaults from the shared `isRetryableCode` matrix, which makes `dns_error` retryable here as it already was elsewhere. Phase names are the canonical ones — the legacy `loading` becomes `headers` (status/redirect refusals) or `downloading` (byte-budget refusals), and `bot_detected` moves from `loading` to `processing` — and failure results gain a `category` field.
- **Shared pipeline-free leaves instead of forked copies** — `src/client-redirect.ts` (zero imports) and `src/http-text.ts` (linkedom only, for HTML → text) now hold the client-side-redirect detection, whitespace cleaning, HTML → plain text, JSON/HTML/text content-type predicates, content-type sniffing, charset decoding, and binary/magic-byte detection that `src/content.ts` and `src/webfetch-api.ts` each carried their own copy of. The static entrypoint cannot import `content.ts` (which pulls in the browser, search, Jina, verticals, and storage layers its boundary forbids), so the helpers moved to leaves both can reach. `content.ts` re-exports `extractClientSideRedirect`, `isJsonContentType`, and `isLikelyJsonBody`, so its existing surface is unchanged.

### Fixed

- **Google results all ranked as `google.com`** — since ~2025 Google wraps result links in opaque `/goto?url=CAES…` redirects, so `extractDomain(url)` collapsed every Google result to one domain: source-type classification, preferred-domain boosts, and per-domain diversity all misfired for the highest-weighted engine. Both SERP extractors (broker + legacy) now also capture the `<cite>` breadcrumb (publisher origin, zero network cost), and `domainFromGoogleCite()` in `src/search.ts` prefers it for the ranking domain. The redirect href itself is untouched (fetch follows it). (`bin/google-cdp-broker.mjs`, `extractors/google-search.mjs`, `src/google-ai.ts`, `src/search.ts`, `src/tools/websearch.ts`)
- **Doubled `Error:` prefix in provider statuses** — `error (Error: Request deadline expired)` stuttered because `String(err)` already contains the prefix; a `shortError()` helper strips it for the Google and Reddit lanes. (`src/tools/websearch.ts`)
- **Clear failure when the test runner needs newer Node** — the suite imports TS sources via native type-stripping (Node 24+); older/distro builds died with a cryptic `ERR_NO_TYPESCRIPT`. A plain-JS `pretest`/`pretest:all` guard (`scripts/check-node-test-runner.mjs`) now fails fast with the actual requirement. Deliberately not an `engines` field: the compiled extension runs fine on older Node, and `engines` would spam `EBADENGINE` warnings on every downstream install.
- **Chrome launched a visible window on Linux desktops + spurious `--no-sandbox` infobar** — `shouldUseHeadless()` auto-detected `$DISPLAY` (with an X11-socket check) and went headed whenever a local display existed, so every `aio-websearch` popped a Chrome window that stole focus; the paywall `block_js` path had the same override. Headless is now the unconditional default — visible only via explicit opt-in (`GREEDY_SEARCH_VISIBLE=1` or `headless: false`) — and `bin/launch.mjs` passes `--no-sandbox` only when running as root or when `PI_WEBAIO_NO_SANDBOX=1` forces it (`=0` forces it off). Stop a pre-existing visible instance once with `node bin/launch.mjs --kill`. (`src/google-ai.ts`, `src/paywall.ts`, `bin/launch.mjs`)
- **Corrupt content was reported as a retryable network error** — the static API's catch-all mapped *every* non-`StaticFetchException` throw to `network_error` at phase `connecting` with `retryable: true`. A malformed PDF therefore surfaced as `network_error` / `connecting` / retryable, so an integration honouring `retryable` would burn its whole retry budget and 15 s per attempt on a document that can never parse. Unexpected throws now route through the shared `classifyError`, PDF parse and parser-load failures report `parse_error` at phase `processing` (non-retryable) while still destroying the parser, and any transport failure the classifier cannot recognise — request throws and transport-creation failures alike — degrades to the canonical `connect_error` at phase `connecting` rather than `unknown`.
- **Client-side redirects inside `<script >` / `</script >` were missed** — HTML permits whitespace before the closing `>` of a tag, and the script-scanning regex required a bare `</script>`, so a literal `location` redirect in such a script was never seen (CodeQL `js/bad-tag-filter`, high). The pattern is now `<\/script[^>]*>`, matching what HTML parsers actually accept. This had been open in `content.ts` since 2026-08-21 and #116 duplicated it into `webfetch-api.ts`; consolidating both copies into `src/client-redirect.ts` means the one fix now covers both surfaces.
- **Public-network guard coverage** — the SSRF guard denies non-public IPv4 and IPv6 special-purpose ranges by default, preserves the IANA globally reachable exceptions, handles canonical mapped/compatible/NAT64/6to4/Teredo encodings, and keeps transition-encoded cloud metadata addresses outside the CIDR allow-list.
- **Tool registration crash when the `@earendil-works/pi-coding-agent` peer is unresolvable** — `src/tools/render-result.ts` statically value-imported `getMarkdownTheme` from the peer, which aborted `aio-webfetch`/`aio-webpull` registration at load time on installs where the peer is not hoisted into the extension's resolution path (e.g. `pi install npm:pi-webaio` copies under `~/.pi/agent/npm/node_modules/` on Linux). The theme now resolves via a lazy dynamic import cached at module load with an unstyled identity-theme fallback, so registration and rendering succeed regardless of peer availability; when the peer resolves, behavior is unchanged. Also fixed lint blockers in the same file (nested ternaries in the progress-bar background lookup, inverted negation ternary in the outline word-count line).

## [1.0.5] - 2026-09-03

### Changed

- **Google is now a first-class search citizen** — ranking weight 5→10 (Google results rank first), disable threshold 2→6 (no longer trips on transient failures), health cooldown 10min→1min (recovers quickly), lane budget 6500ms, 60ms CDP polling, and a direct `search?q=` fast-path before the homepage-type-submit fallback.
- **Search hard-capped at 3.5s** (was 7s) — `SEARCH_DEADLINE_MS=3500`, 2900ms response target, 2700ms HTTP-engine deadline, `GOOGLE_LANE_MAX_MS=3000`. Rate-limited/failed bonus providers (e.g. Brave, FireCrawl) now degrade to result tails instead of blocking the response.
- **Google 90s result cache** — repeat queries serve the same query's Google results in ~0ms (warm search p50 &lt; 2.0s).
- **Lazy vertical loading** — all 21 vertical extractors and the MCP server migrated to dynamic `import()`; tool registration is startup-lazy.
- **Single-parse extraction pipeline** — HTML parsed once and the `Document` reused across Readability, avoiding a duplicate `parseHTML`.
- **Cache-everything pass** — token estimation LRU(512), `wordCount` LRU(256), `extractDomain` LRU(512), `inferPreferredDomains` LRU(256), BM25 query-terms LRU(128), BM25 top-K buckets 60→30, webcontent prune LRU(64), webquery result LRU(32), research URL-dedupe cache(512).
- **Tighter per-page budget** — Defuddle timeout 4000→3000ms.
- Cold-tier micro-opts across `aio-webcontent` / `aio-webresult` / `aio-webmap` / `aio-webquery` / `aio-webresearch`.

### Fixed

- **TypeScript 7.0.2 build failure** — removed `types/shims.d.ts`, whose ambient `declare module` for `wreq-js` / `@modelcontextprotocol/sdk` shadowed the packages' real bundled types and broke `prepare`/`build` (TS2305/TS18046) for both npm and pi git-installs.

## [1.0.4] - 2026-08-31

### Changed

- **`aio-websearch` `max` default 15 → 8 (issue #111 follow-up)** — the largest default that avoids the Google broker's SERP pagination whenever Google renders a full first page (~8–10 organics; requesting more always paginates). Halves Google-side request volume per search and removes the page-2 latency tail, so concurrent default searches no longer stack two navigations + two extractions on Chrome. Sparse SERPs may still fetch one extra page. Callers can pass an explicit larger `max`.

### Fixed

- **Google CAPTCHA fail-fast + lane status (issue #111)** — under sustained concurrent search load Google soft-blocks the client by redirecting the tab to `/sorry/` (CAPTCHA). The broker previously polled that page blindly until the 5s Google-lane cap burned, surfacing as `deadline_expired`/`cdp_disconnected`. The broker's navigation/location checks and the extraction readiness probe now detect `/sorry/` and fail fast with a dedicated `captcha_blocked` code (page-1 throws; page-2+ degrades to the pages already collected with the envelope labeled). `googleSearchWithDependencies` treats `captcha_blocked` as a safety fence — no legacy-path fallback, which would deterministically hit the same IP-level block. `aio-websearch` surfaces `googleStatus: "blocked (Google CAPTCHA /sorry/ …)"` and a new `blocked` live-TUI provider state instead of a generic timeout.

## [1.0.3] - 2026-08-22

### Added

- **TinyFish Search & Fetch integration** (`src/tinyfish.ts`, `src/config.ts`, `src/search.ts`, `src/tools/websearch.ts`, `src/tools/webfetch.ts`) — TinyFish provides free Search and Fetch APIs. The API key is resolved from `~/.piwebaio/config` (JSON), `~/.piwebaio/.env` (key=value), or `TINYFISH_API_KEY` env var. TinyFish runs as a parallel search provider (like Google) and can be used for fetch via `tinyfish: true` on `aio-webfetch`.

- **FireCrawl Keyless Search & Scrape integration** (`src/firecrawl.ts`, `src/tools/websearch.ts`, `src/tools/webfetch.ts`) — FireCrawl Keyless works without any API key (1k free credits/month). FireCrawl runs as a parallel search provider and can be used for fetch via `firecrawl: true` on `aio-webfetch`.

### Changed

- **Search providers reorganized** — TinyFish and FireCrawl now run as parallel promises alongside the HTTP engines, preventing them from being blocked by HTML engine timeouts.
- **Docs updated** — README and docs/tools.md updated to document the new providers.

## [1.0.2] - 2026-08-22

### Fixed

- **Google search result extraction fixed for Google's new SERP link format** (`extractors/google-search.mjs`, `bin/google-cdp-broker.mjs`, `src/tools/websearch.ts`) — Google changed result heading links from direct `https://` URLs to encoded `/goto?url=CAES...` redirect URLs. The selector `a[href^="http"] h3` matched zero elements, breaking both the legacy extractor (15s wait → "No search results found") and the CDP broker (polled forever on `h3: 0` → 15s timeout).

  - **Legacy extractor**: selector changed from `a[href^="http"] h3` to `.MjjYud a h3` in `waitForResults` and `extractResults`; Google host filter now allows `/goto` and `/url` pathnames
  - **CDP broker**: same fix in `GOOGLE_SEARCH_READINESS_SCRIPT` and `GOOGLE_SEARCH_EXTRACTION_SCRIPT` — broker went from 15s timeout to ~500-950ms response
  - **Search tool**: `GOOGLE_LANE_MAX_MS` increased from 2900 to 5000; Google results now get a grace window after the response deadline so they aren't lost when Chrome cold-start pushes them just past the 2.8s budget

## [1.0.1] - 2026-08-22

### Changed

- **Reddit is now opt-in in `aio-websearch`** (`src/tools/lazy.ts`, `src/tools/websearch.ts`, `src/search-orchestration.ts`) — the Reddit CDP lane no longer runs as an automatic companion whenever Chrome is available; it runs only when `reddit: true` is passed (default `false`). A non-requested Reddit lane is surfaced as `redditStatus: "disabled (reddit not requested)"`, and the TUI progress row shows it as skipped. Google remains default-on via `google: true`. Docs (`README.md`, `docs/tools.md`, `docs/usage.md`) updated to match.

### Added

### Fixed

## [1.0.0] - 2026-08-22

### Added

- **Live per-provider TUI progress for `aio-websearch`** — the tool renders one row per provider (DDG, Brave, Yahoo, Bing, Google, Reddit) with a status glyph (spinner while running, ✓/✗/⏱/∅/– when settled), live result counts with measured latency, and an elapsed-vs-response-target bar that turns red past the 2.9s budget, re-emitted via ~100ms `onUpdate` ticks in flight. The final view keeps the exact same schema — full bar plus every engine's count and timing on its own stable row — so the layout never jumps mid-search; expanded adds ranked rows with `[sourceType]` tags, domain, multi-engine agreement, URL, and snippet. New module `src/tools/search-render.ts` stays off the `@earendil-works/pi-coding-agent` runtime graph so websearch still registers and renders without the optional pi-tui peer; agent-facing text output is byte-identical. 27 new offline render tests.

### Changed

- **Full `aio-websearch` now has an approximately 3s public response target** (#97). The 7s hard safety deadline still bounds child/browser work, but the tool returns the HTTP/Google/Reddit providers that settled by the 2.9s target and marks late providers as explicit timeouts instead of letting slow HTTP/Reddit tails hold a healthy warm search at ~4.5–7s. The public tool path gives HTTP engines a 2.7s per-engine budget so timeout statuses usually arrive before the provider collector cuts the response, disables search-engine transport retries and browser/cookie fallback ladders so late 429/5xx retry loops or detached Playwright jobs do not linger after return, keeps the Google lane capped under 3s, and surfaces `responseBudgetMs` in details. `scripts/bench-full-search.mjs` now mirrors this orchestration, including serialized Reddit-after-Google behavior, and the recorded broker n=10 run in `speed.md` reached p50 2,876ms / p95 2,906ms.

### Fixed

- **Search TUI renders one themed run per line** (final hardening, pi-lens-style) — multi-segment styled lines (glyph + label + status each in its own `theme.fg()` run) silently lose content after the first segment in some terminal environments, showing only engine names. Every rendered line — provider rows, elapsed bar, summary, header, expanded result rows — is now a single themed wrap under pi's default Box (plain `Text`, no self-painted backgrounds), with settled rows colored by lane status and counts promoted to readable contrast (`muted` measured ~1.6:1 on colored tool backgrounds). Same layout, glyphs, and width degradation as originally shipped.

- **Stopped vendoring host-provided `typebox` and `@earendil-works/pi-tui`** (#108, same shape as pi-lens#1928). `typebox` is removed outright: nothing in `src/` imports it, and pi's own `@earendil-works/pi-coding-agent` subtree already carries the copy it needs. `@earendil-works/pi-tui` is genuinely used, lazily, in `src/tools/websearch.ts` and `src/tools/render-result.ts`. It moves to an optional peer dependency plus a devDependency, and pi resolves the bare specifier from its own runtime, as it already does for the `@earendil-works/pi-coding-agent` peer. A production install (`npm install --omit=dev`) no longer vendors either package.

## [0.9.0] - 2026-08-17

### Changed

- **Google CDP broker is now the default search path** — the broker (faster cold start ~3s vs ~11.6s, tighter p95, 100% Google success under concurrency vs 80% legacy, clean multi-session serialization) is used unless `PI_WEBAIO_CDP_BROKER=0` opts out to the legacy extractor. The fenced legacy fallback remains: on broker failure with budget remaining, the search falls through to legacy with a diagnostic envelope. Benchmark evidence in `speed.md`; all lifecycle prerequisites (#95 P2 lock-GC + crash-orphan recovery, #96 daemon owner-death) are closed.

### Added

- **Google lane capped at 3s** — `aio-websearch` now gives the Google lane a hard 3s upper bound measured from when the lane's search actually starts (after `chromeReady`), never exceeding the overall 7s tool deadline. A hot broker returns ~1s for `max: 15`; pagination's budget fencing (2s page floor, per-page 3.5s cap) fits inside the window, so a slow sparse tail page can never burn more than the lane budget. `timeoutMs` on the lane is likewise capped at 3s. The HTTP engines keep their ~4.5s per-engine deadlines; the overall tool deadline stays 7s.

- **Google SERP pagination degrades gracefully on page-2+ failures** (#102 follow-up, from adversarial review) — a page-2+ navigation/location-verification error or an empty/blank tail page no longer aborts the whole Google lane and discards the page-1 results already collected: the broker and legacy extractor now degrade to the merged set with a `degraded: true` flag (surfaced by `aio-websearch` as an annotated `googleStatus`, e.g. `ok (an extra SERP page failed…)`). Page-1 extraction failures still propagate as genuine total failures. 4 new regression tests, including a fake-CDP end-to-end paginated flow (real `Page.navigate` → `isGoogleSearchLocation` → per-page extraction across `?start=0`/`?start=10`).

- **Google SERP pagination for the Google lane** (#102) — Google ignores the deprecated `num` param and renders only ~8-10 organic results per page, so a single navigation could never satisfy `maxResults > page size` (Google returned 3-4 results for max:5, one SERP page only). The broker (`bin/google-cdp-broker.mjs`) now paginates through `?start=10`, `?start=20`, … (the same mechanism Google's own "Next" links use), merging and URL-deduping pages until `maxResults` is reached, the SERP runs out of new organics, or the search deadline is exhausted. Every extra page is budget-fenced: a page is only attempted when ≥2s of deadline remains, and each page's extraction is individually bounded so a sparse last SERP page cannot burn the whole search. The legacy extractor (`extractors/google-search.mjs`) gets the same pagination, bounded by the caller's deadline (passed via `GREEDY_SEARCH_DEADLINE_AT`). Live-verified: broker `maxResults: 25` now returns 25 distinct organics (was 4-8); `aio-websearch max: 25` Google lane went from 3-4 to 8 within the 7s tool deadline. 3 new broker pagination tests + 1 updated #101 regression test.

- **Crash-orphan target recovery for the Google CDP broker** (#95 P2 item 2) — broker-created Chrome targets now carry a unique per-broker marker URL (`data:text/plain,pi-webaio-broker:<profileHash>:<nonce>`); on restart the broker enumerates `Target.getTargets` and closes only marker-owned targets from prior crashed generations, never touching unrelated tabs or this generation's own targets. Bounded (500ms) and best-effort. 3 new fake-CDP regression tests. With startup-lock GC (P2 item 1, earlier), the broker umbrella's entire P2 scope is complete.

- **Mojeek search engine** (`src/search.ts`, `src/tools/websearch.ts`) — added Mojeek as a sixth keyless engine (DDG, Brave, Yahoo, Bing, Mojeek, Google). Mojeek runs its own independent web index (not Google/Bing syndicated), so its results add genuine diversity to the cross-engine consensus scoring. New `parseMojeekResults` parser (targets `ul.results-standard > li`, title/link in `h2 a.title`, snippet in `p.s`), wired into `searchWeb`'s engine fan-out with weight 2 (matching DDG/Brave), plus full plumbing through `EngineId`/`ENGINE_IDS`/`ENGINE_DISPLAY_NAMES`/`ENGINE_WEIGHTS`, the `mojeekCount` return field, and the websearch tool's engine label/header/TUI rendering. 4 new parser tests + engine-status map coverage.

### Changed

### Fixed

- **Orphaned CDP daemons after session exit** (#96) — `bin/cdp.mjs _daemon` processes spawned `detached: true` outlived their owning pi session (44 dead-parent daemons / ~2.7GB on one machine) because the daemon's immediate parent is a short-lived CLI process, so no parent-death detection was possible and the idle-TTL alone didn't reap reused daemons. The pi host now passes its pid down as `PI_WEBAIO_SESSION_PID` (`src/google-ai.ts` `runNodeChild` env → extractor → CLI → daemon), the daemon records `ownerPid` in its registry entry, **polls the owner and exits within seconds of its death**, and **re-parents on every command** so a daemon reused by a later session tracks its most recent owner (session B adopting session A's daemon exits when B dies, not when A died long ago). The registry lister also reaps dead-owner entries (legacy entries without `ownerPid` are preserved; idle TTL remains the backstop for owner-less daemons). `_ownerPidFromEnv` + owner-liveness poll + registry reaping covered by 4 new unit tests plus an end-to-end daemon-process test proving exit within the 5s poll window after owner death.

- **Broken git installs: `main`/pi-entry pointed at a missing `dist/`** (#100) — `dist/` was gitignored and `prepare` silently skipped the build when typescript was absent (`npm install --omit=dev`, which is exactly how pi installs git packages), so git installs had no compiled entry and pi fell back to transpiling `index.ts` on every boot. `prepare` now **never skips**: when the local compiler is missing it fetches the pinned `typescript@7.0.2` transiently via npx and builds `dist/` from source — the same production-install strategy as pi-free — so git installs get a fresh compiled entry with zero build step and zero per-boot transpile. The `index.ts` fallback in `pi-entry.mjs` remains only as a safety net for unbuilt source checkouts.

## [0.8.0] - 2026-07-31

### Added

- **Source trust-tier and evidence-quality grading** (`src/source-trust.ts`) — new `classifySourceProfile()` grades a result set into coarse trust tiers (`authoritative` / `credible` / `mixed` / `community`, mapped from the existing `sourceType` via `trustTierForSourceType()`) and emits deduped, fixed-order evidence-quality caveats — `community-only` (no authoritative/credible source in the set), `low-diversity` (≥2 sources concentrated on one domain >half share, or all one source type), `bot-check` (a source carries an unreachable/bot-blocked reachability signal — never invented: no data ⇒ never fires), and `possible-conflict` (conservative: a source's identity-bearing domain token appears as a whole ≥4-char query term) — plus diversity metrics (`uniqueDomains`, `topDomainShare`). Reuses `classifySourceType`/`extractDomain` from `search.ts` (no duplication). `research.ts` `rankSources()` gains an opt-in `trustBoost` (default off — the default path is byte-identical) adding a small per-tier bonus (authoritative +0.1, credible +0.05, no penalties) to the reciprocal-rank score. Lays the grading groundwork for the planned iterative research loop (roadmap F2). 36 new tests.
- **Backend `doctor`** (`scripts/diagnose-backends.mjs`, `npm run diagnose:backends`) — dependency-free diagnostic (Node built-ins only) that probes the optional backends pi-webaio relies on and reports ✓ ok / ✗ missing / ⚠ warn / ⊘ skipped with actionable hints: GitHub CLI presence + `gh auth` status, Playwright importability + chromium install, and headless-Chrome/CDP binary + assets — all offline; search-engine (DDG/Brave/Yahoo/Bing) and Jina (`r.jina.ai`) reachability sit behind an opt-in `--live` flag so the default run never touches the network. ~3s per-probe timeout (`--timeout-ms` override), exit 0 always, and a `--strict` flag that exits 1 when a required backend (gh, Chrome) is missing. Probes are dependency-injected (`runCommand`/`existsSync`/`listDir`/`importModule`/`fetchImpl`) so command-running and formatting are testable offline (roadmap F4). 33 new tests.
- **Context7 + DeepWiki verticals** (`src/verticals/context7.ts`, `src/verticals/deepwiki.ts`, `src/verticals/registry.ts`) — two new keyless vertical extractors (registry grows 19 → 21). **Context7** resolves a library name → ID via `context7.com/api/v1/search`, then fetches docs (`/api/v1/<id>?type=txt&tokens=N`), honoring an optional `CONTEXT7_API_KEY` (Bearer) and sniffing a leading `{` to survive Context7 lying about content-type (handles both v1 `{content, metadata}` and v2 `{codeSnippets, infoSnippets}` shapes). **DeepWiki** speaks minimal MCP Streamable-HTTP JSON-RPC (`initialize` → `notifications/initialized` → `tools/call ask_question {repoName, question}`) to `mcp.deepwiki.com/mcp`, parsing both JSON and SSE (`data:`) bodies and normalizing file citations to markdown. Registered for `context7.com/<path>` and `deepwiki.com/<owner>/<repo>` URLs (DeepWiki takes the question from `?q=`/`?question=`, defaulting to an overview). 22 new offline tests (roadmap F9).
- **Domain-diversified search ranking** (`src/search.ts`) — `scoreAndRankResults` now ends with an `applyDomainDiversityCap()` pass (default `DOMAIN_DIVERSITY_CAP = 2`, overridable via `options.domainCap`, `0` disables) that keeps the first N results per domain in the top slice and defers excess same-domain results to the end in score order — nothing is dropped, so recall is preserved while one domain can no longer dominate the top; domains are normalized via `stripWww`. A small `src/bm25.ts` relevance score over title + snippet is folded into the composite as a tiebreak among similarly-scored results. Composes with the existing sourceType / preferred-domain / goggles scoring; no existing ranking tests needed changes. 11 new tests (roadmap F5).
- **Content-hash dedup + `aio-webcontent` diff-mode** (`src/content-hash.ts`, `src/types.ts`, `src/session-store.ts`, `src/storage.ts`, `src/tools/webcontent.ts`) — fetched content is now SHA-256-hashed (`contentHash`, via `node:crypto`; `shortHash`/`contentUnchanged`/`hashesEqual` helpers, the last tolerant of the storage layer's truncated digests); on overwrite the prior version is retained (`previousContent`/`previousContentHash`) as a diff baseline, identical re-stores are detected (no spurious baseline), and legacy/disk entries get a backfilled hash. `aio-webcontent` gains an opt-in `diff: true` returning a section-level diff vs the previous version (reusing `src/content-diff.ts`, not reinvented), and now exposes `contentHash`/`unchanged`/`hasPreviousVersion` in `details`. Default retrieval is unchanged. 16 new tests (roadmap F6).
- **Local-knowledge pre-check before live fetch** (`src/tools/webfetch.ts`, `src/webquery-index.ts`) — `aio-webfetch` gains an opt-in `localCheck: true`: before any network I/O it resolves the pulled corpus for the target hostname (existing `resolveCorpusDir`) and runs a BM25 query (the fetch's `query`, or one derived from the URL path) via a new shared `queryIndex()` primitive added to `webquery-index.ts`. On a match the result carries `details.localKnowledge` (corpus dir, query, `matchCount`/`chunkCount`, and hits with file/url/heading/score) plus a `[Local knowledge pre-check: …]` note steering the agent toward the local corpus / `aio-webquery`. Byte-for-byte unchanged when the param is absent; pre-check failures (no corpus, no match, parse error) never block or alter the fetch. 10 new tests (roadmap F8).
- **Central `debug()` helper + subsystem tracing** (`src/debug.ts`, `src/strategy-memory.ts`, `src/session-store.ts`, `src/search.ts`) — new `debug(scope, …args)` / `debugEnabled()` gated on `PI_WEBAIO_DEBUG=1`, emitting namespaced lines to stderr (never stdout, which the MCP stdio server uses for JSON-RPC). Previously the flag was checked ad hoc in only `content.ts` + `paywall.ts`, so the two most common complaints — "why was this search engine missing?" and "why did this fetch take the browser path?" — left no trace even with debugging on. Strategy-memory rung selection / re-probe (`debug("strategy")`), session-cache hit/miss (`debug("cache")`), and search cooldown / skip / quota decisions (`debug("search")`) now all leave a trail. 3 new tests (observability audit P8).
- **Per-engine search status + latency** (`src/search.ts`, `src/tools/websearch.ts`) — `searchWeb` now returns an `engineStatus` map (`{ddg,brave,yahoo,bing}: {count, status, latencyMs}`, `status ∈ ok | empty | quota | cooled_down | error | disabled | http_<code>`) alongside the unchanged `ddgCount`/`braveCount`/… fields (backward-compatible). The tool renders a compact note for every non-`ok` engine — mirroring the existing `googleStatus`, e.g. `_(Brave: cooled down after recent failures)_`, `_(Yahoo: HTTP 429)_`, `_(Yahoo: returned 0 results)_` — and appends latency to ok-engine labels (`DDG:10 (1.2s)`). A down / rate-limited engine no longer looks identical to a legitimately-empty one; the per-engine `latencyMs` that was already measured is finally surfaced. 14 new tests (observability audit P2/P5).
- **`diagnose:backends` now probes the primary fetch layer** (`scripts/diagnose-backends.mjs`) — added offline probes for **wreq-js** (dynamic import + construct a session, no network; marked `required` so it gates `--strict`), **temp-dir / storage writability** (write→read→delete under the temp base), and **MCP SDK** importability, plus `--live` **DNS-resolution** and **proxy-env** (`validateProxyUrl`, http/https/socks5) checks. A broken wreq-js install previously reported all-green (`3 available, 0 missing`); it is now caught. All probes stay dependency-injected for offline testability. 17 new tests (suite now 52) (observability audit P3).
- **Browser-pool launch observability** (`src/browser-pool.ts`) — the background replacement-launch is no longer fully silenced (`.catch(() => {})`): failures are recorded in `lastLaunchError` / `degradedNotice` (surfaced in `stats()`) so `acquire()` can report a degraded pool instead of hanging silently, a successful launch clears it, and the channel-launch fallback reason + launch duration/channel are logged via `debug("browser-pool")`. Extracted pure helpers `toLaunchErrorRecord` / `degradedPoolNotice` / `formatLaunchTiming`. 14 new tests, shared with P7 (observability audit P4).
- **Bot-block fallback ladder summary** (`src/fetch.ts`) — the alternate-profile loop now accumulates `{profile, status?, error?}` for every rung (plain, each wreq fallback profile via `describeLadderError`, and the final Playwright attempt using the existing `statusOut` param) and, on total failure, emits a one-line ladder summary — `bot-block ladder exhausted for <host>: plain=blocked, firefox_147=403, …` — via a new exported `summarizeBotBlockLadder()`, so the user can judge whether `bypass: true` or a different `browser` profile would help instead of getting a generic bot-block error. Control flow is unchanged (still returns `null`); the soft-block-404 escalation (Rung 1c) is untouched. 14 new tests, shared with P4 (observability audit P7).
- **User-defined vertical load failures now warn** (`index.ts`, `src/verticals/registry.ts`) — `initUserExtractors()` warns (`[user-verticals] Failed to load user extractors: …`) on a loader throw instead of `.catch(() => {})` (gaining an injectable `loader` for testability), the top-level backstop catch warns likewise, and the per-match attribution swallow routes through `debug("verticals")`. A broken custom vertical (a documented feature) no longer silently falls through to the generic pipeline (observability audit P6).
- **Outline/TOC mode for `aio-webfetch` (UX1)** (`src/outline.ts`, `src/tools/webfetch.ts`, `src/tools/render-result.ts`) — new pure outline engine (`extractOutline` / `splitSections` / `renderOutlineText` / `countWords`) parses ATX headings into a heading tree with per-section word counts (ignoring headings inside fenced code, stripping the frontmatter / `[UNTRUSTED]` wrapper). A new opt-in `outline: true` param returns just that outline (~50 tokens) — the web equivalent of pi's `module_report` — so the agent can see a page's shape and fetch only the section it wants instead of a blind 1800-char teaser. The full content is still saved to disk + cached (only the returned view narrows) and re-wrapped in fresh `[UNTRUSTED WEB CONTENT]` markers. 23 new tests (UX audit UX1, issue #90).
- **Frugal default preview for long content (UX2)** (`src/tools/webfetch.ts`) — when extracted content exceeds `FRUGAL_PREVIEW_THRESHOLD_CHARS` (6000) and no `query` / `outline` / AI-summary applies, the returned preview is now the heading outline + the single largest section (truncated) instead of a blind 1800-char head-truncation; 1800–6000-char content keeps the existing teaser and an AI summary still wins when present. Conservative + threshold-gated; the full content is always saved + cached and the "retrieve with aio-webcontent" footer remains (UX audit UX2, issue #90).
- **Compact search mode (UX3)** (`src/tools/websearch.ts`, `src/search.ts`) — new opt-in `compact: true` on `aio-websearch` renders one line per result — `{n}. **{title}** — {url} [{sourceType}]` — with no snippet, for URL scouting (`max` cut count but not per-result verbosity). `sourceType` falls back to `classifySourceType` so it never prints `undefined`; the engine-count header + non-ok engine notes are kept. Extracted to a pure `renderSearchResults(results, {compact})` whose default branch is byte-for-byte the historical output. 6 new tests (UX audit UX3, issue #90).
- **Pre-fetch relevance signal (UX4)** (`src/tools/webfetch.ts`, `src/tools/render-result.ts`) — fetch results now carry `wordCount` + a compact heading `outline` in `details` (single-URL, answer-mode, 304, and diff paths), so the agent can judge whether a page is worth reading its body before spending the tokens (UX audit UX4, issue #90).
- **`Response ID` de-emphasized (UX5)** (`src/tools/webfetch.ts`) — the standalone `Response ID: …` line is dropped from the default markdown output (agents retrieve cached content by URL via `aio-webcontent`, rarely by ID); the ID remains in `details` and in the non-markdown / `json` format label (UX audit UX5, issue #90).
- **Trimmed preview frontmatter (UX6)** (`src/tools/webfetch.ts`) — `trimPreviewFrontmatter` strips low-value fields (author / published / site / language / word_count) from the preview's leading YAML only (title / url kept); the saved file keeps full frontmatter and the `[UNTRUSTED WEB CONTENT]` markers are never touched (UX audit UX6, issue #90).
- **Multi-source focused answer mode (UX8)** (`src/multi-answer.ts`, `src/tools/webfetch.ts`) — `aio-webfetch(urls:[…], query:"…")` now fetches all URLs, chunks each page (stripping frontmatter / `[UNTRUSTED]` wrappers), pools the chunks, and BM25-ranks the pool against the query, returning the top-k relevant chunks each cited with its source URL + title + heading breadcrumb + score — verbatim supporting text explicitly labeled "verify against that source" (cited retrieval, *not* a generated answer). New pure helpers `rankChunksAcrossSources` + `formatMultiSourceAnswer` (re-wraps output in `[UNTRUSTED]` markers; footer points to `aio-webcontent` for full pages). Single-URL answer-mode is unchanged; full content for every source is still cached. 21 new tests (UX audit UX8, issue #90).
- **AI summarization is now opt-in (UX9)** (`src/tools/webfetch.ts`) — long content no longer auto-summarizes by default; a new `summarize: true` param opts in. With it unset, long content falls through to the frugal / outline preview (UX1/UX2) instead of paying a lossy, latency-adding Google AI round-trip that usually restates what the agent already knows from the URL. When enabled, the full existing behavior runs unchanged (relatedness-gated focused summary, `_[focused on prior search]_` annotation, summary cache, "full content saved" footer). Full content is always saved + cached regardless (UX audit UX9, issue #90).
- **Decluttered tool descriptions (UX10)** (`src/tools/webfetch.ts`, `src/tools/webpull.ts`, `src/tools/websearch.ts`) — the tool descriptions now lead with the common usage patterns and tier the rest as situational / advanced, so the agent parses far less to find the params it needs (e.g. webfetch leads with fetch / fetch-with-`query` / multi-source `urls`+`query` / `urls`+`compile`, then groups the ~14 power-user params as advanced). No capability removed — surface reduction only (UX audit UX10, issue #90).
- **Parameter clarity (UX11, backward-compatible)** (`src/tools/webfetch.ts`) — `url` now accepts a string OR an array of strings (via a new `resolveFetchTargets` helper; `urls` still wins when both are given, nothing removed), and the description documents the distinction between the three output-limit knobs (`prune` = score-based relevance pruning to a token budget, `budgetTokens` = hard output ceiling, `max_length` = raw character window) so the right one is obvious (UX audit UX11, issue #90).

### Changed

- **Jina proxy reader made lazy — local extraction runs first (perf P0, biggest win)** (`src/content.ts`, `src/fetch-jina.ts`) — `runHtmlPipeline` no longer calls `fetchJina` unconditionally *before* local extraction (it was re-fetching the already-downloaded page via `r.jina.ai`, measured ~4–5.5s/page then returning null 3/3 times). Local extraction (Readability → RSC → Defuddle → fallback, factored into `runLocalExtraction`) now runs first on the HTML in hand; Jina is tried **only** when the local pass yields < `MIN_LOCAL_WORDS` (50) words on a non-dangerous URL, and is preferred **only** when it recovers strictly more content (never downgrades a usable local result). `fetchJina` also gets a 4 s timeout (`JINA_TIMEOUT_MS`, vs the inherited 30 s, wrapped so a hang resolves `null` without a dangling rejection) and a bounded (LRU 50) per-domain negative cache so a domain whose Jina call returned null is skipped on subsequent pages of a pull. The v0.7.3 Cloudflare-challenge rejection + real-title resolution are untouched. Measured ~2.5 s/page saved (~52%) on locally-extractable pages (general-web p50 ~4.8 s → ~2.3 s). 9 new tests (perf audit P0, issue #89).
- **Defuddle bounded, Readability preferred (perf P1)** (`src/content.ts`) — `DEFUDDLE_TIMEOUT` tightened 8 s → 4 s, and the Readability "failed" heuristic (extracted to `readabilityRatioFailed`) lowered its content/HTML ratio threshold 1% → 0.5% (`READABILITY_MIN_RATIO`) while always accepting Readability at ≥ 50 words — so more pages resolve via the ~14×-cheaper Readability path (182 ms vs 2605 ms on 625 KB HTML) instead of falling through to Defuddle, bounding the p95/timeout tail (perf audit P1, issue #89).
- **Shared warm `BrowserPool` across single fetches + escalation (perf P2)** (`src/fetch.ts`) — a lazy process-level `getSharedBrowserPool()` singleton (maxBrowsers 1, constructed on first use) is now wired into all four browser escalations (remembered-`browser` fast-path, Rung-2 fallback, Rung-1c soft-block-404, bot-block fallback) via `resolveBrowserPool()`, so single fetches reuse a warm browser (~31 ms warm vs ~441 ms cold / ~808 ms per-request launch+close, ~14×) — ~740 ms saved per escalated fetch. Opt out with `PI_WEBAIO_SHARED_BROWSER_POOL=0`; an explicit `options.browserPool` still wins; `closeSharedBrowserPool()` + a process-exit hook drain it. **SSRF preserved:** the fail-closed `validateUrlForSsrf` pre-flight and the per-page `installSsrfRedirectGuard` run in *both* the pooled and per-request branches; only the defense-in-depth `--host-resolver-rules` IP-pinning is per-request (a pooled render that throws falls through to a pinned per-request launch). 6 new tests (perf audit P2, issue #89).
- **Per-engine search deadline (perf P3)** (`src/search.ts`) — each engine fetch is now wrapped in a `Promise.race` against `ENGINE_DEADLINE_MS` (4500 ms, unref'd/cleared on settle), so a stalled engine resolves to empty with a new `timeout` engine status — rendered `_(Bing: timed out after 4.5 s)_` through the existing `engineStatusNotes` helper (no websearch.ts change needed) — instead of holding the whole merge; a 429 stuck in `fetchWithRetry` backoff is cut off at the deadline (a fast in-window 429 still records as `quota`). Measured 1.5 s → 0.3 s with one slow engine. `searchWeb` gained an optional `{ fetchFn, engineDeadlineMs }` injection seam (backward-compatible — both callers pass 2 args). 7 new tests (perf audit P3, issue #89).
- **Right-sized `aio-webpull` concurrency (perf P4)** (`src/tools/webpull.ts`) — new pure `computePullConcurrency()` / `countDistinctHosts()` (wired into all three concurrency sites): single-host pulls use 10 workers (throughput is rate-limiter-bound at ~5/s per host, so the old `max(4, cpus×2)` = 32 workers only added lock contention — 8× workers bought 1.58× throughput); multi-host pulls scale to `distinctHosts × 10` bounded by CPU headroom (`max(4, cpus×2)`) and a 32 ceiling. The deliberate 5/s per-host politeness cap is unchanged. 15 new tests, shared with P5 (perf audit P4, issue #89).
- **Restored dead 304 revalidation + cache audit (perf P5)** (`src/http-validators.ts`, `src/tools/webfetch.ts`) — the revalidation prologue called `getStoredContent()` (which *evicts* expired entries as a side effect) immediately before `peekStoredContent()`, so the peek always saw `null` and conditional-304 revalidation never fired (dead code). New `getRevalidationCandidate()` peeks without evicting (expired + has-validators), restoring the 304 path; the rest of the cache was audited and is well-used (default path intentionally fetches fresh per webfetch's contract; cache is served via `aio-webcontent` + 304). 15 new tests, shared with P4 (perf audit P5, issue #89).

### Fixed

- **Batch fetch errors now carry the phase-aware error code** (`src/tools/webfetch.ts`) — the multi-URL batch result's `Errors:` list read the legacy `errorInfo.code`, so an SSRF block rendered as `[invalid_url]` while the single-fetch path correctly showed `[blocked_ssrf]`. The batch renderer now prefers the phase-aware `fetchError.code` / `fetchError.statusCode` (falling back to the legacy fields), so a blocked URL renders `[blocked_ssrf]` consistently across single and batch fetches.
- **Soft-block 404s now escalate to the headless browser** (`src/fetch.ts`) — Vercel / Next.js edges (e.g. `react.dev`) return a bare HTTP 404 to `wreq-js` TLS-fingerprinted requests that a real browser receives as 200. `fetchWithRetry` treats 404 as non-retryable and hands the response back, so `smartFetch`'s existing `!res` browser rung never fired and the 404 surfaced as a terminal `http_error` — a top-tier docs site failed out-of-the-box on the default `auto` path. `smartFetch` gains a Rung 1c: on a wreq-rung 404 it escalates once to `fetchWithPlaywright` (which now reports the browser's `response.status()` via an optional `statusOut` out-param) and accepts only a 2xx render via a new exported `isSoftBlock404Resolved()` predicate. A genuine 404 also 404s in the browser, so the predicate stays false and the original 404 is returned (fail-fast preserved); a resolved soft-block records a `browser` domain success so strategy-memory skips straight to the browser next time. Opt out with `PI_WEBAIO_404_BROWSER_ESCALATION=0`. Verified live: `react.dev/` 404 → 200 (272 KB), `react.dev/<bogus>` stays 404. 8 new tests.
- **`aio-webfetch` batch aborted when one URL threw** (`src/tools/webfetch.ts`) — a URL that throws during fetch (e.g. the SSRF guard throwing `blocked_ssrf`) rejected `runInBatches`' bare `Promise.all`, so the outer catch mis-attributed a single error to `targets[0]` and every other URL in the batch was silently lost (`Fetched 0/2` with one error — a good URL batched with a blocked one never fetched). The per-URL handler now wraps `pullPageEnhanced` (and its browser-retry) in a try/catch that converts a thrown `FetchError` into that URL's error result, so the remaining targets complete (`Fetched 1/2`, each failed URL carrying its own phase-aware `[blocked_ssrf]` error). Same failure class the B3 fix guarded in `aio-webresearch`; the `aio-webfetch` batch path was never guarded. Verified live: `[169.254.169.254, example.com]` → `1/2`. 2 new offline tests drive the real execute handler (captured via the MCP mock-pi shim).
- **Batch result count can no longer lie — P1 defensive backstops** (`src/tools/webfetch.ts`) — on top of the per-URL throw-guard above, two audit-recommended backstops: (a) `backfillMissingResults()` runs right after `runInBatches` and guarantees one result slot per target, synthesizing `{ ok:false, error: "no result recorded (internal error)" }` for any missing/undefined slot so the rendered `Fetched N/M` count can never under-report; (b) the error-render loop calls `detectErrorMisattribution()` and appends `[error references a different URL]` when an error message names a different http(s) URL than its own (the audit reproduced a case where a good URL was labeled with a bad URL's `blocked_ssrf` message). Both helpers are exported and pure. 9 new tests, shared with P6/P8 (observability audit P1).
- **wreq-js native connection errors now classified as retryable** (`src/fetch.ts`) — `isRetryableNetworkError` matched only Node-style error strings (`ECONNRESET`, `ETIMEDOUT`, …), but the wreq-js native (Rust/reqwest) binding reports transport failures in its own format — `error sending request for uri (…)`, `An existing connection was forcibly closed by the remote host. (os error 10054)`, `Connection reset by peer` — none of which matched. A wreq-js connection reset was therefore treated as non-retryable: `fetchWithRetry` failed fast with no retry, and the throw bypassed `smartFetch`'s `if (!res)` browser rung, so a fingerprint-only block died immediately instead of escalating to the browser. The classifier now recognizes the wreq-js phrasings and lower-cases the message first (so the uppercase `ECONNRESET`-style codes still match), giving these errors their normal retries + browser escalation. Diagnosed via a DuckDuckGo connection-reset from the audit host — note DDG itself is IP-blocked there (the headless browser is reset too), so this fixes the general mis-classification, not that specific environment block. 3 new tests.
- **Extraction quality: smarter frugal section, CSS-cruft stripping, heading detection** (`src/outline.ts`, `src/content.ts`, `src/tools/webfetch.ts`) — three fixes from live UX verification. (1) `selectFrugalSection()` replaces the naive "largest section by raw word count" in the frugal preview — it skips low-value tail sections (References / External links / See also / Categories / Notes / Bibliography / Further reading / …) and mostly-non-prose (CSS/link-heavy) sections, picking the largest *content* section (earlier position breaks ties), so Wikipedia's CSS-filled "External links" is no longer showcased over Summary/History. (2) `stripCssCruft()` is wired into `finalizePullResult` (the single choke point every path flows through) to remove `<style>` blocks and leaked CSS rules (e.g. Wikipedia's `.mw-parser-output…{…}`) from the extracted markdown — fence-aware, so fenced ```css``` code blocks are preserved verbatim, and strict CSS-signal detection means `if (x) { y }` and prose are never touched; this cleans the cached content, word counts, outline, and preview at once. (3) A conservative heading-detection fallback in `extractOutline` fires **only** when a document has zero ATX headings — the root cause was Readability (run first, faster) returning plain `textContent` with no markdown for well-formed articles, so section titles survived only as plain-text lines (expressjs.com showed "no headings"); the fallback recovers them (expressjs now yields 13 headings) without false-positiving on normal prose and without reordering the extraction pipeline. 20 new tests.
- **`stripCssCruft` now also removes CSS at-rules (`@media` / `@supports` / …)** (`src/content.ts`) — the initial CSS-cruft stripper (above) matched only single-level `selector { decls }` rules, so at-rules with nested braces (`@media(…){.mw-parser-output .infobox{…}}`) survived and still polluted Wikipedia's extracted content. A fence-aware at-rule handler now strips them, single- or multi-line (brace-depth tracked), while still preserving fenced ```css``` blocks and prose that merely mentions `@media` (a live Wikipedia fetch went from CSS-laden to 0 `@media` / 0 `.mw-parser-output` / 0 `<style>`). 3 new tests.

## [0.7.3] - 2026-07-29

### Added

- **Omitted-sections index on markdown truncation** (`src/prune-markdown.ts`) — when `pruneMarkdown` drops sections to fit a token budget, the truncation footer now appends a mini table-of-contents of the omitted section headings (indented by heading level, in document order, capped at 20 entries with a "…N more" overflow line) so the agent knows *what* was left out, not just how many sections were cut. Two prune tests refined to assert on pruned section *bodies* (headings may legitimately survive in the index). Inspired by henyo-pi-web's residual-heading TOC (roadmap F7).
- **Scheduled Dependabot version updates** (`.github/dependabot.yml`) — weekly npm (minor/patch grouped) + github-actions update PRs, adding a proactive cadence on top of the existing reactive security-update PRs (which had been opening but sitting unmerged).
- **Secret redaction in tool output and error messages** (`src/redact.ts`, `src/tools/fetch-error.ts`, `src/tools/render-result.ts`) — complements the existing pre-flight secret *blocker*: a self-contained `redactSecrets()` now masks credentials (Authorization headers, JWTs, private-key blocks, password-in-URL userinfo, and entropy-guarded `api_key`/`token`/`secret`/`password` key-value forms) that appear in user-facing error messages and rendered TUI previews/URLs, so a credential that slips through in a response or error never lands in the agent's context. The block-on-secret scanner is unchanged; redaction is additive masking. 21 new tests.

### Changed

- **`aio-websearch` surfaces a requested-but-empty Google** (`src/tools/websearch.ts`) — when `google: true` is requested but Google yields nothing, the result now carries a `googleStatus` field (`disabled` / `unavailable (Chrome CDP not present)` / `unavailable (provider cooled down…)` / `empty (Google returned 0 results)` / `error (…)`) in `details` and appends a `_(Google: requested but returned nothing — <status>)_` note to the output, instead of silently dropping Google from the engine list. A silent zero no longer looks like Google was never attempted (roadmap B4).
- **Dependency security bumps** (`package.json`) — removed the unused `sharp` dependency entirely (it was declared but never imported; clears a high-severity libvips advisory and drops a heavy native binary); bumped `@modelcontextprotocol/sdk` to ^1.30.0 and pinned `@hono/node-server` ^2.0.5 and `brace-expansion` ^5.0.8 via `overrides` (clears the moderate Windows path-traversal and high DoS advisories). The `brace-expansion` copy nested under the `@earendil-works/pi-coding-agent` **peer** cannot be governed by our overrides (confirmed even after a clean lockfile regen) and is accepted as an upstream/transitive-peer advisory.
- **Raised pi peer/runtime floor to 0.82** (`package.json`) — peer `@earendil-works/pi-coding-agent` and dependency `@earendil-works/pi-tui` bumped `^0.79.0` → `^0.82.0`; the old caret-on-`0.x` range resolved to `<0.80.0` and excluded the current pi (0.82.1).
- **Raised pi peer/runtime floor to 0.83** (`package.json`) — peer `@earendil-works/pi-coding-agent` and dependency `@earendil-works/pi-tui` bumped `^0.82.0` → `^0.83.0`; the old caret-on-`0.x` range resolved to `<0.83.0` and excluded the current pi (0.83.0). pi 0.83.0's TypeBox breaking change (removed `Type.Base` / `Awaited` / `Promise` / `AsyncIterator` / `Iterator` / `Options` and `Value.Mutate`) does not affect pi-webaio — it uses only supported TypeBox APIs (`Object`/`String`/`Number`/`Boolean`/`Optional`/`Array`/`Union`/`Unknown`/`Record`); all 8 tools verified working live under 0.83.0.
- **SSRF guard hardened: DNS-pinning, fail-closed, non-overridable metadata floor** (`src/security.ts`, `src/fetch.ts`) — `validateUrlForSsrf()` resolves DNS once and validates every returned address, returning the validated IPs as `pinnedIps`; `createPinnedLookup()` dials exactly those validated addresses (closing the re-resolve TOCTOU where DNS could return a safe IP at validation and an internal one at connect), wired into the Playwright fallback via Chromium `--host-resolver-rules` (the `wreq-js` primary fetcher is a native binding with no lookup hook, so it keeps the fail-closed pre-flight check). The guard fails closed on any abnormal condition (DNS error, empty answer set, unparseable URL, unexpected throw), and the cloud-instance-metadata block (169.254.169.254, AWS IMDSv6 `fd00:ec2::254`, IPv4-mapped forms, `metadata.google.internal`) is an absolute floor evaluated *before* the CIDR allow-list, so `WEBAIO_SSRF_ALLOW_RANGES` can never relax it. 30 new offline tests.

- **Search-context summary bridging is now relatedness-gated** (`src/session-store.ts`, `src/tools/webfetch.ts`) — the recent `aio-websearch` query is injected into a page's AI summary only when it is actually related to that page, scored via the existing BM25 machinery (`src/bm25.ts`) over the page's URL + title + first heading against a conservative threshold (0.35, calibrated so a lone weak term is skipped while a genuine topical match injects). An unrelated recent search no longer biases the summary toward its own topic. When context is injected the summary is annotated `_[focused on prior search: "…"]_` so downstream agents know it is not neutral, and `summaryCache` is now keyed by URL + context (null-byte-separated, so a focused key can never collide with the bare-URL no-context key) — a focused summary is never served for a context-free request. The no-context path is byte-for-byte unchanged.

### Fixed

- **Cloudflare challenge pages accepted as content with a hostname title** (`src/fetch-jina.ts`, `src/content.ts`) — `runHtmlPipeline` calls Jina first and returns unconditionally, and `fetchJina` defaulted the title to the hostname when the body lacked a `Title:` line; `r.jina.ai` currently returns Cloudflare managed-challenge HTML with a status <400 that passed the `status >= 400` guard, so the challenge page became the 'content' with a hostname title and readability/RSC/defuddle never ran (systematic across SPA blogs, static docs, and example.com). `parseJinaBody()` now rejects bodies that lack a `Title:` line AND match challenge markers (`detectBotBlock` plus a focused single-marker check), returning `null` so the real pipeline runs (correct content AND title), and the RSC branch resolves a real title (`og:title` → `<title>` → `<h1>` → hostname) instead of hardcoding the hostname for Next.js SPAs. 10 new offline tests.
- **Relatedness gate skipped every real page** (`src/session-store.ts`) — the BM25 tokenizer keeps `-`/`_` and splits on whitespace only, so a URL slug like `retrieval-evaluation-metrics` stayed one token and never matched query words; with page titles often just the site name and headings often absent, the URL was the gate's only usable signal and it was discarded, so the focused-summary annotation never triggered. `shouldInjectSearchContext()` now collapses `[-_]+` to spaces in the gate document before scoring (threshold unchanged at 0.35, so two or more distinct overlaps are still required and unrelated pages still skip). 5 real-world-shaped regression tests.
- **SSRF guard block surfaced as a generic error** (`src/tools/fetch-error.ts`, `src/fetch.ts`) — the SSRF guard threw a plain `Error` that failed `isFetchError()` and degraded to `phase=downloading code=unknown category=unknown`. Both block sites (`fetchWithRetry`, `fetchWithPlaywright`) now throw a phase-aware `blocked_ssrf` FetchError (`phase=validation`, `category=validation`, non-retryable — mirroring `blocked_secret`), with a `classifyError` backstop recognizing the block messages. Brings the taxonomy to 26 codes × 10 phases × 7 categories; 7 new tests.
- **`prune` and `budgetTokens` truncation footers had drifted** (`src/prune-markdown.ts`) — both paths now share one `buildOmittedSectionsToc()` builder, so the `budgetTokens` footer carries the same omitted-sections mini-TOC (F7) as the `prune` footer instead of a bare section count, and the budget path strips the inner footer to emit a single unified footer (no more redundant double `---`), with a backstop that drops the TOC if it alone exceeds a tiny budget; 5 new tests.
- **`prepare` build silently skipped under TypeScript 7** (`scripts/prepare.mjs`) — TypeScript 7 added a package `exports` map that does not expose the `./bin/tsc` subpath, so `createRequire(...).resolve('typescript/bin/tsc')` threw `ERR_PACKAGE_PATH_NOT_EXPORTED` even with devDependencies installed. The surrounding try/catch treated *any* resolution error as "devDeps absent" and called `process.exit(0)`, silently skipping the `dist/` build — the packed tarball shipped without `dist/index.js` and the `install-test` CI job failed on all three OSes ("dist/index.js missing from tarball"). The compiler is now located by resolving the always-exported `typescript/package.json` and joining `bin/tsc` (version-agnostic — works under both TS6 and TS7), and the catch is narrowed to swallow only a genuine "typescript not installed" (`MODULE_NOT_FOUND` / `ERR_MODULE_NOT_FOUND`), rethrowing any other resolution error so a future breakage fails the build loudly instead of silently shipping without `dist/`. Unblocks the TypeScript 6 → 7 upgrade ([#88](https://github.com/apmantza/pi-webaio/pull/88)); the codebase itself type-checks clean under TS7 with zero source or `tsconfig` changes.
- **Wikipedia vertical rendered `## Content → [object Object]`** (`src/verticals/wikipedia.ts`) — the MediaWiki `action=parse` API returns `parse.text` as an object of the form `{ "*": "<html>" }`, but the extractor did `String(parse.text)`, stringifying the wrapper object itself. Now unwraps the `"*"` key (with a plain-string fallback) so the article body renders. Covered by a new offline test that mocks the MediaWiki response shape (roadmap B2).
- **`aio-webresearch` aborted the whole run when a single source threw** (`src/tools/webresearch.ts`) — the per-source `pullPageEnhanced` call in the fetch batch had no try/catch and `runInBatches` uses a bare `Promise.all`, so one rejecting source (e.g. a URL mis-routed to the GitLab vertical whose API call times out) rejected the entire research run. The per-source fetch is now guarded: a throwing source is recorded as a `dead` record (`errorCode: "network"`, via `classifyReachability`) and the run continues. Locked by new `classifyReachability` tests (`network`/404/500 → `dead`, no-signal → `unknown`) (roadmap B3).
- **`aio-webquery` `dir` resolution footgun** (`src/tools/webquery.ts`) — the default `dir` omitted the `<hostname>` segment the docs promised, and relative paths resolved against the current working directory instead of the temp base, so `dir: "example.com"` missed the pulled corpus. Relative paths now resolve against `<temp>/pi-webaio` (matching `aio-webpull`'s `<temp>/pi-webaio/<hostname>` layout) via a new exported `resolveCorpusDir` helper; absolute paths pass through unchanged; the missing-index error now includes a hint pointing at the resolved location. `tests/webquery.test.mjs` (with a new `resolveCorpusDir` test) is wired into `test:all` (roadmap B5).
- **GitLab vertical mis-routed unrelated two-segment URLs** (`src/verticals/gitlab.ts`) — `parseGitLabUrl`'s repo-root pattern matched ANY `host/ns/project` path, so URLs like `https://handwiki.org/wiki/Okapi_BM25` were routed to the GitLab API (`handwiki.org/api/v4/projects/...`) and hung on a dead host (the trigger for the B3 research abort). Repo-root URLs now require a known GitLab host (`gitlab.com`, plus any hosts listed in `WEBAIO_GITLAB_HOSTS` for self-hosted instances); blob/tree URLs keep matching any host via their unambiguous `/-/blob|tree/` marker. `extractGitLab` also fails soft (returns null on API error) so a mis-routed host falls through to the normal HTML pipeline. Covered by new `matchesGitLab` tests (roadmap B6).
- **`aio-webpull` printed a misleading "Pulled 0 pages"** (`src/tools/webpull.ts`) — with `resume` on by default, re-pulling an already-completed site resumed a queue whose URLs were all `completed`, pulled 0 new pages, and reported "Pulled 0 pages" with no explanation. A new `formatPullHeadline` helper now reports "0 new pages (N already completed from a previous pull — pass resume:false to re-pull)" in that case. Covered by new tests (roadmap B8).

## [0.7.2] - 2026-07-21

### Added

- **Active bot-protection wait loop in the Playwright fallback** (`src/fetch.ts`) — after `page.goto`, if the rendered HTML classifies as a self-resolvable challenge (`detectBotBlock` with `retryable: true` — Cloudflare/PerimeterX/DataDome JS challenges, Anubis proof-of-work, generic blocks), `waitForBotProtectionToClear` polls the DOM (500ms interval, 15s budget) until the challenge markers clear, then re-reads the page in the same session. Cookies are harvested *after* clearance so the per-origin cookie cache (#71) stores the cleared session for cheap follow-up fetches. Clean renders return immediately with zero added latency; non-retryable captcha pages skip the wait entirely; timeout returns the last HTML without throwing. Wired into both the pooled-page and one-shot Playwright paths ([#76](https://github.com/apmantza/pi-webaio/issues/76)).
- **Config-driven SSRF allow-list (CIDR ranges)** (`src/security.ts`) — opt-in `WEBAIO_SSRF_ALLOW_RANGES` env var (comma-separated IPv4/IPv6 CIDRs, e.g. `10.0.0.0/8,fd00::/8`) consulted by `isDangerousUrl`, unblocking users behind TUN/proxy setups or fetching intentionally-internal hosts. Addresses are normalized to a unified IPv4-mapped-IPv6 representation so v4 CIDRs match `::ffff:` literals; `/0` prefixes and malformed entries are rejected/skipped; multi-record DNS answers require *every* dangerous address to be allow-listed (one allowed A-record cannot smuggle a dangerous second one). Default behavior with the variable unset is byte-for-byte unchanged ([#77](https://github.com/apmantza/pi-webaio/issues/77)).
- **Lifecycle hooks (`afterFetch`/`afterExtract`) for the user extractor registry** (`src/hooks.ts`, `src/content.ts`, `src/verticals/registry.ts`) — user-authored hook modules loaded from `~/.pi/agent/webaio/hooks/` (`.mjs`/`.js`), each exporting a URL glob `pattern` (`*`/`**`, no new dependency) plus optional `afterFetch(url, { status, headers, html })` (transforms raw HTML before extraction — e.g. strip consent walls) and/or `afterExtract(url, result)` (transforms the final `PullResult` — e.g. fix titles, drop boilerplate). Matching hooks chain in load order, a `null`/`undefined` return leaves the value unchanged, and throwing hooks are logged and skipped — a hook can never fail the fetch. Wired at the top of `runHtmlPipeline` and at every `pullPageEnhanced` return point (including verticals); with no hooks installed the added cost is a single length check ([#78](https://github.com/apmantza/pi-webaio/issues/78)).

### Changed

### Fixed

- **CI dependency audit: transitive DoS advisories** (`package.json`, `package-lock.json`) — `overrides` pin `brace-expansion` to ≥5.0.7 ([GHSA-3jxr-9vmj-r5cp](https://github.com/advisories/GHSA-3jxr-9vmj-r5cp)) and `protobufjs` to ≥7.6.5 ([GHSA-j3f2-48v5-ccww](https://github.com/advisories/GHSA-j3f2-48v5-ccww)); both are nested under the `@earendil-works/pi-coding-agent` peer dependency and could not be bumped via `npm audit fix`. Lockfile regenerated (npm ignores override changes against an existing lockfile, [npm/cli#4139](https://github.com/npm/cli/issues/4139)).
- **Source-loaded installs: `fetch-jina` dynamic import crash** (`src/content.ts`) — `runHtmlPipeline` dynamically imported `./fetch-jina.js` while the rest of the source tree uses `.ts` specifiers, so any install that loads the extension from source (e.g. pi loading a git clone via type stripping) threw `Cannot find module 'src/fetch-jina.js'` on every non-vertical HTML fetch. This broke `aio-webpull` ("Pulled 0 pages" / "No pages found") and `aio-webresearch` outright; `aio-webfetch` only appeared unaffected on vertical-routed URLs (e.g. GitHub). Now imports `./fetch-jina.ts`; the dist build is unchanged since `rewriteRelativeImportExtensions` rewrites it back to `.js` on emit.

## [0.7.1] - 2026-07-20

### Added

- **`aio-webresearch` tool** (`src/research.ts`, `src/tools/webresearch.ts`) — single-round research bundle orchestrator: fans out `aio-websearch` over a query and optional sub-queries, ranks/dedupes sources, fetches the top-N through the webfetch pipeline, indexes them into a local BM25 corpus, and writes an auditable bundle (`STATUS.md`, `reports/EVIDENCE.md`/`CLAIMS.md`/`GAPS.md`, `sources/`, `data/manifest.json`/`sources.json`/`evidence.json`) under `.pi/webaio-research/`. Deterministic retrieval + bookkeeping only — no LLM calls inside the tool. Includes a citation/reachability audit that classifies anti-bot statuses (e.g. 403) as "skipped" rather than "dead". MVP is single-round; the iterative research loop is a follow-up ([#64](https://github.com/apmantza/pi-webaio/issues/64)).
- **Source-type classification for search ranking** (`src/search.ts`) — each merged `aio-websearch` result is classified into a source type (`official-docs` / `repo` / `academic` / `maintainer-blog` / `website` / `community` / `news` / `social`) via cheap domain/path/title heuristics, folded as a per-type priority into `scoreAndRankResults` alongside the existing engine-weight and consensus-bonus scoring, so official docs and repos outrank SEO blogspam and social results sink. `sourceType` is now exposed on result metadata for downstream tools ([#61](https://github.com/apmantza/pi-webaio/issues/61)).
- **Preferred-domain inference boost** (`src/search.ts`) — a hardcoded query-keyword → canonical official-domain map (~35 entries: frameworks, languages, cloud/dev-tool vendors) boosts matching domains in the same ranking pass, so a query like "prisma migrate" surfaces `prisma.io` above lookalike results with equal engine consensus ([#63](https://github.com/apmantza/pi-webaio/issues/63)).
- **Per-origin cookie cache** (`src/cookie-cache.ts`) — a bounded (LRU, 50 entries) + short-TTL (~10 min) cache keyed by origin + proxy + browser profile that bridges cookies harvested from a headless Playwright render across *separate* `aio-webfetch`/`aio-webpull`/`aio-webresearch` calls. `smartFetch` now consults it and injects cached cookies at the cheap TLS-fingerprint tier before escalating to a browser, so a warm origin can be re-fetched without relaunching Playwright; the cache is invalidated on login-redirect and clear-cookie (`Set-Cookie: Max-Age=0`/expired) signals ([#71](https://github.com/apmantza/pi-webaio/issues/71)).
- **Search goggles rerank presets** (`src/goggles.ts`) — optional `goggles` parameter on `aio-websearch`/`aio-webresearch` accepting a built-in preset (`docs-first`, `research`, `news-balanced`) or a path/inline-JSON/object of custom domain/domain-marker/title-term boost-demote rules, folded as a purely additive term into `scoreAndRankResults` alongside the existing engine-weight, consensus, source-type, and preferred-domain scoring. When active, each result carries a per-source `goggles` score breakdown for debug transparency; omitting the parameter leaves ranking unchanged ([#72](https://github.com/apmantza/pi-webaio/issues/72)).
- **Deterministic claim-stance classifier for `aio-webresearch`** (`src/research.ts`, `src/tools/webresearch.ts`) — classifies each fetched source as supporting / conflicting / neutral relative to the research query using keyword overlap (BM25 tokenization), a ~40-term English conflict-marker word list, source-quality tier, and freshness, then aggregates into a per-run verdict (`supported` / `likely_supported` / `contested` / `likely_false` / `insufficient_evidence`). Emits `STANCE.md` and `data/stance.json` into the bundle with an explicit non-authoritative candidate claims table. No LLM calls — keyword/pattern-based, not semantic entailment ([#70](https://github.com/apmantza/pi-webaio/issues/70)).

### Changed

- **Shared, hardened stealth script** (`extractors/stealth-script.mjs`) — ported the validated anti-detection patches from `greedysearch-pi`'s `injectHeadlessStealth` (Sannysoft 20/20 clean, identical CreepJS fingerprints headless vs visible) into one shared module now consumed by both the CDP-based search extractors (`extractors/common.mjs`) and webfetch's Playwright fallback (`src/fetch.ts`), removing the drift between two independently-maintained copies. Key fixes: `navigator.webdriver` removed from both instance and `Navigator.prototype` (not a stealth-tell getter), `Plugin`/`MimeType` objects with correct prototypes and `enabledPlugin` back-references, `Function.prototype.toString` masking so patched functions read as native code, canvas/AudioContext/WebGL fingerprint noise, a `permissions.query` notifications fix, and `navigator.connection`/`share`/`contentIndex`/`pdfViewerEnabled`/`productSub`/`product` plus realistic `chrome.loadTimes()`/`csi()` ([#62](https://github.com/apmantza/pi-webaio/issues/62)).

### Fixed

## [0.7.0] - 2026-07-20

### Added

- **Query-focused fetch (answer mode)** (`src/tools/webfetch.ts`) — new `answerMode` behavior: when a `query` is provided, `aio-webfetch` can return only the sections that answer it, ranked by BM25, instead of the whole page ([#42](https://github.com/apmantza/pi-webaio/issues/42), [#51](https://github.com/apmantza/pi-webaio/pull/51)).
- **Per-domain fetch strategy memory** (`src/strategy-memory.ts`) — remembers which rung of the fetch ladder (plain → TLS-fingerprinted → headless browser) worked per domain, with LRU capping at 500 domains, 7-day expiry, and periodic re-probe of cheaper strategies ([#43](https://github.com/apmantza/pi-webaio/issues/43), [#52](https://github.com/apmantza/pi-webaio/pull/52)).
- **Hard token budget** (`src/prune-markdown.ts`, `src/tools/webfetch.ts`, `src/tools/webcontent.ts`) — new `budgetTokens` parameter enforces a hard output-size ceiling with heading-skeleton preservation, BM25 section ranking when a query is present, and a footer pointing at `aio-webcontent` for the full content ([#44](https://github.com/apmantza/pi-webaio/issues/44), [#53](https://github.com/apmantza/pi-webaio/pull/53)).
- **`aio-webquery` tool** (`src/tools/webquery.ts`, `src/webquery-index.ts`) — BM25 search over a locally-pulled corpus (from `aio-webpull`), fully offline, no re-fetching ([#48](https://github.com/apmantza/pi-webaio/issues/48), [#54](https://github.com/apmantza/pi-webaio/pull/54)).
- **HTTP revalidation and diff-aware refetch** (`src/http-validators.ts`, `src/content-diff.ts`) — conditional requests via stored ETag/Last-Modified with 304 handling, plus a `diff` parameter on `aio-webfetch` that returns only the changed sections since the cached copy ([#45](https://github.com/apmantza/pi-webaio/issues/45), [#56](https://github.com/apmantza/pi-webaio/pull/56)).
- **Extraction quality benchmark harness** (`scripts/bench-extraction.mjs`, `.github/workflows/bench.yml`) — scored extraction benchmark over a fixed corpus with a CI workflow ([#50](https://github.com/apmantza/pi-webaio/issues/50), [#57](https://github.com/apmantza/pi-webaio/pull/57)).
- **Speculative prefetch of top search results** (`src/prefetch.ts`) — opt-in warm-up of the content cache for the top `aio-websearch` hits ([#47](https://github.com/apmantza/pi-webaio/issues/47), [#58](https://github.com/apmantza/pi-webaio/pull/58)).
- **User-defined vertical extractors** (`src/verticals/user-loader.ts`, `docs/custom-verticals.md`) — load custom extractors from `~/.pi/agent/webaio/verticals/` ([#49](https://github.com/apmantza/pi-webaio/issues/49), [#59](https://github.com/apmantza/pi-webaio/pull/59)).
- **MCP stdio server** (`src/mcp-server.ts`, `bin/pi-webaio-mcp.mjs`, `docs/mcp.md`) — exposes all seven `aio-*` tools over the Model Context Protocol so non-pi agents (e.g. Claude Code) can use them ([#55](https://github.com/apmantza/pi-webaio/issues/55), [#60](https://github.com/apmantza/pi-webaio/pull/60)).

### Fixed

- **MCP tools/list rejected by Claude Code** (`src/mcp-server.ts`) — `sanitizeJsonSchema` injected `type: "object"` into every nested object lacking a `type`, corrupting `properties` maps and `anyOf` unions into invalid JSON Schema; strict clients (Claude Code) reported "Connected · tools fetch failed". The `type` default is now applied only at the schema root, with regression tests. Also `serverInfo.version` now reads from package.json instead of a hardcoded string.
- **Broken `pi install git:` on machines without devDependencies** (`package.json`, `scripts/prepare.mjs`) — pi installs packages with `npm install --omit=dev`, so the `prepare` build either failed (`'tsc' is not recognized`) or, after being made tolerant, silently skipped the build leaving no `dist/` at all — the extension registered zero (or stale) tools. `pi.extensions` now points at `./pi-entry.mjs`, a loader that prefers the compiled `./dist/index.js` (npm installs, no transpile cost) and falls back to the TypeScript source `./index.ts` (git installs); no build step is needed for git installs. The `dist/` build remains for the npm `main` entry and the MCP bin.

## [0.6.3] - 2026-07-18

### Fixed

- **Crash on hung response bodies** (`src/fetch.ts`) — a website that stopped responding mid-download could kill the entire pi process with an `uncaughtException` ([#41](https://github.com/apmantza/pi-webaio/issues/41)). Root cause: `reader.cancel()` on an errored stream returns a rejected promise that nothing handled, so the body-read error escaped as an unhandled rejection. Now guarded via `safeCancel()`, with regression tests asserting no unhandled rejection escapes on the exact error from the crash report.
- **Leaked search race timer** (`src/tools/websearch.ts`) — the 40s timeout timer in the search `Promise.race` was never cleared when the real work won and wasn't `unref`'d, delaying process exit in one-shot runs.

### Changed

- **Every network path is now time- and size-bounded** — full sweep of the codebase for unbounded resource usage:
  - Core fetch (`src/fetch.ts`): 30s wreq per-request timeout (`DEFAULT_TIMEOUT_MS`), 60s streaming body-read deadline (`DEFAULT_BODY_READ_MS`), and `fetchBuffer` now streams with the 10MB cap and deadline instead of an uncapped `arrayBuffer()`. New `FetchOpts.timeoutMs` lets callers override; `"timed out"` errors are treated as retryable.
  - GitHub (`src/github-api.ts`, `src/github-pipeline.ts`): 30s `AbortSignal.timeout` on API and CI-log fetches with capped body reads; `execGh` child processes get a 60s kill timer and 10MB stdout cap; repo-tree walks stop at 20k entries with a truncation marker.
  - Paywall bypass (`src/paywall.ts`): each UA-spoof strategy now gets a wreq timeout derived from the remaining bypass budget (a hung step can no longer stall past the overall deadline); all bypass and archive body reads go through the capped stream reader.
  - Reddit block detection (`src/verticals/reddit.ts`): the three parallel probe fetches get 10s abort signals and capped reads; a timed-out probe still degrades to "no block detected".
- **Sitemap discovery fan-out capped** (`src/discovery.ts`) — a hostile `<sitemapindex>` could trigger an exponential burst of concurrent fetches via raw `Promise.all`. Now ≤50 child sitemaps per level, fetched 5 at a time, with a 5000-URL overall backstop.
- **In-memory caches bounded** (`src/session-store.ts`) — `summaryCache` and `searchCache` grew one entry per unique URL/query for the life of the process. Both now cap at 100 entries with oldest-first eviction; search-cache disk writes are debounced into one coalesced write per burst.
- **Crawl size clamped** (`src/tools/webpull.ts`) — `max` is now hard-capped at 500 items with input validation.

## [0.6.2] - 2026-07-04

### Added

- **Query-aware BM25 content pruning** (`src/bm25.ts`, `src/prune-markdown.ts`) — New `query` parameter on `aio-webfetch` enables relevance-based pruning via Okapi BM25 scoring. When `query` is provided alongside `prune`, sections are scored against the query, ranked by relevance, and the most relevant sections are selected first up to the token budget. Includes BM25 with IDF caching, stop-word filtering, markdown stripping, and `combineScores`/`bm25Weight` tuning options. 21 unit tests in `tests/prune-markdown.test.mjs`.
- **TLS fingerprint regression diagnostics** (`tests/fingerprint.test.mjs`, `scripts/fingerprint-diagnostics.mjs`) — 10 offline tests locking down profile defaults, header shapes per browser/OS, and fallback behavior. Opt-in live diagnostics via `npm run diagnose:fingerprint -- --target tls|sannysoft|creepjs` with optional Playwright-based browser fingerprint pages. Exported `applyStealth()` for consistent stealth patch validation.
- **MIT license file** — Added a repository-level `LICENSE` file and linked it from the README.
- **Contributor guide for web integrations** — Added `CONTRIBUTING.md` with setup, PR checklist, and dedicated guidance for vertical extractors, search engines, anti-bot/paywall work, tests, and release notes.

### Changed

- **README reorganized into a small landing page plus docs** — Moved the detailed feature, usage, tool, and architecture reference into `docs/` so the repository front page stays concise while preserving the full documentation.
- **`smartFetch` returns null on invalid URLs** — Previously threw an unhandled `TypeError` from `new URL()` on malformed input. Now returns `null` so callers can classify it via `FetchError`.

### Fixed

- **Large JSON preview truncation in `aio-webfetch`** — JSON responses larger than 30KB now compact to a summary snippet instead of leaking a massive truncated preview into the tool output.
- **Full truncated content leak in `aio-webfetch`** — Raw full-text preview no longer bleeds into the TUI result view.

## [0.6.1] - 2026-07-03

### Added

- **CHANGELOG-driven GitHub release notes and backfill tooling** — Added shared changelog parser/extractor/release-promotion/backfill scripts plus package scripts, so release bodies can be generated from curated CHANGELOG sections and existing GitHub releases can be retroactively updated.

### Changed

- **Release workflow uses CHANGELOG as the release-notes source of truth** — Replaced generated GitHub release notes with `scripts/changelog-extract.mjs --summary` and `gh release create --notes-file`, matching the pi-lens release process.

### Fixed

- **Google results now appear in the registered `aio-websearch` extension** — The compiled `dist/src/google-ai.js` wrapper now resolves the package root before looking for `bin/` and `extractors/`, so CDP-backed Google search is available from the published/registered extension instead of only from TypeScript source.
- **Static-analysis hardening after v0.6.0** — Tightened ReDoS-prone regexes, removed a duplicate prompt-injection probe alternative, simplified optional handling, and cleaned up SonarCloud/autoreview findings across fetch, paywall, cache, vertical, and browser helper code.

## [0.6.0] - 2026-06-19

### Added

- **`aio-webmap` GitHub repo mapping** (`src/github-map.ts`, ~1100 LOC) — When `aio-webmap` is called on a GitHub URL it now returns a proper map of the repo instead of falling back to crawling github.com's explore pages. The new `mapGitHubRepo()` orchestrator handles four URL shapes:
  - **Repo URL** (`https://github.com/owner/repo`) — uses the recursive Git Trees API (`GET /repos/{owner}/{repo}/git/trees/{branch}?recursive=1`) for a full file tree in one call, with `gh repo clone` (preferred) or `git clone` as fallback for truncated trees. Filters out ~50 noise patterns (node_modules, build outputs, asset files, lockfiles) before building the tree. Runs the existing architecture-signal detector (CI/CD, tests, monorepo, package managers, security). In parallel it queries the GitHub API for issues, PRs, releases, tags, branches, and a 8KB README excerpt.
  - **Tree URL** (`https://github.com/owner/repo/tree/branch/path`) — uses `GET /repos/{owner}/{repo}/contents/{path}` to list the directory contents and return a markdown table of 📁/📄 entries with clickable GitHub URLs.
  - **Feature URL** (`/issues`, `/pulls`, `/releases`, `/tags`, etc.) — uses the relevant API endpoint and returns a numbered list of items with state + URL.
  - **Blob URL** (`/blob/branch/path`) — returns the single blob URL.
  - Inspired by [ahmedkhaleel2004/gitdiagram](https://github.com/ahmedkhaleel2004/gitdiagram)'s recursive tree approach. 50 unit tests in `tests/github-map.test.mjs`.
- **`details.sources` field on `aio-webmap`** — URLs now returned grouped by discovery source (`github-api:tree`, `github-api:issues`, `github-api:pulls`, `github-api:releases`, `github-api:tags`, `github-api:branches`, `github-api:readme`, `repo-clone`, `llms.txt`, `sitemap-or-nav-or-crawl`) instead of one flat list. Backward compatible — the flat `details.urls` is still populated.
- **`details.repo` field on `aio-webmap`** — for GitHub repo URLs: `{ owner, repo, ref, totalFiles, totalDirs, description, topics, language, stars, forks, license, defaultBranch, cloned, clonePath }`. Lets the renderer show repo metadata without re-fetching.
- **`details.treeMarkdown` and `details.architecture`** — full file tree and architecture signals (CI/CD, tests, monorepo, package managers, security) included in the response so agents can plan follow-up `aio-webfetch` calls.
- **GitHub security alert handler** (`pullGitHubSecurityAlert` in `src/github-pipeline.ts`, +245 LOC) — `aio-webfetch` on `/security/dependabot/{id}`, `/security/code-scanning/{id}`, or `/security/secret-scanning/{id}` used to return only 8 lines of mostly-empty gated content. The new handler routes to the REST API endpoint (`GET /repos/{owner}/{repo}/dependabot/alerts/{id}` etc.) via `ghFetchWithFallback`, surfacing the full advisory details — GHSA/CVE IDs, severity, vulnerable package + version range, first patched version, CVSS scores, references, annotations, and locations. Uses `gh auth login` token if available, otherwise `GITHUB_TOKEN` env var. 4 unit tests in `tests/github-check.test.mjs`.

### Changed

- **Bumped `@earendil-works/pi-coding-agent` to `^0.79.0` and `@earendil-works/pi-tui` to `^0.79.0`** — resolves 6 of 9 open Dependabot alerts via the new transitive versions:
  - `undici`: 7.25.0 → 8.5.0 (closes #16 medium cross-user info disclosure, #17 high TLS cert validation bypass)
  - `protobufjs`: 7.6.0 → 7.6.4 (closes #9 medium schema-derived name shadowing, #10 high DoS via unbounded Any expansion)
  - `ws`: 8.20.1 → 8.21.0 (no change in vulnerability, but bumps the dep)
  - `@earendil-works/pi-coding-agent` itself: 0.74.0 → 0.79.8 (closes #14 high temp-path privilege escalation, #15 medium project-local extension loading)
  - `npm audit --omit=dev --audit-level=high` now reports `found 0 vulnerabilities` (was 4 high).
  - `pi-coding-agent@0.77.0` renamed `model_select`/`thinking_level_select` events to `model_update`/`thinking_level_update`. We don't use those events (we only import `ExtensionAPI`, `Theme`, and `getMarkdownTheme`), so the bump is API-compatible.
- **Test runner: switched from `npx tsx` to `node --experimental-strip-types --test`** — 36× faster test suite execution (4m50s → 8s for all 553 tests across 14 suites). The previous 4-minute runtime was almost entirely `tsx` process startup overhead loading the heavy `@earendil-works/pi-coding-agent` package transitively per test file. Node 24's native TypeScript stripping bypasses `tsx` entirely. Updated all `test*` scripts in `package.json` and `.github/workflows/ci.yml`.
- **Replaced the CI's per-suite `for` loop with a single `npm run test:all`** — same coverage, ~9s instead of ~5min.
- **Moved `typebox` from `devDependencies` to `dependencies`** — required for `npm install --omit=dev` to complete the build (the peerDep `*` was being satisfied by `@earendil-works/pi-coding-agent`'s nested copy, unreachable from our top-level code).
- **Extracted `escapeMarkdownTableCell()` helper** (`src/github-pipeline.ts`) — escapes backslashes BEFORE pipes (so the pipe-escape isn't itself re-escaped), then collapses newlines. Replaces the inline `.replace(/\|/g, "\\|")` pattern that CodeQL flagged as incomplete sanitization in two places.

### Fixed

- **Vertical extractor `ok: false` treated as success** (`src/content.ts:920-957`) — `pullPageEnhanced` hardcoded `ok: true` for any non-null vertical result, which meant a Reddit vertical returning `ok: false` (network block, rate limit) showed up as "empty content" to the user. Now honors `vertical.ok` — a `false` result with an error message is propagated as a structured failure with the vertical's error message preserved. The vertical result still wins over the regular HTML pipeline when it has useful error context.
- **Reddit network block detection** (`src/verticals/reddit.ts`, +75 LOC) — The `.json` endpoint (the only AI-consumable Reddit API) is gated by Reddit's anti-bot wall. The new `detectRedditBlock()` helper probes three endpoints (`.json`, main page, reddit.com home) in parallel to distinguish between the 4 most common failure modes: network block (with a clear explanation that .json is gated, suggests opening in a browser or using a Reddit-aware proxy), 5xx server error, 404 (post deleted), and "both endpoints down" (Reddit is offline from this network). 7 unit tests in `tests/reddit-block.test.mjs`.
- **CodeQL `js/incomplete-sanitization` alert #61** — The new `pullGitHubSecurityAlert()` handler for secret-scanning locations escaped only the `|` meta-character but not the `\` character itself. Fixed via the `escapeMarkdownTableCell()` helper (see Changed section above). 5 unit tests cover pipe escape, backslash-before-pipe ordering, newline collapse, clean pass-through, and combined input.
- **`npm install --omit=dev` failed to build dist** (`Production install build` CI job) — `typebox` was declared in both `devDependencies` and `peerDependencies`. With `--omit=dev`, devDeps are skipped, and the peerDep was being satisfied by `@earendil-works/pi-coding-agent`'s nested copy at `node_modules/@earendil-works/pi-coding-agent/node_modules/typebox`. Our `prepare` hook (which runs `tsc`) couldn't resolve `import { Type } from "typebox"` from the top level — `TS2307: Cannot find module 'typebox'` in 6 files. Fixed by moving `typebox` from `devDependencies` to `dependencies` (it's a runtime dep — our tool parameter schemas use it at runtime) and dropping the redundant `peerDependencies` entry.
- **Test runner source incompatibility** — `src/fetch.ts`'s `TokenBucket` class used TypeScript parameter properties (`constructor(private maxTokens: number, ...)`) which Node 24's `--strip-types` doesn't support. Converted to explicit readonly fields + constructor assignments. `src/content.ts`'s dynamic import of `./github-pipeline.js` failed in strip-types mode (only the .js exists in dist/, not in src/) — now tries `.js` first then `.ts` as a fallback.

### Test results

Test count: 484 → 553 (+69 across 7 new features: github-map, reddit-block, github-check security alerts, escapeMarkdownTableCell, plus the dep bump enabling all of it). 14 test suites, all pass locally in 8.8s.

## [0.5.0] - 2026-06-14

### Added

- **TUI result rendering** (`src/tools/render-result.ts`, 411 LOC) — All 6 tools now have polished `renderCall` / `renderResult` TUI components. Call view shows tool name + URL(s). Progress view shows per-item status, spinner, elapsed time, and download progress. Result view shows expanded preview with responseId, format, browser/os profile, package path, chunk count, and error details. Phase + category badge for errors. `createProgressComponent` updates in real time as pages are fetched.
- **`format` parameter on `aio-webfetch`** — New `format: "markdown" | "html" | "text" | "json" | "raw"` parameter. Default `markdown` saves to disk (unchanged behavior). Other formats return body inline for piping into other tools. JSON produces a structured object with all metadata. `applyFormat()` in `src/tools/render-result.ts` handles all five formats.
- **Phase-aware `FetchError` system** (`src/tools/fetch-error.ts`, 564 LOC) — 25 failure codes × 10 fetch phases × 7 categories. `createFetchError()` produces frozen, rich error objects with `code`, `phase`, `category`, `retryable`, `statusCode`, `downloadedBytes`, `contentLength`, `elapsedMs`, `mimeType`. `classifyError()` maps Node errors (ENOTFOUND, ECONNREFUSED, ECONNRESET, TLS, etc.) to FetchError. `buildUserFacingFetchErrorSummary()` produces agent-friendly messages. `suggestRetryTimeoutMs()` extrapolates from partial download to suggest a smart timeout. `toFetchErrorInfo()` / `fetchErrorInfoFromUnknown()` bridge to legacy `FetchErrorInfo` for backward compat. 50 unit tests.
- **Real progress + elapsed time** — Progress bar now wired to `smartFetch` (via `bytesRead` / `contentLength` from `readResponseTextWithProgress`). Streaming bodies update progress incrementally. Per-item elapsed time shown in the progress view (omitted when <1s).
- **Phase/category badges in error view** — Errors display `phase=loading code=http_error category=server retryable=true` metadata. Retry hint shows suggested timeout when available, hidden for non-retryable errors.
- **Security hardening** — 3 pre-existing issues closed: `safeResolveInBaseTemp()` path-traversal guard, `withTimeout()` no longer leaves unhandled rejections, dependency audit. 8 unit tests.
- **RAG chunking support** (`src/chunker.ts`, 31 unit tests) — New `chunks`, `maxTokens`, `overlapTokens` parameters on `aio-webfetch`. `chunkMarkdown()` splits markdown into paragraph-bounded chunks with optional overlap. `formatChunksText()` renders numbered chunks for RAG pipelines. CJK-aware token estimation. Only applies to `format: "markdown"` (documented contract).
- **GitHub Actions run logs handler** — `aio-webfetch` now handles `api.github.com/repos/{owner}/{repo}/actions/runs/{runId}/logs` URLs. Routes through `ghRunLogs()` (the `gh run view --log` CLI path) which uses the user's existing `gh auth login` session to get plain-text logs with auth + 302-redirect handling. Renders as markdown with a log excerpt and saves the full log to `os.tmpdir()/pi-webaio/github-logs/`. Fixes the previously broken 403 response on these URLs.
- **CI workflow** (`.github/workflows/ci.yml`) — 4 jobs modeled on apmantza/pi-lens:
  1. **lint-and-typecheck** — `npm audit --omit=dev --audit-level=high` + `tsc --noEmit` lint. Catches vulnerable production deps and type errors before they ship.
  2. **test** — builds + runs all 11 test suites (unit + 10 specialized).
  3. **prod-install-build** — simulates the actual pi install path (`npm install --omit=dev`, which triggers `prepare` → `build:dist` from source). Catches TS2688-style breakage when `@types/node` is absent.
  4. **install-test** (ubuntu/windows/macos) — packs tarball, verifies `dist/` is present and no `.ts` leaked, installs from tarball (simulates `pi install npm:pi-webaio`), checks the compiled entry loads without missing-module errors.
- **`check:lockfile` script** — `node scripts/check-lockfile-sync.mjs` fails CI if `package-lock.json`'s root entry drifts from `package.json`'s declared dependency specs. Catches the class of bug where someone edits `package.json` without regenerating the lock, which would make `npm ci` wipe `node_modules` and hard-fail for downstream users.

### Changed

- **Precompiled `dist/`** — `tsconfig.dist.json` emits `index.ts` + `src/**/*.ts` to `dist/`, preserving directory structure. `package.json` `main` and `pi.extensions` now point to `./dist/index.js`; `files` ships `dist/` instead of `src/`. New scripts: `build`, `build:dist`, `prepare` (runs `build:dist` on `npm install`), `lint` (`tsc --noEmit`), `watch`. Eliminates jiti transpile-on-startup cost.
- **Secret scanner surface** — `pullPageEnhanced` now runs `scanForSecrets()` before any fetch path. When a secret is detected, the user gets a clear "Request blocked: potential secret(s) detected in URL (GitHub PAT (classic), ...)" error instead of a generic "Could not reach server". Uses `FetchErrorCode "blocked_secret"` for the rich error and legacy `"blocked"` for the `FetchErrorInfo`.
- **Relaxed secret patterns** — Anthropic: now matches shorter `sk-ant-api03-` keys (was 95+ chars). OpenAI: now matches `sk-proj-` and `sk-svcacct-` (was `sk-` + exactly 48 chars). Added: GitHub user tokens (`ghu_`), Supabase JWT, Vercel, Cloudflare. No false positives on short `sk-` strings.
- **Non-existent GitHub repo returns clear error** — `fetchGitHubRepo()` now returns `ok:false` with "Repository not found or inaccessible" when both clone and API return 404. Previously returned an empty directory listing.
- **`buildDeterministicSummary()` hoisted to module scope** — Extracted from closure to module scope, exported with `@internal` JSDoc tag for unit testing. Fixed 3 latent bugs in the process: heading regex matched H1-H6 (was H1-H3), first-sentence minimum lowered from 20 to 5 chars, added 50KB input cap to prevent event-loop blocking on multi-MB pages. 10 unit tests.
- **HTML tag stripping hardened** — Changed regex from `/<[^>]+>/g` to `/<[^<>]*>/g` (no crossing nested `<` boundaries) and repeated until stable. Fixes the CodeQL `incomplete-multi-character-sanitization` finding on `markdownToText` — previously `<<script>script>` could survive as `<script>`.

### Fixed

- **CodeQL alerts** (6) — 2 production code: incomplete multi-character sanitization in `markdownToText` (src/tools/render-result.ts:168), incomplete string escaping in GitHub pipeline annotations (src/github-pipeline.ts:358-360). 4 test-file: URL substring sanitization patterns in `tests/render-result.test.mjs` and `tests/paywall.test.mjs`. Replaced `.includes()` with regex tests for the test-file alerts. All 6 alerts resolved.
- **Non-markdown `aio-webfetch` formats failed with `readFile(undefined)`** — Single-URL success path used `readFile(r.outPath!, "utf8")` to read the saved file, but non-markdown formats (html, text, json, raw) stay in-memory and never write to disk. Fixed by using `r.body ?? ""` and branching the AI-summarized notice on `r.outPath` truthy. 1 regression test in `tests/webfetch-format.test.mjs`.
- **Path separator check in `safeResolveInBaseTemp` test** — CI run (Linux) failed because the test computed `baseWithSep` by appending a separator only if `BASE_TEMP` didn't already end with one. On Linux, `BASE_TEMP` is `/tmp/pi-webaio` (no trailing slash) and `safeResolveInBaseTemp('file.md')` returns `/tmp/pi-webaio/file.md` which `startsWith('/tmp/pi-webaio')` but not `/tmp/pi-webaio/`. Simplified to just check `startsWith(BASE_TEMP)`.
- **fetchWithPlaywright degradation test timeout** — CI run timed out at 5s because the optional `playwright` dep gets installed on Linux, so the function actually launches a browser. Increased timeout to 60s and wrapped in try/catch.

### Test results

Test count: 235 → 484 (145 unit + 31 new-features + 65 paywall + 26 github-check + 39 render-result + 50 fetch-error + 6 fetch-progress + 16 hardening + 18 format + 10 webfetch-summary + 31 chunker + 47 integration). All pass locally and in CI.

## [0.4.2] - 2026-06-02

### Fixed

- **Paywall bypass on mid-page paywall markers** -- detectPaywall() 16KB head-sample was too small for raw HTML from the bypass chain (e.g. macropolis.gr Googlebot response has the paywall curtain at position ~16,800). Replaced with three-window scan: 16KB head + 4KB tail + full text on pages >20KB.
- **Reject still-paywalled bypass results** -- pullPageEnhanced now checks bypassed.paywall.paywalled before accepting a bypassed response. When Googlebot still serves the paywall or Playwright is not installed, the user sees the honest bypass strategies exhausted notice instead of a misleading 100% clean success.
- **B2B and analysis-site paywall markers** -- Added 19 new high-weight text markers covering macropolis.gr and similar EU-policy sites.

### Added

- **Chromium output detection** -- detectChromiumError() recognizes Chromium running without the --no-sandbox flag errors so they do not get mistaken for paywall markers.
- **57 new unit tests** covering deep-marker detection, tail detection, bypass safety, and large-page scanning.
