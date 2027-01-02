/* Small UI helpers: escaping, formatting, icons, toast, bottom sheet. */

export const esc = (v) => String(v ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

export const num = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const CUR_SYMBOL = { INR: "₹", USD: "$", EUR: "€", GBP: "£", AED: "د.إ ", JPY: "¥" };
export function money(v, currency = "INR", digits = 2) {
  const n = num(v);
  const sym = CUR_SYMBOL[currency] || `${currency} `;
  const abs = Math.abs(n).toLocaleString(currency === "INR" ? "en-IN" : "en-US",
    { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return `${n < 0 ? "-" : ""}${sym}${abs}`;
}
export function signedMoney(v, currency = "INR") {
  const n = num(v);
  return `${n > 0 ? "+" : ""}${money(n, currency)}`;
}
export function price(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return "—";
  const digits = Math.abs(n) >= 1000 ? 2 : Math.abs(n) >= 10 ? 3 : Math.abs(n) >= 1 ? 4 : 6;
  return n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
export const pct = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return "—";
  return `${n > 0 ? "+" : ""}${n.toFixed(2)}%`;
};
export function fmtDate(v) {
  if (!v) return "";
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v).slice(0, 10);
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
}
export function fmtTime(v) {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
}
export function timeAgo(v) {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return "";
  const s = Math.max(0, (Date.now() - d.getTime()) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d`;
  return fmtDate(v);
}
export const todayStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
export const wordCount = (s) => String(s || "").trim().split(/\s+/).filter(Boolean).length;

/* Avatar: initials on a colour. Colour comes from the member's chosen
   profile colour when known, otherwise a stable hash of the username. */
export const PROFILE_COLOURS = ["#e8b64c", "#67c7ff", "#2fd68a", "#ff8a5c", "#c792ff", "#ff6b9d", "#4dd0e1", "#ffd54f"];
export function colourFor(seed) {
  const s = String(seed || "pv");
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return PROFILE_COLOURS[h % PROFILE_COLOURS.length];
}
export function avatarHtml(name, colour, cls = "") {
  const initials = String(name || "?").replace(/^@/, "").slice(0, 2).toUpperCase();
  return `<div class="avatar ${cls}" style="background:${esc(colour || colourFor(name))}">${esc(initials)}</div>`;
}

/* Inline SVG icons (stroke style, currentColor). */
const P = {
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M9.5 21v-6h5v6"/>',
  chart: '<path d="M4 20V10"/><path d="M10 20V4"/><path d="M16 20v-8"/><path d="M22 20H2"/>',
  chat: '<path d="M21 12a8 8 0 0 1-8 8H4l2.3-2.9A8 8 0 1 1 21 12z"/><path d="M8.5 11h7M8.5 14h4"/>',
  book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5z"/><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-3.5 4.5-5 8-5s6.5 1.5 8 5"/>',
  back: '<path d="M15 5l-7 7 7 7"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.8-3.8"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  send: '<path d="M21 3 10.5 13.5"/><path d="M21 3 14 21l-3.5-7.5L3 10z"/>',
  journal: '<path d="M5 3h14v18H5z"/><path d="M9 8l2.5 2.5L15 7"/><path d="M9 15h6"/>',
  sip: '<path d="M4 19c4-1 5-5 8-5s4 3 8 2"/><path d="M15 5h5v5"/><path d="M20 5l-6 6"/>',
  emi: '<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18"/><path d="M7 15h4"/>',
  wallet: '<path d="M3 7a2 2 0 0 1 2-2h13v3"/><path d="M3 7v11a2 2 0 0 0 2 2h16v-9H6a2 2 0 0 1-2-2z"/><circle cx="16.5" cy="15.5" r="1"/>',
  cal: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  edit: '<path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4z"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  server: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 3v4h-4"/>',
  check: '<path d="m4 12.5 5 5L20 6.5"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14"/>',
  star: '<path d="m12 3 2.7 5.6 6.1.8-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1L3.2 9.4l6.1-.8z"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c1.2-3 3.7-4.5 6.5-4.5S14.3 17 15.5 20"/><path d="M16 5.2a3.5 3.5 0 0 1 0 5.9M17.8 15.7c1.9.6 3.2 1.9 3.9 4.3"/>',
  shield: '<path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z"/><path d="m9 12 2 2 4-4"/>',
  chev: '<path d="m9 5 7 7-7 7"/>',
  coins: '<circle cx="9" cy="9" r="6"/><path d="M14.5 5.6A6 6 0 1 1 9 15"/><path d="M9 6.5v5M7.2 8h3.6"/>',
  calc: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M8.5 7h7"/><path d="M8.5 12h.01M12 12h.01M15.5 12h.01M8.5 15.5h.01M12 15.5h.01M15.5 15.5h.01"/>',
};
export const icon = (name) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[name] || ""}</svg>`;

let toastTimer = null;
export function toast(message, bad = false) {
  const root = document.getElementById("toast-root");
  root.innerHTML = `<div class="toast${bad ? " bad" : ""}">${esc(message)}</div>`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { root.innerHTML = ""; }, 3400);
}

/* Bottom sheet. `html` is the form markup; onMount(sheetEl, close) wires it. */
export function openSheet(title, html, onMount) {
  const root = document.getElementById("sheet-root");
  root.innerHTML = `<div class="sheet-back"><div class="sheet" role="dialog" aria-label="${esc(title)}">
    <div class="grab"></div><h3>${esc(title)}</h3>${html}</div></div>`;
  const back = root.firstElementChild;
  const sheet = back.firstElementChild;
  const close = () => { root.innerHTML = ""; };
  back.addEventListener("click", (e) => { if (e.target === back) close(); });
  if (onMount) onMount(sheet, close);
  const first = sheet.querySelector("input,select,textarea");
  if (first && matchMedia("(pointer:fine)").matches) setTimeout(() => first.focus(), 60);
  return close;
}
export function closeSheet() { document.getElementById("sheet-root").innerHTML = ""; }

export const loadingHtml = (rows = 3) =>
  `<div class="list">${'<div class="skel"></div>'.repeat(rows)}</div>`;
export const emptyHtml = (title, hint = "") =>
  `<div class="empty"><div class="big">◎</div><div><strong>${esc(title)}</strong></div>${hint ? `<div class="small" style="margin-top:4px">${esc(hint)}</div>` : ""}</div>`;
export const errorHtml = (err) =>
  `<div class="err">${esc(err && err.message ? err.message : "Something went wrong. Please try again.")}</div>`;

export function field(label, inner, hint = "") {
  return `<div class="field"><label>${esc(label)}</label>${inner}${hint ? `<div class="hint">${esc(hint)}</div>` : ""}</div>`;
}
export const val = (root, sel) => {
  const el = root.querySelector(sel);
  return el ? el.value.trim() : "";
};

/* Run an async action with button busy state + toast on error. */
export async function withBusy(btn, fn) {
  const old = btn ? btn.innerHTML : "";
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spin"></span>'; }
  try { return await fn(); }
  catch (err) { toast(err.message || "Something went wrong.", true); throw err; }
  finally { if (btn && btn.isConnected) { btn.disabled = false; btn.innerHTML = old; } }
}
