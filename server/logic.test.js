import assert from "node:assert/strict";
import test from "node:test";
import { clearRedditToken, completeRedditPosts, mapListingChild, needsRedditPost, postsFromAtom, withRedditPost } from "./reddit.js";
import { isPrivateAddress, isPublicImageUrl, readLimitedBuffer } from "./net.js";
import {
  claim,
  getTransfer,
  listRepairableTransfers,
  listWatchPending,
  markTransferred,
  openStore,
  listCurrent,
  recoverPending,
  rememberPosts,
  saveScan,
  writeMeta,
} from "./store.js";
import { createWatch, selectUnseenPosts } from "./watch.js";
import { createRateState, runRepair, runTransfer } from "./transfer.js";
import { limitsFromSite } from "./lemmy.js";
import { parseFeed } from "./feed.js";
import {
  buildLemmyBody,
  canonicalCommunity,
  entryId,
  isEntryId,
  markerFor,
  normalizeFeedInput,
  normalizeSubreddit,
  outboundUrl,
  redditPostUrl,
  resolveFeed,
  shouldRehost,
  watchChecksum,
} from "./util.js";

function sample(id, extra = {}) {
  const bare = id.slice(3);
  return {
    redditId: id,
    subreddit: "garten",
    title: `Titel ${id}`,
    author: "ada",
    permalink: `https://www.reddit.com/r/garten/comments/${bare}/titel/`,
    createdUtc: 1700000000,
    score: 12,
    numComments: 2,
    nsfw: false,
    spoiler: false,
    stickied: false,
    isSelf: true,
    isGallery: false,
    isVideo: false,
    url: `https://www.reddit.com/r/garten/comments/${bare}/titel/`,
    selftext: "Hallo aus dem Beet",
    thumbnail: "",
    flair: "",
    domain: "self.garten",
    gallery: [],
    ...extra,
  };
}

function config(extra = {}) {
  return {
    lemmyServer: "https://lemmy.example",
    lemmyUsername: "ada",
    lemmyPassword: "secret",
    lemmyCommunity: "Garten",
    lemmyCommunityId: null,
    userAgent: "test",
    rehostImages: true,
    includeComments: false,
    commentLimit: 20,
    dryRun: true,
    ...extra,
  };
}

function job() {
  return { cancel: false, events: [], summary: null };
}

function fakeLemmy(overrides = {}) {
  const calls = [];
  const edits = [];
  const comments = [];
  const rehosts = [];
  let searches = 0;
  const api = {
    calls,
    edits,
    comments,
    rehosts,
    logins: 0,
    login: async () => {
      api.logins += 1;
      return "jwt";
    },
    resolveCommunity: async () => ({ id: 7, name: "garten", title: "Garten" }),
    searchMarker: async () => {
      searches += 1;
      return null;
    },
    createPost: async (payload) => {
      calls.push(payload);
      return { id: calls.length, url: `https://lemmy.example/post/${calls.length}` };
    },
    editPost: async (payload) => {
      edits.push(payload);
      return { id: payload.postId, url: `https://lemmy.example/post/${payload.postId}` };
    },
    createComment: async (payload) => {
      comments.push(payload);
      return { id: comments.length };
    },
    rehostImage: async ({ sourceUrl }) => {
      rehosts.push(sourceUrl);
      return "https://lemmy.example/pictrs/image/kopie.webp";
    },
    ...overrides,
  };
  return api;
}

const quiet = async () => {};

test("Subreddit-Namen und Community-Schlüssel werden eindeutig", () => {
  assert.equal(normalizeSubreddit("https://www.reddit.com/r/de/hot/"), "de");
  assert.equal(normalizeSubreddit("r/Garten"), "Garten");
  assert.throws(() => normalizeSubreddit("a"), /ungültig/);
  const origin = "https://lemmy.example";
  assert.equal(canonicalCommunity("Garten", origin), "garten");
  assert.equal(canonicalCommunity("garten@lemmy.example", origin), "garten");
  assert.equal(canonicalCommunity("https://lemmy.example/c/garten", origin), "garten");
  assert.equal(canonicalCommunity("news@andere.example", origin), "news@andere.example");
});

test("jeder Beitrag trägt genau eine Kennung, Selbstposts haben keinen Link", () => {
  const child = mapListingChild({
    kind: "t3",
    data: {
      name: "t3_abc123",
      title: "Hallo",
      author: "ada",
      subreddit: "de",
      permalink: "/r/de/comments/abc123/hallo/",
      created_utc: 1700000000,
      score: 3,
      num_comments: 1,
      over_18: false,
      is_self: true,
      url: "https://www.reddit.com/r/de/comments/abc123/hallo/",
      selftext: "Text",
    },
  });
  assert.equal(child.redditId, "t3_abc123");
  assert.equal(outboundUrl(child), null);
  const body = buildLemmyBody(child);
  assert.equal(body.split(markerFor("t3_abc123")).length, 2);
  assert.match(body, /Kennung: r2l:t3_abc123/);
});

