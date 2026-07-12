// StreamKeeper dashboard SPA — vanilla ES modules, zero build step.
import {
  t, getLang, setLang, SUPPORTED,
  formatBytes, formatDuration, formatDate,
} from "./i18n.js";
import { api, ApiError, getApiKey, setApiKey, clearApiKey } from "./api.js";

const $app = document.getElementById("app");
const $toasts = document.getElementById("toasts");
const $modal = document.getElementById("modal-root");

const DEMO = new URLSearchParams(location.search).has("demo");

const state = {
  view: "overview",
  authed: DEMO || !!getApiKey(),
  platforms: [],
  targets: [],
  recordings: [],
  webhooks: [],
  recFilter: "",
  loading: false,
  error: null,
};
const thumbCache = {};

/* ---------- helpers ---------- */
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function toast(msg, kind) {
  const el = document.createElement("div");
  el.className = "toast" + (kind ? " toast--" + kind : "");
  el.setAttribute("role", "status");
  el.textContent = msg;
  $toasts.appendChild(el);
  requestAnimationFrame(() => el.classList.add("show"));
  setTimeout(() => { el.classList.remove("show"); setTimeout(() => el.remove(), 300); }, 3600);
}
function confirmDialog(msg) { return window.confirm(msg); }

/* ---------- theme ---------- */
function initTheme() {
  const saved = localStorage.getItem("sk_theme");
  const theme = saved || (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
  document.documentElement.dataset.theme = theme;
}
function toggleTheme() {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("sk_theme", next);
}

/* ---------- data ---------- */
function seedDemo() {
  state.platforms = [{ code: "tiktok", display_name: "TikTok", is_enabled: true }];
  state.targets = [
    { id: "t1", platform: "tiktok", username: "charli", status: "active", quality_pref: "source", check_interval_seconds: 30, last_checked_at: new Date().toISOString(), is_live: true },
    { id: "t2", platform: "tiktok", username: "livemusic_hub", status: "active", quality_pref: "fhd", check_interval_seconds: 60, last_checked_at: new Date(Date.now() - 4e5).toISOString(), is_live: false },
    { id: "t3", platform: "tiktok", username: "night_owl", status: "paused", quality_pref: "hd", check_interval_seconds: 120, last_checked_at: new Date(Date.now() - 9e6).toISOString(), is_live: false },
  ];
  state.recordings = [
    { id: "r1", session_id: "s1", storage_key: "tiktok/charli/s1/final.mp4", thumbnail_key: "x", file_size_bytes: 734003200, duration_seconds: 4521, resolution: "1920x1080", video_codec: "h264", audio_codec: "aac", format: "mp4", created_at: new Date(Date.now() - 864e5).toISOString() },
    { id: "r2", session_id: "s2", storage_key: "tiktok/livemusic_hub/s2/final.mp4", thumbnail_key: null, file_size_bytes: 1610612736, duration_seconds: 9013, resolution: "1280x720", video_codec: "h264", audio_codec: "aac", format: "mp4", created_at: new Date(Date.now() - 26e5).toISOString() },
  ];
  state.webhooks = [
    { id: "w1", url: "https://hooks.example.com/streamkeeper", event_types: ["recording.started", "recording.finished"], target_id: null, is_enabled: true },
  ];
}

async function loadData() {
  if (DEMO) { seedDemo(); render(); return; }
  state.loading = true; state.error = null; render();
  try {
    const [platforms, targets, recordings, webhooks] = await Promise.all([
      api.platforms().catch(() => []),
      api.listTargets(),
      api.listRecordings().catch(() => []),
      api.listWebhooks().catch(() => []),
    ]);
    state.platforms = platforms || [];
    state.targets = targets || [];
    state.recordings = recordings || [];
    state.webhooks = webhooks || [];
    state.authed = true;
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) { onUnauthorized(); return; }
    state.error = (e && e.message) || t("common.error_generic");
  } finally {
    state.loading = false; render();
  }
}
function onUnauthorized() {
  clearApiKey();
  state.authed = false;
  render();
  toast(t("auth.invalid"), "error");
}
async function refreshTargets() {
  if (DEMO) return;
  try { state.targets = (await api.listTargets()) || []; } catch { /* ignore */ }
}

