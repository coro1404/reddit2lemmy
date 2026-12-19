import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { applySettings, configPath, loadConfig, publicSettings, saveConfig, secretsChanged } from "./config.js";
import * as lemmyApi from "./lemmy.js";
import { clearRedditToken, RedditError } from "./reddit.js";
import { listCurrent, listHistory, listRepairableTransfers, openStore, saveScan } from "./store.js";
import { canonicalCommunity, normalizeServer, resolveFeed } from "./util.js";
import { fetchFeedPosts } from "./feed.js";
import { createRateState, runRepair, runTransfer } from "./transfer.js";
import { createWatch } from "./watch.js";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCAL_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;

function parseAllowedHosts(raw) {
  return String(raw || "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function bareHostname(hostHeader) {
  const value = String(hostHeader || "").trim().toLowerCase();
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    return end > 0 ? value.slice(0, end + 1) : value;
  }
  return value.replace(/:\d+$/, "");
}

function isAllowedHost(req, allowedHosts) {
  const host = String(req.headers.host || "").trim().toLowerCase();
  if (!host) return true;
  if (allowedHosts.includes("*")) return true;
  if (LOCAL_HOST.test(host)) return true;
  const bare = bareHostname(host);
  return allowedHosts.includes(host) || allowedHosts.includes(bare);
}

function isAllowedOrigin(req) {
  if (req.method === "GET" || req.method === "HEAD") return true;
  const fetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
  if (fetchSite === "cross-site") return false;
  const origin = String(req.headers.origin || "").trim();
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (host === "127.0.0.1" || host === "localhost" || host === "[::1]") return true;
    const reqHost = String(req.headers.host || "").trim().toLowerCase();
    const forwarded = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim().toLowerCase();
    const originHost = parsed.host.toLowerCase();
    return Boolean((reqHost && originHost === reqHost) || (forwarded && originHost === forwarded));
  } catch {
    return false;
  }
}

