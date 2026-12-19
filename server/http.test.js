import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createApp } from "./index.js";

function createTestApp(options = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "r2l-test-"));
  const app = createApp({
    dataDir: tmpDir,
    dbPath: ":memory:",
    env: {},
    ...options,
  });
  const cleanup = async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };
  return { app, cleanup };
}

function dispatch(app, { method = "GET", path: reqPath = "/", headers = {}, body = "" } = {}) {
  return new Promise((resolve) => {
    const normalized = {};
    for (const [key, value] of Object.entries(headers)) {
      normalized[key.toLowerCase()] = value;
    }
    const req = Object.assign(new EventEmitter(), {
      method,
      url: reqPath,
      headers: normalized,
      destroy() {},
    });
    const resHeaders = {};
    let status = 200;
    const res = {
      headersSent: false,
      writeHead(code, map = {}) {
        status = code;
        res.headersSent = true;
        for (const [key, value] of Object.entries(map)) {
          resHeaders[key.toLowerCase()] = value;
        }
      },
      end(chunk) {
        const text = chunk === undefined || chunk === null
          ? ""
          : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        resolve({ status, headers: resHeaders, text, json });
      },
    };
    app.server.emit("request", req, res);
    queueMicrotask(() => {
      if (body) req.emit("data", Buffer.from(body, "utf8"));
      req.emit("end");
    });
  });
}

test("HTTP-Server prüft Host- und Origin-Header und liefert CSP korrekt aus", async () => {
  const { app, cleanup } = createTestApp({ allowFrame: false });
  try {
    const health = await dispatch(app, { path: "/api/health" });
    assert.equal(health.status, 200);
    assert.deepEqual(health.json, { ok: true });
    assert.match(health.headers["content-security-policy"], /frame-ancestors 'self' vscode-webview:/);

    const headRoot = await dispatch(app, { method: "HEAD", path: "/" });
    assert.equal(headRoot.status, 200);
    assert.equal(headRoot.text, "");

    const badHost = await dispatch(app, {
      path: "/api/health",
      headers: { Host: "evil.example:4173" },
    });
    assert.equal(badHost.status, 403);

    const badOrigin = await dispatch(app, {
      method: "PUT",
      path: "/api/settings",
      headers: {
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ dryRun: false }),
    });
    assert.equal(badOrigin.status, 403);

    const badFetchSite = await dispatch(app, {
      method: "POST",
      path: "/api/scan",
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(badFetchSite.status, 403);

    const goodOrigin = await dispatch(app, {
      method: "PUT",
      path: "/api/settings",
      headers: {
        Host: "127.0.0.1:4173",
        Origin: "http://127.0.0.1:4173",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ limit: 40 }),
    });
    assert.equal(goodOrigin.status, 200);
    assert.equal(goodOrigin.json.limit, 40);
  } finally {
    await cleanup();
  }
});

test("Einstellungen speichern und löschen Geheimnisse und leeren Subreddit bei leerem Feed", async () => {
  const { app, cleanup } = createTestApp();
  try {
    const saved = await dispatch(app, {
      method: "PUT",
      path: "/api/settings",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        subreddit: "garten",
        lemmyPassword: "geheim",
        redditClientSecret: "sec",
      }),
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.lemmyPasswordSet, true);
    assert.equal(saved.json.redditSecretSet, true);
    assert.equal(saved.json.lemmyPassword, undefined);
    assert.equal(saved.json.feed, "https://www.reddit.com/r/garten/new.rss");

    const cleared = await dispatch(app, {
      method: "PUT",
      path: "/api/settings",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        feed: "",
        clearLemmyPassword: true,
        clearRedditSecret: true,
      }),
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.lemmyPasswordSet, false);
    assert.equal(cleared.json.redditSecretSet, false);
    assert.equal(cleared.json.feed, "");
    assert.equal(cleared.json.subreddit, "");
  } finally {
    await cleanup();
  }
});

