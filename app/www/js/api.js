/* API client for the Parth Vision backend (same API as the website).
   Auth: the server issues an opaque session token on login/signup and
   accepts it as `Authorization: Bearer <token>` (see authUser() in
   server.js) — it is NOT cookie-only, so the native app can use it
   directly. CORS already allows the Authorization header from any origin. */
import { apiBase } from "./config.js";

const TOKEN_KEY = "pv_token";
const USER_KEY = "pv_user";

export const session = {
  get token() { try { return localStorage.getItem(TOKEN_KEY) || ""; } catch { return ""; } },
  get user() {
    try { return JSON.parse(localStorage.getItem(USER_KEY) || "null"); } catch { return null; }
  },
  save(token, user) {
    try {
      if (token) localStorage.setItem(TOKEN_KEY, token);
      if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
    } catch { /* ignore */ }
  },
  clear() {
    try { localStorage.removeItem(TOKEN_KEY); localStorage.removeItem(USER_KEY); } catch { /* ignore */ }
  },
  get loggedIn() { return Boolean(this.token); },
};

let onUnauthorized = null;
export function setUnauthorizedHandler(fn) { onUnauthorized = fn; }

export class ApiError extends Error {
  constructor(message, status, data) {
    super(message);
    this.status = status;
    this.data = data || {};
    this.code = this.data.code || "";
  }
}