test("direkte Reddit- und Imgur-Bilder werden kopiert, andere Links nicht", () => {
  assert.equal(shouldRehost("https://i.redd.it/bild.jpg"), true);
  assert.equal(shouldRehost("https://i.imgur.com/bild.png"), true);
  assert.equal(shouldRehost("https://external-preview.redd.it/bild.jpeg"), true);
  assert.equal(shouldRehost("https://v.redd.it/video"), false);
  assert.equal(shouldRehost("https://example.com/artikel"), false);
  assert.equal(shouldRehost("https://example.com/foto.jpg"), true);
  assert.equal(shouldRehost("https://127.0.0.1/foto.jpg"), false);
  assert.equal(isPrivateAddress("127.0.0.1"), true);
  assert.equal(isPrivateAddress("10.1.2.3"), true);
  assert.equal(isPrivateAddress("8.8.8.8"), false);
  assert.equal(isPrivateAddress("::1"), true);
});

test("dieselbe Kennung lässt sich nicht zweimal beanspruchen", () => {
  const db = openStore(":memory:");
  const key = { redditId: "t3_aaa", origin: "https://lemmy.example", community: "garten" };
  assert.equal(claim(db, key).ok, true);
  assert.equal(claim(db, key).reason, "busy");
  markTransferred(db, { ...key, lemmyPostId: 4, lemmyUrl: "https://lemmy.example/post/4" });
  assert.equal(claim(db, key).reason, "exists");
  assert.equal(claim(db, { ...key, community: "andere" }).ok, true);
  db.close();
});

test("unterbrochene Übernahmen werden beim Start fehlgeschlagen und sind wiederholbar", () => {
  const db = openStore(":memory:");
  const key = { redditId: "t3_bbb", origin: "https://lemmy.example", community: "garten" };
  assert.equal(claim(db, key).ok, true);
  recoverPending(db);
  assert.equal(getTransfer(db, key.redditId, key.origin, key.community).status, "failed");
  assert.equal(claim(db, key).ok, true);
  db.close();
});

test("Trockenlauf veröffentlicht nichts und ein zweiter Lauf erzeugt keine Duplikate", async () => {
  const db = openStore(":memory:");
  saveScan(db, [sample("t3_aaa"), sample("t3_bbb")]);
  const lemmy = fakeLemmy();
  const first = job();
  const dry = await runTransfer({
    db,
    config: config(),
    job: first,
    body: { scope: "fresh", dryRun: true },
    lemmy,
    pause: quiet,
  });
  assert.equal(lemmy.calls.length, 0);
  assert.equal(dry.wouldPost, 2);
  assert.equal(getTransfer(db, "t3_aaa", "https://lemmy.example", "garten"), null);

  const live = await runTransfer({
    db,
    config: config(),
    job: job(),
    body: { scope: "fresh", dryRun: false },
    lemmy,
    pause: quiet,
  });
  assert.equal(live.posted, 2);
  assert.equal(lemmy.calls.length, 2);
  assert.match(lemmy.calls[0].body, /r2l:t3_aaa/);
  assert.equal(lemmy.logins, 2);

  const again = await runTransfer({
    db,
    config: config(),
    job: job(),
    body: { scope: "selected", ids: ["t3_aaa", "t3_bbb", "t3_aaa"], dryRun: false },
    lemmy,
    pause: quiet,
  });
  assert.equal(again.posted, 0);
  assert.equal(again.skipped, 3);
  assert.equal(lemmy.calls.length, 2);
  db.close();
});

test("ein auf Lemmy gefundener Beitrag wird nur vermerkt", async () => {
  const db = openStore(":memory:");
  saveScan(db, [sample("t3_aaa"), sample("t3_bbb")]);
  const lemmy = fakeLemmy({
    searchMarker: async ({ marker }) => (marker.endsWith("t3_aaa")
      ? { id: 42, url: "https://lemmy.example/post/42" }
      : null),
  });
  const summary = await runTransfer({
    db,
    config: config(),
    job: job(),
    body: { scope: "fresh", dryRun: false },
    lemmy,
    pause: quiet,
  });
  assert.equal(summary.posted, 1);
  assert.equal(summary.skipped, 1);
  assert.equal(lemmy.calls.length, 1);
  assert.match(lemmy.calls[0].body, /r2l:t3_bbb/);
  assert.equal(getTransfer(db, "t3_aaa", "https://lemmy.example", "garten").lemmy_post_id, 42);
  db.close();
});

test("fehlgeschlagene Beiträge werden ohne erfolgreiche Suche nicht erneut veröffentlicht", async () => {
  const db = openStore(":memory:");
  saveScan(db, [sample("t3_aaa")]);
  const failing = fakeLemmy({
    createPost: async () => {
      throw new Error("Instanz platt");
    },
  });
  const first = await runTransfer({
    db,
    config: config(),
    job: job(),
    body: { scope: "fresh", dryRun: false },
    lemmy: failing,
    pause: quiet,
  });
  assert.equal(first.failed, 1);
  assert.equal(getTransfer(db, "t3_aaa", "https://lemmy.example", "garten").status, "failed");

  let created = 0;
  const blind = fakeLemmy({
    searchMarker: async () => {
      throw new Error("Suche ausgefallen");
    },
    createPost: async () => {
      created += 1;
      return { id: 1, url: "https://lemmy.example/post/1" };
    },
  });
  const second = await runTransfer({
    db,
    config: config(),
    job: job(),
    body: { scope: "failed", dryRun: false },
    lemmy: blind,
    pause: quiet,
  });
  assert.equal(created, 0);
  assert.equal(second.posted, 0);
  assert.equal(second.failed, 1);
  db.close();
});