/* ---------- chips ---------- */
function targetStatusChip(x) {
  const s = x.status || "active";
  return `<span class="chip chip--${esc(s)}"><span class="d"></span>${esc(t("status." + s))}</span>`;
}
function liveChip(isLive) {
  return isLive
    ? `<span class="chip chip--live"><span class="d"></span>${esc(t("live.badge"))}</span>`
    : `<span class="chip">${esc(t("live.offline"))}</span>`;
}
function sessionChip(s) {
  return `<span class="chip chip--${esc(s)}"><span class="d"></span>${esc(t("sess." + s))}</span>`;
}

/* ---------- render root ---------- */
function render() {
  if (!state.authed) { renderGate(); return; }
  const liveCount = state.targets.filter((x) => x.is_live).length;
  $app.setAttribute("aria-busy", "false");
  $app.innerHTML = `
  <div class="shell">
    <header class="topbar">
      <div class="container topbar__row">
        <div class="brand">
          <span class="logo">◉</span>
          <span>StreamKeeper<small>${esc(t("brand.tagline"))}</small></span>
        </div>
        <span class="spacer"></span>
        <div class="controls">
          <span class="livepill ${liveCount ? "on" : ""}"><span class="dot"></span>${liveCount} ${esc(t("overview.live"))}</span>
          <div class="langsw" role="group" aria-label="language">
            ${SUPPORTED.map((l) => `<button data-action="lang" data-lang="${l}" aria-pressed="${getLang() === l}">${l.toUpperCase()}</button>`).join("")}
          </div>
          <button class="btn btn--icon" data-action="theme" title="${esc(t("theme.toggle"))}" aria-label="${esc(t("theme.toggle"))}">${document.documentElement.dataset.theme === "light" ? "☾" : "☀"}</button>
          <button class="btn btn--sm" data-action="signout">${esc(t("action.signout"))}</button>
        </div>
      </div>
      <div class="container"><nav class="nav" aria-label="sections">${navBtns()}</nav></div>
    </header>
    <main><div class="container">${state.error ? banner(state.error) : ""}${viewHtml()}</div></main>
    <footer class="footer">${esc(t("footer"))}</footer>
  </div>`;
  if (state.view === "recordings") hydrateThumbs();
}
function navBtns() {
  const items = [
    ["overview", t("nav.overview"), null],
    ["targets", t("nav.targets"), state.targets.length],
    ["recordings", t("nav.recordings"), state.recordings.length],
    ["webhooks", t("nav.webhooks"), state.webhooks.length],
  ];
  return items.map(([v, label, n]) =>
    `<button data-action="view" data-view="${v}" aria-current="${state.view === v}">${esc(label)}${n != null ? `<span class="count">${n}</span>` : ""}</button>`
  ).join("");
}
function banner(msg) {
  return `<div class="banner">⚠️ <span>${esc(msg)}</span><span class="spacer"></span><button class="btn btn--sm" data-action="reload">${esc(t("action.retry"))}</button></div>`;
}
function viewHtml() {
  switch (state.view) {
    case "targets": return renderTargets();
    case "recordings": return renderRecordings();
    case "webhooks": return renderWebhooks();
    default: return renderOverview();
  }
}

/* ---------- gate ---------- */
function renderGate() {
  $app.setAttribute("aria-busy", "false");
  $app.innerHTML = `
  <div class="gate">
    <form class="card" data-form="auth">
      <div class="langsw" style="float:right">${SUPPORTED.map((l) => `<button type="button" data-action="lang" data-lang="${l}" aria-pressed="${getLang() === l}">${l.toUpperCase()}</button>`).join("")}</div>
      <div class="logo-lg">◉</div>
      <h1>${esc(t("auth.title"))}</h1>
      <p class="hint">${esc(t("auth.desc"))}</p>
      <div class="field" style="margin:16px 0">
        <label for="key">API key</label>
        <input class="input" id="key" name="key" type="password" autocomplete="off" placeholder="${esc(t("auth.placeholder"))}" required />
      </div>
      <button class="btn btn--primary" style="width:100%" type="submit">${esc(t("auth.submit"))}</button>
      <p class="hint" style="margin-top:16px">${esc(t("auth.hint"))}<br><code>python -m apps.bootstrap create-user you@example.com</code></p>
    </form>
  </div>`;
}

