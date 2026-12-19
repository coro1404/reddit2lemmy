import { buildLemmyBody, canonicalCommunity, clip, clipTitle, formatUtc, isEntryId, isLemmyRateLimit, markerFor, normalizeServer, outboundUrl, redditPermalink, shouldRehost, sleep as defaultSleep } from "./util.js";
import * as lemmyApi from "./lemmy.js";
import { limitsFromSite } from "./lemmy.js";
import * as redditApi from "./reddit.js";
import { completeRedditPosts, needsRedditPost } from "./reddit.js";
import { claim, getTransfer, listRepairableTransfers, markFailed, markTransferred, postsForTransfer, rememberPosts } from "./store.js";

function log(job, kind, message, extra = {}) {
  job.events.push({ at: new Date().toISOString(), kind, message, ...extra });
  if (job.events.length > 400) job.events.shift();
}

function targetFrom(config, dryRun) {
  const serverRaw = String(config.lemmyServer || "").trim();
  const communityRaw = String(config.lemmyCommunity || "").trim();
  if (!serverRaw || !communityRaw) {
    if (!dryRun) throw new Error("Server und Community werden zum Veröffentlichen gebraucht.");
    return null;
  }
  const origin = normalizeServer(serverRaw);
  const community = canonicalCommunity(communityRaw, origin);
  if (!dryRun && (!config.lemmyUsername || !config.lemmyPassword)) {
    throw new Error("Benutzername und Passwort für Lemmy fehlen.");
  }
  return { origin, community, communityId: config.lemmyCommunityId || null };
}

export function createRateState() {
  const byOrigin = new Map();
  return {
    forOrigin(origin, limits) {
      const key = origin || "";
      let state = byOrigin.get(key);
      if (!state) {
        state = {
          gaps: {
            post: limits.post.gapMs,
            comment: limits.comment.gapMs,
            image: limits.image.gapMs,
            search: 0,
          },
          lastCall: { post: 0, comment: 0, image: 0, search: 0 },
        };
        byOrigin.set(key, state);
      } else {
        state.gaps.post = Math.max(state.gaps.post, limits.post.gapMs);
        state.gaps.comment = Math.max(state.gaps.comment, limits.comment.gapMs);
        state.gaps.image = Math.max(state.gaps.image, limits.image.gapMs);
      }
      return state;
    },
  };
}

async function prepareMedia(post, { rehost, dryRun, lemmy, server, jwt, userAgent, notes, limitImage }) {
  let url = outboundUrl(post);
  const rawGallery = [...(post.gallery || [])];
  const rewrite = async (source) => {
    if (!shouldRehost(source)) return source;
    if (dryRun || !rehost) {
      if (rehost) notes.push("Bild würde auf die Instanz kopiert");
      return source;
    }
    try {
      const upload = () => lemmy.rehostImage({ server, jwt, sourceUrl: source, userAgent });
      return await (limitImage ? limitImage(upload) : upload());
    } catch (error) {
      if (error?.code === "cancelled") throw error;
      notes.push(`Bild bleibt beim Original: ${error.message}`);
      return source;
    }
  };
  if (url) url = await rewrite(url);
  const gallery = [];
  for (const item of rawGallery) {
    gallery.push(await rewrite(item));
  }
  return { url, gallery, notes };
}

