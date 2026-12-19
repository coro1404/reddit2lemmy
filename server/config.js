import fs from "node:fs";
import path from "node:path";
import { canonicalCommunity, normalizeFeedInput, normalizeServer, resolveFeed, safeHeader } from "./util.js";

export const DEFAULT_USER_AGENT = "macos:reddit2lemmy:1.0.0 (local migration tool)";

export function defaults() {
  return {
    subreddit: "",
    feed: "",
    limit: 25,
    redditClientId: "",
    redditClientSecret: "",
    redditUsername: "",
    redditPassword: "",
    userAgent: DEFAULT_USER_AGENT,
    lemmyServer: "",
    lemmyUsername: "",
    lemmyPassword: "",
    lemmyCommunity: "",
    lemmyCommunityId: null,
    dryRun: true,
    rehostImages: true,
    includeComments: false,
    commentLimit: 20,
    requireFullReddit: true,
  };
}

export function configPath(dataDir) {
  return path.join(dataDir, "config.json");
}

export function envDefaults(env = process.env) {
  const out = {};
  const str = (key, target) => {
    if (typeof env[key] === "string" && env[key].trim() !== "") out[target] = env[key].trim();
  };
  const raw = (key, target) => {
    if (typeof env[key] === "string" && env[key] !== "") out[target] = env[key];
  };
  const bool = (key, target) => {
    if (typeof env[key] !== "string" || env[key].trim() === "") return;
    const value = env[key].trim().toLowerCase();
    if (value === "true" || value === "1" || value === "yes") out[target] = true;
    else if (value === "false" || value === "0" || value === "no") out[target] = false;
  };
  str("SUBREDDIT", "subreddit");
  str("FEED_URL", "feed");
  if (typeof env.FETCH_LIMIT === "string" && env.FETCH_LIMIT.trim() !== "") {
    out.limit = clampLimit(env.FETCH_LIMIT);
  }
  str("REDDIT_CLIENT_ID", "redditClientId");
  raw("REDDIT_CLIENT_SECRET", "redditClientSecret");
  str("REDDIT_USERNAME", "redditUsername");
  raw("REDDIT_PASSWORD", "redditPassword");
  str("USER_AGENT", "userAgent");
  str("LEMMY_SERVER", "lemmyServer");
  str("LEMMY_USERNAME", "lemmyUsername");
  raw("LEMMY_PASSWORD", "lemmyPassword");
  str("LEMMY_COMMUNITY", "lemmyCommunity");
  if (typeof env.LEMMY_COMMUNITY_ID === "string" && env.LEMMY_COMMUNITY_ID.trim() !== "") {
    const id = Number(env.LEMMY_COMMUNITY_ID);
    if (Number.isInteger(id) && id > 0) out.lemmyCommunityId = id;
  }
  bool("DRY_RUN", "dryRun");
  bool("REHOST_IMAGES", "rehostImages");
  bool("INCLUDE_COMMENTS", "includeComments");
  bool("REQUIRE_FULL_REDDIT", "requireFullReddit");
  if (typeof env.COMMENT_LIMIT === "string" && env.COMMENT_LIMIT.trim() !== "") {
    out.commentLimit = clampCommentLimit(env.COMMENT_LIMIT);
  }
  return out;
}

export function loadConfig(file, env = process.env) {
  const base = { ...defaults(), ...envDefaults(env) };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return { ...base, ...parsed };
  } catch {
    return base;
  }
}

export function saveConfig(file, config) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* Auf manchen Dateisystemen lässt sich der Modus nicht setzen. */
  }
}

export function publicSettings(config) {
  return {
    subreddit: config.subreddit || "",
    feed: shownFeed(config),
    limit: clampLimit(config.limit),
    redditClientId: config.redditClientId || "",
    redditSecretSet: Boolean(config.redditClientSecret),
    redditUsername: config.redditUsername || "",
    redditPasswordSet: Boolean(config.redditPassword),
    userAgent: config.userAgent || DEFAULT_USER_AGENT,
    lemmyServer: config.lemmyServer || "",
    lemmyUsername: config.lemmyUsername || "",
    lemmyPasswordSet: Boolean(config.lemmyPassword),
    lemmyCommunity: config.lemmyCommunity || "",
    lemmyCommunityId: config.lemmyCommunityId || null,
    dryRun: config.dryRun !== false,
    rehostImages: config.rehostImages !== false,
    includeComments: Boolean(config.includeComments),
    commentLimit: clampCommentLimit(config.commentLimit),
    requireFullReddit: config.requireFullReddit !== false,
  };
}