/* ---------- overview ---------- */
function renderOverview() {
  const live = state.targets.filter((x) => x.is_live);
  const recent = state.recordings.slice(0, 4);
  return `
  <section class="grid-stats">
    ${statCard("\uD83C\uDFAF", t("overview.targets"), state.targets.length)}
    ${statCard("\uD83D\uDD34", t("overview.live"), live.length)}
    ${statCard("\uD83C\uDFA5", t("overview.recordings"), state.recordings.length)}
  </section>
  <div class="panel" style="margin-bottom:22px">
    <div class="panel__head"><h3>${esc(t("overview.livenow"))}</h3></div>
    <div class="panel__body">
      ${live.length ? `<div class="rows">${live.map(targetRow).join("")}</div>`
        : `<div class="empty"><div class="big">\uD83D\uDCF4</div>${esc(t("overview.none_live"))}</div>`}
    </div>
  </div>
  <div class="panel">
    <div class="panel__head"><h3>${esc(t("overview.recent"))}</h3></div>
    <div class="panel__body" style="padding:16px">
      ${recent.length ? `<div class="rec-grid">${recent.map(recCard).join("")}</div>`
        : `<div class="empty">${esc(t("overview.no_recordings"))}</div>`}
    </div>
  </div>`;
}
function statCard(ico, label, value) {
  return `<div class="card stat"><div class="ico">${ico}</div><div class="k">${esc(label)}</div><div class="v">${value}</div></div>`;
}

/* ---------- targets ---------- */
function qualityOptions(sel) {
  return ["source", "fhd", "hd", "sd"].map((q) =>
    `<option value="${q}" ${sel === q ? "selected" : ""}>${esc(t("quality." + q))}</option>`).join("");
}
function platformOptions() {
  const ps = state.platforms.length ? state.platforms : [{ code: "tiktok", display_name: "TikTok" }];
  return ps.map((p) => `<option value="${esc(p.code)}">${esc(p.display_name)}</option>`).join("");
}
function renderTargets() {
  return `
  <h2 class="section-title">${esc(t("targets.section"))}</h2>
  <p class="section-sub">${esc(t("targets.sub"))}</p>
  <div class="card" style="margin-bottom:22px">
    <form data-form="add-target" class="form-grid">
      <div class="field"><label for="username">${esc(t("targets.username"))}</label>
        <input class="input" id="username" name="username" placeholder="${esc(t("targets.username_ph"))}" required /></div>
      <div class="field"><label for="platform">${esc(t("targets.platform"))}</label>
        <select class="select" id="platform" name="platform">${platformOptions()}</select></div>
      <div class="field"><label for="quality">${esc(t("targets.quality"))}</label>
        <select class="select" id="quality" name="quality">${qualityOptions("source")}</select></div>
      <button class="btn btn--primary" type="submit">${esc(t("targets.add"))}</button>
    </form>
  </div>
  <div class="panel"><div class="panel__body">
    ${state.targets.length ? `<div class="rows">${state.targets.map(targetRow).join("")}</div>`
      : `<div class="empty"><div class="big">\uD83C\uDFAF</div>${esc(t("targets.empty"))}</div>`}
  </div></div>`;
}
function targetRow(x) {
  return `
  <div class="row">
    <div class="who">
      <span class="av">${x.is_live ? "\uD83D\uDD34" : "@"}</span>
      <div style="min-width:0"><div class="name">@${esc(x.username)}</div>
        <div class="sub">${esc(x.platform)} · ${liveChip(x.is_live)}</div></div>
    </div>
    <div><span class="cell-k">${esc(t("targets.k_status"))}</span>${targetStatusChip(x)}</div>
    <div><span class="cell-k">${esc(t("targets.k_quality"))}</span>${esc(t("quality." + (x.quality_pref || "source")))}</div>
    <div><span class="cell-k">${esc(t("targets.k_interval"))}</span>${x.check_interval_seconds}${esc(t("targets.interval_unit"))}</div>
    <div class="acts">
      ${x.is_live ? `<button class="btn btn--sm btn--danger" data-action="stop-target" data-id="${x.id}" title="${esc(t("targets.stop"))}">\u23F9 ${esc(t("targets.stop"))}</button>` : ""}
      <button class="btn btn--sm" data-action="toggle-target" data-id="${x.id}" data-enabled="${x.status === "active"}">${x.status === "active" ? esc(t("status.paused")) : esc(t("status.active"))}</button>
      <button class="btn btn--sm" data-action="edit-target" data-id="${x.id}">${esc(t("targets.edit"))}</button>
      <button class="btn btn--sm" data-action="sessions" data-id="${x.id}">${esc(t("targets.sessions"))}</button>
      <button class="btn btn--sm btn--danger" data-action="del-target" data-id="${x.id}">${esc(t("action.delete"))}</button>
    </div>
  </div>`;
}

