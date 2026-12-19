const $ = (id) => document.getElementById(id);

const state = {
  settings: { dryRun: true },
  posts: [],
  batch: null,
  selected: new Set(),
  lastId: null,
  filter: "all",
  query: "",
  preview: new Map(),
  busy: false,
  jobId: null,
  jobLog: [],
  watchLog: [],
  logTab: "job",
  communityId: null,
  repairable: 0,
};

let chain = Promise.resolve();
let watchTimer = null;

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));
}

function safeUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return url.href;
    if (url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1")) return url.href;
  } catch { /* ungültige Adresse */ }
  return "";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    method: options.method || "GET",
    headers: options.body ? { "Content-Type": "application/json" } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Die Anfrage ist fehlgeschlagen.");
  return data;
}

function setStatus(message, kind = "info") {
  const line = $("statusline");
  line.textContent = message;
  line.dataset.kind = kind;
}

function note(message, kind = "info") {
  state.jobLog.push({ at: new Date().toISOString(), kind, message });
  renderLog();
  setStatus(message, kind);
}

function freshPosts() {
  return state.posts.filter((post) => post.status === "fresh" && !post.stickied);
}

function failedPosts() {
  return state.posts.filter((post) => post.status === "failed");
}

function dryOn() {
  return state.settings?.dryRun !== false;
}

function normalizeFields() {
  const server = $("lemmy-server");
  const community = $("lemmy-community");
  const serverMatch = server.value.trim().match(/^https?:\/\/([^/\s]+)\/c\/([A-Za-z0-9_]+)\/?$/i);
  if (serverMatch) {
    server.value = serverMatch[1];
    if (!community.value.trim()) community.value = serverMatch[2];
  }
  const communityMatch = community.value.trim().match(/^https?:\/\/([^/\s]+)\/c\/([A-Za-z0-9_]+)\/?$/i);
  if (communityMatch) {
    if (!server.value.trim()) server.value = communityMatch[1];
    community.value = communityMatch[2];
    state.communityId = null;
  }
  const feed = $("feed");
  feed.value = feed.value.trim();
}

function collect() {
  normalizeFields();
  const body = {
    feed: $("feed").value.trim(),
    limit: Number($("limit").value),
    redditClientId: $("reddit-client-id").value.trim(),
    redditUsername: $("reddit-username").value.trim(),
    userAgent: $("user-agent").value.trim(),
    lemmyServer: $("lemmy-server").value.trim(),
    lemmyUsername: $("lemmy-username").value.trim(),
    lemmyCommunity: $("lemmy-community").value.trim(),
    lemmyCommunityId: state.communityId || null,
    dryRun: dryOn(),
    rehostImages: $("rehost").checked,
    requireFullReddit: $("require-full-reddit").checked,
    includeComments: $("include-comments").checked,
    commentLimit: Number($("comment-limit").value),
  };
  const secret = $("reddit-client-secret").value;
  const redditPassword = $("reddit-password").value;
  const lemmyPassword = $("lemmy-password").value;
  if (secret) body.redditClientSecret = secret;
  if (redditPassword) body.redditPassword = redditPassword;
  if (lemmyPassword) body.lemmyPassword = lemmyPassword;
  return body;
}

function syncSecretFields(settings) {
  const savedPlaceholder = "Gespeichert — nur zum Ändern ausfüllen";
  const pairs = [
    ["reddit-client-secret", "clear-reddit-secret", Boolean(settings.redditSecretSet)],
    ["reddit-password", "clear-reddit-password", Boolean(settings.redditPasswordSet)],
    ["lemmy-password", "clear-lemmy-password", Boolean(settings.lemmyPasswordSet)],
  ];
  for (const [inputId, clearId, isSet] of pairs) {
    const input = $(inputId);
    input.placeholder = isSet ? savedPlaceholder : "";
    if (document.activeElement !== input) input.value = "";
    $(clearId).hidden = !isSet;
  }
}