function shownFeed(config) {
  try {
    return resolveFeed(config);
  } catch {
    return String(config.feed || "");
  }
}

function clampLimit(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 25;
  return Math.max(1, Math.min(200, Math.round(number)));
}

function clampCommentLimit(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 20;
  return Math.max(0, Math.min(40, Math.round(number)));
}

export function applySettings(current, body = {}) {
  const config = { ...defaults(), ...current };
  if (typeof body.feed === "string") {
    const value = body.feed.trim();
    config.feed = value ? normalizeFeedInput(value) : "";
    if (!value) config.subreddit = "";
  }
  if (typeof body.subreddit === "string" && !config.feed) {
    config.subreddit = body.subreddit.trim().replace(/^\/?r\//i, "").slice(0, 80);
  }
  if (body.limit !== undefined) config.limit = clampLimit(body.limit);
  if (typeof body.redditClientId === "string") config.redditClientId = body.redditClientId.trim().slice(0, 80);
  if (typeof body.redditUsername === "string") config.redditUsername = body.redditUsername.trim().slice(0, 80);
  if (typeof body.userAgent === "string") config.userAgent = safeHeader(body.userAgent, DEFAULT_USER_AGENT);
  if (typeof body.lemmyServer === "string") config.lemmyServer = body.lemmyServer.trim().slice(0, 200);
  if (typeof body.lemmyUsername === "string") config.lemmyUsername = body.lemmyUsername.trim().slice(0, 80);
  if (typeof body.lemmyCommunity === "string") config.lemmyCommunity = body.lemmyCommunity.trim().slice(0, 120);
  if (Object.hasOwn(body, "lemmyCommunityId")) {
    const id = Number(body.lemmyCommunityId);
    config.lemmyCommunityId = Number.isInteger(id) && id > 0 ? id : null;
  }
  if (typeof body.dryRun === "boolean") config.dryRun = body.dryRun;
  if (typeof body.rehostImages === "boolean") config.rehostImages = body.rehostImages;
  if (typeof body.includeComments === "boolean") config.includeComments = body.includeComments;
  if (typeof body.requireFullReddit === "boolean") config.requireFullReddit = body.requireFullReddit;
  if (body.commentLimit !== undefined) config.commentLimit = clampCommentLimit(body.commentLimit);
  if (typeof body.redditClientSecret === "string" && body.redditClientSecret) {
    config.redditClientSecret = body.redditClientSecret;
  }
  if (body.clearRedditSecret) config.redditClientSecret = "";
  if (typeof body.redditPassword === "string" && body.redditPassword) config.redditPassword = body.redditPassword;
  if (body.clearRedditPassword) config.redditPassword = "";
  if (typeof body.lemmyPassword === "string" && body.lemmyPassword) config.lemmyPassword = body.lemmyPassword;
  if (body.clearLemmyPassword) config.lemmyPassword = "";
  if (config.lemmyServer && config.lemmyCommunity) {
    try {
      const origin = normalizeServer(config.lemmyServer);
      config.lemmyServer = origin;
      config.lemmyCommunity = canonicalCommunity(config.lemmyCommunity, origin);
    } catch {
      /* Unfertige Eingaben bleiben stehen, bis Scan oder Übertragung sie prüfen. */
    }
  }
  return config;
}

export function secretsChanged(before, after) {
  return before.lemmyPassword !== after.lemmyPassword
    || before.lemmyUsername !== after.lemmyUsername
    || before.lemmyServer !== after.lemmyServer
    || before.redditClientSecret !== after.redditClientSecret
    || before.redditPassword !== after.redditPassword
    || before.redditUsername !== after.redditUsername
    || before.redditClientId !== after.redditClientId;
}