/* ---------- recordings ---------- */
function renderRecordings() {
  const opts = `<option value="">${esc(t("rec.filter_all"))}</option>` +
    state.targets.map((x) => `<option value="${x.id}" ${state.recFilter === x.id ? "selected" : ""}>@${esc(x.username)}</option>`).join("");
  const list = state.recFilter
    ? state.recordings.filter((r) => sessionTargetMatch(r))
    : state.recordings;
  return `
  <h2 class="section-title">${esc(t("nav.recordings"))}</h2>
  <div style="display:flex;gap:12px;align-items:center;margin-bottom:18px">
    <select class="select" style="max-width:260px" data-action="filter-rec">${opts}</select>
  </div>
  ${list.length ? `<div class="rec-grid">${list.map(recCard).join("")}</div>`
    : `<div class="empty"><div class="big">\uD83C\uDFA5</div>${esc(t("rec.empty"))}</div>`}`;
}
function sessionTargetMatch() { return true; } // filter handled server-side on reload
function recCard(r) {
  const cached = thumbCache[r.id];
  return `
  <article class="rec">
    <div class="poster" data-thumb="${r.id}" data-has-thumb="${!!r.thumbnail_key}">
      ${cached ? `<img src="${esc(cached)}" alt="" loading="lazy"/>` : "\uD83C\uDFAC"}
      <span class="dur">${formatDuration(r.duration_seconds)}</span>
    </div>
    <div class="meta">
      <div class="t" title="${esc(r.storage_key)}">${esc(r.storage_key.split("/").slice(-3, -1).join("/") || r.storage_key)}</div>
      <div class="kv">
        <span>${esc(t("rec.resolution"))}: ${esc(r.resolution || "\u2014")}</span>
        <span>${esc(t("rec.size"))}: ${formatBytes(r.file_size_bytes)}</span>
        <span>${esc(t("rec.codec"))}: ${esc(r.video_codec || "\u2014")}</span>
      </div>
      <div class="kv"><span>${esc(t("rec.created"))}: ${formatDate(r.created_at)}</span></div>
    </div>
    <div class="foot">
      <button class="btn btn--sm btn--primary" data-action="download-rec" data-id="${r.id}">⬇ ${esc(t("rec.download"))}</button>
      <span class="spacer" style="flex:1"></span>
      <button class="btn btn--sm btn--danger" data-action="del-rec" data-id="${r.id}">${esc(t("action.delete"))}</button>
    </div>
  </article>`;
}
function hydrateThumbs() {
  if (DEMO) return;
  const nodes = $app.querySelectorAll('.poster[data-has-thumb="true"]');
  const io = new IntersectionObserver((entries, obs) => {
    entries.forEach((en) => {
      if (!en.isIntersecting) return;
      const id = en.target.getAttribute("data-thumb");
      obs.unobserve(en.target);
      if (thumbCache[id]) return;
      api.recordingThumbUrl(id).then((res) => {
        if (res && res.url) {
          thumbCache[id] = res.url;
          const img = document.createElement("img");
          img.src = res.url; img.alt = ""; img.loading = "lazy";
          const dur = en.target.querySelector(".dur");
          en.target.insertBefore(img, en.target.firstChild);
          if (dur) en.target.appendChild(dur);
        }
      }).catch(() => {});
    });
  }, { rootMargin: "120px" });
  nodes.forEach((n) => io.observe(n));
}

