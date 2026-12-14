// ─── X/Twitter extractor (FxTwitter) ─────────────────────────────
// Reads a single post through FxTwitter's public JSON API
// (https://api.fxtwitter.com/status/<id>) — keyless, no login, no cookies.
// This is a *read* lane for a known post URL; it is not X search (X has no
// keyless search API — see the `partial` web-index lane in
// search-providers.ts). Shape probed live 2026-12-14:
// { code, message, tweet: { url, id, text, author: {screen_name, name,
//   description, protected}, likes, retweets, replies, quotes,
//   created_at, media?, quoted_tweet?, replying_to?, article? } }
// A deleted/protected post answers { code: 404, message: "NOT_FOUND",
// tweet: null }.

import type { VerticalResult } from "./types.ts";

const TWITTER_RE =
	/^https?:\/\/(www\.|mobile\.)?(x|twitter)\.com\/(?:[A-Za-z0-9_]{1,15}\/status|i\/web\/status|status)\/(\d+)/i;

export function matchesTwitter(url: string): boolean {
	return TWITTER_RE.test(url);
}

/** Numeric status id from any accepted X/Twitter post URL shape. */
export function parseTwitterStatusId(url: string): string | null {
	const match = url.match(TWITTER_RE);
	return match?.[3] ?? null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object"
		? (value as Record<string, unknown>)
		: null;
}

function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}

/** One quoted/replied-to post, rendered shallowly — never recursive. */
function renderNestedPost(label: string, value: unknown): string[] {
	const post = asRecord(value);
	if (!post) return [];
	const author = asRecord(post.author);
	const screen = str(author?.screen_name);
	const text = str(post.text);
	const url = str(post.url);
	const lines: string[] = [`## ${label}${screen ? ` — @${screen}` : ""}`, ""];
	if (text) lines.push(text, "");
	if (url) lines.push(`- **Link:** ${url}`, "");
	return lines;
}

export async function extractTwitter(
	url: string,
	fetchJson: (url: string) => Promise<unknown | null>,
): Promise<VerticalResult | null> {
	const id = parseTwitterStatusId(url);
	if (!id) return null;

	const data = asRecord(
		await fetchJson(`https://api.fxtwitter.com/status/${id}`),
	);
	// Transport/parse failure — including a deleted/protected post, whose
	// HTTP 404 the production fetchJson wrapper turns into null — falls
	// through to the generic pipeline, like the other API verticals: a dead
	// FxTwitter must not hard-fail the fetch. (The !tweet branch below is
	// for wrappers that DO return error bodies; production does not.)
	if (!data) return null;

	const tweet = asRecord(data.tweet);
	if (!tweet) {
		const message =
			str(data.message) ||
			(typeof data.code === "number" ? `HTTP ${data.code}` : "unknown error");
		return {
			ok: false,
			url,
			error: `FxTwitter could not read this post (${message}) — it may be deleted or from a protected account`,
			content: "",
		};
	}

	const author = asRecord(tweet.author);
	const screen = str(author?.screen_name) || "unknown";
	const name = str(author?.name);
	const text = str(tweet.text);
	const firstLine = text.split("\n")[0]?.trim() ?? "";
	const title = firstLine
		? `@${screen}: ${firstLine.slice(0, 80)}`
		: `@${screen} on X`;

	let md = `# ${title}\n\n`;
	md += `- **Author:** @${screen}${name ? ` (${name})` : ""}\n`;
	if (author?.protected === true) {
		md += `- **Note:** a protected account's post, as served publicly by FxTwitter\n`;
	}
	const createdAt = str(tweet.created_at);
	if (createdAt) md += `- **Posted:** ${createdAt}\n`;
	for (const [label, key] of [
		["Likes", "likes"],
		["Retweets", "retweets"],
		["Replies", "replies"],
		["Quotes", "quotes"],
		["Bookmarks", "bookmarks"],
		["Views", "views"],
	] as const) {
		const value = num(tweet[key]);
		if (value !== undefined) md += `- **${label}:** ${value}\n`;
	}
	const permalink = str(tweet.url) || url;
	md += `- **Permalink:** ${permalink}\n`;

	if (text) md += `\n## Text\n\n${text}\n`;

	const media = asRecord(tweet.media);
	if (media) {
		const mediaLines: string[] = [];
		for (const photo of Array.isArray(media.photos) ? media.photos : []) {
			const p = asRecord(photo);
			const pUrl = str(p?.url);
			if (pUrl) mediaLines.push(`- Photo: ${pUrl}`);
		}
		for (const video of Array.isArray(media.videos) ? media.videos : []) {
			const v = asRecord(video);
			const vUrl = str(v?.url);
			if (vUrl) mediaLines.push(`- Video: ${vUrl}`);
		}
		if (mediaLines.length > 0) md += `\n## Media\n\n${mediaLines.join("\n")}\n`;
	}

	const article = asRecord(tweet.article);
	if (article) {
		const aTitle = str(article.title);
		const preview = str(article.preview_text);
		if (aTitle || preview) {
			md += `\n## Article${aTitle ? `: ${aTitle}` : ""}\n`;
			if (preview) md += `\n${preview}\n`;
		}
	}

	for (const line of renderNestedPost("Quoted post", tweet.quoted_tweet)) {
		md += `\n${line}`;
	}
	const replyingTo = asRecord(tweet.replying_to);
	const replyUrl = str(replyingTo?.url);
	if (replyUrl) md += `\n- **Replying to:** ${replyUrl}\n`;

	return { ok: true, url, title, content: md };
}