function persist(extra = {}) {
  const run = chain.then(async () => {
    const body = { ...collect(), ...extra };
    const saved = await api("/api/settings", { method: "PUT", body });
    state.settings = saved;
    state.communityId = saved.lemmyCommunityId || null;
    if (document.activeElement !== $("lemmy-community") && saved.lemmyCommunity) {
      $("lemmy-community").value = saved.lemmyCommunity;
    }
    if (document.activeElement !== $("lemmy-server") && saved.lemmyServer) {
      $("lemmy-server").value = saved.lemmyServer;
    }
    syncSecretFields(saved);
    refreshMode();
    return saved;
  });
  chain = run.catch((error) => setStatus(error.message, "error"));
  return run;
}

function fillForm(settings) {
  state.settings = settings;
  state.communityId = settings.lemmyCommunityId || null;
  $("feed").value = settings.feed || "";
  $("limit").value = settings.limit || 25;
  $("reddit-client-id").value = settings.redditClientId || "";
  $("reddit-username").value = settings.redditUsername || "";
  $("user-agent").value = settings.userAgent || "";
  $("lemmy-server").value = settings.lemmyServer || "";
  $("lemmy-username").value = settings.lemmyUsername || "";
  $("lemmy-community").value = settings.lemmyCommunity || "";
  $("rehost").checked = settings.rehostImages !== false;
  $("require-full-reddit").checked = settings.requireFullReddit !== false;
  $("include-comments").checked = Boolean(settings.includeComments);
  $("comment-limit").value = settings.commentLimit ?? 20;
  syncSecretFields(settings);
  toggleComments();
  refreshMode();
}

function refreshMode() {
  const dry = dryOn();
  $("dry-run").setAttribute("aria-pressed", dry ? "true" : "false");
  $("dry-run").textContent = dry ? "Trockenlauf an" : "Live";
  const banner = $("mode-banner");
  banner.dataset.mode = dry ? "dry" : "live";
  banner.textContent = dry
    ? "Trockenlauf. Es wird nichts veröffentlicht. Vorhandene Kennungen werden trotzdem erkannt."
    : "Live. Übernehmen veröffentlicht Beiträge in der gewählten Community.";
  const selected = $("transfer-selected");
  const fresh = $("transfer-fresh");
  selected.className = dry ? "btn btn-dry" : "btn btn-fern";
  fresh.className = dry ? "btn btn-dry" : "btn btn-fern";
  selected.textContent = `${dry ? "Auswahl prüfen" : "Auswahl übernehmen"} (${state.selected.size})`;
  fresh.textContent = `${dry ? "Alle neuen prüfen" : "Alle neuen übernehmen"} (${freshPosts().length})`;
  const failed = $("transfer-failed");
  failed.hidden = failedPosts().length === 0;
  failed.textContent = `Fehlgeschlagene wiederholen (${failedPosts().length})`;
  const repair = $("repair-stubs");
  repair.hidden = !state.repairable;
  repair.textContent = `${dry ? "Nachbesserung prüfen" : "Unvollständige nachbessern"} (${state.repairable})`;
  refreshButtons();
}

function refreshButtons() {
  const busy = state.busy;
  $("scan-btn").disabled = busy;
  $("check-btn").disabled = busy;
  $("transfer-selected").disabled = busy || state.selected.size === 0;
  $("transfer-fresh").disabled = busy || freshPosts().length === 0;
  $("transfer-failed").disabled = busy || failedPosts().length === 0;
  $("repair-stubs").disabled = busy || !state.repairable;
  $("dry-run").disabled = busy;
  $("cancel-job").hidden = !busy || !state.jobId;
}

function toggleComments() {
  $("comment-limit").disabled = !$("include-comments").checked;
}

function filtered() {
  const query = state.query.trim().toLowerCase();
  return state.posts.filter((post) => {
    if (state.filter === "fresh" && !(post.status === "fresh" && !post.stickied)) return false;
    if (state.filter === "transferred" && post.status !== "transferred") return false;
    if (state.filter === "failed" && post.status !== "failed") return false;
    if (!query) return true;
    return `${post.title}\n${post.author}\n${post.redditId}\n${post.flair}`.toLowerCase().includes(query);
  });
}

