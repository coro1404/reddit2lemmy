import { cleanText, cleanTitle, clip, entryId, redditPermalink, redditPostUrl, safeHeader } from "./util.js";

export class RedditError extends Error {
  constructor(message, kind = "network") {
    super(message);
    this.kind = kind;
  }
}

function httpsUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return "";
    return url.href;
  } catch {
    return "";
  }
}

function galleryUrls(data) {
  if (!data.is_gallery) return [];
  const meta = data.media_metadata || {};
  const order = (data.gallery_data?.items || []).map((item) => item.media_id);
  const ids = order.length ? order : Object.keys(meta);
  const urls = [];
  for (const id of ids) {
    const source = meta[id]?.s?.u || meta[id]?.s?.gif || "";
    const url = httpsUrl(source);
    if (url) urls.push(url);
  }
  return urls.slice(0, 20);
}

function thumbnailOf(data) {
  const direct = httpsUrl(data.thumbnail);
  if (direct) return direct;
  const preview = data.preview?.images?.[0]?.source?.url || data.preview?.images?.[0]?.resolutions?.at(-1)?.url;
  return httpsUrl(preview);
}

export function mapListingChild(child) {
  const data = child?.data;
  if (!data || child.kind !== "t3" || !/^t3_[a-z0-9]+$/.test(data.name || "")) return null;
  const permalink = redditPermalink(data.permalink, data.name);
  const url = typeof data.url === "string" ? data.url : "";
  const commentsUrl = (() => {
    try {
      const parsed = new URL(url);
      return parsed.hostname.endsWith("reddit.com") && parsed.pathname.includes("/comments/");
    } catch {
      return false;
    }
  })();
  return {
    redditId: data.name,
    subreddit: data.subreddit || "",
    title: cleanTitle(data.title || "") || "(ohne Titel)",
    author: cleanTitle(data.author || "") || "[unbekannt]",
    permalink,
    createdUtc: Math.trunc(Number(data.created_utc) || 0),
    score: Math.trunc(Number(data.score) || 0),
    numComments: Math.trunc(Number(data.num_comments) || 0),
    nsfw: Boolean(data.over_18),
    spoiler: Boolean(data.spoiler),
    stickied: Boolean(data.stickied),
    isSelf: Boolean(data.is_self) || commentsUrl,
    isGallery: Boolean(data.is_gallery),
    isVideo: Boolean(data.is_video),
    url,
    selftext: clip(data.selftext || "", 50000),
    thumbnail: thumbnailOf(data),
    flair: cleanTitle(data.link_flair_text || ""),
    domain: cleanTitle(data.domain || ""),
    gallery: withThumbnail(galleryUrls(data), thumbnailOf(data)),
  };
}

function withThumbnail(gallery, thumbnail) {
  if (!thumbnail || gallery.includes(thumbnail)) return gallery;
  return [...gallery, thumbnail].slice(0, 20);
}

function decodeXml(value) {
  return String(value || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#(\d+);/g, (_, digits) => {
      const code = Number(digits);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : _;
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : _;
    })
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "'");
}

function decodeRepeated(value) {
  let current = String(value || "");
  for (let i = 0; i < 3; i += 1) {
    const next = decodeXml(current);
    if (next === current) break;
    current = next;
  }
  return current;
}

function htmlToText(html) {
  let text = String(html || "");
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<\/p>/gi, "\n\n").replace(/<p[^>]*>/gi, "");
  text = text.replace(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => {
    const name = decodeRepeated(label).replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    const url = decodeRepeated(href);
    if (!name || name === url) return url;
    return `[${name}](${url})`;
  });
  text = text.replace(/<[^>]+>/g, "");
  text = decodeRepeated(text);
  return text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function parseRssContent(html) {
  const source = decodeRepeated(html);
  const md = source.match(/<div class="md">([\s\S]*?)<\/div>/i)?.[1] || "";
  const linkMatch = source.match(/<a\b[^>]*href="([^"]+)"[^>]*>\s*\[link\]\s*<\/a>/i);
  const linkHref = linkMatch ? decodeRepeated(linkMatch[1]) : "";
  const images = [];
  for (const match of source.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/gi)) {
    const src = decodeRepeated(match[1]);
    if (/^https:\/\//i.test(src) && !images.includes(src)) images.push(src);
  }
  const text = md
    ? htmlToText(md)
    : (/<table\b/i.test(source) ? "" : htmlToText(source));
  return { text, linkHref, images };
}