export async function api(path, options = {}) {
  const { method = "GET", body, auth = true, timeoutMs = 60000 } = options;
  const headers = { "Content-Type": "application/json" };
  if (auth && session.token) headers.Authorization = `Bearer ${session.token}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(apiBase() + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err && err.name === "AbortError") {
      throw new ApiError("The server is taking too long to respond. It may be waking up — please try again in a few seconds.", 0);
    }
    throw new ApiError("No connection to the server. Check your internet and try again.", 0);
  }
  clearTimeout(timer);
  let data = {};
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) {
    if (res.status === 401 && auth && session.token && onUnauthorized) onUnauthorized();
    throw new ApiError(data.error || `Request failed (${res.status}).`, res.status, data);
  }
  return data;
}

/* ---- typed wrappers (one per backend route the app uses) ---- */
export const Auth = {
  login: (identifier, password) => api("/api/auth/login", { method: "POST", auth: false, body: { identifier, password } }),
  signup: (email, handle, password) => api("/api/auth/signup", { method: "POST", auth: false, body: { email, handle, password } }),
  /* Forgot/reset (backend v5.16.0): forgot accepts an email, username or
     @handle as `identifier` (server also accepts `email`) and always
     returns the same generic message, so it cannot reveal whether an
     account exists. The reset link is emailed only when the server has
     RESEND_API_KEY configured; otherwise the admin issues the link/code
     from the Admin Panel. Reset takes that token (or a pasted reset link)
     plus the new password; the token works for 1 hour, once. */
  forgot: (identifier) => api("/api/auth/forgot", { method: "POST", auth: false, body: { identifier } }),
  reset: (token, newPassword) => api("/api/auth/reset", { method: "POST", auth: false, body: { token, newPassword } }),
  /* Public, but sends the token when logged in so the server can say
     "this is your current handle" during profile edit. */
  handleAvailable: (handle) => api(`/api/auth/handle-available?handle=${encodeURIComponent(handle)}`),
  me: () => api("/api/me"),
  changePassword: (oldPassword, newPassword) => api("/api/account/password", { method: "POST", body: { oldPassword, newPassword } }),
  lockUsername: (username) => api("/api/account/lock-username", { method: "POST", body: { username } }),
  settings: (baseCurrency, country) => api("/api/account/settings", { method: "POST", body: { baseCurrency, country } }),
};

/* Profile + people (backend v5.16.0). Profile fields are displayName
   (<=60), bio (<=280), profileColour (server allowlist only) and handle;
   the server also accepts display_name / profile_colour spellings.
   GET /api/profile returns { profile } with email/usernameLocked/plan/
   baseCurrency/country added; PUT returns { profile, user }.
   People search needs login and returns { people: [...] } (min 2 chars);
   a public profile is { profile } with public fields only. Both use the
   same public shape: memberId, displayName, username, handle, bio,
   profileColour, premium, admin, memberSince, isSelf. */
export const Profile = {
  get: () => api("/api/profile"),
  update: (body) => api("/api/profile", { method: "PUT", body }),
  handleAvailable: (handle) =>
    api(`/api/profile/handle-available?handle=${encodeURIComponent(handle)}`),
};

export const People = {
  search: (q) => api(`/api/people/search?q=${encodeURIComponent(q)}`),
  get: (handle) => api(`/api/people/${encodeURIComponent(String(handle || "").replace(/^@/, ""))}`),
};

export const Markets = {
  ticker: () => api("/api/market/ticker", { auth: false }),
  calendar: () => api("/api/market/calendar", { auth: false }),
  strength: () => api("/api/market/strength", { auth: false }),
  fearGreed: () => api("/api/market/fear-greed", { auth: false }),
};

export const Learn = {
  list: () => api("/api/learn", { auth: false }),
};

export const Home = {
  summary: () => api("/api/summary"),
};

export const Journal = {
  list: (marketType) => api(`/api/trades${marketType ? `?marketType=${marketType}` : ""}`),
  add: (body) => api("/api/trades", { method: "POST", body }),
  patch: (id, body) => api(`/api/trades/${id}`, { method: "PATCH", body }),
  remove: (id) => api(`/api/trades/${id}`, { method: "DELETE" }),
};

/* Spot DCA holdings (backend v5.17.0). One holding per coin: buying the
   same coin again merges into the same holding and the server updates
   the average buy price. GET returns { holdings: [{ symbol, quantity,
   averagePrice, realisedPnl, history: [{ id, type: "buy"|"sell",
   quantity, price, date, realisedPnl }] }] }. A sell records the
   realised profit/loss against the average buy price in history and
   reduces the remaining quantity. Current market price comes from the
   Markets ticker, so value and unrealised P/L are calculated in the app
   from live prices — never invented. */
export const SpotHoldings = {
  list: () => api("/api/spot-holdings"),
  buy: (body) => api("/api/spot-holdings/buy", { method: "POST", body }),
  sell: (body) => api("/api/spot-holdings/sell", { method: "POST", body }),
};

export const Entries = {
  list: (persona) => api(`/api/entries?persona=${encodeURIComponent(persona)}`),
  add: (body) => api("/api/entries", { method: "POST", body }),
  remove: (id) => api(`/api/entries/${id}`, { method: "DELETE" }),
};

export const Expenses = {
  get: () => api("/api/expenses"),
  add: (body) => api("/api/expenses", { method: "POST", body }),
  remove: (id) => api(`/api/expenses/${id}`, { method: "DELETE" }),
  addAccount: (body) => api("/api/expenses/accounts", { method: "POST", body }),
  setBudget: (monthlyAmount, currency) => api("/api/expenses/budget", { method: "POST", body: { monthlyAmount, currency } }),
};

export const Schedule = {
  get: (from, to) => api(`/api/schedule?from=${from}&to=${to}`),
  add: (body) => api("/api/schedule/tasks", { method: "POST", body }),
  remove: (id) => api(`/api/schedule/tasks/${id}`, { method: "DELETE" }),
  setDone: (taskId, occurrenceDate, done) => api("/api/schedule/done", { method: "POST", body: { taskId, occurrenceDate, done } }),
};

export const Chat = {
  bootstrap: () => api("/api/chat/bootstrap"),
  searchUsers: (q) => api(`/api/chat/users?q=${encodeURIComponent(q)}`),
  conversations: () => api("/api/chat/conversations"),
  openConversation: (memberId) => api("/api/chat/conversations", { method: "POST", body: { memberId } }),
  dmMessages: (convId, after) => api(`/api/chat/conversations/${convId}/messages${after ? `?after=${encodeURIComponent(after)}` : ""}`),
  sendDm: (convId, body) => api(`/api/chat/conversations/${convId}/messages`, { method: "POST", body: { body } }),
  groupMessages: (room, after) => api(`/api/chat/group/messages?room=${encodeURIComponent(room)}${after ? `&after=${encodeURIComponent(after)}` : ""}`),
  sendGroup: (room, body) => api("/api/chat/group/messages", { method: "POST", body: { room, body } }),
  deleteDm: (id) => api(`/api/chat/direct-messages/${id}`, { method: "DELETE" }),
  deleteGroup: (id) => api(`/api/chat/group/messages/${id}`, { method: "DELETE" }),
  blockUser: (memberId, blocked) => api(`/api/chat/users/${encodeURIComponent(memberId)}/block`, { method: "POST", body: { blocked } }),
  reportUser: (memberId, reason) => api(`/api/chat/users/${encodeURIComponent(memberId)}/report`, { method: "POST", body: { reason } }),
};
