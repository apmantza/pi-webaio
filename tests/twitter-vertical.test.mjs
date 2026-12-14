/**
 * Offline tests for the X/Twitter read vertical (FxTwitter).
 *
 * Recurrences pinned:
 *   - An error body (`tweet: null`) being reported as a successful empty
 *     extraction instead of an honest not-found. NOTE the seam: production
 *     fetchJson returns null on HTTP >= 400, so a deleted post arrives as
 *     null and falls through (next bullet) — the not-found branch covers
 *     wrappers that return error bodies, and must not be claimed as the
 *     production deleted-post behavior.
 *   - A dead FxTwitter transport hard-failing the fetch instead of falling
 *     through to the generic pipeline (null return, like the other verticals).
 *   - Profile/home URLs being claimed by the post matcher.
 */

import { strict as assert } from "node:assert";
import { test } from "node:test";

const { matchesTwitter, parseTwitterStatusId, extractTwitter } =
  await import("../src/verticals/twitter.ts");
const { findVerticalExtractor, runVerticalExtractor } =
  await import("../src/verticals/registry.ts");

test("matchesTwitter: post URL shapes match, profile and off-host URLs do not", () => {
  assert.equal(matchesTwitter("https://x.com/jack/status/20"), true);
  assert.equal(matchesTwitter("https://twitter.com/jack/status/20"), true);
  assert.equal(matchesTwitter("https://mobile.x.com/jack/status/20"), true);
  assert.equal(matchesTwitter("https://www.x.com/jack/status/20?s=20"), true);
  assert.equal(matchesTwitter("https://x.com/i/web/status/20"), true);
  assert.equal(matchesTwitter("https://x.com/status/20"), true);

  assert.equal(parseTwitterStatusId("https://x.com/jack/status/20"), "20");
  assert.equal(
    parseTwitterStatusId("https://x.com/i/web/status/1234567890"),
    "1234567890",
  );

  assert.equal(matchesTwitter("https://x.com/jack"), false);
  assert.equal(matchesTwitter("https://x.com/home"), false);
  assert.equal(matchesTwitter("https://x.com/explore"), false);
  assert.equal(matchesTwitter("https://example.com/jack/status/20"), false);
  assert.equal(matchesTwitter("https://x.com/jack/status/abc"), false);
  assert.equal(parseTwitterStatusId("https://x.com/jack"), null);
});

const FX_PAYLOAD = {
  code: 200,
  message: "OK",
  tweet: {
    url: "https://x.com/jack/status/20",
    id: "20",
    text: "just setting up my twttr",
    author: {
      screen_name: "jack",
      name: "Jack Dorsey",
      description: "no state is the best state",
      protected: false,
    },
    replies: 19254,
    retweets: 125157,
    likes: 325099,
    quotes: 8114,
    created_at: "Tue Mar 21 20:50:14 +0000 2006",
    media: {
      photos: [{ url: "https://pbs.twimg.com/media/example.jpg" }],
      videos: [{ url: "https://video.twimg.com/example.mp4" }],
    },
    quoted_tweet: {
      text: "the original post",
      url: "https://x.com/someone/status/19",
      author: { screen_name: "someone", name: "Some One" },
    },
  },
};

test("extractTwitter: renders author, metrics, media, and the quoted post", async () => {
  const seen = [];
  const fetchJson = async (url) => {
    seen.push(url);
    return FX_PAYLOAD;
  };
  const result = await extractTwitter("https://x.com/jack/status/20", fetchJson);
  assert.deepEqual(seen, ["https://api.fxtwitter.com/status/20"]);
  assert.equal(result.ok, true);
  assert.match(result.title, /@jack: just setting up my twttr/);
  assert.match(result.content, /@jack \(Jack Dorsey\)/);
  assert.match(result.content, /Likes:\*\* 325099/);
  assert.match(result.content, /just setting up my twttr/);
  assert.match(result.content, /Photo: https:\/\/pbs\.twimg\.com\/media\/example\.jpg/);
  assert.match(result.content, /Video: https:\/\/video\.twimg\.com\/example\.mp4/);
  assert.match(result.content, /Quoted post — @someone/);
  assert.match(result.content, /the original post/);
});

test("extractTwitter: a tweet:null error body is an honest not-found, not an empty success", async () => {
  const fetchJson = async () => ({
    code: 404,
    message: "NOT_FOUND",
    tweet: null,
  });
  const result = await extractTwitter(
    "https://x.com/jack/status/9999999999999999999",
    fetchJson,
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /deleted or from a protected account/);
  assert.equal(result.content, "");
});

test("extractTwitter: transport failure (incl. prod-shaped 404-to-null) falls through to the generic pipeline", async () => {
  const result = await extractTwitter("https://x.com/jack/status/20", async () => null);
  assert.equal(result, null);
});

test("registry: X post URLs route to the twitter vertical through the shared seam", async () => {
  assert.equal(findVerticalExtractor("https://x.com/jack/status/20"), "twitter");
  const fetchJson = async () => FX_PAYLOAD;
  const result = await runVerticalExtractor(
    "https://x.com/jack/status/20",
    fetchJson,
    async () => null,
    async () => null,
  );
  assert.equal(result.ok, true);
  assert.match(result.content, /just setting up my twttr/);
});
