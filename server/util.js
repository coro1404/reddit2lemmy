import { createHash } from "node:crypto";

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function cleanText(value) {
  return String(value ?? "")
    .replace(/\u0000/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/^\n+|\n+$/g, "");
}

export function cleanTitle(value) {
  return cleanText(value).replace(/\s+/g, " ").trim();
}

export function clip(value, max) {
  const text = cleanText(value);
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

export function clipTitle(value) {
  const title = cleanTitle(value);
  if (title.length <= 200) return title;
  return `${title.slice(0, 199)}…`;
}

export function isEntryId(value) {
  return /^t3_[a-z0-9]+$/.test(value || "") || /^f_[a-f0-9]{20}$/.test(value || "");
}

export function entryId(raw, link = "") {
  const source = String(raw || "").trim();
  const resolved = redditPostUrl(link) || redditPostUrl(source);
  const fullname = source.match(/(?:^|\/)t3_([a-z0-9]+)(?:\/|$)/i);
  if (fullname) return `t3_${fullname[1].toLowerCase()}`;
  const comments = `${source} ${resolved} ${link}`.match(/\/comments\/([a-z0-9]+)(?:\/|$)/i);
  if (comments) return `t3_${comments[1].toLowerCase()}`;
  const key = source || String(link || "").trim();
  if (!key) return "";
  return `f_${createHash("sha256").update(key).digest("hex").slice(0, 20)}`;
}

const TRACKING_PARAM = /^(?:utm_.*|fbclid|gclid|mc_cid|mc_eid|ref|ref_src|rct|sa|usg)$/i;

function canonicalLink(raw) {
  const reddit = redditPostUrl(raw);
  if (reddit) return reddit;
  const text = String(raw || "").trim();
  if (!text) return "";
  try {
    const url = new URL(text);
    if (!/^https?:$/i.test(url.protocol)) return "";
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (TRACKING_PARAM.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return url.href;
  } catch {
    return "";
  }
}

export function watchChecksum(post) {
  const id = String(post?.redditId || "").trim().toLowerCase();
  if (/^t3_[a-z0-9]+$/.test(id)) {
    return createHash("sha256").update(`reddit:${id}`).digest("hex");
  }
  const link = canonicalLink(post?.permalink || "") || canonicalLink(post?.url || "");
  const title = cleanTitle(post?.title || "").toLowerCase();
  const basis = link ? `url:${link}|title:${title}` : `id:${id}|title:${title}`;
  return createHash("sha256").update(basis).digest("hex");
}

export function markerFor(redditId) {
  if (!isEntryId(redditId)) {
    throw new Error("Ungültige Beitrags-Kennung.");
  }
  return `r2l:${redditId}`;
}

export function safeHeader(value, fallback) {
  const cleaned = String(value || "")
    .replace(/[\r\n]/g, " ")
    .trim()
    .slice(0, 180);
  return cleaned || fallback;
}

function ipv4Parts(address) {
  let v4 = address;
  const mappedDotted = address.match(/^(?:::ffff:|0:0:0:0:0:ffff:)(\d+\.\d+\.\d+\.\d+)$/);
  if (mappedDotted) {
    v4 = mappedDotted[1];
  } else {
    const mappedHex = address.match(/^(?:::ffff:|0:0:0:0:0:ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
    }
  }
  const parts = v4.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return null;
  }
  return parts;
}

export function isPrivateAddress(address) {
  const value = String(address || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .split("%")[0];
  if (!value) return false;
  if (value === "::" || value === "0:0:0:0:0:0:0:0") return true;
  if (value === "::1" || value === "0:0:0:0:0:0:0:1") return true;
  if (/^fe[89ab][0-9a-f]:/.test(value) || /^f[cd][0-9a-f]{2}:/.test(value)) return true;
  const parts = ipv4Parts(value);
  if (!parts) return false;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

export function normalizeFeedInput(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      throw new Error("Die Feed-Adresse ist ungültig.");
    }
    if (!/^https?:$/i.test(url.protocol) || url.username || url.password) {
      throw new Error("Die Feed-Adresse ist ungültig.");
    }
    const host = url.hostname.toLowerCase();
    if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || isPrivateAddress(host)) {
      throw new Error("Die Feed-Adresse zeigt auf ein privates Netz.");
    }
    url.hash = "";
    return url.href;
  }
  const name = raw.replace(/^\/?r\//i, "").split(/[/?#]/)[0];
  if (/^[A-Za-z0-9_]{2,21}$/.test(name)) {
    return `https://www.reddit.com/r/${name}/new.rss`;
  }
  throw new Error("Die Quelle muss eine http(s)-Adresse eines Feeds sein.");
}

export function resolveFeed(config = {}) {
  const explicit = String(config.feed || "").trim();
  if (explicit) return normalizeFeedInput(explicit);
  return normalizeFeedInput(config.subreddit || "");
}

export function normalizeSubreddit(input) {
  let name = String(input || "").trim();
  name = name.replace(/^https?:\/\/(www\.|old\.)?reddit\.com\/r\//i, "");
  name = name.replace(/^\/?r\//i, "");
  name = name.split(/[/?#]/)[0];
  if (!/^[A-Za-z0-9_]{2,21}$/.test(name)) {
    throw new Error("Der Subreddit-Name sieht ungültig aus.");
  }
  return name;
}

export function normalizeServer(input) {
  let raw = String(input || "").trim();
  if (!raw) throw new Error("Der Lemmy-Server fehlt.");
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Die Server-Adresse ist ungültig.");
  }
  if (url.username || url.password) {
    throw new Error("Die Server-Adresse darf keine Zugangsdaten enthalten.");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol === "http:" && !local) {
    throw new Error("Der Lemmy-Server muss über HTTPS erreicht werden.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Die Server-Adresse ist ungültig.");
  }
  return url.origin;
}

const COMMUNITY_NAME = /^(?=.*[a-z0-9])[a-z0-9_]{1,50}$/;

export function parseCommunity(input) {
  let raw = String(input || "").trim();
  const asUrl = raw.match(/^https?:\/\/([^/\s]+)\/c\/([A-Za-z0-9_]+)\/?$/i);
  if (asUrl) {
    return {
      name: asUrl[2].toLowerCase(),
      host: asUrl[1].toLowerCase().replace(/:\d+$/, ""),
    };
  }
  raw = raw.replace(/^!/, "");
  if (/^c\//i.test(raw)) raw = raw.slice(2);
  const at = raw.lastIndexOf("@");
  if (at > 0) {
    const name = raw.slice(0, at).toLowerCase();
    const host = raw.slice(at + 1).toLowerCase();
    if (!COMMUNITY_NAME.test(name) || !/^[a-z0-9.-]+$/.test(host)) {
      throw new Error("Die Community-Angabe sieht ungültig aus.");
    }
    return { name, host };
  }
  const name = raw.toLowerCase();
  if (!COMMUNITY_NAME.test(name)) {
    throw new Error("Der Community-Name sieht ungültig aus.");
  }
  return { name, host: null };
}

export function canonicalCommunity(input, serverOrigin) {
  const parsed = parseCommunity(input);
  const host = new URL(serverOrigin).hostname.toLowerCase();
  if (!parsed.host || parsed.host === host) return parsed.name;
  return `${parsed.name}@${parsed.host}`;
}

export function redditPostUrl(value) {
  const decoded = String(value || "").replace(/&amp;/g, "&").trim();
  if (!decoded) return "";
  try {
    const url = new URL(decoded);
    if (url.hostname.toLowerCase().includes("google.")) {
      const inner = url.searchParams.get("url") || url.searchParams.get("q") || "";
      if (inner && inner !== decoded) return redditPostUrl(inner);
    }
  } catch {
    /* Der Text ist keine einzelne Adresse. */
  }
  const match = decoded.match(/https?:\/\/(?:www\.|old\.)?reddit\.com\/((?:r\/[A-Za-z0-9_]+\/)?comments\/[a-z0-9]+(?:\/[A-Za-z0-9_]+)*)/i);
  if (!match) return "";
  return `https://www.reddit.com/${match[1].replace(/\/+$/, "")}/`;
}

export function redditPermalink(path, redditId) {
  const id = String(redditId || "").replace(/^t3_/, "");
  const fallback = /^[a-z0-9]+$/.test(id) ? `https://www.reddit.com/comments/${id}/` : "";
  if (typeof path !== "string" || !path) return fallback;
  const clean = path.split("?")[0].split("#")[0];
  if (!/^\/r\/[A-Za-z0-9_]+\/comments\/[a-z0-9]+(\/|$)/.test(clean)) return fallback;
  if (/[<>"'\s\\]/.test(clean)) return fallback;
  return `https://www.reddit.com${clean}`;
}

export function formatUtc(unixSeconds) {
  const ms = Number(unixSeconds) * 1000;
  if (!Number.isFinite(ms) || ms <= 0) return "unbekanntes Datum";
  return new Intl.DateTimeFormat("de-DE", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(new Date(ms));
}

export function outboundUrl(post) {
  if (!post || post.isSelf || post.isGallery || post.isVideo) return null;
  if (String(post.selftext || "").trim()) return null;
  const raw = String(post.url || "");
  if (!/^https?:\/\//i.test(raw)) return null;
  if (redditPostUrl(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.username || url.password) return null;
    const host = url.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1") return null;
    if (host.endsWith("reddit.com") && url.pathname.includes("/comments/")) return null;
    return url.href;
  } catch {
    return null;
  }
}

const REHOST_HOSTS = new Set(["i.redd.it", "preview.redd.it", "external-preview.redd.it", "i.imgur.com"]);

export function shouldRehost(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
    if (isPrivateAddress(host)) return false;
    if (REHOST_HOSTS.has(host.replace(/^www\./, ""))) return true;
    return /\.(jpe?g|png|gif|webp|avif|bmp|svg)(?:$|\?)/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

export function buildLemmyBody(post, galleryUrls = []) {
  const chunks = [];
  if (post.spoiler) chunks.push("**Spoiler**");
  const images = (galleryUrls || [])
    .filter((url) => /^https?:\/\//i.test(url || ""))
    .slice(0, 20);
  if (images.length) chunks.push(images.map((url) => `![](${url})`).join("\n\n"));
  const text = clip(post.selftext || "", 7500);
  if (text) chunks.push(text);
  const article = articleLink(post);
  if (article && text && !text.includes(article)) chunks.push(`[link](${article})`);
  chunks.push(
    [
      "---",
      "",
      `Quelle: ${post.source || post.subreddit || "Feed"} · ${post.author || "unbekannt"} · ${formatUtc(post.createdUtc)} UTC`,
      `Original: ${post.permalink}`,
      `Kennung: ${markerFor(post.redditId)}`,
    ].join("\n"),
  );
  return chunks.join("\n\n");
}

function articleLink(post) {
  const raw = String(post?.url || "");
  if (redditPostUrl(raw)) return "";
  try {
    const url = new URL(raw);
    if (url.username || url.password) return "";
    if (!/^https?:$/i.test(url.protocol)) return "";
    const host = url.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1") return "";
    if (host.endsWith("reddit.com") && url.pathname.includes("/comments/")) return "";
    return url.href;
  } catch {
    return "";
  }
}

const LEMMY_ERRORS = {
  incorrect_login: "Anmeldung abgelehnt. Benutzername oder Passwort prüfen.",
  missing_totp_token: "Dieser Account verlangt einen 2FA-Code.",
  incorrect_totp: "Der 2FA-Code stimmt nicht.",
  couldnt_find_community: "Die Community wurde auf diesem Server nicht gefunden.",
  community_not_found: "Die Community wurde auf diesem Server nicht gefunden.",
  not_logged_in: "Die Lemmy-Anmeldung ist abgelaufen. Verbindung erneut prüfen.",
  rate_limit_error: "Die Lemmy-Instanz begrenzt gerade Anfragen. Kurz warten und erneut versuchen.",
  too_many_requests: "Die Lemmy-Instanz begrenzt gerade Anfragen. Kurz warten und erneut versuchen.",
  email_not_verified: "Die E-Mail des Lemmy-Accounts ist noch nicht bestätigt.",
  site_ban: "Der Account ist auf dieser Instanz gesperrt.",
};

export function isLemmyRateLimit(error) {
  if (!error) return false;
  if (error.status === 429) return true;
  const code = String(error.code || "").trim().toLowerCase();
  return code === "rate_limit_error" || code === "too_many_requests";
}

export function explainLemmy(code, status = 0) {
  const key = String(code || "").trim().toLowerCase();
  if (status === 429 || key === "rate_limit_error" || key === "too_many_requests") {
    return LEMMY_ERRORS.rate_limit_error;
  }
  if (LEMMY_ERRORS[key]) return LEMMY_ERRORS[key];
  if (/language/.test(key)) return "Die Instanz hat die Sprache des Beitrags abgelehnt.";
  if (status === 401 || status === 403) return "Lemmy hat die Anmeldung abgelehnt.";
  if (status === 404) return "Auf dem Lemmy-Server wurde nichts gefunden.";
  if (status >= 500) return "Der Lemmy-Server hat einen Fehler gemeldet. Später erneut versuchen.";
  const short = cleanTitle(code).slice(0, 180);
  return short ? `Lemmy: ${short}` : "Lemmy hat die Anfrage abgelehnt.";
}
