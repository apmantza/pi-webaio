/**
 * The shape of each tool's `structuredContent`: what a script gets back from
 * pi's code mode (`tools.aio_websearch(...)`) and what the SDK's `callTool`
 * returns. The TypeScript types are inferred from these schemas, so there is
 * one definition.
 *
 * Kept free of imports: pi registers these at startup, before any tool's
 * implementation is loaded.
 */

type JsonSchema = Record<string, unknown>;

/** A JSON Schema that also carries the TypeScript type it describes. */
type Typed<T> = JsonSchema & { readonly __type?: T };
type TypeOf<S> = S extends Typed<infer T> ? T : never;
type Shape = Record<string, Typed<unknown>>;
type ObjectOf<R extends Shape, O extends Shape> = {
	[K in keyof R]: TypeOf<R[K]>;
} & { [K in keyof O]?: TypeOf<O[K]> };

const described = (type: string, description?: string): JsonSchema => ({
	type,
	...(description ? { description } : {}),
});
const text = (description?: string): Typed<string> =>
	described("string", description);
const num = (description?: string): Typed<number> =>
	described("number", description);
const bool = (description?: string): Typed<boolean> =>
	described("boolean", description);
const anything: Typed<unknown> = {};
const list = <T>(items: Typed<T>, description?: string): Typed<T[]> => ({
	...described("array", description),
	items,
});
const map = <T>(
	values: Typed<T>,
	description?: string,
): Typed<Record<string, T>> => ({
	...described("object", description),
	additionalProperties: values,
});
const object = <R extends Shape, O extends Shape = Record<never, never>>(
	required: R,
	optional?: O,
	description?: string,
): Typed<ObjectOf<R, O>> => ({
	...described("object", description),
	properties: { ...required, ...optional },
	required: Object.keys(required),
});

const toolError = object({
	code: text(
		"Stable code, e.g. timeout, http_error, blocked_ssrf, not_found, search_unavailable, policy_blocked, aborted.",
	),
	message: text(),
	retryable: bool("True when the same call may succeed later."),
});

/** Every tool's output: `ok`, `error` when it is false, and its own fields. */
const output = <O extends Shape>(fields: O) =>
	object({ ok: bool("False when the whole call failed; see error.") }, {
		error: toolError,
		...fields,
	} as { error: typeof toolError } & O);

const passage = object(
	{ url: text(), text: text(), score: num() },
	{ title: text(), heading: text() },
);

const page = object(
	{ url: text("The URL asked for."), ok: bool() },
	{
		finalUrl: text("After redirects."),
		title: text(),
		content: text("The page in the requested format."),
		truncated: bool("True when content was cut to the size limit."),
		responseId: text("Pass to aio-webresult."),
		filePath: text("Where the full page was saved."),
		staleSince: text(
			"Set when the site could not be reached: the date of the older copy shown.",
		),
		error: toolError,
	},
);

export const OUTPUT_SCHEMAS = {
	"aio-websearch": output({
		query: text(),
		results: list(
			object(
				{ title: text(), url: text(), snippet: text() },
				{
					domain: text(),
					sourceType: text(),
					sources: list(text(), "Engines that returned it."),
					metadata: map(anything, "Platform fields such as stars."),
				},
			),
		),
		engines: map(
			object(
				{ status: text("ok, empty, timeout, quota, cooled_down, error, …") },
				{ count: num(), latencyMs: num() },
			),
		),
		source: text("The platform searched, when source was given."),
		coverage: text("full or partial, for a platform search."),
		backend: text(),
		caveat: text(),
	}),
	"aio-webfetch": output({
		pages: list(page),
		query: text(),
		passages: list(passage, "Best passages for query, best first."),
		packagePath: text("The compiled document, with compile."),
	}),
	"aio-webcontent": output({
		url: text(),
		title: text(),
		content: text("The stored page, pruned when budgetTokens was given."),
		truncated: bool(),
		contentHash: text(),
		unchanged: bool("Identical to the previous version, when there is one."),
		diff: object({
			summary: text(),
			addedSections: list(text()),
			removedSections: list(text()),
			changedSections: list(text()),
		}),
	}),
	"aio-webresult": output({
		id: text(),
		url: text(),
		tool: text(),
		content: text(),
		truncated: bool(),
		recent: list(
			object({ id: text(), url: text(), tool: text() }),
			"Stored results, when the id was not found.",
		),
	}),
	"aio-webmap": output({
		url: text(),
		urls: list(text()),
		sources: map(list(text()), "The same URLs, by where they were found."),
		llmsUrls: list(text()),
		repo: map(anything, "Repository facts, for a GitHub URL."),
		tree: text("Repository file tree as markdown."),
	}),
	"aio-webpull": output({
		outDir: text("Pass as dir to aio-webquery."),
		total: num(),
		succeeded: num(),
		failed: num(),
		files: list(text()),
		errors: list(object({ url: text(), message: text() })),
		packagePath: text(),
		indexed: bool("Whether aio-webquery can search it."),
	}),
	"aio-webquery": output({
		query: text(),
		dir: text(),
		chunkCount: num("Chunks in the corpus."),
		hits: list(
			object(
				{ text: text(), score: num(), file: text() },
				{ url: text(), heading: text() },
			),
		),
	}),
	"aio-webresearch": output({
		query: text(),
		bundleDir: text(),
		sources: list(
			object(
				{ id: text(), url: text(), status: text("ok, skipped or dead.") },
				{
					title: text(),
					primary: bool("An official or primary source."),
					file: text("Path inside bundleDir."),
					error: text(),
				},
			),
		),
		evidence: list(
			object(
				{ sourceId: text(), url: text(), text: text(), score: num() },
				{ heading: text() },
			),
			"The best passage of each source, best first.",
		),
	}),
};

export type ToolName = keyof typeof OUTPUT_SCHEMAS;
/** Each tool's typed result, by tool name. */
export type ToolOutputs = {
	[N in ToolName]: TypeOf<(typeof OUTPUT_SCHEMAS)[N]>;
};
