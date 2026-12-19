import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { clip, isEntryId, watchChecksum } from "./util.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS posts (
  reddit_id TEXT PRIMARY KEY,
  subreddit TEXT NOT NULL,
  title TEXT NOT NULL,
  author TEXT NOT NULL,
  permalink TEXT NOT NULL,
  created_utc INTEGER NOT NULL,
  score INTEGER NOT NULL,
  num_comments INTEGER NOT NULL,
  nsfw INTEGER NOT NULL,
  spoiler INTEGER NOT NULL,
  stickied INTEGER NOT NULL,
  is_self INTEGER NOT NULL,
  is_gallery INTEGER NOT NULL,
  is_video INTEGER NOT NULL,
  url TEXT NOT NULL,
  selftext TEXT NOT NULL,
  thumbnail TEXT NOT NULL,
  flair TEXT NOT NULL,
  domain TEXT NOT NULL,
  gallery_json TEXT NOT NULL,
  scan_batch TEXT NOT NULL,
  scan_index INTEGER NOT NULL,
  scanned_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS transfers (
  reddit_id TEXT NOT NULL,
  lemmy_origin TEXT NOT NULL,
  community TEXT NOT NULL,
  lemmy_post_id INTEGER,
  lemmy_url TEXT,
  status TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (reddit_id, lemmy_origin, community)
) STRICT;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS watch_seen (
  feed TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  checksum TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  PRIMARY KEY (feed, entry_id)
) STRICT;