test("angeheftete Beiträge gehören nicht zu allen neuen, Bilder werden nur live kopiert", async () => {
  const db = openStore(":memory:");
  saveScan(db, [
    sample("t3_pin", { stickied: true }),
    sample("t3_img", {
      isSelf: false,
      url: "https://i.redd.it/beet.jpg",
      selftext: "",
      domain: "i.redd.it",
    }),
  ]);
  const lemmy = fakeLemmy();
  const dry = await runTransfer({
    db,
    config: config(),
    job: job(),
    body: { scope: "fresh", dryRun: true, rehostImages: true },
    lemmy,
    pause: quiet,
  });
  assert.equal(dry.wouldPost, 1);
  assert.equal(lemmy.rehosts.length, 0);

  const live = await runTransfer({
    db,
    config: config(),
    job: job(),
    body: { scope: "fresh", dryRun: false, rehostImages: true },
    lemmy,
    pause: quiet,
  });
  assert.equal(live.posted, 1);
  assert.deepEqual(lemmy.rehosts, ["https://i.redd.it/beet.jpg"]);
  assert.equal(lemmy.calls[0].url, "https://lemmy.example/pictrs/image/kopie.webp");
  assert.match(lemmy.calls[0].body, /r2l:t3_img/);

  await runTransfer({
    db,
    config: config(),
    job: job(),
    body: { scope: "selected", ids: ["t3_pin"], dryRun: false },
    lemmy,
    pause: quiet,
  });
  assert.equal(lemmy.calls.length, 2);
  db.close();
});

test("ohne Passwort bleibt der Trockenlauf lokal und Live stoppt vor dem Veröffentlichen", async () => {
  const db = openStore(":memory:");
  saveScan(db, [sample("t3_aaa")]);
  const lemmy = fakeLemmy();
  const dry = await runTransfer({
    db,
    config: config({ lemmyPassword: "" }),
    job: job(),
    body: { scope: "fresh", dryRun: true },
    lemmy,
    pause: quiet,
  });
  assert.equal(dry.wouldPost, 1);
  assert.equal(lemmy.logins, 0);
  await assert.rejects(
    () => runTransfer({
      db,
      config: config({ lemmyPassword: "" }),
      job: job(),
      body: { scope: "fresh", dryRun: false },
      lemmy,
      pause: quiet,
    }),
    /Passwort/,
  );
  assert.equal(lemmy.calls.length, 0);
  db.close();
});

test("RSS-Einträge bekommen eine stabile Kennung", () => {
  const posts = postsFromAtom(`<?xml version="1.0"?>
    <feed>
      <entry>
        <id>t3_rss123</id>
        <title>Aus dem Garten</title>
        <updated>2024-01-02T03:04:05+00:00</updated>
        <author><name>/u/ada</name></author>
        <link href="https://www.reddit.com/r/garten/comments/rss123/aus_dem_garten/" />
        <content type="html">Hallo &amp; willkommen</content>
      </entry>
    </feed>`, "garten");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].redditId, "t3_rss123");
  assert.equal(posts[0].author, "ada");
  assert.equal(posts[0].isSelf, true);
  assert.match(posts[0].selftext, /Hallo & willkommen/);
});

test("ein Link im Text verdrängt nicht Bild und Wortlaut", () => {
  const posts = postsFromAtom(`<feed><entry>
    <id>t3_abc1234</id>
    <title>Neue Regeln für Schrebergärten</title>
    <published>2026-11-13T16:48:43+00:00</published>
    <author><name>/u/ada</name></author>
    <link href="https://www.reddit.com/r/garten/comments/abc1234/titel/" />
    <media:thumbnail url="https://external-preview.redd.it/bild.jpeg?width=640&amp;crop=smart" />
    <content type="html">&lt;table&gt;&lt;tr&gt;&lt;td&gt;&lt;img src="https://external-preview.redd.it/bild.jpeg?width=640&amp;amp;crop=smart" /&gt;&lt;/td&gt;&lt;td&gt;&lt;div class="md"&gt;&lt;p&gt;„Trotz Warnungen“&lt;/p&gt;&lt;p&gt;Gute Nachrichten für das Beet&lt;/p&gt;&lt;/div&gt; submitted by &lt;a href="https://news.example/artikel.html"&gt;[link]&lt;/a&gt;&lt;/td&gt;&lt;/tr&gt;&lt;/table&gt;</content>
  </entry></feed>`, "garten");
  const post = posts[0];
  assert.equal(post.isSelf, true);
  assert.equal(outboundUrl(post), null);
  assert.match(post.selftext, /Trotz Warnungen/);
  assert.match(post.selftext, /Gute Nachrichten für das Beet/);
  assert.match(post.selftext, /\[link\]\(https:\/\/news\.example\/artikel\.html\)/);
  assert.doesNotMatch(post.selftext, /submitted by/);
  assert.equal(post.gallery[0], "https://external-preview.redd.it/bild.jpeg?width=640&crop=smart");
  const body = buildLemmyBody(post, post.gallery);
  assert.ok(body.indexOf("![](") < body.indexOf("Trotz Warnungen"));
  assert.ok(body.indexOf("Trotz Warnungen") < body.indexOf("Quelle:"));
});

