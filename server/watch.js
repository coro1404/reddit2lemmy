import { isEntryId, resolveFeed } from "./util.js";
import { readMeta, rememberPosts, writeMeta } from "./store.js";

export const WATCH_MS = 5 * 60 * 1000;

export function cutoffSeconds(nowMs, previousMs) {
  const windowStart = nowMs - WATCH_MS;
  const floor = previousMs ? Math.max(Number(previousMs) || 0, windowStart) : windowStart;
  return Math.floor(floor / 1000);
}

export function selectRecentPosts(posts, cutoff) {
  return (posts || []).filter((post) => {
    if (!post || post.stickied) return false;
    if (!isEntryId(post.redditId)) return false;
    const seen = Math.trunc(Number(post.seenUtc) || 0);
    const stamp = seen > 0 ? seen : Math.trunc(Number(post.createdUtc) || 0);
    return stamp >= cutoff;
  });
}

function cursorKey(feed) {
  return `watch:${feed}`;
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
    const previous = Number(readMeta(db, cursorKey(feed))) || 0;
    const cutoff = cutoffSeconds(started, previous || null);
    log("info", `Prüfe den Feed ${feed}. Nur Einträge seit ${new Date(cutoff * 1000).toISOString()} UTC.`);
    const { posts } = await fetchRss({ config, feed, shouldCancel: () => !running });
    if (!running) return;
    const recent = selectRecentPosts(posts, cutoff);
    const mark = () => {
      writeMeta(db, cursorKey(feed), String(started));
      lastRunAt = started;
    };
    if (!recent.length) {
      mark();
      lastNote = "Keine neuen RSS-Beiträge in diesem Fenster.";
      log("info", lastNote);
      return;
    }
    rememberPosts(db, recent);
    const job = { cancel: false, events: [], summary: null };
    activeJob = job;
    try {
      const summary = await transfer({
        db,
        config,
        job,
        body: {
          scope: "selected",
          ids: recent.map((post) => post.redditId),
          dryRun: false,
        },
      });
      for (const event of job.events) log(event.kind, event.message);
      if (job.cancel) {
        lastNote = "Prüfung abgebrochen.";
        log("warn", lastNote);
        return;
      }
      mark();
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
      log("info", "Mitlauf gestartet. Alle 5 Minuten werden nur neue RSS-Beiträge dieses Fensters veröffentlicht.");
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