/* ---------- webhooks ---------- */
const EVENTS = ["recording.started", "recording.finished", "recording.failed", "target.error"];
function renderWebhooks() {
  return `
  <h2 class="section-title">${esc(t("wh.section"))}</h2>
  <p class="section-sub">${esc(t("wh.sub"))}</p>
  <div class="card" style="margin-bottom:22px">
    <form class="form" data-form="add-webhook">
      <div class="field"><label for="wurl">${esc(t("wh.url"))}</label>
        <input class="input" id="wurl" name="url" type="url" placeholder="${esc(t("wh.url_ph"))}" required /></div>
      <div class="field"><label>${esc(t("wh.events"))}</label>
        <div class="checks">${EVENTS.map((e, i) => `<label class="check"><input type="checkbox" name="events" value="${e}" ${i < 2 ? "checked" : ""}/> ${esc(t("event." + e))}</label>`).join("")}</div></div>
      <div class="field" style="max-width:320px"><label for="wtarget">${esc(t("wh.target"))} <span class="hint">(${esc(t("common.optional"))})</span></label>
        <select class="select" id="wtarget" name="target_id"><option value="">${esc(t("wh.all_targets"))}</option>${state.targets.map((x) => `<option value="${x.id}">@${esc(x.username)}</option>`).join("")}</select></div>
      <div><button class="btn btn--primary" type="submit">${esc(t("wh.create"))}</button></div>
    </form>
  </div>
  <div class="panel"><div class="panel__body">
    ${state.webhooks.length ? `<div class="rows">${state.webhooks.map(webhookRow).join("")}</div>`
      : `<div class="empty"><div class="big">\uD83D\uDD14</div>${esc(t("wh.empty"))}</div>`}
  </div></div>`;
}
function webhookRow(w) {
  const tgt = w.target_id ? (state.targets.find((x) => x.id === w.target_id) || {}).username : null;
  return `
  <div class="row" style="grid-template-columns:1.6fr 1.4fr .8fr auto">
    <div class="who"><span class="av">\uD83D\uDD17</span><div style="min-width:0"><div class="name">${esc(w.url)}</div></div></div>
    <div>${(w.event_types || []).map((e) => `<span class="chip" style="margin:2px">${esc(t("event." + e))}</span>`).join("")}</div>
    <div><span class="cell-k">${esc(t("wh.scope"))}</span>${tgt ? "@" + esc(tgt) : esc(t("wh.all_targets"))}</div>
    <div class="acts"><button class="btn btn--sm btn--danger" data-action="del-webhook" data-id="${w.id}">${esc(t("action.delete"))}</button></div>
  </div>`;
}

/* ---------- modal ---------- */
function openModal(title, body, footer) {
  $modal.innerHTML = `
  <div class="overlay" data-action="backdrop">
    <div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="modal__head"><h2>${esc(title)}</h2>
        <button class="btn btn--icon" data-action="modal-close" aria-label="${esc(t("action.close"))}">✕</button></div>
      <div class="modal__body">${body}</div>
      ${footer ? `<div class="modal__foot">${footer}</div>` : ""}
    </div>
  </div>`;
  $modal.classList.add("open");
  const f = $modal.querySelector("input,select,button");
  if (f) f.focus();
}
function closeModal() { $modal.classList.remove("open"); $modal.innerHTML = ""; }