CREATE TABLE IF NOT EXISTS watch_pending (
  feed TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  checksum TEXT NOT NULL,
  post_json TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_attempt_at TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  PRIMARY KEY (feed, entry_id)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_posts_batch ON posts (scan_batch, scan_index);
CREATE INDEX IF NOT EXISTS idx_watch_seen_checksum ON watch_seen (feed, checksum);
CREATE INDEX IF NOT EXISTS idx_watch_pending_attempt ON watch_pending (feed, last_attempt_at);
`;

function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* Die Transaktion ist bereits beendet. */
    }
    throw error;
  }
}

export function recoverPending(db) {
  db.prepare(`
    UPDATE transfers
    SET status = 'failed',
        error = 'Unterbrochen, bevor der Abschluss gespeichert wurde.'
    WHERE status = 'pending'
  `).run();
}

export function openStore(filename) {
  if (filename !== ":memory:") fs.mkdirSync(path.dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  if (filename !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 4000");
  db.exec(SCHEMA);
  recoverPending(db);
  return db;
}

function parseGallery(value) {
  try {
    const parsed = JSON.parse(value || "[]");
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function statusOf(row) {
  if (row.transfer_status === "transferred" || row.transfer_status === "failed" || row.transfer_status === "pending") {
    return row.transfer_status;
  }
  return "fresh";
}

function rowToPost(row) {
  return {
    redditId: row.reddit_id,
    subreddit: row.subreddit,
    title: row.title,
    author: row.author,
    permalink: row.permalink,
    createdUtc: row.created_utc,
    score: row.score,
    numComments: row.num_comments,
    nsfw: Boolean(row.nsfw),
    spoiler: Boolean(row.spoiler),
    stickied: Boolean(row.stickied),
    isSelf: Boolean(row.is_self),
    isGallery: Boolean(row.is_gallery),
    isVideo: Boolean(row.is_video),
    url: row.url,
    selftext: row.selftext,
    selftextPreview: clip(row.selftext, 220),
    thumbnail: row.thumbnail,
    flair: row.flair,
    domain: row.domain,
    gallery: parseGallery(row.gallery_json),
    status: statusOf(row),
    lemmyUrl: row.lemmy_url || "",
    error: row.transfer_error || "",
  };
}

const UPSERT_POST = `
INSERT INTO posts (
  reddit_id, subreddit, title, author, permalink, created_utc, score, num_comments,
  nsfw, spoiler, stickied, is_self, is_gallery, is_video, url, selftext, thumbnail,
  flair, domain, gallery_json, scan_batch, scan_index, scanned_at
) VALUES (
  :reddit_id, :subreddit, :title, :author, :permalink, :created_utc, :score, :num_comments,
  :nsfw, :spoiler, :stickied, :is_self, :is_gallery, :is_video, :url, :selftext, :thumbnail,
  :flair, :domain, :gallery_json, :scan_batch, :scan_index, :scanned_at
)
ON CONFLICT(reddit_id) DO UPDATE SET
  subreddit = excluded.subreddit,
  title = excluded.title,
  author = excluded.author,
  permalink = excluded.permalink,
  created_utc = excluded.created_utc,
  score = excluded.score,
  num_comments = excluded.num_comments,
  nsfw = excluded.nsfw,
  spoiler = excluded.spoiler,
  stickied = excluded.stickied,
  is_self = excluded.is_self,
  is_gallery = excluded.is_gallery,
  is_video = excluded.is_video,
  url = excluded.url,
  selftext = excluded.selftext,
  thumbnail = excluded.thumbnail,
  flair = excluded.flair,
  domain = excluded.domain,
  gallery_json = excluded.gallery_json,
  scan_batch = excluded.scan_batch,
  scan_index = excluded.scan_index,
  scanned_at = excluded.scanned_at
`;

function postParams(post, batch, index, scannedAt) {
  return {
    reddit_id: post.redditId,
    subreddit: post.subreddit,
    title: clip(post.title, 300),
    author: clip(post.author || "[unbekannt]", 80) || "[unbekannt]",
    permalink: post.permalink,
    created_utc: Math.trunc(Number(post.createdUtc) || 0),
    score: Math.trunc(Number(post.score) || 0),
    num_comments: Math.trunc(Number(post.numComments) || 0),
    nsfw: post.nsfw ? 1 : 0,
    spoiler: post.spoiler ? 1 : 0,
    stickied: post.stickied ? 1 : 0,
    is_self: post.isSelf ? 1 : 0,
    is_gallery: post.isGallery ? 1 : 0,
    is_video: post.isVideo ? 1 : 0,
    url: post.url || "",
    selftext: clip(post.selftext || "", 50000),
    thumbnail: post.thumbnail || "",
    flair: clip(post.flair || "", 60),
    domain: clip(post.domain || "", 80),
    gallery_json: JSON.stringify(Array.isArray(post.gallery) ? post.gallery.slice(0, 20) : []),
    scan_batch: batch,
    scan_index: index,
    scanned_at: scannedAt,
  };
}

export function saveScan(db, posts) {
  const batch = new Date().toISOString();
  const scannedAt = batch;
  const upsert = db.prepare(UPSERT_POST);
  const meta = db.prepare(`
    INSERT INTO meta (key, value) VALUES ('scan_batch', :value)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  transaction(db, () => {
    posts.forEach((post, index) => {
      if (!isEntryId(post.redditId || "")) return;
      upsert.run(postParams(post, batch, index, scannedAt));
    });
    meta.run({ value: batch });
  });
  return batch;
}

export function latestBatch(db) {
  return readMeta(db, "scan_batch");
}

export function readMeta(db, key) {
  return db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key)?.value ?? null;
}

