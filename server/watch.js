import { canonicalCommunity, isEntryId, normalizeServer, resolveFeed, watchChecksum } from "./util.js";
import {
  isWatchSeen,
  markWatchSeen,
  readMeta,
  rememberPosts,
  seedWatchSeenFromTransfers,
  writeMeta,
} from "./store.js";

export const WATCH_MS = 5 * 60 * 1000;

function validFeedEntries(posts) {
  const out = [];
  const seenIds = new Set();
  const seenChecksums = new Set();
  for (const post of posts || []) {
    if (!post || post.stickied) continue;
    if (!isEntryId(post.redditId)) continue;
    const checksum = watchChecksum(post);
    if (seenIds.has(post.redditId) || seenChecksums.has(checksum)) continue;
    seenIds.add(post.redditId);
    seenChecksums.add(checksum);
    out.push({ post, checksum });
  }
  return out;
}

export function selectUnseenPosts(db, feed, posts) {
  const out = [];
  for (const { post, checksum } of validFeedEntries(posts)) {
    if (isWatchSeen(db, feed, post.redditId, checksum)) continue;
    out.push(post);
  }
  return out;
}

function cursorKey(feed) {
  return `watch:${feed}`;
}

function initKey(feed) {
  return `watch_init:${feed}`;
}

function targetOf(config) {
  try {
    if (!config.lemmyServer || !config.lemmyCommunity) return { origin: "", community: "" };
    const origin = normalizeServer(config.lemmyServer);
    return { origin, community: canonicalCommunity(config.lemmyCommunity, origin) };
  } catch {
    return { origin: "", community: "" };
  }
}

function readyConfig(config) {
  let feed = "";
  try {
    feed = resolveFeed(config);
  } catch (error) {
    throw new Error(error.message || "Die Feed-Adresse ist ungültig.");
  }
  if (!feed) throw new Error("Mitlauf braucht die Adresse eines RSS- oder Atom-Feeds.");
  if (!config.lemmyServer || !config.lemmyCommunity || !config.lemmyUsername || !config.lemmyPassword) {
    throw new Error("Mitlauf braucht Feed, Lemmy-Server, Community, Benutzername und Passwort. Er veröffentlicht wirklich.");
  }
  return feed;
}

function handledPosts(unseen, summary, cancelled) {
  if (Array.isArray(summary?.results)) {
    const doneIds = new Set(
      summary.results
        .filter((item) => item?.action === "posted" || item?.action === "skipped")
        .map((item) => item.redditId),
    );
    return unseen.filter((post) => doneIds.has(post.redditId));
  }
  if (!cancelled && !summary?.failed) return unseen;
  return [];
}

export function createWatch({
  db,
  getConfig,
  fetchRss,
  transfer,
  intervalMs = WATCH_MS,
  now = () => Date.now(),
}) {
  let running = false;
  let nextAt = 0;
  let lastRunAt = 0;
  let lastNote = "Gestoppt.";
  let activeJob = null;
  let wake = null;
  const events = [];

  function log(kind, message) {
    events.push({ at: new Date().toISOString(), kind, message });
    if (events.length > 40) events.shift();
  }

  function status() {
    return {
      running,
      nextAt: nextAt ? new Date(nextAt).toISOString() : null,
      lastRunAt: lastRunAt ? new Date(lastRunAt).toISOString() : null,
      lastNote,
      events: events.slice(),
    };
  }

  async function tick() {
    const config = getConfig();
    const feed = readyConfig(config);
    const started = now();
    const startedIso = new Date(started).toISOString();
    const initialized = Boolean(readMeta(db, initKey(feed)));
    const hadLegacyCursor = Boolean(readMeta(db, cursorKey(feed)));

    log("info", `Prüfe den Feed ${feed} auf neue Einträge.`);
    const { posts } = await fetchRss({ config, feed, shouldCancel: () => !running });
    if (!running) return;

    const markRun = () => {
      writeMeta(db, cursorKey(feed), String(started));
      lastRunAt = started;
    };

    if (!initialized) {
      const target = targetOf(config);
      seedWatchSeenFromTransfers(db, feed, target);
      writeMeta(db, initKey(feed), String(started));
      if (!hadLegacyCursor) {
        const baseline = validFeedEntries(posts).map((entry) => entry.post);
        markWatchSeen(db, feed, baseline, startedIso);
        markRun();
        lastNote = baseline.length
          ? `Erstlauf: ${baseline.length} vorhandene Einträge als Ausgangsstand gemerkt.`
          : "Erstlauf abgeschlossen. Ab der nächsten Prüfung werden neue Einträge veröffentlicht.";
        log("info", `${lastNote} Neue Einträge werden ab der nächsten Prüfung unabhängig vom Datum veröffentlicht.`);
        return;
      }
      log("info", "Mitlauf auf Kennungs- und Prüfsummen-Erkennung umgestellt.");
    }

    const unseen = selectUnseenPosts(db, feed, posts);
    if (!unseen.length) {
      markRun();
      lastNote = "Keine neuen Feed-Einträge.";
      log("info", lastNote);
      return;
    }

    rememberPosts(db, unseen);
    const job = { cancel: false, events: [], summary: null };
    activeJob = job;
    try {
      const summary = await transfer({
        db,
        config,
        job,
        body: {
          scope: "selected",
          ids: unseen.map((post) => post.redditId),
          dryRun: false,
        },
      });
      for (const event of job.events) log(event.kind, event.message);
      const completed = handledPosts(unseen, summary, job.cancel);
      if (completed.length) markWatchSeen(db, feed, completed, startedIso);
      if (job.cancel) {
        lastNote = "Prüfung abgebrochen.";
        log("warn", lastNote);
        return;
      }
      markRun();
      lastNote = `${summary.posted} veröffentlicht, ${summary.skipped} übersprungen, ${summary.failed} fehlgeschlagen.`;
      log("ok", lastNote);
    } finally {
      activeJob = null;
    }
  }

  async function loop() {
    while (running) {
      try {
        await tick();
      } catch (error) {
        lastNote = error?.message || "Die Prüfung ist fehlgeschlagen.";
        log("error", lastNote);
      }
      if (!running) break;
      nextAt = now() + intervalMs;
      const stopped = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), intervalMs);
        wake = () => {
          clearTimeout(timer);
          resolve(true);
        };
      });
      wake = null;
      if (stopped || !running) break;
    }
    nextAt = 0;
    running = false;
  }

  return {
    start() {
      readyConfig(getConfig());
      if (running) return status();
      running = true;
      lastNote = "Mitlauf gestartet.";
      log("info", "Mitlauf gestartet. Alle 5 Minuten werden neue Feed-Einträge anhand ihrer Kennung und Prüfsumme erkannt und veröffentlicht.");
      loop().catch((error) => {
        running = false;
        nextAt = 0;
        lastNote = error?.message || "Der Mitlauf ist abgebrochen.";
        log("error", lastNote);
      });
      return status();
    },
    stop() {
      if (!running && !activeJob) {
        lastNote = "Gestoppt.";
        return status();
      }
      running = false;
      if (activeJob) activeJob.cancel = true;
      wake?.();
      nextAt = 0;
      lastNote = "Mitlauf gestoppt.";
      log("info", lastNote);
      return status();
    },
    status,
  };
}