function openEditTarget(id) {
  const x = state.targets.find((z) => z.id === id);
  if (!x) return;
  openModal("@" + x.username, `
    <form class="form" data-form="edit-target" data-id="${x.id}">
      <label class="check"><input type="checkbox" name="enabled" ${x.status === "active" ? "checked" : ""}/> ${esc(t("targets.enabled"))}</label>
      <div class="field"><label for="eq">${esc(t("targets.quality"))}</label><select class="select" id="eq" name="quality">${qualityOptions(x.quality_pref)}</select></div>
      <div class="field"><label for="ei">${esc(t("targets.interval"))} (${esc(t("targets.interval_unit"))})</label>
        <input class="input" id="ei" name="interval" type="number" min="5" max="3600" value="${x.check_interval_seconds}"/></div>
      <div class="modal__foot" style="padding:0;border:0">
        <button class="btn" type="button" data-action="modal-close">${esc(t("action.cancel"))}</button>
        <button class="btn btn--primary" type="submit">${esc(t("action.save"))}</button>
      </div>
    </form>`);
}
async function openSessions(id) {
  const x = state.targets.find((z) => z.id === id);
  openModal(t("sessions.title") + (x ? " · @" + x.username : ""), `<div class="empty">${esc(t("common.loading"))}</div>`);
  let rows = [];
  try { rows = DEMO ? demoSessions() : (await api.targetSessions(id)) || []; }
  catch (e) { if (e instanceof ApiError && e.status === 401) return onUnauthorized(); }
  const body = rows.length
    ? `<div class="rows">${rows.map((s) => `
      <div class="row" style="grid-template-columns:1fr auto">
        <div><div class="name">${sessionChip(s.status)}</div>
          <div class="sub" style="color:var(--muted);font-size:.8rem;margin-top:6px">
            ${esc(t("sessions.started"))}: ${formatDate(s.started_at)} · ${esc(t("sessions.ended"))}: ${formatDate(s.ended_at)}</div>
          ${s.error_message ? `<div class="sub" style="color:var(--danger);font-size:.8rem">${esc(s.error_message)}</div>` : ""}</div>
        <div>${s.quality ? esc(t("quality." + s.quality)) : ""}</div>
      </div>`).join("")}</div>`
    : `<div class="empty">${esc(t("sessions.empty"))}</div>`;
  const m = $modal.querySelector(".modal__body"); if (m) m.innerHTML = body;
}
function demoSessions() {
  return [
    { status: "completed", started_at: new Date(Date.now() - 9e7).toISOString(), ended_at: new Date(Date.now() - 864e5).toISOString(), quality: "source" },
    { status: "recording", started_at: new Date(Date.now() - 12e5).toISOString(), ended_at: null, quality: "fhd" },
  ];
}

/* ---------- events ---------- */
async function onClick(e) {
  const el = e.target.closest("[data-action]");
  if (!el) return;
  const act = el.getAttribute("data-action");
  const id = el.getAttribute("data-id");
  if (act === "lang") { setLang(el.getAttribute("data-lang")); render(); return; }
  if (act === "theme") { toggleTheme(); render(); return; }
  if (act === "view") { state.view = el.getAttribute("data-view"); state.error = null; render(); return; }
  if (act === "signout") { clearApiKey(); state.authed = false; state.targets = []; state.recordings = []; state.webhooks = []; render(); return; }
  if (act === "reload") { loadData(); return; }
  if (act === "modal-close" || act === "backdrop") { if (act === "backdrop" && e.target !== el) return; closeModal(); return; }
  if (act === "edit-target") { openEditTarget(id); return; }
  if (act === "sessions") { openSessions(id); return; }
  if (act === "stop-target") { await stopTarget(id); return; }
  if (act === "toggle-target") { await toggleTarget(id, el.getAttribute("data-enabled") !== "true"); return; }
  if (act === "del-target") { await delTarget(id); return; }
  if (act === "download-rec") { await downloadRec(id); return; }
  if (act === "del-rec") { await delRec(id); return; }
  if (act === "del-webhook") { await delWebhook(id); return; }
}
async function onSubmit(e) {
  const form = e.target.closest("[data-form]");
  if (!form) return;
  e.preventDefault();
  const kind = form.getAttribute("data-form");
  const fd = new FormData(form);
  if (kind === "auth") { setApiKey((fd.get("key") || "").toString().trim()); state.authed = true; loadData(); return; }
  if (DEMO) { toast(t("toast.updated"), "success"); closeModal(); return; }
  try {
    if (kind === "add-target") {
      const created = await api.createTarget({ platform: fd.get("platform"), username: fd.get("username") });
      const q = fd.get("quality");
      if (created && q && q !== "source") await api.updateTarget(created.id, { quality_pref: q });
      await refreshTargets(); toast(t("toast.added"), "success"); render();
    } else if (kind === "edit-target") {
      const tid = form.getAttribute("data-id");
      await api.updateTarget(tid, {
        enabled: fd.get("enabled") === "on",
        quality_pref: fd.get("quality"),
        check_interval_seconds: parseInt(fd.get("interval"), 10),
      });
      await refreshTargets(); closeModal(); toast(t("toast.updated"), "success"); render();
    } else if (kind === "add-webhook") {
      const events = fd.getAll("events");
      if (!events.length) { toast(t("wh.events"), "error"); return; }
      await api.createWebhook({ url: fd.get("url"), event_types: events, target_id: fd.get("target_id") || null });
      state.webhooks = (await api.listWebhooks()) || []; toast(t("toast.created"), "success"); render();
    }
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return onUnauthorized();
    toast((err && err.message) || t("common.error_generic"), "error");
  }
}
function onChange(e) {
  const el = e.target.closest("[data-action=filter-rec]");
  if (!el) return;
  state.recFilter = el.value;
  if (DEMO) { render(); return; }
  api.listRecordings(state.recFilter || undefined)
    .then((r) => { state.recordings = r || []; render(); })
    .catch((err) => { if (err instanceof ApiError && err.status === 401) onUnauthorized(); });
}