export async function runTransfer({
  db,
  config,
  job,
  body = {},
  lemmy = lemmyApi,
  reddit = redditApi,
  pause = defaultSleep,
  rateState = null,
}) {
  const dryRun = typeof body.dryRun === "boolean" ? body.dryRun : config.dryRun !== false;
  const rehost = typeof body.rehostImages === "boolean" ? body.rehostImages : config.rehostImages !== false;
  const includeComments = typeof body.includeComments === "boolean" ? body.includeComments : Boolean(config.includeComments);
  const requireFullReddit = typeof body.requireFullReddit === "boolean"
    ? body.requireFullReddit
    : config.requireFullReddit !== false;
  const commentLimit = Math.max(0, Math.min(40, Number(body.commentLimit ?? config.commentLimit) || 0));
  const summary = { posted: 0, wouldPost: 0, skipped: 0, deferred: 0, failed: 0, results: [] };
  const seen = new Set();
  let remoteOk = true;
  let remoteWarned = false;
  let aborted = false;

  const finish = (kind, message, extra) => {
    summaryNote(summary, extra?.redditId, kind === "dry" ? "would-post" : kind === "ok" ? "posted" : kind === "error" ? "failed" : "skipped", extra?.title);
    log(job, kind, message, extra);
  };

  try {
    const target = targetFrom(config, dryRun);
    if (!target && dryRun) {
      log(job, "warn", "Ohne Lemmy-Ziel wird nur dieser Lauf geprüft. Das Verzeichnis erkennt Duplikate erst mit Server und Community.");
    }
    const posts = postsForTransfer(db, {
      scope: body.scope || "selected",
      ids: (body.ids || []).filter((id) => isEntryId(id)),
      origin: target?.origin || "",
      community: target?.community || "",
    });
    if (body.scope === "selected") {
      const found = new Set(posts.map((post) => post.redditId));
      for (const id of body.ids || []) {
        if (isEntryId(id) && !found.has(id)) {
          finish("error", `${id} ist nicht in der letzten Suche.`, { redditId: id, title: id });
        }
      }
    }
    const hydrate = reddit.completeRedditPosts || completeRedditPosts;
    const hydrated = await hydrate(posts, {
      config,
      userAgent: config.userAgent,
      shouldCancel: () => job.cancel,
    });
    if (hydrated.missed) {
      log(job, "warn", requireFullReddit
        ? `${hydrated.missed} Reddit-Beiträge waren noch nicht vollständig abrufbar und werden zurückgestellt.`
        : `${hydrated.missed} Reddit-Beiträge waren öffentlich nicht lesbar. Für sie bleibt der Feed-Text.`);
    }
    const ready = hydrated.posts;
    if (ready.some((post, index) => post !== posts[index])) rememberPosts(db, ready.filter((post, index) => post !== posts[index]));
    posts.splice(0, posts.length, ...ready);
    if (!posts.length && summary.failed === 0) {
      log(job, "info", dryRun ? "Nichts zu prüfen." : "Nichts zu veröffentlichen.");
      return summary;
    }
    log(job, "info", dryRun
      ? `Trockenlauf für ${posts.length} ${posts.length === 1 ? "Beitrag" : "Beiträge"}. Es wird nichts veröffentlicht.`
      : `Veröffentliche ${posts.length} ${posts.length === 1 ? "Beitrag" : "Beiträge"}.`);

    let jwt = "";
    let community = null;
    if (target && config.lemmyPassword) {
      try {
        jwt = await lemmy.login({
          server: target.origin,
          username: config.lemmyUsername,
          password: config.lemmyPassword,
          totp: body.totp || "",
          userAgent: config.userAgent,
        });
        community = await lemmy.resolveCommunity({
          server: target.origin,
          jwt,
          id: target.communityId,
          community: target.community,
        });
        log(job, "info", dryRun
          ? `Angemeldet, nur zur Prüfung. Ziel: ${community.title} (!${community.name}).`
          : `Ziel: ${community.title} (!${community.name}).`);
      } catch (error) {
        if (!dryRun) throw error;
        remoteOk = false;
        log(job, "warn", `Fernabgleich nicht möglich: ${error.message}`);
      }
    } else if (target && dryRun) {
      remoteOk = false;
      log(job, "info", "Ohne Lemmy-Passwort wird nur das lokale Verzeichnis geprüft.");
    }

    let limits = limitsFromSite(null);
    if (jwt && typeof lemmy.siteLimits === "function") {
      try {
        limits = await lemmy.siteLimits({ server: target.origin, jwt });
      } catch {
        log(job, "warn", "Die Grenzen der Instanz waren nicht lesbar. Es gelten die üblichen Lemmy-Standardwerte.");
      }
    }
    const limiter = (rateState || createRateState()).forOrigin(target?.origin || "", limits);
    const { gaps, lastCall } = limiter;
    const kindLabel = {
      post: "Beiträge",
      comment: "Kommentare",
      image: "Bilder",
      search: "die Suche",
    };
    if (!dryRun && posts.length) {
      const parts = [
        limits.known
          ? `Diese Instanz erlaubt ${limits.post.max} neue Beiträge in ${limits.post.interval} Sekunden.`
          : `Ohne lesbare Instanzgrenze gelten ${limits.post.max} neue Beiträge in ${limits.post.interval} Sekunden.`,
        `Abstand ${Math.round(gaps.post / 1000)} Sekunden. Ein abgewiesener Versuch wird nach einer Pause wiederholt.`,
      ];
      if (includeComments && commentLimit > 0) {
        parts.push(`Kommentare: ${limits.comment.max} in ${limits.comment.interval} Sekunden, Abstand ${Math.round(gaps.comment / 1000)} Sekunden.`);
      }
      if (rehost) {
        parts.push(`Bilder: ${limits.image.max} in ${limits.image.interval} Sekunden, Abstand ${Math.round(gaps.image / 1000)} Sekunden.`);
      }
      log(job, "info", parts.join(" "));
    }

    const guarded = async (kind, fn) => {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        if (lastCall[kind]) {
          const wait = gaps[kind] - (Date.now() - lastCall[kind]);
          if (wait > 0) {
            if (wait >= 2000) log(job, "info", `Warte ${formatWait(wait)} wegen des Limits für ${kindLabel[kind]}.`);
            await pause(wait);
            if (job.cancel) throw cancelTransfer();
          }
        }
        try {
          const result = await fn();
          lastCall[kind] = Date.now();
          return result;
        } catch (error) {
          if (error?.code === "cancelled" || !isLemmyRateLimit(error) || attempt === 3) throw error;
          const wait = Math.min(
            20 * 60 * 1000,
            Math.max(gaps[kind], Number(error.retryAfterMs) || 0, limits[kind].interval * 1000),
          );
          gaps[kind] = Math.max(gaps[kind], wait);
          lastCall[kind] = Date.now();
          log(job, "warn", `Lemmy begrenzt ${kindLabel[kind]}. Nächster Versuch in ${formatWait(wait)}.`);
          await pause(wait);
          if (job.cancel) throw cancelTransfer();
        }
      }
      throw new Error("Lemmy begrenzt die Anfragen weiterhin.");
    };

    for (let index = 0; index < posts.length; index += 1) {
      if (job.cancel) {
        log(job, "warn", "Abgebrochen. Bereits veröffentlichte Beiträge bleiben im Verzeichnis.");
        break;
      }
      const post = posts[index];
      const label = `${index + 1} von ${posts.length}`;
      const short = clip(post.title, 80);
      if (seen.has(post.redditId)) {
        finish("skip", `${label} · ${short} — in dieser Auswahl schon enthalten.`, { redditId: post.redditId, title: post.title });
        continue;
      }
      seen.add(post.redditId);
      const marker = markerFor(post.redditId);
      const existing = target ? getTransfer(db, post.redditId, target.origin, target.community) : null;
      if (existing?.status === "transferred") {
        finish("skip", `${label} · ${short} — schon im Verzeichnis für !${target.community}.`, { redditId: post.redditId, title: post.title, url: existing.lemmy_url || "" });
        continue;
      }

      let remote = "unchecked";
      if (jwt && community && remoteOk) {
        try {
          const found = await guarded("search", () => lemmy.searchMarker({
            server: target.origin,
            jwt,
            communityId: community.id,
            marker,
          }));
          if (found) {
            markTransferred(db, {
              redditId: post.redditId,
              origin: target.origin,
              community: target.community,
              lemmyPostId: found.id,
              lemmyUrl: found.url,
            });
            finish("skip", `${label} · ${short} — auf Lemmy schon vorhanden und nur vermerkt.`, { redditId: post.redditId, title: post.title, url: found.url });
            continue;
          }
          remote = "clear";
        } catch (error) {
          if (error?.code === "cancelled") {
            log(job, "warn", "Abgebrochen. Bereits veröffentlichte Beiträge bleiben im Verzeichnis.");
            break;
          }
          remoteOk = false;
          remote = "down";
          if (!remoteWarned) {
            remoteWarned = true;
            log(job, "warn", `Suche auf Lemmy fehlgeschlagen (${error.message}). Weitere Prüfung nur lokal.`);
          }
        }
      } else {
        remote = "down";
      }

      if (existing && existing.status !== "transferred" && remote !== "clear") {
        finish("error", `${label} · ${short} — nicht erneut angefasst, weil der letzte Versuch offen ist und Lemmy die Kennung nicht bestätigen konnte.`, { redditId: post.redditId, title: post.title });
        continue;
      }

      if (requireFullReddit && needsRedditPost(post)) {
        summaryNote(summary, post.redditId, "deferred", post.title);
        log(job, "warn", `${label} · ${short} — noch kein vollständiger Reddit-Beitrag abrufbar, wird zurückgestellt.`, { redditId: post.redditId, title: post.title });
        continue;
      }

      const notes = [];
      const media = await prepareMedia(post, {
        rehost,
        dryRun,
        lemmy,
        server: target?.origin,
        jwt,
        userAgent: config.userAgent,
        notes,
        limitImage: (fn) => guarded("image", fn),
      });
      const name = clipTitle(post.title);
      if (!name) {
        finish("error", `${label} · Leerer Titel.`, { redditId: post.redditId, title: post.redditId });
        continue;
      }
      if (includeComments && commentLimit > 0 && post.numComments > 0 && post.redditId.startsWith("t3_")) {
        notes.push(`bis zu ${Math.min(commentLimit, post.numComments)} Kommentare`);
      }
      const bodyText = buildLemmyBody({ ...post, selftext: post.selftext }, media.gallery);

      if (dryRun) {
        const extra = notes.length ? ` ${notes.join(", ")}.` : "";
        finish("dry", `${label} · ${short} — würde veröffentlicht.${extra}`, { redditId: post.redditId, title: post.title });
        continue;
      }

      const reserved = claim(db, { redditId: post.redditId, origin: target.origin, community: target.community });
      if (!reserved.ok) {
        const reason = reserved.reason === "busy" ? "wird gerade übertragen" : "steht schon im Verzeichnis";
        finish("skip", `${label} · ${short} — ${reason}.`, { redditId: post.redditId, title: post.title });
        continue;
      }

      let published = false;
      try {
        const created = await guarded("post", () => lemmy.createPost({
          server: target.origin,
          jwt,
          communityId: community.id,
          name,
          url: media.url,
          body: bodyText,
          nsfw: post.nsfw,
        }));
        markTransferred(db, {
          redditId: post.redditId,
          origin: target.origin,
          community: target.community,
          lemmyPostId: created.id,
          lemmyUrl: created.url,
        });
        published = true;
        const warn = notes.filter((note) => note.startsWith("Bild bleibt"));
        finish("ok", `${label} · ${short} — veröffentlicht.${warn.length ? ` ${warn.join(" ")}` : ""}`, {
          redditId: post.redditId,
          title: post.title,
          url: created.url,
        });
        if (includeComments && commentLimit > 0 && post.redditId.startsWith("t3_")) {
          await copyComments({
            post,
            created,
            limit: commentLimit,
            lemmy,
            reddit,
            server: target.origin,
            jwt,
            config,
            job,
            limitComment: (fn) => guarded("comment", fn),
          });
        }
      } catch (error) {
        if (error?.code === "cancelled") {
          if (!published) {
            markFailed(db, {
              redditId: post.redditId,
              origin: target.origin,
              community: target.community,
              error: "Abgebrochen vor dem Senden.",
            });
          }
          log(job, "warn", "Abgebrochen. Bereits veröffentlichte Beiträge bleiben im Verzeichnis.");
          break;
        }
        if (published) {
          log(job, "warn", `${label} · ${short} — der Beitrag steht, ein Nachtrag ist fehlgeschlagen: ${error.message}`);
        } else {
          markFailed(db, {
            redditId: post.redditId,
            origin: target.origin,
            community: target.community,
            error: error.message,
          });
          finish("error", `${label} · ${short} — ${error.message}`, { redditId: post.redditId, title: post.title });
        }
      }
    }
  } catch (error) {
    if (error?.code === "cancelled") {
      log(job, "warn", "Abgebrochen. Bereits veröffentlichte Beiträge bleiben im Verzeichnis.");
    } else {
      aborted = true;
      throw error;
    }
  } finally {
    job.summary = summary;
    if (!aborted) {
      const deferredNote = summary.deferred ? `, ${summary.deferred} zurückgestellt` : "";
      log(job, summary.failed ? "warn" : "info", dryRun
        ? `Trockenlauf fertig. ${summary.wouldPost} würden veröffentlicht, ${summary.skipped} übersprungen${deferredNote}, ${summary.failed} nicht angefasst.`
        : `Fertig. ${summary.posted} veröffentlicht, ${summary.skipped} übersprungen${deferredNote}, ${summary.failed} fehlgeschlagen.`);
    }
  }
  return summary;
}