function selectable(post) {
  return post.status === "fresh" || post.status === "failed";
}

function ago(utc) {
  const seconds = Math.max(0, Date.now() / 1000 - Number(utc || 0));
  const minutes = Math.round(seconds / 60);
  if (!utc) return "";
  if (minutes < 1) return "gerade eben";
  if (minutes < 60) return `vor ${minutes} Min.`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `vor ${hours} Std.`;
  const days = Math.round(hours / 24);
  if (days < 45) return `vor ${days} Tg.`;
  return new Intl.DateTimeFormat("de-DE", { dateStyle: "medium" }).format(new Date(utc * 1000));
}

function badge(post) {
  const items = [];
  if (post.status === "transferred") items.push(["Übernommen", "badge-done"]);
  else if (post.status === "failed") items.push(["Fehlgeschlagen", "badge-fail"]);
  else if (post.status === "pending") items.push(["Läuft", "badge-dry"]);
  else if (state.preview.get(post.redditId) === "would-post") items.push(["Trockenlauf bereit", "badge-dry"]);
  else items.push(["Neu", ""]);
  if (post.stickied) items.push(["Angepinnt", "badge-muted"]);
  if (post.nsfw) items.push(["NSFW", "badge-nsfw"]);
  if (post.spoiler) items.push(["Spoiler", "badge-muted"]);
  if (post.isGallery) items.push(["Galerie", "badge-muted"]);
  else if (post.isVideo) items.push(["Video", "badge-muted"]);
  else if (post.isSelf) items.push(["Text", "badge-muted"]);
  else items.push(["Link", "badge-muted"]);
  if (post.flair) items.push([post.flair, "badge-muted"]);
  return items.map(([label, kind]) => `<span class="badge ${kind}">${esc(label)}</span>`).join("");
}

function thumb(post) {
  const src = safeUrl(post.thumbnail);
  if (!src) return `<div class="thumb-empty" aria-hidden="true"></div>`;
  if (post.nsfw) {
    return `<button type="button" class="thumb" data-reveal data-src="${esc(src)}" aria-label="Vorschaubild zeigen"><span class="thumb-label">NSFW zeigen</span></button>`;
  }
  return `<div class="thumb"><img src="${esc(src)}" alt=""></div>`;
}

function renderPosts() {
  const scroller = $("list-scroll");
  const top = scroller.scrollTop;
  const posts = filtered();
  const root = $("posts");
  if (!state.posts.length) {
    root.innerHTML = `<div class="empty"><strong>Noch keine Beiträge.</strong>Feed-Adresse oder Subreddit eintragen und lesen. Solange der Trockenlauf an ist, wird nichts veröffentlicht.</div>`;
  } else if (!posts.length) {
    root.innerHTML = `<div class="empty"><strong>Nichts für diesen Filter.</strong>Filter oder Suche zurücksetzen.</div>`;
  } else {
    root.innerHTML = posts.map((post) => {
      const href = safeUrl(post.permalink);
      const lemmy = safeUrl(post.lemmyUrl);
      const chosen = state.selected.has(post.redditId);
      const canPick = selectable(post);
      const action = post.status === "transferred"
        ? `<span class="done-label">Übernommen</span>`
        : `<button type="button" class="btn btn-small ${dryOn() ? "btn-dry" : "btn-fern"}" data-transfer="${esc(post.redditId)}" ${state.busy ? "disabled" : ""}>${dryOn() ? "Prüfen" : "Übernehmen"}</button>`;
      return `<article class="card" data-status="${esc(post.status)}" data-selected="${chosen ? "true" : "false"}">
        <input class="pick" type="checkbox" data-id="${esc(post.redditId)}" ${chosen ? "checked" : ""} ${canPick ? "" : "disabled"} aria-label="${esc(post.title)} auswählen">
        ${thumb(post)}
        <div>
          <h3 class="title">${esc(post.title)}</h3>
          <p class="meta">${esc(post.author)}${post.score ? ` · ${new Intl.NumberFormat("de-DE").format(post.score)} Punkte` : ""}${post.numComments ? ` · ${new Intl.NumberFormat("de-DE").format(post.numComments)} Kommentare` : ""}${post.createdUtc ? ` · ${esc(ago(post.createdUtc))}` : ""}${post.domain && !post.isSelf ? ` · ${esc(post.domain)}` : ""}</p>
          ${post.selftextPreview ? `<p class="excerpt">${esc(post.selftextPreview)}</p>` : ""}
          <div class="badges">${badge(post)}</div>
          <div class="card-links"><code class="kid">${esc(post.redditId)}</code>${href ? `<a class="textlink" href="${esc(href)}" target="_blank" rel="noreferrer">Original</a>` : ""}${lemmy ? `<a class="textlink" href="${esc(lemmy)}" target="_blank" rel="noreferrer">Lemmy</a>` : ""}</div>
          ${post.error ? `<p class="error-line">${esc(post.error)}</p>` : ""}
        </div>
        <div class="card-actions">${action}</div>
      </article>`;
    }).join("");
  }
  const batch = state.batch ? new Intl.DateTimeFormat("de-DE", { dateStyle: "medium", timeStyle: "short" }).format(new Date(state.batch)) : "";
  const shown = state.posts[0]?.source || state.posts[0]?.subreddit || state.settings.feed;
  const sub = shown || "kein Feed";
  $("batch-label").textContent = state.posts.length
    ? `Letzte Suche ${batch} · ${sub} · ${state.posts.length} Beiträge, ${freshPosts().length} neu für dieses Ziel`
    : "Noch keine Suche.";
  updateMaster();
  refreshMode();
  scroller.scrollTop = top;
}