function imageHost(href) {
  try {
    const host = new URL(href).hostname.toLowerCase().replace(/^www\./, "");
    return host === "i.redd.it" || host === "preview.redd.it" || host === "external-preview.redd.it" || host === "i.imgur.com";
  } catch {
    return false;
  }
}

function offReddit(href) {
  if (!href) return "";
  try {
    const url = new URL(href);
    if (!/^https?:$/i.test(url.protocol)) return "";
    const host = url.hostname.toLowerCase();
    if (host.endsWith("reddit.com") || host.endsWith("redd.it")) return "";
    return url.href;
  } catch {
    return "";
  }
}

function tag(block, name) {
  const match = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return match ? decodeXml(match[1]).trim() : "";
}

function attr(block, tagName, attribute) {
  const match = block.match(new RegExp(`<${tagName}\\b[^>]*\\b${attribute}=(?:"([^"]*)"|'([^']*)')`, "i"));
  return match ? decodeXml(match[1] ?? match[2] ?? "") : "";
}

function cleanFeedTitle(rawTitle, source) {
  let title = cleanTitle(rawTitle);
  if (/^Google Alert\b/i.test(String(source || ""))) {
    title = title.replace(/\s*(?::\s*r\/[A-Za-z0-9_]+\s*)?-\s*Reddit$/i, "").trim();
  }
  return title || "(ohne Titel)";
}

