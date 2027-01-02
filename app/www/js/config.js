/* Parth Vision app configuration.
   The app talks to the SAME backend as the website, so one account works
   on both. To point the app at another server (local development, staging),
   either edit DEFAULT_API_BASE below, open the app once with ?api=<url>,
   or use Profile -> Server in the app. The override is stored on-device. */
export const DEFAULT_API_BASE = "https://parth-vision.onrender.com";
export const APP_NAME = "Parth Vision";
export const APP_VERSION = "1.0.0";

const KEY = "pv_api_base";

export function apiBase() {
  const fromQuery = new URLSearchParams(location.search).get("api");
  if (fromQuery) {
    const clean = fromQuery.replace(/\/+$/, "");
    try { localStorage.setItem(KEY, clean); } catch { /* private mode */ }
    return clean;
  }
  try {
    const saved = localStorage.getItem(KEY);
    if (saved) return saved.replace(/\/+$/, "");
  } catch { /* ignore */ }
  return DEFAULT_API_BASE;
}

export function setApiBase(url) {
  const clean = String(url || "").trim().replace(/\/+$/, "");
  try {
    if (!clean || clean === DEFAULT_API_BASE) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, clean);
  } catch { /* ignore */ }
  return apiBase();
}