test("Lemmy-Grenzen bestimmen den Abstand zwischen Beiträgen", () => {
  const stock = limitsFromSite(null);
  assert.equal(stock.known, false);
  assert.equal(stock.post.max, 6);
  assert.equal(stock.post.interval, 600);
  assert.equal(stock.post.gapMs, 101000);

  const modern = limitsFromSite({
    site_view: {
      local_site_rate_limit: {
        post_max_requests: 6,
        post_interval_seconds: 300,
        comment_max_requests: 30,
        comment_interval_seconds: 60,
      },
    },
  });
  assert.equal(modern.known, true);
  assert.equal(modern.post.gapMs, 51000);
  assert.equal(modern.comment.gapMs, 3000);

  const legacy = limitsFromSite({
    site_view: { local_site_rate_limit: { post: 6, post_per_second: 600 } },
  });
  assert.equal(legacy.post.max, 6);
  assert.equal(legacy.post.interval, 600);
});

test("ein begrenzter Beitrag wird nach der Pause erneut gesendet", async () => {
  const db = openStore(":memory:");
  saveScan(db, [sample("t3_aaa")]);
  let attempts = 0;
  const waits = [];
  const lemmy = fakeLemmy({
    createPost: async () => {
      attempts += 1;
      if (attempts === 1) {
        const error = new Error("begrenzt");
        error.status = 429;
        error.retryAfterMs = 5000;
        throw error;
      }
      return { id: 1, url: "https://lemmy.example/post/1" };
    },
  });
  const summary = await runTransfer({
    db,
    config: config({ dryRun: false }),
    job: job(),
    body: { scope: "fresh", dryRun: false },
    lemmy,
    pause: async (ms) => { waits.push(ms); },
  });
  assert.equal(summary.posted, 1);
  assert.equal(summary.failed, 0);
  assert.equal(attempts, 2);
  assert.ok(waits.includes(600000));
  db.close();
});

test("RSS nutzt das Veröffentlichungsdatum, nicht eine spätere Änderung", () => {
  const posts = postsFromAtom(`<feed><entry>
    <id>t3_oldpost</id>
    <title>Alt</title>
    <published>2020-01-01T00:00:00+00:00</published>
    <updated>2026-11-07T20:00:00+00:00</updated>
    <author><name>/u/ada</name></author>
    <link href="https://www.reddit.com/r/garten/comments/oldpost/alt/" />
    <content type="html">Text</content>
  </entry></feed>`, "garten");
  assert.equal(posts[0].createdUtc, Math.trunc(Date.parse("2020-01-01T00:00:00+00:00") / 1000));
});