function updateMaster() {
  const visible = filtered().filter(selectable);
  const picked = visible.filter((post) => state.selected.has(post.redditId)).length;
  const box = $("select-all");
  box.checked = visible.length > 0 && picked === visible.length;
  box.indeterminate = picked > 0 && picked < visible.length;
  box.disabled = visible.length === 0;
}

function renderHistory(entries) {
  const root = $("history");
  if (!entries.length) {
    root.innerHTML = `<div class="empty"><strong>Noch nichts übernommen.</strong>Veröffentlichte Kennungen erscheinen hier, auch nach einer neuen Suche.</div>`;
    return;
  }
  root.innerHTML = entries.map((entry) => {
    const when = new Intl.DateTimeFormat("de-DE", { dateStyle: "medium", timeStyle: "short" }).format(new Date(entry.createdAt));
    const reddit = safeUrl(entry.permalink);
    const lemmy = safeUrl(entry.lemmyUrl);
    return `<article class="history-row">
      <time>${esc(when)}</time>
      <div>
        <strong>${esc(entry.title)}</strong>
        <p>!${esc(entry.community)} auf ${esc(entry.origin.replace(/^https?:\/\//, ""))}</p>
        <p><code class="kid">${esc(entry.redditId)}</code></p>
      </div>
      <div class="card-links">
        ${reddit ? `<a class="textlink" href="${esc(reddit)}" target="_blank" rel="noreferrer">Reddit</a>` : ""}
        ${lemmy ? `<a class="textlink" href="${esc(lemmy)}" target="_blank" rel="noreferrer">Lemmy</a>` : ""}
      </div>
    </article>`;
  }).join("");
}

function setLogTab(tab) {
  state.logTab = tab === "watch" ? "watch" : "job";
  const isJob = state.logTab === "job";
  $("log-tab-job").setAttribute("aria-selected", isJob ? "true" : "false");
  $("log-tab-job").setAttribute("aria-pressed", isJob ? "true" : "false");
  $("log-tab-watch").setAttribute("aria-selected", isJob ? "false" : "true");
  $("log-tab-watch").setAttribute("aria-pressed", isJob ? "false" : "true");
  renderLog();
}

