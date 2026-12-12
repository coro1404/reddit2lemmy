import { lookup } from "node:dns/promises";
import { explainLemmy, isPrivateAddress } from "./util.js";

export { isPrivateAddress };

export function isPublicImageUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (isPrivateAddress(host)) return false;
  return true;
}

async function assertPublicDns(hostname) {
  let records;
  try {
    records = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new Error("Die Bildadresse konnte nicht aufgelöst werden.");
  }
  if (!records.length) throw new Error("Die Bildadresse konnte nicht aufgelöst werden.");
  for (const record of records) {
    if (isPrivateAddress(record.address)) {
      throw new Error("Die Bildadresse zeigt auf ein privates Netz und wird nicht geladen.");
    }
  }
}

export async function readLimitedBuffer(response, maxBytes, tooLargeMessage) {
  const advertised = Number(response.headers?.get("content-length") || 0);
  if (advertised > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(tooLargeMessage);
  }
  if (!response.body || typeof response.body.getReader !== "function") {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw new Error(tooLargeMessage);
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(tooLargeMessage);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export async function fetchPublicBuffer(startUrl, { userAgent, maxBytes }) {
  if (!isPublicImageUrl(startUrl)) throw new Error("Die Bildadresse ist nicht öffentlich.");
  let current = startUrl;
  for (let hop = 0; hop < 4; hop += 1) {
    if (!isPublicImageUrl(current)) {
      throw new Error("Eine Weiterleitung zeigt auf eine nicht öffentliche Adresse.");
    }
    await assertPublicDns(new URL(current).hostname);
    const response = await fetch(current, {
      redirect: "manual",
      headers: {
        "User-Agent": userAgent,
        Accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,*/*",
      },
      signal: AbortSignal.timeout(20000),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error("Die Bildadresse hat ohne Ziel weitergeleitet.");
      current = new URL(location, current).href;
      continue;
    }
    if (!response.ok) throw new Error(`Das Bild ist nicht ladbar (HTTP ${response.status}).`);
    const buffer = await readLimitedBuffer(response, maxBytes, "Das Bild ist größer als 8 MB.");
    const type = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    return { buffer, contentType: type === "image/jpg" ? "image/jpeg" : type };
  }
  throw new Error("Die Bildadresse hat zu oft weitergeleitet.");
}

function headerDelayMs(value) {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    if (seconds > 1_000_000_000) return Math.max(0, Math.round(seconds * 1000 - Date.now()));
    return Math.max(0, Math.round(seconds * 1000));
  }
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return 0;
}

function retryAfterMs(response) {
  return Math.max(
    headerDelayMs(response.headers.get("retry-after")),
    headerDelayMs(response.headers.get("x-ratelimit-reset")),
  );
}

function networkMessage(error) {
  if (error?.name === "TimeoutError" || error?.name === "AbortError") {
    return "Zeitüberschreitung beim Erreichen des Servers.";
  }
  const code = error?.cause?.code || error?.code;
  if (code === "ENOTFOUND") return "Der Servername wurde nicht gefunden.";
  if (code === "ECONNREFUSED") return "Die Verbindung wurde abgelehnt.";
  if (code === "ECONNRESET") return "Die Verbindung wurde unterbrochen.";
  return "";
}

export async function requestJson(url, options = {}) {
  const headers = { Accept: "application/json", ...(options.headers || {}) };
  let body;
  if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    if (!headers["Content-Type"] && !headers["content-type"]) {
      headers["Content-Type"] = "application/json";
    }
  }
  let response;
  try {
    response = await fetch(url, {
      method: options.method || "GET",
      headers,
      body,
      redirect: "follow",
      signal: AbortSignal.timeout(options.timeout || 25000),
    });
  } catch (error) {
    throw new Error(networkMessage(error) || "Der Server ist nicht erreichbar.");
  }
  const text = await response.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  if (!response.ok || (json && typeof json.error === "string" && json.error)) {
    const code = json?.error || json?.message || `HTTP ${response.status}`;
    throw Object.assign(new Error(explainLemmy(code, response.status)), {
      status: response.status,
      code,
      retryAfterMs: retryAfterMs(response),
    });
  }
  if (!json) throw new Error("Der Server hat keine lesbare Antwort geschickt.");
  return json;
}