export function postsFromAtom(xml, fallbackSubreddit) {
  const banned = /<title>[^<]*banned[^<]*<\/title>/i.test(xml) && !xml.includes("<entry>");
  if (banned) {
    throw new RedditError("Dieses Subreddit ist gesperrt oder nicht öffentlich.", "missing");
  }
  const posts = [];
  for (const block of xml.split(/<entry\b[^>]*>/i).slice(1)) {
    const rawId = tag(block, "id");
    const link = attr(block, "link", "href");
    const directReddit = redditPostUrl(link);
    const redditId = entryId(rawId, directReddit || link);
    if (!redditId) continue;
    const content = tag(block, "content");
    const parsed = parseRssContent(content);
    const article = offReddit(parsed.linkHref);
    const hasText = Boolean(parsed.text);
    const thumb = httpsUrl(attr(block, "media:thumbnail", "url")) || parsed.images.find((src) => httpsUrl(src)) || "";
    const sources = [...parsed.images];
    if (imageHost(parsed.linkHref)) sources.unshift(parsed.linkHref);
    if (thumb) sources.push(thumb);
    const gallery = [];
    for (const src of sources) {
      const url = httpsUrl(src);
      if (url && url !== article && !gallery.includes(url)) gallery.push(url);
    }
    let selftext = parsed.text;
    if (article && hasText && !selftext.includes(article)) selftext = `${selftext}\n\n[link](${article})`;
    const publishedAt = Date.parse(tag(block, "published"));
    const updatedAt = Date.parse(tag(block, "updated"));
    const validPublished = Number.isFinite(publishedAt) && publishedAt > 0;
    const validUpdated = Number.isFinite(updatedAt) && updatedAt > 0;
    const stamp = validPublished ? publishedAt : (validUpdated ? updatedAt : 0);
    const author = tag(block, "name").replace(/^\/u\//, "");
    const category = attr(block, "category", "term");
    const sourceName = fallbackSubreddit || category;
    const permalink = directReddit || redditPermalink(link.replace(/^https?:\/\/(www\.|old\.)?reddit\.com/i, ""), redditId);
    posts.push({
      redditId,
      subreddit: sourceName,
      source: sourceName,
      title: cleanFeedTitle(tag(block, "title"), sourceName),
      author: cleanTitle(author) || "[unbekannt]",
      permalink,
      createdUtc: Number.isFinite(stamp) && stamp > 0 ? Math.trunc(stamp / 1000) : 0,
      score: 0,
      numComments: 0,
      nsfw: /nsfw|over_?18/i.test(block),
      spoiler: /spoiler/i.test(attr(block, "category", "term")),
      stickied: false,
      isSelf: hasText || !article,
      isGallery: false,
      isVideo: false,
      url: (hasText || !article) ? (directReddit || link) : article,
      selftext: clip(selftext, 20000),
      thumbnail: thumb,
      flair: "",
      domain: article ? (() => { try { return new URL(article).hostname; } catch { return ""; } })() : "",
      gallery: gallery.slice(0, 4),
    });
  }
  return posts;
}

let tokenCache = null;

async function appToken({ clientId, clientSecret, redditUsername, redditPassword, userAgent, fetchImpl = fetch }) {
  const cacheKey = `${clientId}\n${redditUsername}`;
  if (tokenCache?.key === cacheKey && tokenCache.exp > Date.now() + 15000) return tokenCache.token;
  const body = new URLSearchParams();
  if (redditUsername && redditPassword) {
    body.set("grant_type", "password");
    body.set("username", redditUsername);
    body.set("password", redditPassword);
  } else {
    body.set("grant_type", "client_credentials");
  }
  let response;
  try {
    response = await fetchImpl("https://www.reddit.com/api/v1/access_token", {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
        "User-Agent": userAgent,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body,
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw new RedditError("Die Reddit-Anmeldung ist nicht erreichbar.", "network");
  }
  const json = await response.json().catch(() => null);
  if (!response.ok || !json?.access_token) {
    throw new RedditError("Reddit hat die App-Zugangsdaten abgelehnt. ID, Secret und gegebenenfalls Benutzername prüfen.", "auth");
  }
  tokenCache = {
    key: cacheKey,
    token: json.access_token,
    exp: Date.now() + Math.max(30, Number(json.expires_in) || 3600) * 1000,
  };
  return json.access_token;
}

export function clearRedditToken() {
  tokenCache = null;
}

export function flattenComments(listing, limit) {
  const comments = [];
  let truncated = false;
  const walk = (children) => {
    for (const child of children || []) {
      if (comments.length >= limit) {
        truncated = true;
        return;
      }
      if (child?.kind === "more") {
        truncated = true;
        continue;
      }
      if (child?.kind !== "t1") continue;
      const data = child.data || {};
      const body = cleanText(data.body || "");
      if (body && body !== "[removed]" && body !== "[deleted]") {
        comments.push({
          id: data.id,
          parentId: data.parent_id || "",
          body,
          author: cleanTitle(data.author || "") || "[unbekannt]",
          createdUtc: Math.trunc(Number(data.created_utc) || 0),
          permalink: data.permalink || "",
        });
      }
      const replies = data.replies?.data?.children;
      if (Array.isArray(replies)) walk(replies);
    }
  };
  walk(listing?.data?.children || []);
  return { comments, truncated };
}

export function needsRedditPost(post) {
  if (!/^t3_[a-z0-9]+$/.test(post?.redditId || "")) return false;
  const permalink = redditPostUrl(post.permalink) || String(post.permalink || "");
  const complete = /\/r\/[A-Za-z0-9_]+\/comments\/[a-z0-9]+\//.test(permalink)
    && post.author
    && post.author !== "[unbekannt]"
    && Number(post.createdUtc) > 0;
  return !complete;
}

export function withRedditPost(feedPost, redditPost) {
  if (!redditPost) return feedPost;
  const seenUtc = Math.trunc(Number(feedPost.seenUtc || feedPost.createdUtc) || 0);
  return {
    ...feedPost,
    ...redditPost,
    redditId: feedPost.redditId,
    seenUtc,
    source: redditPost.subreddit ? `r/${redditPost.subreddit}` : (feedPost.source || feedPost.subreddit || ""),
    subreddit: redditPost.subreddit || feedPost.subreddit || "",
  };
}

export async function completeRedditPosts(
  posts,
  { config = {}, userAgent, shouldCancel = () => false, fetchImpl = fetch } = {},
) {
  const agent = safeHeader(userAgent || config.userAgent, "macos:reddit2lemmy:1.0.0 (local migration tool)");
  const wanted = (posts || []).filter(needsRedditPost);
  const found = new Map();
  if (wanted.length && config.redditClientId && config.redditClientSecret && !shouldCancel()) {
    const oauthPosts = await readOauthIds(
      wanted.map((post) => post.redditId),
      { config, userAgent: agent, shouldCancel, fetchImpl },
    );
    for (const post of oauthPosts) found.set(post.redditId, post);
  }
  let redditOpen = true;
  for (const post of wanted) {
    if (found.has(post.redditId)) continue;
    if (!redditOpen || shouldCancel()) break;
    const loaded = await readSubmissionRss(post, agent, fetchImpl);
    if (loaded === "closed") {
      redditOpen = false;
      break;
    }
    if (loaded) found.set(loaded.redditId, loaded);
  }
  const missing = wanted.filter((post) => !found.has(post.redditId)).map((post) => post.redditId.replace(/^t3_/, ""));
  for (let index = 0; index < missing.length && !shouldCancel(); index += 20) {
    const batch = await readArchiveIds(missing.slice(index, index + 20), agent, fetchImpl);
    for (const post of batch) found.set(post.redditId, post);
  }
  let missed = 0;
  const next = (posts || []).map((post) => {
    if (!needsRedditPost(post)) return post;
    const full = found.get(post.redditId);
    if (!full) {
      missed += 1;
      return post;
    }
    return withRedditPost(post, full);
  });
  return { posts: next, missed };
}

async function readOauthIds(fullnames, { config, userAgent, shouldCancel, fetchImpl = fetch }) {
  if (!fullnames.length) return [];
  let token;
  try {
    token = await appToken({
      clientId: config.redditClientId,
      clientSecret: config.redditClientSecret,
      redditUsername: config.redditUsername || "",
      redditPassword: config.redditPassword || "",
      userAgent,
      fetchImpl,
    });
  } catch {
    return [];
  }
  const out = [];
  for (let index = 0; index < fullnames.length && !shouldCancel(); index += 100) {
    const url = new URL("https://oauth.reddit.com/api/info");
    url.searchParams.set("id", fullnames.slice(index, index + 100).join(","));
    url.searchParams.set("raw_json", "1");
    let response;
    try {
      response = await fetchImpl(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          "User-Agent": userAgent,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      break;
    }
    if (!response.ok) break;
    const json = await response.json().catch(() => null);
    const children = json?.data?.children || [];
    for (const child of children) {
      const mapped = mapListingChild(child);
      if (mapped) out.push(mapped);
    }
  }
  return out;
}

function preferredSubmissionUrl(post) {
  const candidates = [redditPostUrl(post.url), redditPostUrl(post.permalink)].filter(Boolean);
  const full = candidates.find((url) => /\/r\/[A-Za-z0-9_]+\/comments\//.test(url));
  return full || candidates[0] || "";
}

async function readSubmissionRss(post, userAgent, fetchImpl = fetch) {
  const direct = preferredSubmissionUrl(post);
  const id = String(post.redditId || "").replace(/^t3_/, "");
  const url = direct ? `${direct.replace(/\/+$/, "")}.rss` : `https://www.reddit.com/comments/${id}.rss`;
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { "User-Agent": userAgent, Accept: "application/atom+xml, application/xml, text/xml" },
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    return null;
  }
  if (response.status === 403 || response.status === 429) return "closed";
  if (!response.ok) return null;
  const text = await response.text();
  const end = text.indexOf("</entry>");
  const first = end === -1 ? text : text.slice(0, end + "</entry>".length);
  const loaded = postsFromAtom(first, "").find((item) => item.redditId === post.redditId) || null;
  return loaded ? { ...loaded, source: loaded.subreddit ? `r/${loaded.subreddit}` : "" } : null;
}

async function readArchiveIds(ids, userAgent, fetchImpl = fetch) {
  if (!ids.length) return [];
  const url = new URL("https://arctic-shift.photon-reddit.com/api/posts/ids");
  url.searchParams.set("ids", ids.join(","));
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { "User-Agent": userAgent, Accept: "application/json" },
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    return [];
  }
  if (!response.ok) return [];
  let json;
  try {
    json = await response.json();
  } catch {
    return [];
  }
  return (json?.data || []).map((data) => mapListingChild({ kind: "t3", data })).filter(Boolean);
}

export async function fetchComments({ redditId, config, limit }) {
  const id = String(redditId || "").replace(/^t3_/, "");
  if (!/^[a-z0-9]+$/.test(id)) return { comments: [], truncated: false };
  const agent = safeHeader(config.userAgent, "macos:reddit2lemmy:1.0.0 (local migration tool)");
  const headers = { "User-Agent": agent, Accept: "application/json" };
  let url = new URL(`https://www.reddit.com/comments/${id}.json`);
  if (config.redditClientId && config.redditClientSecret) {
    const token = await appToken({
      clientId: config.redditClientId,
      clientSecret: config.redditClientSecret,
      redditUsername: config.redditUsername,
      redditPassword: config.redditPassword,
      userAgent: agent,
    });
    headers.Authorization = `Bearer ${token}`;
    url = new URL(`https://oauth.reddit.com/comments/${id}`);
  }
  url.searchParams.set("raw_json", "1");
  url.searchParams.set("limit", "100");
  url.searchParams.set("sort", "confidence");
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new RedditError("Die Kommentare konnten nicht gelesen werden.", "network");
  const json = await response.json();
  const listing = Array.isArray(json) ? json[1] : null;
  return flattenComments(listing, limit);
}
