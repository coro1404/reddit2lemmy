import { lookup } from "node:dns/promises";
import { readLimitedBuffer } from "./net.js";
import { completeRedditPosts, postsFromAtom } from "./reddit.js";
import { entryId, isPrivateAddress, safeHeader } from "./util.js";

export async function fetchFeedPosts({
  feedUrl,
  userAgent,
  limit = 25,
  config = {},
  shouldCancel = () => false,
}) {
  if (shouldCancel()) return { posts: [], title: "" };
  const xml = await fetchFeedXml(feedUrl, safeHeader(userAgent, "macos:reddit2lemmy:1.0.0 (local migration tool)"));
  const { posts, title } = parseFeed(xml, feedUrl);
  const listed = posts.slice(0, Math.max(1, Math.min(200, Number(limit) || 25)));
  const hydrated = await completeRedditPosts(listed, { config, userAgent, shouldCancel });
  return { posts: hydrated.posts, title, missed: hydrated.missed };
}

export function parseFeed(xml, feedUrl = "") {
  const source = String(xml || "");
  const title = textOf(source, "title") || hostOf(feedUrl);
  const atom = /<feed\b/i.test(source);
  const rss = /<rss\b|<channel\b/i.test(source);
  if (!atom && !rss) throw new Error("Die Antwort ist kein RSS- oder Atom-Feed.");
  if (rss && /<item\b/i.test(source)) {
    const posts = itemsFromRss(source, title);
    if (posts.length || !atom) return { posts, title };
  }
  const posts = postsFromAtom(source, title);
  return { posts, title };
}

function itemsFromRss(xml, sourceName) {
  const posts = [];
  for (const block of xml.split(/<item\b[^>]*>/i).slice(1)) {
    const chunk = block.split(/<\/item>/i)[0];
    const link = firstLink(chunk);
    const guid = textOf(chunk, "guid") || textOf(chunk, "id");
    const redditId = entryId(guid, link);
    if (!redditId) continue;
    const content = textOf(chunk, "encoded") || textOf(chunk, "content") || textOf(chunk, "description");
    const body = plainText(content);
    const images = imageUrls(chunk, content);
    const enclosure = attrOf(chunk, "enclosure", "url");
    const enclosureType = attrOf(chunk, "enclosure", "type");
    const article = /^https?:\/\//i.test(enclosure) && !enclosureType.startsWith("image/") ? enclosure : "";
    const hasText = Boolean(body);
    posts.push({
      redditId,
      subreddit: sourceName,
      source: sourceName,
      title: plainText(textOf(chunk, "title")) || "(ohne Titel)",
      author: authorOf(chunk),
      permalink: link || guid,
      createdUtc: timeOf(chunk),
      score: 0,
      numComments: 0,
      nsfw: false,
      spoiler: false,
      stickied: false,
      isSelf: hasText || !article,
      isGallery: false,
      isVideo: enclosureType.startsWith("video/"),
      url: hasText || !article ? link : article,
      selftext: body,
      thumbnail: images[0] || "",
      flair: "",
      domain: hostOf(article || link),
      gallery: images.filter((url) => url !== article).slice(0, 4),
    });
  }
  return posts;
}

function textOf(block, name) {
  const match = block.match(new RegExp(`<(?:[\\w-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>`, "i"));
  return match ? decode(match[1]).trim() : "";
}

function attrOf(block, tagName, attribute) {
  const match = block.match(new RegExp(`<(?:[\\w-]+:)?${tagName}\\b[^>]*\\b${attribute}=(?:"([^"]*)"|'([^']*)')`, "i"));
  return match ? decode(match[1] ?? match[2] ?? "") : "";
}

function firstLink(block) {
  const text = textOf(block, "link");
  if (/^https?:\/\//i.test(text)) return text;
  return attrOf(block, "link", "href");
}

function authorOf(block) {
  const raw = textOf(block, "creator") || textOf(block, "author") || textOf(block, "name");
  const wrapped = raw.match(/\(([^)]+)\)/);
  const name = (wrapped ? wrapped[1] : raw).replace(/^\/u\//, "").replace(/\s+/g, " ").trim();
  return name || "[unbekannt]";
}

function timeOf(block) {
  const raw = textOf(block, "pubDate") || textOf(block, "published") || textOf(block, "updated") || textOf(block, "date");
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? Math.trunc(ms / 1000) : 0;
}

function imageUrls(block, html) {
  const found = [];
  const push = (value) => {
    const url = decode(value || "");
    if (/^https:\/\//i.test(url) && !found.includes(url)) found.push(url);
  };
  push(attrOf(block, "thumbnail", "url"));
  push(attrOf(block, "content", "url"));
  const type = attrOf(block, "enclosure", "type");
  if (type.startsWith("image/")) push(attrOf(block, "enclosure", "url"));
  for (const match of String(html || "").matchAll(/<img\b[^>]*\bsrc=(?:"([^"]+)"|'([^']+)')/gi)) {
    push(match[1] ?? match[2]);
  }
  return found.slice(0, 4);
}

function plainText(html) {
  return decode(String(html || ""))
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function decode(value) {
  let current = String(value || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  for (let i = 0; i < 2; i += 1) {
    const next = current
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
    if (next === current) break;
    current = next;
  }
  return current;
}

function hostOf(value) {
  try {
    return new URL(value).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

async function fetchFeedXml(feedUrl, userAgent) {
  let current = feedUrl;
  for (let hop = 0; hop < 4; hop += 1) {
    await assertPublic(current);
    const response = await fetch(current, {
      redirect: "manual",
      headers: {
        "User-Agent": userAgent,
        Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, */*",
      },
      signal: AbortSignal.timeout(20000),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error("Der Feed hat ohne Ziel weitergeleitet.");
      current = new URL(location, current).href;
      continue;
    }
    const buffer = await readLimitedBuffer(response, 2_000_000, "Der Feed ist zu groß.");
    const text = buffer.toString("utf8");
    const looksFeed = /<(rss|feed)\b/i.test(text);
    const hasEntries = /<(item|entry)\b/i.test(text);
    if (!response.ok && !(looksFeed && hasEntries)) {
      if (response.status === 429) throw new Error("Der Feed begrenzt gerade die Anfragen. Ein paar Minuten warten.");
      throw new Error(`Der Feed antwortet mit HTTP ${response.status}.`);
    }
    if (!looksFeed) throw new Error("Die Antwort ist kein RSS- oder Atom-Feed.");
    return text;
  }
  throw new Error("Der Feed hat zu oft weitergeleitet.");
}

async function assertPublic(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Die Feed-Adresse ist ungültig.");
  }
  if (!/^https?:$/i.test(url.protocol) || url.username || url.password) {
    throw new Error("Die Feed-Adresse ist ungültig.");
  }
  const host = url.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || isPrivateAddress(host)) {
    throw new Error("Der Feed zeigt auf ein privates Netz.");
  }
  let records;
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error("Die Feed-Adresse konnte nicht aufgelöst werden.");
  }
  if (!records.length || records.some((record) => isPrivateAddress(record.address))) {
    throw new Error("Der Feed zeigt auf ein privates Netz.");
  }
}