test("der Mitlauf merkt beim Erststart den Ausgangsstand und postet neue Einträge unabhängig vom Datum", async () => {
  const now = Date.parse("2026-11-07T21:00:00Z");
  const db = openStore(":memory:");
  const feedUrl = "https://www.reddit.com/r/garten/new.rss";
  const initialOld = sample("t3_baseline", { createdUtc: 1700000000 });
  const pinned = sample("t3_pin", { stickied: true, createdUtc: 0 });
  const zeroDateFeed = {
    ...sample("t3_tmp", { createdUtc: 0, seenUtc: 0 }),
    redditId: "f_0123456789abcdef0123",
    permalink: "https://blog.example/zero-date",
    url: "https://blog.example/zero-date",
  };
  const delayedNew = sample("t3_delayed", { createdUtc: Math.floor(now / 1000) - 7200, seenUtc: 0 });
  const seen = [];
  let feedItems = [initialOld, pinned];
  let tickCount = 0;

  const watch = createWatch({
    db,
    getConfig: () => config({ subreddit: "garten", dryRun: true }),
    now: () => now + tickCount * 5 * 60 * 1000,
    intervalMs: 25,
    fetchRss: async () => {
      tickCount += 1;
      return { posts: feedItems };
    },
    transfer: async ({ body }) => {
      seen.push(...body.ids);
      assert.equal(body.dryRun, false);
      return {
        posted: body.ids.length,
        skipped: 0,
        deferred: 0,
        failed: 0,
        results: body.ids.map((id) => ({ redditId: id, action: "posted", title: id })),
      };
    },
  });

  try {
    watch.start();
    for (let i = 0; i < 40 && tickCount < 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.deepEqual(seen, []);

    feedItems = [initialOld, pinned, zeroDateFeed, delayedNew];
    for (let i = 0; i < 60 && seen.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(seen, ["f_0123456789abcdef0123", "t3_delayed"]);

    const ticksAfterPost = tickCount;
    for (let i = 0; i < 40 && tickCount < ticksAfterPost + 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(seen, ["f_0123456789abcdef0123", "t3_delayed"]);
  } finally {
    watch.stop();
  }

  assert.deepEqual(selectUnseenPosts(db, feedUrl, [initialOld, zeroDateFeed, delayedNew, pinned]), []);
  const listed = listCurrent(db, { origin: "https://lemmy.example", community: "garten" });
  assert.equal(listed.posts.some((post) => post.redditId === "t3_delayed"), true);
  rememberPosts(db, [sample("t3_delayed", { title: "Neuer Titel" })]);
  const again = listCurrent(db, { origin: "https://lemmy.example", community: "garten" });
  assert.equal(again.posts.find((post) => post.redditId === "t3_delayed").title, "Neuer Titel");
  assert.equal(again.batch, listed.batch);
  db.close();
});

test("Upgrade eines bestehenden Mitlaufs übernimmt Transfers und postet übersehene 1970-Einträge sofort", async () => {
  const db = openStore(":memory:");
  const feedUrl = "https://example.com/alerts/feed";
  writeMeta(db, `watch:${feedUrl}`, String(Date.parse("2026-12-12T10:00:00Z")));
  markTransferred(db, {
    redditId: "t3_done1",
    origin: "https://lemmy.example",
    community: "garten",
    lemmyPostId: 11,
    lemmyUrl: "https://lemmy.example/post/11",
  });

  const already = sample("t3_done1", { createdUtc: 1700000000 });
  const missedAlert = sample("t3_missed1", { createdUtc: 1700000100, seenUtc: 0 });
  const posted = [];
  let done = false;

  const watch = createWatch({
    db,
    getConfig: () => config({ feed: feedUrl, dryRun: false }),
    intervalMs: 60_000,
    fetchRss: async () => ({ posts: [already, missedAlert] }),
    transfer: async ({ body }) => {
      posted.push(...body.ids);
      done = true;
      return {
        posted: body.ids.length,
        skipped: 0,
        failed: 0,
        results: body.ids.map((id) => ({ redditId: id, action: "posted", title: id })),
      };
    },
  });

  try {
    watch.start();
    for (let i = 0; i < 50 && !done; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    watch.stop();
  }

  assert.deepEqual(posted, ["t3_missed1"]);
  assert.deepEqual(selectUnseenPosts(db, feedUrl, [already, missedAlert]), []);
  db.close();
});

test("Prüfsummen verhindern Duplikate trotz neuer Feed-GUID oder Tracking-Parametern", () => {
  const db = openStore(":memory:");
  const feedUrl = "https://blog.example/feed.xml";
  const first = {
    redditId: entryId("guid-1", "https://blog.example/artikel?utm_source=rss"),
    title: "Neues aus dem Garten",
    permalink: "https://blog.example/artikel?utm_source=rss",
    url: "https://blog.example/artikel?utm_source=rss",
    stickied: false,
  };
  const second = {
    redditId: entryId("guid-2", "https://blog.example/artikel?utm_medium=alert&utm_campaign=x"),
    title: "Neues aus dem Garten",
    permalink: "https://blog.example/artikel?utm_medium=alert&utm_campaign=x",
    url: "https://blog.example/artikel?utm_medium=alert&utm_campaign=x",
    stickied: false,
  };
  assert.notEqual(first.redditId, second.redditId);
  assert.equal(watchChecksum(first), watchChecksum(second));
  assert.equal(selectUnseenPosts(db, feedUrl, [first, second]).length, 1);

  const encodedAlert = "https://www.google.com/url?url=https%3A%2F%2Fwww.reddit.com%2Fr%2Fgarten%2Fcomments%2Fenc99%2Ftitel%2F";
  assert.equal(entryId("tag:google.com,2013:googlealerts/feed:12345", encodedAlert), "t3_enc99");
  db.close();
});

test("Atom-Parser ignoriert 1970-01-01-Nullzeitstempel bei vorhandenem updated-Datum", () => {
  const posts = postsFromAtom(`<feed><entry>
    <id>tag:google.com,2013:googlealerts/feed:999</id>
    <title>Alert</title>
    <published>1970-01-01T00:00:00Z</published>
    <updated>2026-12-13T12:00:00Z</updated>
    <link href="https://www.google.com/url?url=https%3A%2F%2Fwww.reddit.com%2Fr%2Fgarten%2Fcomments%2Fzero1%2Falert%2F" />
    <content type="html">Text</content>
  </entry></feed>`, "garten");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].redditId, "t3_zero1");
  assert.equal(posts[0].createdUtc, Math.trunc(Date.parse("2026-12-13T12:00:00Z") / 1000));
});

test("eine Feed-Adresse und ein fremder RSS-Eintrag brauchen kein Reddit", () => {
  assert.equal(normalizeFeedInput("garten"), "https://www.reddit.com/r/garten/new.rss");
  assert.equal(normalizeFeedInput("https://blog.example/feed.xml"), "https://blog.example/feed.xml");
  assert.throws(() => normalizeFeedInput("https://127.0.0.1/feed.xml"), (error) => /privates Netz/.test(error.message));
  assert.equal(resolveFeed({ subreddit: "garten" }), "https://www.reddit.com/r/garten/new.rss");
  const id = entryId("https://blog.example/radieschen");
  assert.equal(isEntryId(id), true);
  assert.equal(id.startsWith("f_"), true);
  const { posts, title } = parseFeed(`<?xml version="1.0"?>
    <rss version="2.0"><channel>
      <title>Gartenblog</title>
      <item>
        <title>Radieschen</title>
        <link>https://blog.example/radieschen</link>
        <guid>https://blog.example/radieschen</guid>
        <pubDate>Fri, 13 Nov 2026 16:48:43 GMT</pubDate>
        <dc:creator>Ada</dc:creator>
        <description>&lt;p&gt;Frisch aus dem Beet&lt;/p&gt;&lt;img src="https://blog.example/radieschen.jpg" /&gt;</description>
      </item>
    </channel></rss>`, "https://blog.example/feed.xml");
  assert.equal(title, "Gartenblog");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].redditId, id);
  assert.equal(posts[0].author, "Ada");
  assert.match(posts[0].selftext, /Frisch aus dem Beet/);
  assert.equal(posts[0].gallery[0], "https://blog.example/radieschen.jpg");
  assert.equal(posts[0].createdUtc, Math.trunc(Date.parse("Fri, 13 Nov 2026 16:48:43 GMT") / 1000));
  const body = buildLemmyBody(posts[0], posts[0].gallery);
  assert.match(body, /Quelle: Gartenblog · Ada/);
  assert.match(body, /radieschen\.jpg/);
});