function renderLog() {
  const kinds = new Set(["info", "ok", "skip", "dry", "error", "warn"]);
  const entries = state.logTab === "watch" ? state.watchLog : state.jobLog;
  const list = $("log-list");
  if (!entries.length) {
    list.innerHTML = `<li class="log-item"><time></time><p>Noch keine Einträge.</p></li>`;
    return;
  }
  list.innerHTML = entries.map((event) => {
    const kind = kinds.has(event.kind) ? event.kind : "info";
    const clock = new Intl.DateTimeFormat("de-DE", { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(new Date(event.at));
    const href = safeUrl(event.url || "");
    return `<li class="log-item log-${kind}"><time>${esc(clock)}</time><p>${esc(event.message)}${href ? ` <a href="${esc(href)}" target="_blank" rel="noreferrer">öffnen</a>` : ""}</p></li>`;
  }).join("");
  list.scrollTop = list.scrollHeight;
}

function openLog(tab) {
  if (tab) setLogTab(tab);
  $("log-panel").classList.add("is-open");
  $("log-backdrop").classList.add("is-open");
}

function closeLog() {
  $("log-panel").classList.remove("is-open");
  $("log-backdrop").classList.remove("is-open");
}

function setView(view) {
  $("posts-view").hidden = view !== "posts";
  $("history-view").hidden = view !== "history";
  $("tab-posts").setAttribute("aria-selected", view === "posts" ? "true" : "false");
  $("tab-history").setAttribute("aria-selected", view === "history" ? "true" : "false");
  if (view === "history") loadHistory().catch((error) => note(error.message, "error"));
}

async function loadPosts() {
  const data = await api("/api/posts");
  state.posts = data.posts || [];
  state.batch = data.batch;
  state.repairable = Number(data.repairable) || 0;
  const known = new Set(state.posts.map((post) => post.redditId));
  for (const id of state.selected) if (!known.has(id)) state.selected.delete(id);
  renderPosts();
}

async function loadHistory() {
  const data = await api("/api/history");
  renderHistory(data.entries || []);
}

function fillCommunities(list) {
  const picker = $("community-picker");
  picker.replaceChildren();
  const first = document.createElement("option");
  first.value = "";
  first.textContent = "Community aus der Liste wählen…";
  picker.append(first);
  for (const community of list) {
    const option = document.createElement("option");
    option.value = String(community.id);
    option.dataset.name = community.name;
    option.textContent = `${community.title} (!${community.name}) · ${community.role}`;
    picker.append(option);
  }
  picker.hidden = list.length === 0;
}

async function poll(jobId) {
  state.jobId = jobId;
  refreshButtons();
  const started = Date.now();
  while (Date.now() - started < 6 * 60 * 60 * 1000) {
    const current = await api(`/api/jobs/${jobId}`);
    state.jobLog = current.events || [];
    renderLog();
    const last = state.jobLog.at(-1);
    if (last) setStatus(last.message, last.kind);
    if (current.done) {
      if (current.summary?.hint === "reddit-auth") $("reddit-auth").open = true;
      state.preview.clear();
      for (const result of current.summary?.results || []) {
        if (result.action === "would-post") state.preview.set(result.redditId, "would-post");
      }
      state.jobId = null;
      return current;
    }
    await sleep(450);
  }
  throw new Error("Die Wartezeit ist um. Der Auftrag kann noch laufen.");
}

async function scan() {
  if (state.busy) return;
  normalizeFields();
  if (!$("feed").value.trim()) {
    setStatus("Bitte eine Feed-Adresse eintragen.", "error");
    $("feed").focus();
    return;
  }
  state.busy = true;
  refreshButtons();
  openLog("job");
  try {
    await persist();
    state.preview.clear();
    const queued = await api("/api/scan", { method: "POST", body: {} });
    await poll(queued.jobId);
    state.selected.clear();
    await loadPosts();
  } catch (error) {
    note(error.message, "error");
    if (/Reddit-App|abgewiesen|Zugangsdaten/.test(error.message)) $("reddit-auth").open = true;
  } finally {
    state.busy = false;
    state.jobId = null;
    refreshButtons();
    renderPosts();
  }
}

function confirmText(scope, count) {
  const community = $("lemmy-community").value.trim() || "die Community";
  const server = $("lemmy-server").value.trim() || "den Lemmy-Server";
  const noun = count === 1 ? "1 Beitrag wird" : `${count} Beiträge werden`;
  const lines = [
    `${noun} in !${community} auf ${server} veröffentlicht.`,
    "",
    "Schon vorhandene Kennungen werden übersprungen.",
    "Lemmy begrenzt neue Beiträge. reddit2lemmy hält den Abstand der Instanz ein.",
  ];
  if ($("rehost").checked) lines.push("Bilder von Reddit und Imgur werden auf die Instanz kopiert.");
  if ($("include-comments").checked) lines.push("Kommentare werden bis zum eingestellten Limit mitgenommen.");
  if (scope === "fresh") lines.push("Angepinnte Beiträge sind nicht dabei.");
  lines.push("", "Trockenlauf ist aus.");
  return lines.join("\n");
}

function confirmLive(text) {
  const modal = $("modal");
  $("modal-text").textContent = text;
  modal.hidden = false;
  $("modal-cancel").focus();
  return new Promise((resolve) => {
    const finish = (value) => {
      modal.hidden = true;
      $("modal-confirm").onclick = null;
      $("modal-cancel").onclick = null;
      document.removeEventListener("keydown", onKey);
      resolve(value);
    };
    const onKey = (event) => {
      if (event.key === "Escape") finish(false);
    };
    $("modal-confirm").onclick = () => finish(true);
    $("modal-cancel").onclick = () => finish(false);
    document.addEventListener("keydown", onKey);
  });
}

async function transfer(scope, ids = []) {
  if (state.busy) return;
  const count = scope === "selected" ? ids.length : scope === "failed" ? failedPosts().length : freshPosts().length;
  if (!count) {
    setStatus("Nichts zu tun.", "info");
    return;
  }
  if (!dryOn()) {
    const accepted = await confirmLive(confirmText(scope, count));
    if (!accepted) return;
  }
  state.busy = true;
  refreshButtons();
  openLog("job");
  try {
    await persist();
    const queued = await api("/api/transfer", {
      method: "POST",
      body: {
        scope,
        ids,
        dryRun: dryOn(),
        totp: $("lemmy-totp").value.trim(),
      },
    });
    await poll(queued.jobId);
    if (!dryOn()) $("lemmy-totp").value = "";
    await loadPosts();
    if (!$("history-view").hidden) await loadHistory();
  } catch (error) {
    note(error.message, "error");
  } finally {
    state.busy = false;
    state.jobId = null;
    refreshButtons();
    renderPosts();
  }
}

async function repairStubs() {
  if (state.busy || !state.repairable) return;
  if (!dryOn()) {
    const noun = state.repairable === 1 ? "1 unvollständiger Beitrag wird" : `${state.repairable} unvollständige Beiträge werden`;
    const accepted = await confirmLive(`${noun} geprüft und — sobald vollständige Reddit-Daten vorliegen — auf Lemmy aktualisiert.\n\nTrockenlauf ist aus.`);
    if (!accepted) return;
  }
  state.busy = true;
  refreshButtons();
  openLog("job");
  try {
    await persist();
    const queued = await api("/api/repair", {
      method: "POST",
      body: {
        dryRun: dryOn(),
        totp: $("lemmy-totp").value.trim(),
      },
    });
    await poll(queued.jobId);
    if (!dryOn()) $("lemmy-totp").value = "";
    await loadPosts();
    if (!$("history-view").hidden) await loadHistory();
  } catch (error) {
    note(error.message, "error");
  } finally {
    state.busy = false;
    state.jobId = null;
    refreshButtons();
    renderPosts();
  }
}

async function checkLemmy() {
  if (state.busy) return;
  state.busy = true;
  refreshButtons();
  try {
    await persist();
    const data = await api("/api/lemmy/check", {
      method: "POST",
      body: { totp: $("lemmy-totp").value.trim() },
    });
    $("check-result").textContent = data.message;
    fillCommunities(data.communities || []);
    if (data.community?.id) {
      state.communityId = data.community.id;
      $("lemmy-community").value = data.community.name;
      await persist();
    }
    setStatus(data.message, "ok");
  } catch (error) {
    $("check-result").textContent = error.message;
    setStatus(error.message, "error");
  } finally {
    state.busy = false;
    refreshButtons();
  }
}

function visibleIds() {
  return filtered().filter(selectable).map((post) => post.redditId);
}

function bind() {
  $("settings").addEventListener("submit", (event) => {
    event.preventDefault();
    scan();
  });
  for (const id of ["feed", "limit", "reddit-client-id", "reddit-username", "user-agent", "lemmy-server", "lemmy-username", "lemmy-password", "lemmy-community", "rehost", "require-full-reddit", "include-comments", "comment-limit", "reddit-client-secret", "reddit-password"]) {
    $(id).addEventListener("change", () => {
      if (id === "lemmy-community") state.communityId = null;
      persist().then(loadPosts).catch(() => {});
    });
  }
  $("include-comments").addEventListener("change", toggleComments);
  $("lemmy-community").addEventListener("input", () => { state.communityId = null; });
  $("dry-run").addEventListener("click", () => {
    state.settings = { ...state.settings, dryRun: !dryOn() };
    refreshMode();
    renderPosts();
    persist().catch(() => {});
  });
  $("check-btn").addEventListener("click", checkLemmy);
  $("community-picker").addEventListener("change", () => {
    const option = $("community-picker").selectedOptions[0];
    if (!option?.value) return;
    $("lemmy-community").value = option.dataset.name || "";
    state.communityId = Number(option.value);
    persist().then(() => {
      $("check-result").textContent = `Community !${option.dataset.name} gewählt.`;
      return loadPosts();
    }).catch((error) => setStatus(error.message, "error"));
  });
  $("query").addEventListener("input", () => {
    state.query = $("query").value;
    renderPosts();
  });
  document.querySelectorAll("[data-filter]").forEach((button) => {
    button.addEventListener("click", () => {
      state.filter = button.dataset.filter;
      document.querySelectorAll("[data-filter]").forEach((item) => {
        item.setAttribute("aria-pressed", item === button ? "true" : "false");
      });
      renderPosts();
    });
  });
  $("select-all").addEventListener("change", () => {
    for (const id of visibleIds()) {
      if ($("select-all").checked) state.selected.add(id);
      else state.selected.delete(id);
    }
    renderPosts();
  });
  $("transfer-selected").addEventListener("click", () => transfer("selected", [...state.selected]));
  $("transfer-fresh").addEventListener("click", () => transfer("fresh"));
  $("transfer-failed").addEventListener("click", () => transfer("failed"));
  $("repair-stubs").addEventListener("click", () => repairStubs());
  $("posts").addEventListener("click", (event) => {
    const reveal = event.target.closest("[data-reveal]");
    if (reveal && !reveal.querySelector("img")) {
      const src = safeUrl(reveal.getAttribute("data-src") || "");
      if (!src) return;
      const image = document.createElement("img");
      image.alt = "";
      image.src = src;
      reveal.replaceChildren(image);
      return;
    }
    const transferButton = event.target.closest("[data-transfer]");
    if (transferButton) {
      const id = transferButton.dataset.transfer;
      if (/^(t3_[a-z0-9]+|f_[a-f0-9]{20})$/.test(id)) transfer("selected", [id]);
      return;
    }
    const box = event.target.closest("input[data-id]");
    if (!box) return;
    const ids = visibleIds();
    const id = box.dataset.id;
    if (event.shiftKey && state.lastId) {
      const start = ids.indexOf(state.lastId);
      const end = ids.indexOf(id);
      if (start >= 0 && end >= 0) {
        const [from, to] = start < end ? [start, end] : [end, start];
        for (const item of ids.slice(from, to + 1)) {
          if (box.checked) state.selected.add(item);
          else state.selected.delete(item);
        }
        state.lastId = id;
        renderPosts();
        return;
      }
    }
    if (box.checked) state.selected.add(id);
    else state.selected.delete(id);
    state.lastId = id;
    box.closest(".card").dataset.selected = box.checked ? "true" : "false";
    refreshMode();
    updateMaster();
  });
  for (const [buttonId, field, inputId, label] of [
    ["clear-lemmy-password", "clearLemmyPassword", "lemmy-password", "Lemmy-Passwort"],
    ["clear-reddit-secret", "clearRedditSecret", "reddit-client-secret", "Reddit-App-Secret"],
    ["clear-reddit-password", "clearRedditPassword", "reddit-password", "Reddit-Passwort"],
  ]) {
    $(buttonId).addEventListener("click", (event) => {
      event.preventDefault();
      $(inputId).value = "";
      persist({ [field]: true })
        .then(() => setStatus(`${label} gelöscht.`, "info"))
        .catch(() => {});
    });
  }
  $("tab-posts").addEventListener("click", () => setView("posts"));
  $("tab-history").addEventListener("click", () => setView("history"));
  $("log-toggle").addEventListener("click", () => openLog());
  $("log-tab-job").addEventListener("click", () => setLogTab("job"));
  $("log-tab-watch").addEventListener("click", () => setLogTab("watch"));
  $("log-close").addEventListener("click", closeLog);
  $("log-backdrop").addEventListener("click", closeLog);
  $("watch-toggle").addEventListener("click", async () => {
    try {
      if (!state.watch?.running) await persist();
      const path = state.watch?.running ? "/api/watch/stop" : "/api/watch/start";
      renderWatch(await api(path, { method: "POST", body: {} }));
      openLog("watch");
    } catch (error) {
      note(error.message, "error");
      setStatus(error.message, "error");
    }
  });
  $("cancel-job").addEventListener("click", async () => {
    if (!state.jobId) return;
    await api(`/api/jobs/${state.jobId}/cancel`, { method: "POST" }).catch((error) => note(error.message, "error"));
    setStatus("Abbruch angefordert.", "warn");
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeLog();
  });
}

function renderWatch(watch) {
  state.watch = watch;
  const button = $("watch-toggle");
  const running = Boolean(watch.running);
  button.setAttribute("aria-pressed", running ? "true" : "false");
  button.textContent = running ? "Mitlauf stoppen" : "Mitlauf starten";
  const when = watch.nextAt
    ? new Date(watch.nextAt).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })
    : "";
  $("watch-status").textContent = running
    ? `${watch.lastNote || "Läuft."}${when ? ` Nächste Prüfung ${when}.` : ""}`
    : (watch.lastNote || "Gestoppt.");
  if (watch.events?.length) {
    state.watchLog = watch.events;
    if (state.logTab === "watch") renderLog();
  }
  if (running && !watchTimer) watchTimer = setInterval(() => refreshWatch().catch(() => {}), 4000);
  if (!running && watchTimer) {
    clearInterval(watchTimer);
    watchTimer = null;
  }
}