export function createApp({
  dataDir = path.join(rootDir, "data"),
  publicDir = path.join(rootDir, "public"),
  dbPath = path.join(dataDir, "ledger.sqlite"),
  allowFrame = false,
  allowedHosts = [],
  env = process.env,
  fetchFeed = fetchFeedPosts,
  transferFn = runTransfer,
  repairFn = runRepair,
  lemmy = lemmyApi,
} = {}) {
  const hostAllowlist = Array.isArray(allowedHosts) ? allowedHosts.map((h) => h.toLowerCase()) : parseAllowedHosts(allowedHosts);
  const settingsFile = configPath(dataDir);
  const db = openStore(dbPath);
  const jobs = new Map();
  const rateState = createRateState();
  let transferGate = Promise.resolve();

  const contentSecurityPolicy = [
    "default-src 'self'",
    "img-src 'self' https: data:",
    "style-src 'self'",
    "script-src 'self'",
    "connect-src 'self'",
    "base-uri 'none'",
    ...(allowFrame ? [] : ["frame-ancestors 'self' vscode-webview:"]),
  ].join("; ");

  function serializedTransfer(args) {
    const run = transferGate.then(() => transferFn({ ...args, rateState }));
    transferGate = run.then(() => {}, () => {});
    return run;
  }

  function serializedRepair(args) {
    const run = transferGate.then(() => repairFn({ ...args, rateState }));
    transferGate = run.then(() => {}, () => {});
    return run;
  }

  const watch = createWatch({
    db,
    getConfig: currentConfig,
    fetchRss: ({ config, feed, shouldCancel }) => fetchFeed({
      feedUrl: feed,
      userAgent: config.userAgent,
      limit: Math.min(25, config.limit || 25),
      config,
      shouldCancel,
    }),
    transfer: serializedTransfer,
    repair: serializedRepair,
  });

  function activeJob() {
    for (const job of jobs.values()) {
      if (!job.done) return job;
    }
    return null;
  }

  function createJob(type) {
    return {
      id: randomUUID(),
      type,
      done: false,
      ok: true,
      cancel: false,
      events: [],
      summary: null,
      startedAt: Date.now(),
      finishedAt: 0,
    };
  }

  function startJob(type, runner) {
    if (activeJob()) {
      throw Object.assign(new Error("Es läuft bereits ein Auftrag. Bitte warten oder abbrechen."), { status: 409 });
    }
    const job = createJob(type);
    jobs.set(job.id, job);
    Promise.resolve()
      .then(() => runner(job))
      .catch((error) => {
        job.ok = false;
        const message = error?.message || "Unbekannter Fehler.";
        if (!job.events.some((event) => event.kind === "error" && event.message === message)) {
          job.events.push({ at: new Date().toISOString(), kind: "error", message });
        }
        if (error instanceof RedditError && (error.kind === "blocked" || error.kind === "auth")) {
          job.summary = { ...(job.summary || {}), hint: "reddit-auth" };
        }
      })
      .finally(() => {
        job.done = true;
        job.finishedAt = Date.now();
      });
    return job;
  }

  function currentConfig() {
    return loadConfig(settingsFile, env);
  }

  function writeConfig(body) {
    const previous = currentConfig();
    const next = applySettings(previous, body);
    if (secretsChanged(previous, next)) {
      lemmy.clearSessions();
      clearRedditToken();
    }
    saveConfig(settingsFile, next);
    return next;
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

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > 1_000_000) {
          reject(Object.assign(new Error("Die Anfrage ist zu groß."), { status: 413 }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (!size) return resolve({});
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          reject(Object.assign(new Error("Die Anfrage war kein gültiges JSON."), { status: 400 }));
        }
      });
      req.on("error", reject);
    });
  }

  function send(res, status, data, headOnly = false) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": contentSecurityPolicy,
    });
    res.end(headOnly ? undefined : body);
  }

  function sendFile(res, filePath, headOnly = false) {
    const extension = path.extname(filePath);
    const types = {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".svg": "image/svg+xml",
    };
    fs.readFile(filePath, (error, data) => {
      if (error) {
        send(res, 404, { error: "Nicht gefunden." }, headOnly);
        return;
      }
      res.writeHead(200, {
        "Content-Type": types[extension] || "application/octet-stream",
        "Content-Length": data.length,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": contentSecurityPolicy,
      });
      res.end(headOnly ? undefined : data);
    });
  }

  async function handle(req, res) {
    if (!isAllowedHost(req, hostAllowlist)) {
      send(res, 403, { error: "Ungültiger Host-Header." });
      return;
    }
    if (!isAllowedOrigin(req)) {
      send(res, 403, { error: "Fremde Herkunft ist nicht erlaubt." });
      return;
    }
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const isRead = req.method === "GET" || req.method === "HEAD";
    const headOnly = req.method === "HEAD";

    if (req.method === "GET" && url.pathname === "/api/watch") {
      send(res, 200, watch.status());
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/watch/start") {
      send(res, 200, watch.start());
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/watch/stop") {
      send(res, 200, watch.stop());
      return;
    }
    if (isRead && url.pathname === "/api/health") {
      send(res, 200, { ok: true }, headOnly);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/settings") {
      send(res, 200, publicSettings(currentConfig()));
      return;
    }
    if (req.method === "PUT" && url.pathname === "/api/settings") {
      const saved = writeConfig(await readBody(req));
      send(res, 200, publicSettings(saved));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/posts") {
      const target = targetOf(currentConfig());
      const { batch, posts } = listCurrent(db, target);
      const visible = posts.map(({ selftext, gallery, ...post }) => post);
      send(res, 200, {
        batch,
        posts: visible,
        counts: countPosts(visible),
        repairable: listRepairableTransfers(db, target).length,
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/history") {
      send(res, 200, { entries: listHistory(db) });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/jobs") {
      const active = activeJob();
      const recent = [...jobs.values()]
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, 20)
        .map(publicJob);
      send(res, 200, {
        active: active ? publicJob(active) : null,
        jobs: recent,
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/scan") {
      const config = currentConfig();
      const feed = resolveFeed(config);
      if (!feed) throw new Error("Bitte eine Feed-Adresse eintragen.");
      const job = startJob("scan", async (current) => {
        current.events.push({
          at: new Date().toISOString(),
          kind: "info",
          message: `Lese ${feed}.`,
        });
        const { posts, title, missed = 0 } = await fetchFeed({
          feedUrl: feed,
          userAgent: config.userAgent,
          limit: config.limit,
          config,
          shouldCancel: () => current.cancel,
        });
        if (current.cancel) {
          current.events.push({ at: new Date().toISOString(), kind: "warn", message: "Suche abgebrochen." });
          current.summary = { fetched: 0, hint: null };
          return;
        }
        if (!posts.length) {
          current.events.push({
            at: new Date().toISOString(),
            kind: "warn",
            message: "Der Feed hat keine Einträge geliefert. Die bisherige Liste bleibt.",
          });
          current.summary = { fetched: 0, batch: null, hint: null };
          return;
        }
        const batch = saveScan(db, posts);
        if (missed) {
          current.events.push({
            at: new Date().toISOString(),
            kind: "warn",
            message: `${missed} Reddit-Beiträge waren öffentlich nicht lesbar. Für sie bleibt der Feed-Text.`,
          });
        }
        current.events.push({
          at: new Date().toISOString(),
          kind: "ok",
          message: `${posts.length} Beiträge aus ${title || "dem Feed"} gespeichert.`,
        });
        current.summary = { fetched: posts.length, batch, hint: null };
      });
      send(res, 202, { jobId: job.id });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/lemmy/check") {
      const body = await readBody(req);
      const config = currentConfig();
      const origin = normalizeServer(config.lemmyServer);
      if (!config.lemmyUsername || !config.lemmyPassword) {
        throw new Error("Benutzername und Passwort für Lemmy fehlen.");
      }
      const jwt = await lemmy.login({
        server: origin,
        username: config.lemmyUsername,
        password: config.lemmyPassword,
        totp: body.totp || "",
        userAgent: config.userAgent,
      });
      const communities = await lemmy.listMine({ server: origin, jwt }).catch(() => []);
      let community = null;
      let message = `Angemeldet als ${config.lemmyUsername}.`;
      if (config.lemmyCommunity || config.lemmyCommunityId) {
        try {
          community = await lemmy.resolveCommunity({
            server: origin,
            jwt,
            id: config.lemmyCommunityId,
            community: config.lemmyCommunity,
          });
          const saved = writeConfig({
            lemmyCommunity: community.name,
            lemmyCommunityId: community.id,
          });
          message += ` Community „${community.title}“ (!${saved.lemmyCommunity}) ist erreichbar.`;
        } catch (error) {
          message += ` ${error.message}`;
        }
      } else if (communities.length) {
        message += " Eine Community aus der Liste wählen oder den Namen eintragen.";
      } else {
        message += " Den Community-Namen eintragen, zum Beispiel asklemmy.";
      }
      send(res, 200, { message, communities, community });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/transfer") {
      const body = await readBody(req);
      const config = currentConfig();
      const job = startJob("transfer", (current) => serializedTransfer({ db, config, job: current, body }));
      send(res, 202, { jobId: job.id });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/repair") {
      const body = await readBody(req);
      const config = currentConfig();
      const job = startJob("repair", (current) => serializedRepair({ db, config, job: current, body }));
      send(res, 202, { jobId: job.id });
      return;
    }
    const jobMatch = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})$/i);
    if (jobMatch && req.method === "GET") {
      const job = jobs.get(jobMatch[1]);
      if (!job) {
        send(res, 404, { error: "Der Auftrag ist nicht mehr da." });
        return;
      }
      send(res, 200, publicJob(job));
      return;
    }
    const cancelMatch = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/cancel$/i);
    if (cancelMatch && req.method === "POST") {
      const job = jobs.get(cancelMatch[1]);
      if (!job) {
        send(res, 404, { error: "Der Auftrag ist nicht mehr da." });
        return;
      }
      job.cancel = true;
      send(res, 200, { ok: true });
      return;
    }
    if (isRead) {
      let decoded;
      try {
        decoded = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname);
      } catch {
        send(res, 400, { error: "Ungültiger Pfad." }, headOnly);
        return;
      }
      const relative = decoded.replace(/^\/+/, "");
      if (!relative || relative.includes("\0")) {
        send(res, 403, { error: "Nicht erlaubt." }, headOnly);
        return;
      }
      const filePath = path.resolve(publicDir, relative);
      const root = `${publicDir}${path.sep}`;
      if (filePath !== publicDir && !filePath.startsWith(root)) {
        send(res, 403, { error: "Nicht erlaubt." }, headOnly);
        return;
      }
      sendFile(res, filePath, headOnly);
      return;
    }
    send(res, 404, { error: "Nicht gefunden." });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (res.headersSent) return;
      const status = error.status || 400;
      send(res, status, { error: error.message || "Die Anfrage ist fehlgeschlagen." });
    });
  });

  const reaper = setInterval(() => {
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const [id, job] of jobs) {
      if (job.done && job.finishedAt && job.finishedAt < cutoff) jobs.delete(id);
    }
  }, 60_000);
  reaper.unref();

  function close() {
    watch.stop();
    clearInterval(reaper);
    return new Promise((resolve) => {
      const done = () => {
        try {
          db.close();
        } catch {
          /* Datenbank ist bereits geschlossen. */
        }
        resolve();
      };
      if (server.listening) server.close(done);
      else done();
    });
  }

  return { server, db, watch, close };
}