export async function runRepair({
  db,
  config,
  job,
  body = {},
  lemmy = lemmyApi,
  reddit = redditApi,
  pause = defaultSleep,
  rateState = null,
}) {
  const dryRun = typeof body.dryRun === "boolean" ? body.dryRun : config.dryRun !== false;
  const rehost = typeof body.rehostImages === "boolean" ? body.rehostImages : config.rehostImages !== false;
  const summary = { repaired: 0, wouldRepair: 0, pending: 0, failed: 0, results: [] };
  let aborted = false;

  try {
    const target = targetFrom(config, dryRun);
    if (!target) {
      log(job, "warn", "Für die Nachbesserung werden Lemmy-Server und Community gebraucht.");
      return summary;
    }
    const stubs = listRepairableTransfers(db, target);
    if (!stubs.length) {
      log(job, "info", "Keine unvollständigen übernommenen Beiträge gefunden.");
      return summary;
    }
    log(job, "info", `Prüfe ${stubs.length} unvollständige ${stubs.length === 1 ? "Übernahme" : "Übernahmen"} auf vollständige Reddit-Daten.`);
    const hydrate = reddit.completeRedditPosts || completeRedditPosts;
    const hydrated = await hydrate(stubs, {
      config,
      userAgent: config.userAgent,
      shouldCancel: () => job.cancel,
    });
    const ready = [];
    for (let index = 0; index < stubs.length; index += 1) {
      const full = hydrated.posts[index];
      const stub = stubs[index];
      if (!full || needsRedditPost(full)) {
        summary.pending += 1;
        summary.results.push({ redditId: stub.redditId, action: "pending", title: stub.title });
        continue;
      }
      ready.push({ stub, full });
    }
    if (!ready.length) {
      log(job, "info", `${summary.pending} unvollständige Beiträge sind noch nicht im Archiv/bei Reddit abrufbar.`);
      return summary;
    }

    let jwt = "";
    if (!dryRun) {
      jwt = await lemmy.login({
        server: target.origin,
        username: config.lemmyUsername,
        password: config.lemmyPassword,
        totp: body.totp || "",
        userAgent: config.userAgent,
      });
    }

    let limits = limitsFromSite(null);
    if (jwt && typeof lemmy.siteLimits === "function") {
      try {
        limits = await lemmy.siteLimits({ server: target.origin, jwt });
      } catch {
        /* Standardwerte bleiben aktiv. */
      }
    }
    const limiter = (rateState || createRateState()).forOrigin(target.origin, limits);
    const { gaps, lastCall } = limiter;
    const kindLabel = { post: "Beiträge", image: "Bilder" };
    const guarded = async (kind, fn) => {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        if (lastCall[kind]) {
          const wait = gaps[kind] - (Date.now() - lastCall[kind]);
          if (wait > 0) {
            if (wait >= 2000) log(job, "info", `Warte ${formatWait(wait)} wegen des Limits für ${kindLabel[kind]}.`);
            await pause(wait);
            if (job.cancel) throw cancelTransfer();
          }
        }
        try {
          const result = await fn();
          lastCall[kind] = Date.now();
          return result;
        } catch (error) {
          if (error?.code === "cancelled" || !isLemmyRateLimit(error) || attempt === 3) throw error;
          const wait = Math.min(
            20 * 60 * 1000,
            Math.max(gaps[kind], Number(error.retryAfterMs) || 0, limits[kind].interval * 1000),
          );
          gaps[kind] = Math.max(gaps[kind], wait);
          lastCall[kind] = Date.now();
          log(job, "warn", `Lemmy begrenzt ${kindLabel[kind]}. Nächster Versuch in ${formatWait(wait)}.`);
          await pause(wait);
          if (job.cancel) throw cancelTransfer();
        }
      }
      throw new Error("Lemmy begrenzt die Anfragen weiterhin.");
    };

    for (let index = 0; index < ready.length; index += 1) {
      if (job.cancel) {
        log(job, "warn", "Nachbesserung abgebrochen.");
        break;
      }
      const { stub, full } = ready[index];
      const label = `${index + 1} von ${ready.length}`;
      const short = clip(full.title, 80);
      const notes = [];
      const media = await prepareMedia(full, {
        rehost,
        dryRun,
        lemmy,
        server: target.origin,
        jwt,
        userAgent: config.userAgent,
        notes,
        limitImage: (fn) => guarded("image", fn),
      });
      const name = clipTitle(full.title);
      if (!name) {
        summary.failed += 1;
        summary.results.push({ redditId: stub.redditId, action: "failed", title: stub.redditId });
        log(job, "error", `${label} · Leerer Titel.`);
        continue;
      }
      const bodyText = buildLemmyBody({ ...full, selftext: full.selftext }, media.gallery);
      if (dryRun) {
        summary.wouldRepair += 1;
        summary.results.push({ redditId: stub.redditId, action: "would-repair", title: full.title });
        log(job, "dry", `${label} · ${short} — würde auf Lemmy (#${stub.lemmyPostId}) aktualisiert.`);
        continue;
      }
      try {
        const updated = await guarded("post", () => lemmy.editPost({
          server: target.origin,
          jwt,
          postId: stub.lemmyPostId,
          name,
          url: media.url,
          body: bodyText,
          nsfw: full.nsfw,
        }));
        rememberPosts(db, [full]);
        summary.repaired += 1;
        summary.results.push({ redditId: stub.redditId, action: "repaired", title: full.title });
        log(job, "ok", `${label} · ${short} — auf Lemmy aktualisiert.`, {
          redditId: stub.redditId,
          title: full.title,
          url: updated.url || stub.lemmyUrl,
        });
      } catch (error) {
        if (error?.code === "cancelled") {
          log(job, "warn", "Nachbesserung abgebrochen.");
          break;
        }
        summary.failed += 1;
        summary.results.push({ redditId: stub.redditId, action: "failed", title: full.title });
        log(job, "error", `${label} · ${short} — Aktualisierung fehlgeschlagen: ${error.message}`);
      }
    }
  } catch (error) {
    if (error?.code === "cancelled") {
      log(job, "warn", "Nachbesserung abgebrochen.");
    } else {
      aborted = true;
      throw error;
    }
  } finally {
    job.summary = summary;
    if (!aborted) {
      log(job, summary.failed ? "warn" : "info", dryRun
        ? `Nachbesserung (Trockenlauf): ${summary.wouldRepair} bereit, ${summary.pending} noch offen, ${summary.failed} Fehler.`
        : `Nachbesserung fertig: ${summary.repaired} aktualisiert, ${summary.pending} noch offen, ${summary.failed} fehlgeschlagen.`);
    }
  }
  return summary;
}