test("GET /api/jobs listet laufende Aufträge und verhindert parallele Doppelstarts", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { app, cleanup } = createTestApp({
    fetchFeed: async () => {
      await gate;
      return { posts: [], title: "Test" };
    },
  });
  try {
    await dispatch(app, {
      method: "PUT",
      path: "/api/settings",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ feed: "https://example.com/feed.xml" }),
    });

    const first = await dispatch(app, { method: "POST", path: "/api/scan" });
    assert.equal(first.status, 202);
    assert.ok(first.json.jobId);

    const second = await dispatch(app, { method: "POST", path: "/api/scan" });
    assert.equal(second.status, 409);

    const listed = await dispatch(app, { path: "/api/jobs" });
    assert.equal(listed.status, 200);
    assert.equal(listed.json.active.id, first.json.jobId);
    assert.equal(listed.json.active.type, "scan");

    const cancel = await dispatch(app, { method: "POST", path: `/api/jobs/${first.json.jobId}/cancel` });
    assert.equal(cancel.status, 200);
    release();

    for (let i = 0; i < 40; i += 1) {
      const state = await dispatch(app, { path: `/api/jobs/${first.json.jobId}` });
      if (state.json.done) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const after = await dispatch(app, { path: "/api/jobs" });
    assert.equal(after.json.active, null);
    assert.equal(after.json.jobs[0].id, first.json.jobId);
  } finally {
    release();
    await cleanup();
  }
});

test("ALLOWED_HOSTS und .env-Defaults funktionieren für Remote-Deployments", async () => {
  const { app, cleanup } = createTestApp({
    allowedHosts: ["r2l.example.com"],
    env: {
      FEED_URL: "https://example.com/alerts.xml",
      LEMMY_SERVER: "https://lemmy.example",
      LEMMY_USERNAME: "bot",
      LEMMY_PASSWORD: "pw$with$dollars",
      LEMMY_COMMUNITY: "garten",
      LEMMY_COMMUNITY_ID: "42",
      DRY_RUN: "false",
      FETCH_LIMIT: "120",
    },
  });
  try {
    const settings = await dispatch(app, {
      path: "/api/settings",
      headers: { Host: "r2l.example.com" },
    });
    assert.equal(settings.status, 200);
    assert.equal(settings.json.feed, "https://example.com/alerts.xml");
    assert.equal(settings.json.lemmyServer, "https://lemmy.example");
    assert.equal(settings.json.lemmyUsername, "bot");
    assert.equal(settings.json.lemmyPasswordSet, true);
    assert.equal(settings.json.lemmyCommunity, "garten");
    assert.equal(settings.json.lemmyCommunityId, 42);
    assert.equal(settings.json.dryRun, false);
    assert.equal(settings.json.limit, 120);

    const sameOriginPut = await dispatch(app, {
      method: "PUT",
      path: "/api/settings",
      headers: {
        Host: "r2l.example.com",
        Origin: "https://r2l.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ limit: 80 }),
    });
    assert.equal(sameOriginPut.status, 200);
    assert.equal(sameOriginPut.json.limit, 80);

    const crossOriginPut = await dispatch(app, {
      method: "PUT",
      path: "/api/settings",
      headers: {
        Host: "r2l.example.com",
        Origin: "https://attacker.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ limit: 10 }),
    });
    assert.equal(crossOriginPut.status, 403);
  } finally {
    await cleanup();
  }
});

test("POST /api/repair startet einen Nachbesserungs-Auftrag und /api/posts meldet repairable", async () => {
  let repairCalled = false;
  const { app, cleanup } = createTestApp({
    repairFn: async ({ job }) => {
      repairCalled = true;
      job.summary = { repaired: 1, wouldRepair: 0, pending: 0, failed: 0, results: [] };
      return job.summary;
    },
  });
  try {
    const postsBefore = await dispatch(app, { path: "/api/posts" });
    assert.equal(postsBefore.status, 200);
    assert.equal(postsBefore.json.repairable, 0);

    const queued = await dispatch(app, {
      method: "POST",
      path: "/api/repair",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(queued.status, 202);
    assert.ok(queued.json.jobId);

    for (let i = 0; i < 40; i += 1) {
      const state = await dispatch(app, { path: `/api/jobs/${queued.json.jobId}` });
      if (state.json.done) {
        assert.equal(state.json.type, "repair");
        assert.equal(state.json.summary.repaired, 1);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(repairCalled, true);
  } finally {
    await cleanup();
  }
});
