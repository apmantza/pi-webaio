# Web tools

Search, fetch, map, download and research the web from Pi Roam. This is a native plugin inside the `pi-webaio` package.

## Install

```sh
pi-roam plugin install npm:pi-webaio
```

Needs Pi Roam 1.12 or newer. Google and Reddit search and pages that need a browser also need Chrome on the machine
that runs Pi Roam.

## What it adds

**Agent tools**, called from code mode. Each gives typed data: `ok`, its fields, and `error { code, message, retryable }`
when it failed.

| Tool | What it does |
| --- | --- |
| `webaio__tools__search` | Searches the web, or GitHub, grep.app, Reddit or X alone |
| `webaio__tools__fetch` | Reads pages, PDFs, videos and repositories as Markdown, or only the passages that answer a question |
| `webaio__tools__content` | Gives a page fetched before in this session |
| `webaio__tools__result` | Gives an earlier result by its id |
| `webaio__tools__map` | Lists a site's pages or a repository's files |
| `webaio__tools__pull` | Downloads a site; `folder` saves it on the session's machine; `render` uses a browser |
| `webaio__tools__query` | Searches a downloaded site without the network |
| `webaio__tools__research` | Searches a question, reads the best sources and collects their best passages |

```js
const found = await tools.webaio__tools__search({ query: "sqlite wal checkpoint", max: 3 });
const read = await tools.webaio__tools__fetch({
	urls: found.results.map((one) => one.url),
	question: "When does a checkpoint run?",
});
return read.passages;
```

**Settings**, in each workspace: a switch for every tool, the number of search results, and two options. The nearest
workspace's settings apply to its agents.

| Option | At first | What it allows |
| --- | --- | --- |
| Google and Reddit search | on | Runs Chrome on the server's machine |
| Paywall bypass | off | Lets agents ask for archived copies of paywalled pages |

GitHub is always read without a login, so agents reach public repositories only: a workspace's editor could otherwise
lend its agents the login of whoever runs the server.

**Service keys**, all optional: Brave Search, TinyFish, Firecrawl and Parallel. Only people can set them. They lie in Pi
Roam's encrypted vault; the server adds them to a request itself and sends each only to its own service, so agents and
their scripts never see one. A workspace without a key uses the next one above that has it.

**Cards** in the transcript for each call, with its counts and, for a download, the folder it went to.

## Where pages are kept

Pages an agent reads are kept in its session's own directory and go when the session does. Other sessions can't reopen
them. To keep a download, give `folder`: a new or empty folder, so nothing of yours is replaced.

## Work on it

`npm run build:dist && npm run test:pi-roam` in the repository, with Node 26. It checks the packed plugin in a real Pi
Roam.