async function toggleTarget(id, enabled) {
  try { await api.updateTarget(id, { enabled }); await refreshTargets(); toast(t("toast.updated"), "success"); render(); }
  catch (e) { if (e instanceof ApiError && e.status === 401) return onUnauthorized(); toast(e.message, "error"); }
}
async function stopTarget(id) {
  if (!confirmDialog(t("targets.confirm_stop"))) return;
  if (DEMO) { toast(t("toast.stopped"), "success"); return; }
  try { await api.stopTarget(id); await refreshTargets(); toast(t("toast.stopped"), "success"); render(); }
  catch (e) { if (e instanceof ApiError && e.status === 401) return onUnauthorized(); toast(e.message, "error"); }
}
async function delTarget(id) {
  if (!confirmDialog(t("targets.confirm_delete"))) return;
  try { await api.deleteTarget(id); state.targets = state.targets.filter((x) => x.id !== id); toast(t("toast.deleted"), "success"); render(); }
  catch (e) { if (e instanceof ApiError && e.status === 401) return onUnauthorized(); toast(e.message, "error"); }
}
async function downloadRec(id) {
  toast(t("toast.download"));
  try { const res = await api.recordingDownloadUrl(id); if (res && res.url) window.open(res.url, "_blank", "noopener"); }
  catch (e) { if (e instanceof ApiError && e.status === 401) return onUnauthorized(); toast(e.message, "error"); }
}
async function delRec(id) {
  if (!confirmDialog(t("rec.confirm_delete"))) return;
  try { await api.deleteRecording(id); state.recordings = state.recordings.filter((r) => r.id !== id); toast(t("toast.deleted"), "success"); render(); }
  catch (e) { if (e instanceof ApiError && e.status === 401) return onUnauthorized(); toast(e.message, "error"); }
}
async function delWebhook(id) {
  if (!confirmDialog(t("rec.confirm_delete"))) return;
  try { await api.deleteWebhook(id); state.webhooks = state.webhooks.filter((w) => w.id !== id); toast(t("toast.deleted"), "success"); render(); }
  catch (e) { if (e instanceof ApiError && e.status === 401) return onUnauthorized(); toast(e.message, "error"); }
}

/* ---------- polling ---------- */
function startPolling() {
  setInterval(async () => {
    if (!state.authed || DEMO) return;
    if (state.view !== "overview" && state.view !== "targets") return;
    const ae = document.activeElement;
    if (ae && $app.contains(ae) && /^(INPUT|SELECT|TEXTAREA)$/.test(ae.tagName)) return;
    if ($modal.classList.contains("open")) return;
    await refreshTargets(); render();
  }, 12000);
}

/* ---------- init ---------- */
initTheme();
document.documentElement.lang = getLang();
$app.addEventListener("click", onClick);
$app.addEventListener("submit", onSubmit);
$app.addEventListener("change", onChange);
$modal.addEventListener("click", onClick);
$modal.addEventListener("submit", onSubmit);
if (state.authed) { render(); loadData(); } else { render(); }
startPolling();
