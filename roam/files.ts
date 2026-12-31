// Saved pages, copied from the worker's own disk to the session's machine, which may be another one.

import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { type Context, invalid } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";

/** Refuses a `folder` of `env` that holds anything, so that a download replaces no file of the reader's. */
export async function mustBeFree(folder: string, env: ExecutionEnv, context: Context): Promise<void> {
	if (!kept(await env.exists(folder, context))) return;
	if (kept(await env.listDir(folder, context)).length > 0) {
		throw invalid("args", "webaio: `folder` is not empty: name a new one");
	}
}

/** Copies every Markdown file below `from` into `folder` of `env`; answers their paths there. */
export async function copyMarkdown(
	from: string,
	folder: string,
	env: ExecutionEnv | undefined,
	context: Context,
): Promise<string[]> {
	if (env === undefined) throw invalid("args", "webaio: this session has no machine to save files on");
	// Again: a download takes minutes, and the folder may have been filled meanwhile.
	await mustBeFree(folder, env, context);
	// Files only: a page's address may name a directory `readme.md`.
	const names = (await readdir(from, { recursive: true, withFileTypes: true }))
		.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
		.map((entry) => relative(from, join(entry.parentPath, entry.name)))
		.sort();
	const written: string[] = [];
	const made = new Set<string>();
	for (const name of names) {
		context.abortSignal?.throwIfAborted();
		const parts = name.split(sep);
		const parent = [folder, ...parts.slice(0, -1)];
		const parentPath = kept(await env.joinPath(parent, context));
		if (!made.has(parentPath)) {
			kept(await env.createDir(parentPath, { recursive: true }, context));
			made.add(parentPath);
		}
		const path = kept(await env.joinPath([folder, ...parts], context));
		kept(await env.writeFile(path, await readFile(join(from, name), "utf8"), context));
		written.push(path);
	}
	return written;
}

/** A file operation's value; its error thrown, saying which file. */
function kept<T, E extends Error>(result: { ok: true; value: T } | { ok: false; error: E }): T {
	if (result.ok) return result.value;
	throw invalid("args", `webaio: the files could not be saved: ${result.error.message}`);
}
