// Thin REST client for the StreamKeeper API. Same-origin, Bearer API key.
import { getLang } from "./i18n.js";

const KEY_STORE = "sk_api_key";

export function getApiKey() { return localStorage.getItem(KEY_STORE) || ""; }
export function setApiKey(k) { if (k) localStorage.setItem(KEY_STORE, k); else localStorage.removeItem(KEY_STORE); }
export function clearApiKey() { localStorage.removeItem(KEY_STORE); }

export class ApiError extends Error {
  constructor(status, detail) {
    super(detail || ("HTTP " + status));
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
  }
}

export async function request(path, opts = {}) {
  const { method = "GET", body, auth = true } = opts;
  const headers = { Accept: "application/json", "Accept-Language": getLang() };
  if (auth) { const k = getApiKey(); if (k) headers.Authorization = "Bearer " + k; }
  const init = { method, headers };
  if (body !== undefined) { headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body); }
  const res = await fetch(path, init);
  if (res.status === 204) return null;
  let data = null;
  if ((res.headers.get("content-type") || "").includes("application/json")) {
    data = await res.json().catch(() => null);
  }
  if (!res.ok) {
    let detail = data && (data.detail || data.message);
    if (Array.isArray(detail)) detail = detail.map((d) => d.msg || JSON.stringify(d)).join(", ");
    if (typeof detail !== "string") detail = res.statusText || ("HTTP " + res.status);
    throw new ApiError(res.status, detail);
  }
  return data;
}

export const api = {
  platforms: () => request("/api/v1/platforms"),
  listTargets: () => request("/api/v1/targets"),
  createTarget: (b) => request("/api/v1/targets", { method: "POST", body: b }),
  updateTarget: (id, b) => request("/api/v1/targets/" + id, { method: "PATCH", body: b }),
  deleteTarget: (id) => request("/api/v1/targets/" + id, { method: "DELETE" }),
  targetSessions: (id) => request("/api/v1/targets/" + id + "/sessions"),
  stopTarget: (id) => request("/api/v1/targets/" + id + "/stop", { method: "POST" }),
  listRecordings: (targetId) =>
    request("/api/v1/recordings" + (targetId ? "?target_id=" + encodeURIComponent(targetId) : "")),
  recordingDownloadUrl: (id) => request("/api/v1/recordings/" + id + "/download?redirect=false"),
  recordingThumbUrl: (id) => request("/api/v1/recordings/" + id + "/thumbnail?redirect=false"),
  deleteRecording: (id) => request("/api/v1/recordings/" + id, { method: "DELETE" }),
  listWebhooks: () => request("/api/v1/webhooks"),
  createWebhook: (b) => request("/api/v1/webhooks", { method: "POST", body: b }),
  deleteWebhook: (id) => request("/api/v1/webhooks/" + id, { method: "DELETE" }),
};
