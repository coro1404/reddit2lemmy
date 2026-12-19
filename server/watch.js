import { canonicalCommunity, isEntryId, normalizeServer, resolveFeed, watchChecksum } from "./util.js";
import { completeRedditPosts, needsRedditPost } from "./reddit.js";
import {
  isWatchSeen,
  listRepairableTransfers,
  listWatchPending,
  markWatchSeen,
  readMeta,
  rememberPosts,
  removeWatchPending,
  saveWatchPending,
  seedWatchSeenFromTransfers,
  writeMeta,
} from "./store.js";

export const WATCH_MS = 5 * 60 * 1000;
export const PENDING_RETRY_MS = 30 * 60 * 1000;
export const MAX_PENDING_AGE_MS = 14 * 24 * 60 * 60 * 1000;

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
  if (!cancelled && !summary?.failed && !summary?.deferred) return unseen;
  return [];
}

function deferredFromSummary(candidates, summary) {
  if (!Array.isArray(summary?.results)) return [];
  const deferredIds = new Set(
    summary.results
      .filter((item) => item?.action === "deferred")
      .map((item) => item.redditId),
  );
  return candidates.filter((post) => deferredIds.has(post.redditId));
}

export function createWatch({
  db,
  getConfig,
  fetchRss,
  transfer,
  repair = null,
  hydratePosts = completeRedditPosts,
  intervalMs = WATCH_MS,
  pendingRetryMs = PENDING_RETRY_MS,
  maxPendingAgeMs = MAX_PENDING_AGE_MS,
  repairIntervalMs = PENDING_RETRY_MS,
  now = () => Date.now(),
}) {
  let running = false;
  let nextAt = 0;
  let lastRunAt = 0;
  let lastRepairAt = 0;
  let lastNote = "Gestoppt.";
  let activeJob = null;
  let wake = null;
  const events = [];

  function log(kind, message) {
    events.push({ at: new Date().toISOString(), kind, message });
    if (events.length > 40) events.shift();
  }

  function currentPendingCount() {
    try {
      const feed = resolveFeed(getConfig());
      return feed ? listWatchPending(db, feed).length : 0;
    } catch {
      return 0;
    }
  }

  function status() {
    return {
      running,
      nextAt: nextAt ? new Date(nextAt).toISOString() : null,
      lastRunAt: lastRunAt ? new Date(lastRunAt).toISOString() : null,
      pendingCount: currentPendingCount(),
      lastNote,
      events: events.slice(),
    };
  }

  async function maybeRepairStubs(config, started) {
    if (typeof repair !== "function" || !running) return;
    if (lastRepairAt && started - lastRepairAt < repairIntervalMs) return;
    const target = targetOf(config);
    const stubs = listRepairableTransfers(db, target);
    if (!stubs.length) return;
    lastRepairAt = started;
    const job = { cancel: false, events: [], summary: null };
    activeJob = job;
    try {
      const summary = await repair({
        db,
        config,
        job,
        body: { dryRun: false },
      });
      for (const event of job.events) log(event.kind, event.message);
      if (summary?.repaired) {
        log("ok", `${summary.repaired} unvollständige Lemmy-Beiträge automatisch aktualisiert.`);
      }
    } catch (error) {
      log("warn", `Automatische Nachbesserung fehlgeschlagen: ${error.message}`);
    } finally {
      activeJob = null;
    }
  }

  async function tick() {
    const config = getConfig();
    const feed = readyConfig(config);
    const started = now();
    const startedIso = new Date(started).toISOString();
    const requireFullReddit = config.requireFullReddit !== false;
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

    const pendingRows = listWatchPending(db, feed);
    const expiredPosts = [];
    const alreadySeenIds = [];
    const pendingById = new Map();
    const duePending = [];
    for (const row of pendingRows) {
      if (isWatchSeen(db, feed, row.entryId, row.checksum)) {
        alreadySeenIds.push(row.entryId);
        continue;
      }
      const firstMs = Date.parse(row.firstSeenAt) || started;
      if (started - firstMs > maxPendingAgeMs) {
        expiredPosts.push(row.post);
        continue;
      }
      pendingById.set(row.entryId, row);
      const lastAttemptMs = Date.parse(row.lastAttemptAt) || 0;
      if (started - lastAttemptMs >= pendingRetryMs) {
        duePending.push(row.post);
      }
    }
    if (alreadySeenIds.length) removeWatchPending(db, feed, alreadySeenIds);
    if (expiredPosts.length) {
      removeWatchPending(db, feed, expiredPosts.map((post) => post.redditId));
      markWatchSeen(db, feed, expiredPosts, startedIso);
      log("warn", `${expiredPosts.length} zurückgestellte Beiträge waren dauerhaft nicht abrufbar und wurden verworfen.`);
    }

    const unseen = selectUnseenPosts(db, feed, posts);
    const unseenById = new Map(unseen.map((post) => [post.redditId, post]));

    const toRetry = duePending.filter((post) => !unseenById.has(post.redditId));
    let retriedPosts = [];
    if (toRetry.length && running) {
      const hydrated = await hydratePosts(toRetry, {
        config,
        userAgent: config.userAgent,
        shouldCancel: () => !running,
      });
      if (!running) return;
      retriedPosts = hydrated.posts || [];
    }

    const ready = [];
    const newlyDeferred = [];
    for (const post of unseen) {
      if (requireFullReddit && needsRedditPost(post)) {
        const existing = pendingById.get(post.redditId);
        const lastAttemptMs = existing ? (Date.parse(existing.lastAttemptAt) || 0) : 0;
        if (!existing || started - lastAttemptMs >= pendingRetryMs) {
          newlyDeferred.push(post);
        }
      } else {
        ready.push(post);
      }
    }
    for (const post of retriedPosts) {
      if (requireFullReddit && needsRedditPost(post)) {
        newlyDeferred.push(post);
      } else {
        ready.push(post);
      }
    }

    if (newlyDeferred.length) {
      saveWatchPending(db, feed, newlyDeferred, startedIso);
      log(
        "warn",
        `${newlyDeferred.length} ${newlyDeferred.length === 1 ? "Reddit-Beitrag ist" : "Reddit-Beiträge sind"} noch nicht vollständig abrufbar — zurückgestellt (wird automatisch erneut geprüft).`,
      );
    }

    if (!ready.length) {
      await maybeRepairStubs(config, started);
      markRun();
      const waiting = listWatchPending(db, feed).length;
      lastNote = waiting
        ? `Keine veröffentlichbaren Einträge (${waiting} warten auf vollständige Reddit-Daten).`
        : "Keine neuen Feed-Einträge.";
      log("info", lastNote);
      return;
    }

    rememberPosts(db, ready);
    const job = { cancel: false, events: [], summary: null };
    activeJob = job;
    try {
      const summary = await transfer({
        db,
        config,
        job,
        body: {
          scope: "selected",
          ids: ready.map((post) => post.redditId),
          dryRun: false,
          requireFullReddit,
        },
      });
      for (const event of job.events) log(event.kind, event.message);
      const completed = handledPosts(ready, summary, job.cancel);
      if (completed.length) {
        markWatchSeen(db, feed, completed, startedIso);
        removeWatchPending(db, feed, completed.map((post) => post.redditId));
      }
      const deferredNow = deferredFromSummary(ready, summary);
      if (deferredNow.length) {
        saveWatchPending(db, feed, deferredNow, startedIso);
      }
      if (job.cancel) {
        lastNote = "Prüfung abgebrochen.";
        log("warn", lastNote);
        return;
      }
      markRun();
      const waiting = listWatchPending(db, feed).length;
      const waitNote = waiting ? `, ${waiting} zurückgestellt` : "";
      lastNote = `${summary.posted} veröffentlicht, ${summary.skipped} übersprungen${waitNote}, ${summary.failed} fehlgeschlagen.`;
      log("ok", lastNote);
    } finally {
      activeJob = null;
    }

    await maybeRepairStubs(config, started);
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
