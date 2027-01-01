# pi-webaio: agent context

Engineering principles: this project follows the project-neutral rules in https://github.com/apmantza/engineering-principles (PRINCIPLES.md); every agent harness on this machine carries a verbatim copy in its global instruction file. Read them first; this file adds only what is specific to this repository and wins on conflict.

pi-webaio gives agents eight web tools: `aio-websearch`, `aio-webfetch`, `aio-webcontent`, `aio-webresult`, `aio-webmap`, `aio-webpull`, `aio-webquery` and `aio-webresearch`. One npm package serves [pi](https://pi.dev) (extension), MCP clients (stdio server), Pi Roam (plugin), the shell (CLI) and code (SDK).

This file holds rules and traps only. Do not add what is recorded elsewhere:

| For | Read |
| --- | --- |
| Tools, parameters, results | `docs/tools.md`, `docs/usage.md` |
| Features, error codes, paywall steps, ranking | `docs/features.md` |
| Design notes, Google and Chrome | `docs/architecture.md` |
| SDK, MCP, own site readers, Pi Roam | `docs/sdk.md`, `docs/mcp.md`, `docs/custom-verticals.md`, `roam/README.md` |
| What each version changed | `CHANGELOG.md` |

## Rules

- **Review.** Every implementation change gets a separate adversarial review by an independent, read-only reviewer before it is committed, pushed or called complete. The reviewer reads the actual diff, challenges the acceptance criteria, looks for regressions and failure paths, and reports findings with priority and location. An implementer's summary is not evidence. Rerun the relevant tests after fixing findings.
- **Internal notes stay out of the repo.** Research, audits, scratch logs and `aio-webresearch` bundles are local only. CI (`scripts/check-tracked-hygiene.mjs`) refuses known note names anywhere, and anything at the repository root that is not on its allow-list. A new root file or top-level directory needs an entry there.
- **Provider keys** come only from `~/.piwebaio/config`, `~/.piwebaio/.env`, the environment, or the host. Never read them from project files (`tests/config-trust.test.mjs`).
- **Diagnostics** go through `debug()` (`src/debug.ts`, `PI_WEBAIO_DEBUG=1`), never `console.*`: stdout is the MCP channel.

## Where things live

| Area | Files |
| --- | --- |
| Entry points | `pi-entry.mjs` and `index.ts` (pi), `src/mcp-server.ts`, `src/cli.ts`, `src/sdk.ts`, `roam/`, `src/webfetch.ts` (`pi-webaio/webfetch`) |
| Tools | `src/tools/web*.ts`; parameters `params.ts`, registration `lazy.ts`, typed results `tool-result.ts` and `output-schemas.ts`, errors `fetch-error.ts` |
| Fetching | `src/content.ts` (what to try, in which order), `src/fetch.ts` (requests, retries, browser), `src/verticals/` (site readers), `src/github-*.ts`, `src/paywall*.ts` |
| Searching | `src/search.ts` (asks DDG, Brave, Yahoo, Bing) with `search-engines.ts` (parsers), `search-health.ts`, `search-status.ts`, `search-dedup.ts`, `search-ranking.ts`, `search-text.ts` and `source-type.ts`, `src/tools/websearch.ts` (order of the steps, deadline) with `websearch-lanes.ts` (each source), `-output.ts`, `-progress.ts` and `-vertical.ts`, `src/verticals/search-providers.ts` (`source:`) |
| Chrome for Google and Reddit | `src/google-ai.ts`, `bin/launch.mjs`, `bin/cdp.mjs`, `bin/google-cdp-broker.mjs`, `extractors/` |
| Safety | `src/security.ts` (private addresses, secrets), `src/redact.ts`, `src/injection.ts`, `src/sanitizer.ts` |
| Chunks and local search | `src/chunker.ts`, `src/bm25.ts`, `src/prune-markdown.ts`, `src/webquery-index.ts` |

## Seams to keep

- **One runtime.** `src/sdk.ts` serves every surface. Fix a tool there or below, never in one client.
- **Typed results.** Every return path of a tool builds its result with `succeeded()` or `failed()` and matches `src/tools/output-schemas.ts`. pi's code mode, Pi Roam and MCP hand that object to scripts.
- **Cancelling.** `runToolCall()` applies the call's signal and policy through `src/call-context.ts`. Long waits use `abortableDelay`, `raceAbort` or `withCallSignal`; work that outlives the call uses `runDetached`.
- **A host may hold the TinyFish, Firecrawl, Parallel and Brave keys.** Their requests then go through `src/provider-transport.ts`.
- **One error list.** `src/tools/fetch-error.ts` is shared by all surfaces and the static API.
- **Every address is checked, on redirects too.** `validateUrlForSsrf()` refuses private addresses, and refuses on any doubt. Fetch a caller's page only through `checkedFetch()` (`src/checked-fetch.ts`), and call `guardPage()` (`src/browser-guard.ts`) before a browser page goes anywhere: `wreq-js` left to itself follows redirects unasked, and Playwright's `page.route` never reports one. One limit is left, described in `src/browser-guard.ts`: what Chrome loads ahead of time. The static API also pins the connection to the checked address; `wreq-js` sessions and pooled browsers look the name up again. `WEBAIO_SSRF_ALLOW_RANGES` can never open the cloud metadata addresses.
- **The static API** (`src/webfetch-api.ts`) uses no browser, search, remote reader, cache or disk; `tests/static-webfetch-api.test.mjs` checks its imports. What it shares with `content.ts` lives in `src/client-redirect.ts` and `src/http-text.ts`.
- **Cookies** are cached per origin, proxy, browser and OS: the request headers differ with each.
- **Code blocks** have one grammar, `FENCE_OPEN` and `fenceClosePattern` in `src/prune-markdown.ts`.

### Pi Roam plugin (`roam/`)

- Pi Roam loads this TypeScript as it is, and it reaches the tools only through `pi-webaio/sdk`. It runs in a session's worker on Pi Roam's server, also when the session works on a remote machine.
- A new tool parameter needs a decision in `worker.ts`: offer it, or name it under `withheld` with the reason. The type-check fails until then.
- `contract.ts` is the settings, `server.ts` holds the keys, `worker.ts` runs the tools, `web.tsx` draws. `web.tsx` runs in the page and must not import `pi-webaio`.
- `SERVICES` in `server.ts` lists the origins each key may go to. A provider that starts using another origin needs it there.
- `npm run lint` and `test:all` do not cover `roam/`; `npm run test:pi-roam` does (Node 26, network, Chrome).

## Traps

- **pi runs its installed copy**, not your checkout: `~/.pi/agent/git/github.com/apmantza/pi-webaio` for git installs. Source edits do nothing in a running pi.
- **Node 24 or newer.** Tests run TypeScript directly; older builds fail with `ERR_NO_TYPESCRIPT`.
- **`dist/` is not committed.** `prepare` builds it on every install, and fetches the compiler with npx when dev dependencies are absent, as in pi's git installs. Without that, `main` points at nothing (#100).
- **`bin/chrome-profile.mjs` and `src/chrome-profile.ts` are twins**; `tests/chrome-profile.test.mjs` fails when they differ.
- **A warm browser keeps Node running.** A script that fetches or searches calls `closeBrowser()`. The weekly benchmark once hung for 6 hours each time.
- **Engines treat addresses differently.** Reddit refuses most servers. Brave's results page refuses programs with a captcha, so Brave runs only with an API key. Check a "no results" report with `npm run check:live` before changing a parser.

## Testing

- `npm run lint` type-checks. `npm run test:all` runs every `tests/*.test.mjs` except `mcp-server`; a new file needs no wiring.
- `npm run test:mcp` needs `dist/` (`npm run build:dist`). `npm run test:models` checks the state machines in `tla/`.
- `npm run test:webfetch-package` and `npm run test:pi-roam` test the packed package.
- `npm run check:live` runs real searches and exits 1 when an engine or platform answers but we read nothing, well-known sites are missing, or no engine answers. `npm run bench` scores real page fetches. `.github/workflows/bench.yml` runs both every Monday; neither gates a PR.
- `npm run diagnose:backends -- --live` says which backends this machine has.
- After changing dependencies, `npm run check:lockfile` must pass.

## Releasing

1. In a PR, set the version in `package.json`, `package-lock.json` and `roam/plugin.json`, and run `node scripts/changelog-release.mjs`.
2. Merging it to master tags, creates the GitHub release and publishes to npm (`.github/workflows/release.yml`). Never create or push a tag by hand: an existing tag makes the workflow skip the release.
3. npm can take some minutes to list the new version.
