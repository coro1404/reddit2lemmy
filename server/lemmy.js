import { fetchPublicBuffer, requestJson } from "./net.js";
import { markerFor, normalizeServer, parseCommunity, safeHeader } from "./util.js";

const sessions = new Map();

export function clearSessions() {
  sessions.clear();
}

function auth(jwt) {
  return { Authorization: `Bearer ${jwt}` };
}

export async function login({ server, username, password, totp = "", userAgent }) {
  const origin = normalizeServer(server);
  const key = `${origin}\n${username}`;
  if (!totp) {
    const cached = sessions.get(key);
    if (cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.jwt;
  }
  const body = { username_or_email: username, password };
  if (totp) body.totp_2fa_token = totp;
  const json = await requestJson(new URL("/api/v3/user/login", origin), {
    method: "POST",
    headers: { "User-Agent": safeHeader(userAgent, "reddit2lemmy/1.0") },
    body,
  });
  if (!json?.jwt) throw new Error("Lemmy hat kein Anmelde-Token gesendet.");
  sessions.set(key, { jwt: json.jwt, at: Date.now() });
  return json.jwt;
}

export async function listMine({ server, jwt }) {
  const json = await requestJson(new URL("/api/v3/site", server), { headers: auth(jwt) });
  const me = json?.my_user;
  const out = [];
  const seen = new Set();
  const push = (views, role) => {
    for (const view of views || []) {
      const community = view?.community;
      if (!community?.id || seen.has(community.id)) continue;
      seen.add(community.id);
      out.push({
        id: community.id,
        name: community.name,
        title: community.title || community.name,
        role,
      });
    }
  };
  push(me?.moderates, "Moderation");
  push(me?.follows, "Abonniert");
  return out.slice(0, 80);
}

const MAX_GAP_MS = 20 * 60 * 1000;

function positiveInt(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) return 0;
  return number;
}

function bucketFrom(raw, name, fallbackMax, fallbackInterval) {
  const max = positiveInt(raw?.[`${name}_max_requests`] ?? raw?.[name]) || fallbackMax;
  const interval = positiveInt(raw?.[`${name}_interval_seconds`] ?? raw?.[`${name}_per_second`]) || fallbackInterval;
  const gapMs = Math.min(MAX_GAP_MS, Math.max(1000, (Math.ceil(interval / max) + 1) * 1000));
  return { max, interval, gapMs };
}

export function limitsFromSite(json) {
  const raw = json?.site_view?.local_site_rate_limit || null;
  return {
    post: bucketFrom(raw, "post", 6, 600),
    comment: bucketFrom(raw, "comment", 6, 600),
    image: bucketFrom(raw, "image", 6, 3600),
    search: bucketFrom(raw, "search", 60, 600),
    known: Boolean(raw),
  };
}

export async function siteLimits({ server, jwt }) {
  const json = await requestJson(new URL("/api/v3/site", server), { headers: auth(jwt) });
  return limitsFromSite(json);
}

function communityFields(community) {
  if (!community?.id || !community?.name) return null;
  return { id: community.id, name: community.name, title: community.title || community.name };
}

export async function resolveCommunity({ server, jwt, id = null, community = "" }) {
  if (id) {
    const json = await requestJson(new URL(`/api/v3/community?id=${encodeURIComponent(id)}`, server), {
      headers: auth(jwt),
    });
    const found = communityFields(json?.community_view?.community);
    if (!found) throw new Error("Die gespeicherte Community-Nummer ist auf diesem Server unbekannt.");
    return found;
  }
  const parsed = parseCommunity(community);
  const serverHost = new URL(server).hostname.toLowerCase();
  if (parsed.host && parsed.host !== serverHost) {
    const query = `!${parsed.name}@${parsed.host}`;
    const json = await requestJson(new URL(`/api/v3/resolve_object?q=${encodeURIComponent(query)}`, server), {
      headers: auth(jwt),
    });
    const found = communityFields(json?.community?.community);
    if (!found) throw new Error(`Die Community !${parsed.name}@${parsed.host} wurde nicht gefunden.`);
    return found;
  }
  const json = await requestJson(new URL(`/api/v3/community?name=${encodeURIComponent(parsed.name)}`, server), {
    headers: auth(jwt),
  });
  const found = communityFields(json?.community_view?.community);
  if (!found) throw new Error(`Die Community !${parsed.name} wurde nicht gefunden.`);
  return found;
}