async function refreshWatch() {
  const watch = await api("/api/watch");
  const previous = state.watch?.lastRunAt;
  renderWatch(watch);
  if (watch.lastRunAt && watch.lastRunAt !== previous) await loadPosts();
}

async function reattachActiveJob() {
  const data = await api("/api/jobs").catch(() => null);
  if (!data) return false;
  if (data.active?.id) {
    state.busy = true;
    state.jobId = data.active.id;
    state.jobLog = data.active.events || [];
    setLogTab("job");
    refreshButtons();
    poll(data.active.id)
      .then(async () => {
        await loadPosts();
        if (!$("history-view").hidden) await loadHistory();
      })
      .catch((error) => note(error.message, "error"))
      .finally(() => {
        state.busy = false;
        state.jobId = null;
        refreshButtons();
        renderPosts();
      });
    return true;
  }
  if (data.jobs?.[0]?.events?.length) {
    state.jobLog = data.jobs[0].events;
    renderLog();
  }
  return false;
}

async function init() {
  bind();
  const settings = await api("/api/settings");
  fillForm(settings);
  await loadPosts();
  await refreshWatch();
  const reattached = await reattachActiveJob();
  if (!reattached) setStatus("Bereit.", "info");
}

init().catch((error) => setStatus(error.message, "error"));
