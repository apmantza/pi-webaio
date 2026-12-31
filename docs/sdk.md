# SDK: using the tools from code

`pi-webaio/sdk` runs the same eight tools as the pi extension, the MCP server and the CLI. Use it to
build a plugin for another host, or to script the tools.

```ts
import { callTool } from "pi-webaio/sdk";

const { result } = await callTool(
	"aio-webfetch",
	{ url: "https://example.com/docs" },
	{ signal },
);

if (result.ok) {
	console.log(result.pages?.[0]?.title, result.pages?.[0]?.content);
} else {
	console.log(result.error?.code, result.error?.message);
}
```

Tool names, parameters (`ToolParams`) and results (`ToolOutputs`) are all typed. `listTools()` returns
each tool's `parameters` and `outputSchema` as JSON Schema.

## Results

`callTool` returns `{ text, result, details }`. `text` is what a model would read. `result` is the data.

- `result.ok` says whether the call worked. A tool failure is a result, not a throw; only a name that is
  not a tool throws.
- `result.error` is `{ code, message, retryable }`. `code` is a fetch code (`timeout`, `blocked`, `aborted`, …),
  or `search_unavailable`, `policy_blocked`, `no_sources`, `tool_error`.
- "Nothing found" is not a failure. A search is `ok: true` with no results when an engine answered, and
  `search_unavailable` when none could.
- A batch fetch or pull that got some pages is `ok: true`. Each page has its own `ok` and `error`.
- `aio-webfetch` returns the whole page in `pages[].content`, up to 1 MiB per call (`truncated` says when it
  was cut). If you ask for less (`budgetTokens`, `prune`, `outline`, `summarize`), you get that text. With
  `query` you get `passages` with their sources, and no page text.

`runTool` and `runToolFull` still return the text and the raw tool result.

## Cancelling

Pass `signal`. The call ends at once with the code `aborted`, and the requests, retries and browser work
below it stop. Chrome's start is shared between calls, so it finishes if one of them gives up. A cancelled
`aio-webpull` also reports the pages it saved, and the next pull resumes; if it was starting a browser, it
ends when that start does.

## Letting your program end

A fetch that needed a browser keeps it open for the next call, and an open browser keeps Node running. Call
`await closeBrowser()` (also exported here) when you are done.

## Provider keys held by the host

By default the tools read TinyFish, FireCrawl, Parallel and Brave keys from this machine. A host that
stores the keys itself passes `providers`:

```ts
await callTool("aio-websearch", { query }, {
	providers: {
		has: (provider) => provider === "parallel",
		// `request` has the url, method, headers and body, but no key. Add it here.
		fetch: async (provider, request) => sendWithKey(provider, request),
	},
});
```

With `providers` set, keys on this machine are ignored. Check the request's origin before you add a key.
Rate-limit pauses for FireCrawl and Parallel apply to the whole process, not to one call.

## Limits

```ts
{ policy: { paywallBypass: false, chrome: false, githubLogin: false } }
```

- `paywallBypass: false` refuses `bypass` and `bypassStrategies` with `policy_blocked`. A page that is gone
  (404) may still be read from the Wayback Machine, as always.
- `chrome: false` never starts or uses the search Chrome (Google, Reddit and AI summaries). Page rendering
  with Playwright is separate: `mode: "fast"` avoids it.

- `githubLogin: false` reads GitHub without the token, `gh` login or git credentials of this machine's owner,
  so a call fetches from public repositories only. Pages stored earlier with that login stay readable through
  `aio-webcontent`: give such calls a cache directory of their own (see below).

## Where files go

Saved pages, pulled sites and caches go under one directory: `PI_WEBAIO_CACHE_DIR`, or the user's cache folder
(`~/.cache/pi-webaio` on Linux), which outlives the process and is shared with every other pi-webaio of that user. It
is read once, at the first call. A host that serves several people sets it before that, to a directory of its own for
each process; calls in one process share it.

## pi's code mode

With pi's `codemode` tool on (`"defaultTools": ["+codemode"]` in pi's settings), scripts call the tools with
underscores and get the same typed results:

```js
const found = await tools.aio_websearch({ query: "node 24 release notes" });
const page = await tools.aio_webfetch({ url: found.results[0].url });
text(page.ok ? page.pages[0].content : page.error.message);
```