export async function searchMarker({ server, jwt, communityId, marker }) {
  const url = new URL("/api/v3/search", server);
  url.searchParams.set("q", marker);
  url.searchParams.set("type_", "Posts");
  url.searchParams.set("community_id", String(communityId));
  url.searchParams.set("limit", "10");
  const json = await requestJson(url, { headers: auth(jwt) });
  for (const view of json.posts || []) {
    const post = view.post || {};
    const blob = `${post.body || ""}\n${post.name || ""}`;
    if (blob.includes(marker)) {
      return { id: post.id, url: post.ap_id || `${server}/post/${post.id}` };
    }
  }
  return null;
}

export async function createPost({ server, jwt, communityId, name, url, body, nsfw }) {
  const payload = {
    name,
    community_id: communityId,
    nsfw: Boolean(nsfw),
    body,
  };
  if (url) payload.url = url;
  const json = await requestJson(new URL("/api/v3/post", server), {
    method: "POST",
    headers: auth(jwt),
    body: payload,
  });
  const post = json?.post_view?.post;
  if (!post?.id) throw new Error("Lemmy hat keine Beitragsnummer zurückgegeben.");
  return { id: post.id, url: post.ap_id || `${server}/post/${post.id}` };
}

export async function editPost({ server, jwt, postId, name, url, body, nsfw }) {
  const payload = {
    post_id: postId,
    name,
    nsfw: Boolean(nsfw),
    body,
  };
  if (url) payload.url = url;
  const json = await requestJson(new URL("/api/v3/post", server), {
    method: "PUT",
    headers: auth(jwt),
    body: payload,
  });
  const post = json?.post_view?.post;
  if (!post?.id) throw new Error("Lemmy hat die Aktualisierung des Beitrags nicht angenommen.");
  return { id: post.id, url: post.ap_id || `${server}/post/${post.id}` };
}

export async function createComment({ server, jwt, postId, parentId = null, content }) {
  const payload = { content, post_id: postId };
  if (parentId) payload.parent_id = parentId;
  const json = await requestJson(new URL("/api/v3/comment", server), {
    method: "POST",
    headers: auth(jwt),
    body: payload,
  });
  const comment = json?.comment_view?.comment;
  if (!comment?.id) throw new Error("Lemmy hat den Kommentar nicht angenommen.");
  return { id: comment.id };
}

const IMAGE_EXT = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
};

export async function rehostImage({ server, jwt, sourceUrl, userAgent }) {
  const { buffer, contentType } = await fetchPublicBuffer(sourceUrl, {
    userAgent: safeHeader(userAgent, "reddit2lemmy/1.0"),
    maxBytes: 8 * 1024 * 1024,
  });
  const extension = IMAGE_EXT[contentType];
  if (!extension) throw new Error("Die Datei ist kein unterstütztes Bild.");
  const form = new FormData();
  form.append("images[]", new Blob([buffer], { type: contentType }), `reddit.${extension}`);
  let response;
  try {
    response = await fetch(new URL("/pictrs/image", server), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Cookie: `jwt=${jwt}`,
        "User-Agent": safeHeader(userAgent, "reddit2lemmy/1.0"),
      },
      body: form,
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    throw new Error("Der Bild-Upload auf der Lemmy-Instanz ist fehlgeschlagen.");
  }
  const json = await response.json().catch(() => null);
  const file = json?.files?.[0]?.file;
  if (!response.ok || json?.msg !== "ok" || !file || !/^[\w.-]+$/.test(file)) {
    throw new Error("Die Lemmy-Instanz hat das Bild nicht angenommen.");
  }
  return new URL(`/pictrs/image/${file}`, server).href;
}

export function expectedMarker(redditId) {
  return markerFor(redditId);
}