test("ein Alert wird durch den Reddit-Beitrag ersetzt", () => {
  const alertUrl = "https://www.google.com/url?url=https%3A%2F%2Fwww.reddit.com%2Fr%2Fgarten%2Fcomments%2Falert12%2Ftipps_fuer_die_neue_saison%2F";
  assert.equal(redditPostUrl(alertUrl), "https://www.reddit.com/r/garten/comments/alert12/tipps_fuer_die_neue_saison/");
  const thin = {
    redditId: "t3_alert12",
    subreddit: "Google Alert - site:reddit.com/r/garten",
    source: "Google Alert - site:reddit.com/r/garten",
    title: "Saison",
    author: "[unbekannt]",
    permalink: "https://www.reddit.com/comments/alert12/",
    createdUtc: 1795894000,
    selftext: "Kurzer Auszug aus dem Alert\n\n[link](https://www.google.com/url?q=1)",
    isSelf: true,
    gallery: [],
  };
  assert.equal(needsRedditPost(thin), true);
  assert.equal(needsRedditPost(sample("t3_aaa")), false);
  const full = {
    redditId: "t3_alert12",
    subreddit: "garten",
    title: "Tipps für die neue Saison im Gemüsebeet",
    author: "bob",
    permalink: "https://www.reddit.com/r/garten/comments/alert12/tipps_fuer_die_neue_saison/",
    createdUtc: 1795890352,
    selftext: "Vollständiger Text aus dem Beitrag.",
    isSelf: true,
    url: "https://www.reddit.com/r/garten/comments/alert12/tipps_fuer_die_neue_saison/",
    gallery: [],
  };
  const post = withRedditPost(thin, full);
  assert.equal(post.seenUtc, 1795894000);
  assert.equal(post.title, full.title);
  assert.equal(post.author, "bob");
  const body = buildLemmyBody(post, []);
  assert.match(body, /Vollständiger Text aus dem Beitrag\./);
  assert.match(body, /Quelle: r\/garten · bob/);
  assert.match(body, /tipps_fuer_die_neue_saison/);
  assert.doesNotMatch(body, /Google Alert|\[link\]/);
});

test("ein leerer Atom-Feed bleibt ein leerer Feed", () => {
  const { posts, title } = parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom">
    <title>Google Alert - site:reddit.com/r/garten</title>
    <link href="https://example.com/alerts/feed" rel="self"/>
  </feed>`, "https://example.com/alerts/feed");
  assert.equal(title, "Google Alert - site:reddit.com/r/garten");
  assert.deepEqual(posts, []);
});

test("IPv6- und IPv4-mapped-Adressen werden als privat erkannt", () => {
  assert.equal(isPrivateAddress("[::1]"), true);
  assert.equal(isPrivateAddress("::"), true);
  assert.equal(isPrivateAddress("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateAddress("[::ffff:7f00:1]"), true);
  assert.equal(isPrivateAddress("fe80::1%en0"), true);
  assert.equal(isPrivateAddress("fd12::1"), true);
  assert.equal(isPrivateAddress("2606:4700:4700::1111"), false);
  assert.equal(isPublicImageUrl("https://[::1]/a.jpg"), false);
  assert.equal(isPublicImageUrl("https://[::ffff:127.0.0.1]/a.jpg"), false);
  assert.equal(isPublicImageUrl("https://[::ffff:7f00:1]/a.jpg"), false);
  assert.throws(() => normalizeFeedInput("https://[::1]/feed.xml"), /privates Netz/);
  assert.throws(() => normalizeFeedInput("https://[::ffff:127.0.0.1]/feed.xml"), /privates Netz/);
});

test("readLimitedBuffer bricht übergroße Streams ohne Content-Length ab", async () => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(60));
      controller.enqueue(new Uint8Array(60));
      controller.close();
    },
  });
  const response = new Response(stream);
  await assert.rejects(() => readLimitedBuffer(response, 100, "Zu groß"), /Zu groß/);

  const okResponse = new Response(new Uint8Array([1, 2, 3, 4]));
  const buf = await readLimitedBuffer(okResponse, 10, "Zu groß");
  assert.equal(buf.length, 4);
});

test("RSS dekodiert Hex-Entitäten und einfache Attribut-Anführungszeichen", () => {
  const { posts } = parseFeed(`<?xml version="1.0"?>
    <rss version="2.0"><channel>
      <title>Blog</title>
      <item>
        <title>Test &#x2013; Eins</title>
        <link href='https://blog.example/eins' />
        <guid>https://blog.example/eins</guid>
        <enclosure url='https://blog.example/bild.jpg' type='image/jpeg' />
        <description>&lt;p&gt;Hallo&#x2019;s&lt;/p&gt;&lt;img src='https://blog.example/zwei.png' /&gt;</description>
      </item>
    </channel></rss>`, "https://blog.example/feed.xml");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].title, "Test – Eins");
  assert.equal(posts[0].permalink, "https://blog.example/eins");
  assert.match(posts[0].selftext, /Hallo’s/);
  assert.deepEqual(posts[0].gallery, ["https://blog.example/bild.jpg", "https://blog.example/zwei.png"]);
});

test("Galerie-Bilder werden nacheinander mit Bild-Rate-Limit kopiert", async () => {
  const db = openStore(":memory:");
  saveScan(db, [
    sample("t3_gal", {
      isSelf: false,
      isGallery: true,
      selftext: "",
      gallery: ["https://i.redd.it/eins.jpg", "https://i.redd.it/zwei.jpg"],
    }),
  ]);
  let inFlight = 0;
  let maxInFlight = 0;
  const waits = [];
  const lemmy = fakeLemmy({
    siteLimits: async () => limitsFromSite({
      site_view: {
        local_site_rate_limit: {
          post_max_requests: 6,
          post_interval_seconds: 60,
          image_max_requests: 1,
          image_interval_seconds: 10,
        },
      },
    }),
    rehostImage: async ({ sourceUrl }) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      return `https://lemmy.example/pictrs/image/${sourceUrl.split("/").pop()}`;
    },
  });
  const shared = createRateState();
  const summary = await runTransfer({
    db,
    config: config({ dryRun: false }),
    job: job(),
    body: { scope: "fresh", dryRun: false, rehostImages: true },
    lemmy,
    rateState: shared,
    pause: async (ms) => { waits.push(ms); },
  });
  assert.equal(summary.posted, 1);
  assert.equal(maxInFlight, 1);
  assert.ok(waits.some((ms) => ms >= 10000));
  db.close();
});

