import assert from "node:assert/strict";
import test from "node:test";
import { mapListingChild, needsRedditPost, postsFromAtom, withRedditPost } from "./reddit.js";
import { isPrivateAddress, isPublicImageUrl, readLimitedBuffer } from "./net.js";
import {
  claim,
  getTransfer,
  markTransferred,
  openStore,
  listCurrent,
  recoverPending,
  rememberPosts,
  saveScan,
} from "./store.js";
import { createWatch, cutoffSeconds, selectRecentPosts } from "./watch.js";
import { createRateState, runTransfer } from "./transfer.js";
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
  const comments = [];
  const rehosts = [];
  let searches = 0;
  const api = {
    calls,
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

test("der Mitlauf nimmt nur RSS-Beiträge aus dem letzten Fenster", async () => {
  const now = Date.parse("2026-11-07T21:00:00Z");
  const cutoff = cutoffSeconds(now, null);
  assert.equal(cutoff, Math.floor((now - 5 * 60 * 1000) / 1000));
  assert.equal(cutoffSeconds(now, now - 60 * 1000), Math.floor((now - 60 * 1000) / 1000));
  assert.equal(cutoffSeconds(now, now - 30 * 60 * 1000), cutoff);

  const fresh = sample("t3_fresh", { createdUtc: cutoff + 30 });
  const stale = sample("t3_stale", { createdUtc: cutoff - 120 });
  assert.deepEqual(selectRecentPosts([fresh, stale, sample("t3_pin", { stickied: true, createdUtc: cutoff + 10 })], cutoff).map((post) => post.redditId), ["t3_fresh"]);

  const db = openStore(":memory:");
  saveScan(db, [sample("t3_backlog", { createdUtc: cutoff - 86400 }), sample("t3_keep")]);
  const seen = [];
  const watch = createWatch({
    db,
    getConfig: () => config({ subreddit: "garten", dryRun: true }),
    now: () => now,
    intervalMs: 60_000,
    fetchRss: async () => ({ posts: [fresh, stale] }),
    transfer: async ({ body }) => {
      seen.push(...body.ids);
      assert.equal(body.dryRun, false);
      return { posted: body.ids.length, skipped: 0, failed: 0 };
    },
  });
  try {
    watch.start();
    for (let i = 0; i < 50 && !seen.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    watch.stop();
  }
  assert.deepEqual(seen, ["t3_fresh"]);
  const listed = listCurrent(db, { origin: "https://lemmy.example", community: "garten" });
  assert.equal(listed.posts.length, 3);
  assert.equal(listed.posts.some((post) => post.redditId === "t3_fresh"), true);
  rememberPosts(db, [sample("t3_keep", { title: "Neuer Titel" })]);
  const again = listCurrent(db, { origin: "https://lemmy.example", community: "garten" });
  assert.equal(again.posts.find((post) => post.redditId === "t3_keep").title, "Neuer Titel");
  assert.equal(again.batch, listed.batch);
  db.close();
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
  assert.equal(selectRecentPosts([post], 1795893000).length, 1);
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