function publicJob(job) {
  return {
    id: job.id,
    type: job.type,
    done: job.done,
    ok: job.ok,
    startedAt: new Date(job.startedAt).toISOString(),
    events: job.events,
    summary: job.summary,
  };
}

function countPosts(posts) {
  return {
    total: posts.length,
    fresh: posts.filter((post) => post.status === "fresh" && !post.stickied).length,
    transferred: posts.filter((post) => post.status === "transferred").length,
    failed: posts.filter((post) => post.status === "failed").length,
  };
}

const isEntrypoint = path.resolve(process.argv[1] || "") === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  const allowFrame = process.argv.includes("--allow-frame") || process.env.ALLOW_FRAME === "1";
  const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(rootDir, "data");
  const allowedHosts = parseAllowedHosts(process.env.ALLOWED_HOSTS);
  const app = createApp({ dataDir, allowFrame, allowedHosts });
  const host = process.env.HOST || "127.0.0.1";
  const port = Number(process.env.PORT) || 4173;

  app.server.on("error", (error) => {
    if (error.code === "EADDRINUSE") {
      console.error(`Port ${port} ist schon belegt.`);
      process.exit(1);
    }
    throw error;
  });

  app.server.listen(port, host, () => {
    console.log(`reddit2lemmy läuft auf http://${host}:${port}`);
    if (host === "127.0.0.1" || host === "localhost") {
      console.log("Nur dieser Rechner kann die Seite öffnen.");
    }
    const autoWatch = String(process.env.AUTO_WATCH || "").trim().toLowerCase();
    if (autoWatch === "true" || autoWatch === "1") {
      try {
        app.watch.start();
        console.log("Mitlauf automatisch gestartet (AUTO_WATCH).");
      } catch (error) {
        console.warn(`Mitlauf konnte nicht automatisch gestartet werden: ${error.message}`);
      }
    }
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