test("Google-Alert-Links behalten vollen Permalink, bereinigen Titel und vermeiden doppelte Reddit-Links", () => {
  const posts = postsFromAtom(`<feed><entry>
    <id>tag:google.com,2013:googlealerts/feed:555</id>
    <title>Digitaler Blackout : r/garten - Reddit</title>
    <published>1970-01-01T00:00:00Z</published>
    <updated>1970-01-01T00:00:00Z</updated>
    <link href="https://www.google.com/url?rct=j&amp;sa=t&amp;url=https%3A%2F%2Fwww.reddit.com%2Fr%2Fgarten%2Fcomments%2Falert9%2Fdigitaler_blackout%2F&amp;usg=abc" />
    <content type="html">Kurzes Snippet…</content>
  </entry></feed>`, "Google Alert - site:reddit.com/r/garten");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].redditId, "t3_alert9");
  assert.equal(posts[0].title, "Digitaler Blackout");
  assert.equal(posts[0].permalink, "https://www.reddit.com/r/garten/comments/alert9/digitaler_blackout/");
  assert.equal(posts[0].url, "https://www.reddit.com/r/garten/comments/alert9/digitaler_blackout/");
  const body = buildLemmyBody(posts[0], []);
  assert.doesNotMatch(body, /\[link\]\(/);
  assert.match(body, /Original: https:\/\/www\.reddit\.com\/r\/garten\/comments\/alert9\/digitaler_blackout\//);
});