function summaryNote(summary, redditId, action, title) {
  if (!redditId) return;
  summary.results.push({ redditId, action, title: title || redditId });
  if (action === "posted") summary.posted += 1;
  else if (action === "would-post") summary.wouldPost += 1;
  else if (action === "deferred") summary.deferred += 1;
  else if (action === "failed") summary.failed += 1;
  else summary.skipped += 1;
}

function cancelTransfer() {
  const error = new Error("Abgebrochen.");
  error.code = "cancelled";
  return error;
}

function formatWait(ms) {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 120) return `${seconds} Sekunden`;
  const minutes = Math.round(seconds / 60);
  return minutes === 1 ? "1 Minute" : `${minutes} Minuten`;
}

async function copyComments({ post, created, limit, lemmy, reddit, server, jwt, config, job, limitComment }) {
  let tree;
  try {
    tree = await reddit.fetchComments({ redditId: post.redditId, config, limit });
  } catch (error) {
    log(job, "warn", `Kommentare zu ${post.redditId} nicht gelesen: ${error.message}`);
    return;
  }
  const posted = new Map();
  for (const comment of tree.comments) {
    if (job.cancel) {
      log(job, "warn", "Kommentarübernahme abgebrochen.");
      return;
    }
    const parentKey = String(comment.parentId || "").startsWith("t1_") ? comment.parentId.slice(3) : "";
    const content = [
      clip(comment.body, 3500),
      "",
      `— u/${comment.author} · ${formatUtc(comment.createdUtc)} UTC`,
      redditPermalink(comment.permalink, ""),
    ].filter(Boolean).join("\n");
    try {
      const saved = await limitComment(() => lemmy.createComment({
        server,
        jwt,
        postId: created.id,
        parentId: parentKey ? posted.get(parentKey) || null : null,
        content,
      }));
      posted.set(comment.id, saved.id);
    } catch (error) {
      log(job, "warn", `Ein Kommentar unter ${post.redditId} wurde übersprungen: ${error.message}`);
    }
  }
  if (tree.truncated) log(job, "info", `Weitere Kommentare unter ${post.redditId} bleiben auf Reddit.`);
}