export function writeMeta(db, key, value) {
  db.prepare(`
    INSERT INTO meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value));
}

export function rememberPosts(db, posts) {
  const scannedAt = new Date().toISOString();
  let batch = latestBatch(db);
  const createdBatch = !batch;
  if (!batch) batch = scannedAt;
  const upsert = db.prepare(UPSERT_POST);
  const existing = db.prepare(`SELECT scan_batch, scan_index FROM posts WHERE reddit_id = ?`);
  const maxIndex = db.prepare(`SELECT COALESCE(MAX(scan_index), -1) AS n FROM posts WHERE scan_batch = ?`);
  let next = Number(maxIndex.get(batch)?.n ?? -1) + 1;
  transaction(db, () => {
    for (const post of posts) {
      if (!isEntryId(post.redditId || "")) continue;
      const row = existing.get(post.redditId);
      if (row) {
        upsert.run(postParams(post, row.scan_batch, row.scan_index, scannedAt));
      } else {
        upsert.run(postParams(post, batch, next, scannedAt));
        next += 1;
      }
    }
    if (createdBatch) writeMeta(db, "scan_batch", batch);
  });
  return batch;
}

const ANNOTATED = `
SELECT p.*, t.status AS transfer_status, t.lemmy_url, t.error AS transfer_error
FROM posts p
LEFT JOIN transfers t
  ON t.reddit_id = p.reddit_id
 AND t.lemmy_origin = ?
 AND t.community = ?
`;

export function listCurrent(db, { origin = "", community = "" } = {}) {
  const batch = latestBatch(db);
  if (!batch) return { batch: null, posts: [] };
  const rows = db.prepare(`${ANNOTATED} WHERE p.scan_batch = ? ORDER BY p.scan_index ASC`).all(origin, community, batch);
  return { batch, posts: rows.map(rowToPost) };
}

export function getAnnotated(db, redditId, origin = "", community = "") {
  const row = db.prepare(`${ANNOTATED} WHERE p.reddit_id = ?`).get(origin, community, redditId);
  return row ? rowToPost(row) : null;
}

export function postsForTransfer(db, { scope, ids = [], origin = "", community = "" }) {
  if (scope === "selected") {
    return ids
      .map((id) => getAnnotated(db, id, origin, community))
      .filter(Boolean);
  }
  const { posts } = listCurrent(db, { origin, community });
  if (scope === "failed") return posts.filter((post) => post.status === "failed");
  return posts.filter((post) => post.status === "fresh" && !post.stickied);
}

export function getTransfer(db, redditId, origin, community) {
  return (
    db.prepare(`
      SELECT reddit_id, lemmy_origin, community, lemmy_post_id, lemmy_url, status, error, created_at
      FROM transfers
      WHERE reddit_id = ? AND lemmy_origin = ? AND community = ?
    `).get(redditId, origin, community) || null
  );
}

const CLAIM = `
INSERT INTO transfers (reddit_id, lemmy_origin, community, status, error, created_at)
VALUES (:reddit_id, :lemmy_origin, :community, 'pending', NULL, :created_at)
ON CONFLICT(reddit_id, lemmy_origin, community) DO UPDATE SET
  status = 'pending',
  error = NULL,
  lemmy_post_id = NULL,
  lemmy_url = NULL,
  created_at = excluded.created_at
`;

export function claim(db, { redditId, origin, community }) {
  return transaction(db, () => {
    const row = getTransfer(db, redditId, origin, community);
    if (row?.status === "transferred") return { ok: false, reason: "exists" };
    if (row?.status === "pending") return { ok: false, reason: "busy" };
    db.prepare(CLAIM).run({
      reddit_id: redditId,
      lemmy_origin: origin,
      community,
      created_at: new Date().toISOString(),
    });
    return { ok: true };
  });
}

const MARK = `
INSERT INTO transfers (
  reddit_id, lemmy_origin, community, lemmy_post_id, lemmy_url, status, error, created_at
) VALUES (
  :reddit_id, :lemmy_origin, :community, :lemmy_post_id, :lemmy_url, 'transferred', NULL, :created_at
)
ON CONFLICT(reddit_id, lemmy_origin, community) DO UPDATE SET
  lemmy_post_id = excluded.lemmy_post_id,
  lemmy_url = excluded.lemmy_url,
  status = 'transferred',
  error = NULL,
  created_at = excluded.created_at
`;

export function markTransferred(db, { redditId, origin, community, lemmyPostId = null, lemmyUrl = "" }) {
  transaction(db, () => {
    db.prepare(MARK).run({
      reddit_id: redditId,
      lemmy_origin: origin,
      community,
      lemmy_post_id: lemmyPostId,
      lemmy_url: lemmyUrl,
      created_at: new Date().toISOString(),
    });
  });
}

export function markFailed(db, { redditId, origin, community, error }) {
  transaction(db, () => {
    const result = db.prepare(`
      UPDATE transfers
      SET status = 'failed', error = :error
      WHERE reddit_id = :reddit_id AND lemmy_origin = :lemmy_origin AND community = :community
    `).run({
      error: clip(error || "Unbekannter Fehler", 500),
      reddit_id: redditId,
      lemmy_origin: origin,
      community,
    });
    if (result.changes === 0) {
      db.prepare(`
        INSERT INTO transfers (reddit_id, lemmy_origin, community, status, error, created_at)
        VALUES (:reddit_id, :lemmy_origin, :community, 'failed', :error, :created_at)
      `).run({
        reddit_id: redditId,
        lemmy_origin: origin,
        community,
        error: clip(error || "Unbekannter Fehler", 500),
        created_at: new Date().toISOString(),
      });
    }
  });
}

export function listHistory(db) {
  return db.prepare(`
    SELECT t.reddit_id, t.lemmy_origin, t.community, t.lemmy_url, t.created_at,
           COALESCE(p.title, t.reddit_id) AS title,
           p.permalink, p.author, p.subreddit
    FROM transfers t
    LEFT JOIN posts p ON p.reddit_id = t.reddit_id
    WHERE t.status = 'transferred'
    ORDER BY t.created_at DESC
    LIMIT 500
  `).all().map((row) => ({
    redditId: row.reddit_id,
    origin: row.lemmy_origin,
    community: row.community,
    lemmyUrl: row.lemmy_url || "",
    createdAt: row.created_at,
    title: row.title,
    permalink: row.permalink || "",
    author: row.author || "",
    subreddit: row.subreddit || "",
  }));
}

export function isWatchSeen(db, feed, entryId, checksum) {
  return Boolean(
    db.prepare(`
      SELECT 1
      FROM watch_seen
      WHERE feed = ? AND (entry_id = ? OR checksum = ?)
      LIMIT 1
    `).get(feed, entryId, checksum),
  );
}

export function markWatchSeen(db, feed, posts, seenAt = new Date().toISOString()) {
  const list = (posts || []).filter((post) => isEntryId(post?.redditId || ""));
  if (!list.length) return 0;
  const insert = db.prepare(`
    INSERT INTO watch_seen (feed, entry_id, checksum, first_seen_at)
    VALUES (:feed, :entry_id, :checksum, :first_seen_at)
    ON CONFLICT(feed, entry_id) DO NOTHING
  `);
  let inserted = 0;
  transaction(db, () => {
    for (const post of list) {
      const result = insert.run({
        feed,
        entry_id: post.redditId,
        checksum: post.checksum || watchChecksum(post),
        first_seen_at: seenAt,
      });
      inserted += Number(result.changes || 0);
    }
  });
  return inserted;
}

export function seedWatchSeenFromTransfers(db, feed, { origin = "", community = "" } = {}) {
  const rows = origin && community
    ? db.prepare(`
        SELECT t.reddit_id, p.title, p.permalink, p.url
        FROM transfers t
        LEFT JOIN posts p ON p.reddit_id = t.reddit_id
        WHERE t.status = 'transferred' AND t.lemmy_origin = ? AND t.community = ?
      `).all(origin, community)
    : db.prepare(`
        SELECT DISTINCT t.reddit_id, p.title, p.permalink, p.url
        FROM transfers t
        LEFT JOIN posts p ON p.reddit_id = t.reddit_id
        WHERE t.status = 'transferred'
      `).all();
  const entries = rows.map((row) => ({
    redditId: row.reddit_id,
    title: row.title || "",
    permalink: row.permalink || "",
    url: row.url || "",
  }));
  return markWatchSeen(db, feed, entries);
}

export function saveWatchPending(db, feed, posts, nowIso = new Date().toISOString()) {
  const list = (posts || []).filter((post) => isEntryId(post?.redditId || ""));
  if (!list.length) return 0;
  const upsert = db.prepare(`
    INSERT INTO watch_pending (feed, entry_id, checksum, post_json, first_seen_at, last_attempt_at, attempts)
    VALUES (:feed, :entry_id, :checksum, :post_json, :first_seen_at, :last_attempt_at, 1)
    ON CONFLICT(feed, entry_id) DO UPDATE SET
      checksum = excluded.checksum,
      post_json = excluded.post_json,
      last_attempt_at = excluded.last_attempt_at,
      attempts = watch_pending.attempts + 1
  `);
  transaction(db, () => {
    for (const post of list) {
      upsert.run({
        feed,
        entry_id: post.redditId,
        checksum: post.checksum || watchChecksum(post),
        post_json: JSON.stringify(post),
        first_seen_at: nowIso,
        last_attempt_at: nowIso,
      });
    }
  });
  return list.length;
}

export function listWatchPending(db, feed) {
  const rows = db.prepare(`
    SELECT entry_id, checksum, post_json, first_seen_at, last_attempt_at, attempts
    FROM watch_pending
    WHERE feed = ?
    ORDER BY first_seen_at ASC
  `).all(feed);
  const out = [];
  for (const row of rows) {
    try {
      const post = JSON.parse(row.post_json);
      if (post && isEntryId(post.redditId || "")) {
        out.push({
          entryId: row.entry_id,
          checksum: row.checksum,
          post,
          firstSeenAt: row.first_seen_at,
          lastAttemptAt: row.last_attempt_at,
          attempts: row.attempts,
        });
      }
    } catch {
      /* Ungültiger JSON-Eintrag wird ignoriert. */
    }
  }
  return out;
}

export function removeWatchPending(db, feed, entryIds) {
  const ids = (entryIds || []).filter((id) => isEntryId(id || ""));
  if (!ids.length) return 0;
  const del = db.prepare(`DELETE FROM watch_pending WHERE feed = ? AND entry_id = ?`);
  let removed = 0;
  transaction(db, () => {
    for (const id of ids) {
      removed += Number(del.run(feed, id).changes || 0);
    }
  });
  return removed;
}

export function listRepairableTransfers(db, { origin = "", community = "" } = {}) {
  if (!origin || !community) return [];
  const rows = db.prepare(`
    SELECT t.reddit_id AS t_reddit_id, t.lemmy_post_id, t.lemmy_url, t.created_at AS transferred_at,
           p.reddit_id AS p_reddit_id, p.*
    FROM transfers t
    LEFT JOIN posts p ON p.reddit_id = t.reddit_id
    WHERE t.status = 'transferred'
      AND t.lemmy_origin = ?
      AND t.community = ?
      AND t.lemmy_post_id IS NOT NULL
      AND t.reddit_id LIKE 't3_%'
    ORDER BY t.created_at DESC
    LIMIT 100
  `).all(origin, community);
  const out = [];
  for (const row of rows) {
    const complete = Boolean(row.p_reddit_id)
      && /\/r\/[A-Za-z0-9_]+\/comments\/[a-z0-9]+\//.test(row.permalink || "")
      && row.author
      && row.author !== "[unbekannt]"
      && Number(row.created_utc) > 0;
    if (complete) continue;
    const base = row.p_reddit_id
      ? rowToPost({ ...row, reddit_id: row.t_reddit_id, transfer_status: "transferred", transfer_error: "" })
      : {
          redditId: row.t_reddit_id,
          subreddit: "",
          title: row.t_reddit_id,
          author: "[unbekannt]",
          permalink: `https://www.reddit.com/comments/${row.t_reddit_id.slice(3)}/`,
          createdUtc: 0,
          score: 0,
          numComments: 0,
          nsfw: false,
          spoiler: false,
          stickied: false,
          isSelf: true,
          isGallery: false,
          isVideo: false,
          url: "",
          selftext: "",
          selftextPreview: "",
          thumbnail: "",
          flair: "",
          domain: "",
          gallery: [],
          status: "transferred",
          lemmyUrl: row.lemmy_url || "",
          error: "",
        };
    out.push({
      ...base,
      lemmyPostId: row.lemmy_post_id,
      lemmyUrl: row.lemmy_url || "",
    });
  }
  return out;
}