test("completeRedditPosts lädt Beiträge per Reddit-OAuth-Batch-API nach, wenn Zugangsdaten vorhanden sind", async () => {
  clearRedditToken();
  const seenUrls = [];
  const fakeFetch = async (url) => {
    const href = String(url);
    seenUrls.push(href);
    if (href.includes("/api/v1/access_token")) {
      return new Response(JSON.stringify({ access_token: "tok123", expires_in: 3600 }), { status: 200 });
    }
    if (href.includes("oauth.reddit.com/api/info")) {
      return new Response(JSON.stringify({
        data: {
          children: [{
            kind: "t3",
            data: {
              name: "t3_oa1",
              subreddit: "garten",
              title: "Voller OAuth-Titel",
              author: "clara",
              permalink: "/r/garten/comments/oa1/voller_oauth_titel/",
              created_utc: 1797600000,
              is_self: true,
              url: "https://www.reddit.com/r/garten/comments/oa1/voller_oauth_titel/",
              selftext: "Kompletter Text über OAuth.",
            },
          }],
        },
      }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${href}`);
  };
  const thin = {
    redditId: "t3_oa1",
    subreddit: "Google Alert - site:reddit.com/r/garten",
    title: "Stub - Reddit",
    author: "[unbekannt]",
    permalink: "https://www.reddit.com/comments/oa1/",
    createdUtc: 0,
    selftext: "Snippet…",
    isSelf: true,
    url: "https://www.reddit.com/comments/oa1/",
    gallery: [],
  };
  const result = await completeRedditPosts([thin], {
    config: { redditClientId: "cid", redditClientSecret: "csec", userAgent: "test-agent" },
    fetchImpl: fakeFetch,
  });
  assert.equal(result.missed, 0);
  assert.equal(result.posts[0].title, "Voller OAuth-Titel");
  assert.equal(result.posts[0].author, "clara");
  assert.equal(result.posts[0].selftext, "Kompletter Text über OAuth.");
  assert.equal(needsRedditPost(result.posts[0]), false);
  assert.ok(seenUrls.some((u) => u.includes("oauth.reddit.com/api/info")));
  clearRedditToken();
});

test("unvollständige Reddit-Stubs werden bei requireFullReddit zurückgestellt und später automatisch nachgereicht", async () => {
  const db = openStore(":memory:");
  const feedUrl = "https://example.com/alerts/feed";
  writeMeta(db, `watch:${feedUrl}`, String(Date.parse("2026-12-18T10:00:00Z")));

  const stub = {
    redditId: "t3_stub1",
    subreddit: "Google Alert - site:reddit.com/r/garten",
    title: "Blackout",
    author: "[unbekannt]",
    permalink: "https://www.reddit.com/r/garten/comments/stub1/blackout/",
    createdUtc: 0,
    selftext: "Abgeschnittenes Snippet…",
    isSelf: true,
    url: "https://www.reddit.com/r/garten/comments/stub1/blackout/",
    gallery: [],
    stickied: false,
  };
  const full = sample("t3_stub1", {
    title: "Vollständiger Blackout-Beitrag",
    author: "ada",
    selftext: "Hier steht der komplette Reddit-Beitrag.",
  });

  saveScan(db, [stub]);
  const lemmy = fakeLemmy();
  const deferredTransfer = await runTransfer({
    db,
    config: config({ dryRun: false, requireFullReddit: true }),
    job: job(),
    body: { scope: "selected", ids: ["t3_stub1"], dryRun: false },
    lemmy,
    reddit: { completeRedditPosts: async (list) => ({ posts: list, missed: list.length }) },
    pause: quiet,
  });
  assert.equal(deferredTransfer.posted, 0);
  assert.equal(deferredTransfer.deferred, 1);
  assert.equal(lemmy.calls.length, 0);

  let clock = Date.parse("2026-12-18T20:00:00Z");
  let tickNum = 0;
  let hydratedReady = false;
  const postedIds = [];

  const watch = createWatch({
    db,
    getConfig: () => config({ feed: feedUrl, dryRun: false, requireFullReddit: true }),
    now: () => clock,
    intervalMs: 25,
    pendingRetryMs: 30 * 60 * 1000,
    fetchRss: async () => {
      tickNum += 1;
      return { posts: tickNum === 1 ? [stub] : [] };
    },
    hydratePosts: async (list) => ({
      posts: hydratedReady ? list.map(() => full) : list,
      missed: hydratedReady ? 0 : list.length,
    }),
    transfer: async ({ body }) => {
      postedIds.push(...body.ids);
      return {
        posted: body.ids.length,
        skipped: 0,
        deferred: 0,
        failed: 0,
        results: body.ids.map((id) => ({ redditId: id, action: "posted", title: id })),
      };
    },
  });

  try {
    watch.start();
    for (let i = 0; i < 40 && tickNum < 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.deepEqual(postedIds, []);
    assert.equal(listWatchPending(db, feedUrl).length, 1);

    hydratedReady = true;
    clock += 35 * 60 * 1000;
    for (let i = 0; i < 60 && postedIds.length < 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(postedIds, ["t3_stub1"]);
    assert.equal(listWatchPending(db, feedUrl).length, 0);
  } finally {
    watch.stop();
  }
  db.close();
});

test("runRepair aktualisiert bereits gepostete Stubs auf Lemmy per editPost", async () => {
  const db = openStore(":memory:");
  const stub = {
    redditId: "t3_1yns1dx",
    subreddit: "Google Alert - site:reddit.com/r/garten",
    title: "Blackout - Reddit",
    author: "[unbekannt]",
    permalink: "https://www.reddit.com/comments/1yns1dx/",
    createdUtc: 0,
    score: 0,
    numComments: 0,
    nsfw: false,
    spoiler: false,
    stickied: false,
    isSelf: true,
    isGallery: false,
    isVideo: false,
    url: "https://www.reddit.com/comments/1yns1dx/",
    selftext: "Snippet…",
    thumbnail: "",
    flair: "",
    domain: "",
    gallery: [],
  };
  saveScan(db, [stub]);
  markTransferred(db, {
    redditId: "t3_1yns1dx",
    origin: "https://lemmy.example",
    community: "garten",
    lemmyPostId: 39506063,
    lemmyUrl: "https://lemmy.example/post/39506063",
  });

  assert.equal(listRepairableTransfers(db, { origin: "https://lemmy.example", community: "garten" }).length, 1);

  const full = sample("t3_1yns1dx", {
    title: "Digitaler Blackout: Vollständiger Beitrag",
    author: "ada",
    selftext: "Der echte Reddit-Beitrag mit allen Infos.",
  });
  const lemmy = fakeLemmy();
  const summary = await runRepair({
    db,
    config: config({ dryRun: false }),
    job: job(),
    body: { dryRun: false },
    lemmy,
    reddit: { completeRedditPosts: async () => ({ posts: [full], missed: 0 }) },
    pause: quiet,
  });

  assert.equal(summary.repaired, 1);
  assert.equal(summary.pending, 0);
  assert.equal(summary.failed, 0);
  assert.equal(lemmy.edits.length, 1);
  assert.equal(lemmy.edits[0].postId, 39506063);
  assert.equal(lemmy.edits[0].name, "Digitaler Blackout: Vollständiger Beitrag");
  assert.match(lemmy.edits[0].body, /Der echte Reddit-Beitrag mit allen Infos\./);
  assert.match(lemmy.edits[0].body, /r2l:t3_1yns1dx/);
  assert.equal(listRepairableTransfers(db, { origin: "https://lemmy.example", community: "garten" }).length, 0);
  db.close();
});
