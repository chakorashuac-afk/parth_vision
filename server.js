"use strict";
/*
 * Parth Vision platform server (v5.3)
 * - Serves the English-only frontend (index.html, sw.js)
 * - Preserves the v3 API contracts: auth, trades, DCA, watchlist,
 *   DCA plans, manual payments, admin overview/pricing/review
 * - Adds a generic per-user entries API for the five persona dashboards
 *   (trader, job, business, sip, emi) plus money goals/reminders
 * - Accounts and saved data require PostgreSQL via DATABASE_URL. Without
 *   it, account APIs return a clear service-unavailable response.
 *   No secrets live in this repo.
 */
try { require("dotenv").config(); } catch { /* dotenv optional locally */ }
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 4000);
const DATABASE_URL = process.env.DATABASE_URL || "";
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
const ADMIN_HANDLE = (process.env.ADMIN_HANDLE || "").trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const ADMIN_RESET_PASSWORD = process.env.ADMIN_RESET_PASSWORD === "true";
const ROOT = __dirname;
/* USDT (BEP20) wallet payments: $12 yearly plan by default. The receiving
   address is set by the admin in the platform (stored in app_config) or via
   PAYMENT_RECEIVING_ADDRESS as a fallback. It is never hardcoded here. */
const BSC_CHAIN_ID = 56;
const USDT_BEP20_CONTRACT = "0x55d398326f99059fF775485246999027B3197955";
const USDT_DECIMALS = 18;
const BSC_RPC_URL = process.env.BSC_RPC_URL || "https://bsc-dataseed.binance.org";
const ENV_PAYMENT_ADDRESS = (process.env.PAYMENT_RECEIVING_ADDRESS || "").trim();
const ENV_PAYMENT_AMOUNT = Number(process.env.PAYMENT_AMOUNT_USDT || 12);
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

let pool = null;
if (DATABASE_URL) {
  const { Pool } = require("pg");
  pool = new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } });
}

const PERSONAS = ["trader", "job", "business", "sip", "emi", "money"];
const ENTRY_KINDS = {
  trader: ["journal", "withdrawal", "level", "note"],
  job: ["income", "expense", "bill", "goal", "note"],
  business: ["sale", "expense", "receivable", "payable", "invoice", "note"],
  sip: ["sip", "investment", "goal", "note"],
  emi: ["loan", "payment", "note"],
  money: ["goal", "reminder", "note"],
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...corsHeaders(res._pvReq),
  });
  res.end(JSON.stringify(data));
}

/* ---------- Security: headers, CORS, rate limits (v5.16.0) ----------
   CORS is an allowlist, not "*": the website origin, Capacitor app
   origins (https://localhost on Android, capacitor://localhost on iOS,
   ionic://localhost), local development origins, plus any extra origins
   the owner sets in CORS_ORIGINS (comma-separated). Same-origin browser
   requests never need CORS and keep working regardless. */
const CAPACITOR_ORIGINS = ["https://localhost", "capacitor://localhost",
  "ionic://localhost", "http://localhost"];
function corsAllowedOrigin(req) {
  const origin = req && req.headers && req.headers.origin;
  if (!origin) return null;
  const extra = String(process.env.CORS_ORIGINS || "").split(",")
    .map((x) => x.trim().replace(/\/$/, "")).filter(Boolean);
  let siteOrigin = null;
  try { siteOrigin = new URL(SITE_URL).origin; } catch { /* SITE_URL unset */ }
  if (origin === siteOrigin || CAPACITOR_ORIGINS.includes(origin) || extra.includes(origin))
    return origin;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin;
  return null;
}
function corsHeaders(req) {
  const origin = corsAllowedOrigin(req);
  if (!origin) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization,x-auth-token",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}
/* CSP keeps the existing free CDNs working: Three.js/GSAP (cdnjs),
   TradingView widget (s3/www.tradingview.com, incl. its websocket),
   Google Fonts, BSC public RPC for wallet reads, YouTube/Instagram
   frames. Inline script/style stay allowed because index.html is a
   single file with inline code; object/base/form/frame-ancestors are
   locked down. Microphone is self-only for member audio calls. */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://s3.tradingview.com https://www.tradingview.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https://bsc-dataseed.binance.org https://cdnjs.cloudflare.com https://*.tradingview.com wss://*.tradingview.com",
  "frame-src https://www.tradingview.com https://s3.tradingview.com https://www.youtube.com https://www.instagram.com",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join("; ");
function applySecurityHeaders(req, res) {
  res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Permissions-Policy",
    "camera=(), geolocation=(), microphone=(self), payment=(self)");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  if (proto === "https")
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
}
/* Generic sliding-window rate limit (in-memory, per instance). */
const rateBuckets = new Map();
function rateLimited(key, max, windowMs) {
  const now = Date.now();
  const hits = (rateBuckets.get(key) || []).filter((t) => now - t < windowMs);
  hits.push(now);
  rateBuckets.set(key, hits);
  if (rateBuckets.size > 5000) { /* prune stale buckets, stay bounded */
    for (const [k, v] of rateBuckets)
      if (!v.length || now - v[v.length - 1] > windowMs) rateBuckets.delete(k);
  }
  return hits.length > max;
}
function clientIp(req) {
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return fwd || (req.socket && req.socket.remoteAddress) || "unknown";
}
function tooMany(res) {
  return sendJson(res, 429, { error: "Too many attempts. Please wait a few minutes and try again." });
}

/* ---------- Profile + password-reset helpers (v5.16.0) ---------- */
const PROFILE_COLOURS = ["#2563eb", "#0ea5e9", "#14b8a6", "#22c55e", "#eab308",
  "#f59e0b", "#ef4444", "#ec4899", "#a855f7", "#64748b"];
const RESERVED_HANDLES = new Set(["admin", "administrator", "parthvision",
  "parth_vision", "official", "support", "help", "system", "root",
  "moderator", "mod", "staff", "team", "security", "billing", "api",
  "www", "login", "signup", "settings", "profile", "people", "chat"]);
function validHandleName(name) {
  return /^[a-z][a-z0-9_]{2,29}$/.test(name) && !RESERVED_HANDLES.has(name);
}
function cleanDisplayName(v) {
  return String(v ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
}
function cleanBio(v) {
  return String(v ?? "").replace(/[\u0000-\u001f\u007f<>]/g, " ")
    .replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, 280);
}
function cleanProfileColour(v) {
  const c = String(v || "").trim().toLowerCase();
  return PROFILE_COLOURS.includes(c) ? c : null;
}
function publicProfileRow(u, selfMemberId) {
  const username = u.username || String(u.handle || "").replace(/^@/, "");
  return {
    memberId: u.member_id,
    displayName: u.display_name || username,
    username,
    handle: u.handle || "",
    bio: u.bio || "",
    profileColour: PROFILE_COLOURS.includes(String(u.profile_colour || "").toLowerCase())
      ? String(u.profile_colour).toLowerCase() : PROFILE_COLOURS[0],
    premium: isPremiumUser(u),
    admin: u.role === "admin",
    memberSince: u.created_at || null,
    isSelf: Boolean(selfMemberId && selfMemberId === u.member_id),
  };
}
const RESET_TOKEN_TTL_MS = 60 * 60 * 1000; /* 1 hour */
function resetTokenHash(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}
async function createResetToken(email, source) {
  const token = crypto.randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + RESET_TOKEN_TTL_MS);
  /* A fresh token invalidates every earlier unused token for the account. */
  await pool.query(
    "UPDATE password_reset_tokens SET used_at=NOW() WHERE email=$1 AND used_at IS NULL", [email]);
  await pool.query(
    `INSERT INTO password_reset_tokens (id,email,token_hash,source,expires_at)
     VALUES ($1,$2,$3,$4,$5)`,
    [crypto.randomUUID(), email, resetTokenHash(token), source || "forgot", expiresAt]);
  return { token, expiresAt };
}
function resetLinkFor(token) {
  return SITE_URL + "/?reset=" + encodeURIComponent(token);
}
/* Email is optional and free-tier only: if RESEND_API_KEY is configured we
   send through Resend's HTTP API with built-in fetch (no new dependency,
   no signup forced on the owner). Without it, the request simply waits in
   the Admin Panel, where the admin generates the reset link/code. */
async function sendResetEmail(email, token) {
  const key = String(process.env.RESEND_API_KEY || "").trim();
  if (!key) return false;
  const from = String(process.env.RESEND_FROM || "Parth Vision <onboarding@resend.dev>").trim();
  const link = resetLinkFor(token);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
      body: JSON.stringify({
        from, to: [email],
        subject: "Reset your Parth Vision password",
        text: "Someone asked to reset the password for this Parth Vision account.\n\n"
          + "Open this link within 1 hour to choose a new password:\n" + link
          + "\n\nIf you did not ask for this, ignore this email — your password stays unchanged.",
      }),
      signal: ctrl.signal,
    });
    return res.ok;
  } catch { return false; } finally { clearTimeout(timer); }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "", settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      raw += chunk;
      if (raw.length > 1_000_000) { settled = true; reject(new Error("Payload too large")); req.destroy(); }
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error("Invalid JSON body")); }
    });
    req.on("error", reject);
  });
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  return `${salt}:${crypto.scryptSync(password, salt, 64).toString("hex")}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(":")) return false;
  const [salt, key] = stored.split(":");
  const derived = crypto.scryptSync(String(password || ""), salt, 64);
  const expected = Buffer.from(key, "hex");
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

function normalizeHandle(input) {
  const cleaned = String(input || "").trim().toLowerCase().replace(/^@+/, "").replace(/[^a-z0-9_]/g, "");
  return cleaned ? `@${cleaned}` : "";
}

function discountPct(list, offer) {
  const l = Number(list || 0), o = Number(offer || 0);
  return l > 0 && o < l ? Math.round(((l - o) / l) * 100) : 0;
}

function num(v, fallback = null) {
  if (v === "" || v === null || v === undefined) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function isEvmAddress(v) { return /^0x[0-9a-fA-F]{40}$/.test(String(v || "").trim()); }
function isTxHash(v) { return /^0x[0-9a-fA-F]{64}$/.test(String(v || "").trim()); }
/* Decimal USDT amount -> smallest units (18 decimals), exact via BigInt. */
function usdtToWei(amount) {
  const str = String(amount).trim();
  if (!/^\d+(\.\d{1,18})?$/.test(str)) return null;
  const [whole, frac = ""] = str.split(".");
  return BigInt(whole) * 10n ** 18n + BigInt((frac + "0".repeat(18)).slice(0, 18));
}
function weiToUsdt(wei) {
  const w = BigInt(wei), base = 10n ** 18n;
  const frac = (w % base).toString().padStart(18, "0").replace(/0+$/, "");
  return frac ? `${w / base}.${frac}` : `${w / base}`;
}
/* Simple in-memory rate limit for payment submission. */
const paymentAttempts = new Map();
const communityPostHits = new Map();
let chatPurgeAt = 0, chatPurgeCutoff = "";
function paymentRateLimited(key) {
  const now = Date.now(), windowMs = 10 * 60 * 1000, max = 12;
  const hits = (paymentAttempts.get(key) || []).filter((t) => now - t < windowMs);
  hits.push(now); paymentAttempts.set(key, hits);
  return hits.length > max;
}
async function bscRpc(method, params) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(BSC_RPC_URL, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.error) throw new Error("BSC RPC error");
    return data.result;
  } finally { clearTimeout(timer); }
}
/* Verify a USDT BEP20 transfer on-chain. Returns one of:
   {state:"verified", from, amountWei} | {state:"pending"} |
   {state:"failed"} | {state:"mismatch", reason} | {state:"unavailable"} */
async function verifyUsdtPayment(txHash, receivingAddress, requiredWei) {
  let receipt;
  try { receipt = await bscRpc("eth_getTransactionReceipt", [txHash]); }
  catch { return { state: "unavailable" }; }
  if (!receipt) return { state: "pending" };
  if (receipt.status !== "0x1") return { state: "failed" };
  const wantTo = "0x" + receivingAddress.slice(2).toLowerCase().padStart(64, "0");
  for (const log of receipt.logs || []) {
    if (String(log.address || "").toLowerCase() !== USDT_BEP20_CONTRACT.toLowerCase()) continue;
    const topics = log.topics || [];
    if (String(topics[0] || "").toLowerCase() !== TRANSFER_TOPIC) continue;
    if (String(topics[2] || "").toLowerCase() !== wantTo) continue;
    let amountWei;
    try { amountWei = BigInt(log.data); } catch { continue; }
    if (amountWei < requiredWei) return { state: "mismatch", reason: "Amount below plan price." };
    const from = topics[1] ? "0x" + String(topics[1]).slice(-40) : null;
    return { state: "verified", from, amountWei };
  }
  return { state: "mismatch", reason: "No USDT transfer to the receiving address in this transaction." };
}

async function initDb() {
  if (!pool) { console.log("DATABASE_URL not set: accounts and saved data are unavailable."); return; }
  const migrationSql = `
    CREATE TABLE IF NOT EXISTS app_config (
      id INT PRIMARY KEY DEFAULT 1,
      quarter_pass_name TEXT NOT NULL DEFAULT 'Quarter Pass',
      annual_vision_name TEXT NOT NULL DEFAULT 'Annual Vision',
      quarter_pass_price_usd NUMERIC(10,2) NOT NULL DEFAULT 4,
      annual_list_price_usd NUMERIC(10,2) NOT NULL DEFAULT 16,
      annual_offer_price_usd NUMERIC(10,2) NOT NULL DEFAULT 12,
      network TEXT NOT NULL DEFAULT 'BNB Smart Chain (BEP20)',
      token TEXT NOT NULL DEFAULT 'USDT',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    INSERT INTO app_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

    CREATE TABLE IF NOT EXISTS users (
      email TEXT PRIMARY KEY,
      member_id TEXT UNIQUE NOT NULL,
      username TEXT,
      username_locked BOOLEAN NOT NULL DEFAULT FALSE,
      handle TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      plan TEXT NOT NULL DEFAULT 'PENDING_PLAN',
      starting_equity NUMERIC(14,2) NOT NULL DEFAULT 1000,
      last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      email TEXT NOT NULL REFERENCES users(email) ON DELETE CASCADE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS page_visits (
      id UUID PRIMARY KEY, path TEXT NOT NULL DEFAULT '/', member_id TEXT,
      visited_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS trades (
      id UUID PRIMARY KEY, member_id TEXT NOT NULL, symbol TEXT NOT NULL, side TEXT NOT NULL,
      mindset TEXT NOT NULL DEFAULT 'Calm / Disciplined',
      entry_price NUMERIC(20,8), exit_price NUMERIC(20,8), sl_price NUMERIC(20,8),
      trailing_sl NUMERIC(20,8), tp_price NUMERIC(20,8),
      lot_size NUMERIC(18,6) NOT NULL DEFAULT 0.01, pips NUMERIC(18,4) NOT NULL DEFAULT 0,
      pnl NUMERIC(18,4) NOT NULL DEFAULT 0, result TEXT NOT NULL DEFAULT 'Breakeven',
      risk_reward TEXT DEFAULT '', notes TEXT DEFAULT '',
      traded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS dca_lots (
      id UUID PRIMARY KEY, member_id TEXT NOT NULL, asset TEXT NOT NULL,
      entry_price NUMERIC(14,4) NOT NULL, amount_usd NUMERIC(14,2) NOT NULL,
      exit_pct NUMERIC(6,2) NOT NULL DEFAULT 5.0, created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS watchlist (
      id UUID PRIMARY KEY, member_id TEXT NOT NULL, symbol TEXT NOT NULL,
      alert_above NUMERIC(14,4), alert_below NUMERIC(14,4), created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS dca_plans (
      id UUID PRIMARY KEY, member_id TEXT NOT NULL, symbol TEXT NOT NULL,
      tranche_no INT NOT NULL DEFAULT 1, allocation_usd NUMERIC(14,2) NOT NULL,
      planned_buy_price NUMERIC(14,4) NOT NULL, planned_qty NUMERIC(18,6) NOT NULL,
      dip_pct NUMERIC(6,2) NOT NULL DEFAULT 5, exit_gain_pct NUMERIC(6,2) NOT NULL DEFAULT 5,
      target_exit_price NUMERIC(14,4) NOT NULL, status TEXT NOT NULL DEFAULT 'PLANNED',
      actual_buy_price NUMERIC(14,4), actual_qty NUMERIC(18,6),
      slippage_pct NUMERIC(6,3) DEFAULT 0, actual_exit_target NUMERIC(14,4),
      filled_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS payments (
      id UUID PRIMARY KEY, member_id TEXT NOT NULL, email TEXT NOT NULL,
      plan_code TEXT NOT NULL DEFAULT 'ANNUAL_VISION',
      network TEXT NOT NULL DEFAULT 'BNB Smart Chain (BEP20)',
      amount_usd NUMERIC(10,2) NOT NULL, tx_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'UNDER_MANUAL_REVIEW',
      reviewed_by TEXT, reviewed_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS audit_logs (
      id UUID PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL,
      details JSONB, created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS platform_entries (
      id UUID PRIMARY KEY,
      member_id TEXT NOT NULL,
      persona TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      amount NUMERIC(16,2),
      currency TEXT NOT NULL DEFAULT 'USD',
      due_date DATE,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    /* Additive migrations for databases created by older versions:
       every column the code references is added if missing. Idempotent,
       runs on startup before serving, never drops or alters data. */
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS id INT;
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS quarter_pass_name TEXT NOT NULL DEFAULT 'Quarter Pass';
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS annual_vision_name TEXT NOT NULL DEFAULT 'Annual Vision';
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS quarter_pass_price_usd NUMERIC(10,2) NOT NULL DEFAULT 4;
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS annual_list_price_usd NUMERIC(10,2) NOT NULL DEFAULT 16;
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS annual_offer_price_usd NUMERIC(10,2) NOT NULL DEFAULT 12;
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS network TEXT NOT NULL DEFAULT 'BNB Smart Chain (BEP20)';
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS token TEXT NOT NULL DEFAULT 'USDT';
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS payment_address TEXT;
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS announcement TEXT NOT NULL DEFAULT '';
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS maintenance_mode BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS feature_toggles JSONB NOT NULL DEFAULT '{}'::jsonb;
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS ticker_disabled JSONB NOT NULL DEFAULT '[]'::jsonb;
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
    ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS member_id TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS username_locked BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS handle TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'member';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS plan TEXT NOT NULL DEFAULT 'PENDING_PLAN';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS starting_equity NUMERIC(14,2) NOT NULL DEFAULT 1000;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    ALTER TABLE users ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
    ALTER TABLE users ADD COLUMN IF NOT EXISTS base_currency TEXT NOT NULL DEFAULT 'INR';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS country TEXT NOT NULL DEFAULT '';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_expires_at TIMESTAMPTZ;
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS token TEXT;
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS email TEXT;
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
    ALTER TABLE page_visits ADD COLUMN IF NOT EXISTS id UUID;
    ALTER TABLE page_visits ADD COLUMN IF NOT EXISTS path TEXT NOT NULL DEFAULT '/';
    ALTER TABLE page_visits ADD COLUMN IF NOT EXISTS member_id TEXT;
    ALTER TABLE page_visits ADD COLUMN IF NOT EXISTS visited_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    ALTER TABLE page_visits ADD COLUMN IF NOT EXISTS user_agent TEXT;
    ALTER TABLE page_visits ADD COLUMN IF NOT EXISTS referrer TEXT;
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS id UUID;
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS member_id TEXT;
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS symbol TEXT;
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS side TEXT NOT NULL DEFAULT 'BUY';
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS mindset TEXT NOT NULL DEFAULT 'Calm / Disciplined';
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS entry_price NUMERIC(20,8);
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS exit_price NUMERIC(20,8);
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS sl_price NUMERIC(20,8);
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS trailing_sl NUMERIC(20,8);
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS tp_price NUMERIC(20,8);
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS lot_size NUMERIC(18,6) NOT NULL DEFAULT 0.01;
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS pips NUMERIC(18,4) NOT NULL DEFAULT 0;
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS points NUMERIC(18,4) NOT NULL DEFAULT 0;
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS pnl NUMERIC(18,4) NOT NULL DEFAULT 0;
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS auto_pnl NUMERIC(18,4);
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS pnl_manual BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS risk_amount NUMERIC(18,4);
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS reward_amount NUMERIC(18,4);
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS pct_move NUMERIC(12,4);
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS result TEXT NOT NULL DEFAULT 'Breakeven';
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS risk_reward TEXT DEFAULT '';
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS notes TEXT DEFAULT '';
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS traded_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS market_type TEXT NOT NULL DEFAULT 'futures';
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'USD';
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS leverage NUMERIC(10,2);
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS quantity NUMERIC(24,10);
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS is_favourite BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE dca_lots ADD COLUMN IF NOT EXISTS id UUID;
    ALTER TABLE dca_lots ADD COLUMN IF NOT EXISTS member_id TEXT;
    ALTER TABLE dca_lots ADD COLUMN IF NOT EXISTS asset TEXT;
    ALTER TABLE dca_lots ADD COLUMN IF NOT EXISTS entry_price NUMERIC(20,8);
    ALTER TABLE dca_lots ADD COLUMN IF NOT EXISTS amount_usd NUMERIC(18,4);
    ALTER TABLE dca_lots ADD COLUMN IF NOT EXISTS exit_pct NUMERIC(8,3) NOT NULL DEFAULT 5.0;
    ALTER TABLE dca_lots ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
    ALTER TABLE watchlist ADD COLUMN IF NOT EXISTS id UUID;
    ALTER TABLE watchlist ADD COLUMN IF NOT EXISTS member_id TEXT;
    ALTER TABLE watchlist ADD COLUMN IF NOT EXISTS symbol TEXT;
    ALTER TABLE watchlist ADD COLUMN IF NOT EXISTS alert_above NUMERIC(20,8);
    ALTER TABLE watchlist ADD COLUMN IF NOT EXISTS alert_below NUMERIC(20,8);
    ALTER TABLE watchlist ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
    ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS id UUID;
    ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS member_id TEXT;
    ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS symbol TEXT;
    ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS tranche_no INT NOT NULL DEFAULT 1;
    ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS allocation_usd NUMERIC(18,4);
    ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS planned_buy_price NUMERIC(20,8);
    ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS planned_qty NUMERIC(24,10);
    ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS dip_pct NUMERIC(8,3) NOT NULL DEFAULT 5;
    ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS exit_gain_pct NUMERIC(8,3) NOT NULL DEFAULT 5;
    ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS target_exit_price NUMERIC(20,8);
    ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'PLANNED';
    ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS actual_buy_price NUMERIC(20,8);
    ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS actual_qty NUMERIC(24,10);
    ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS slippage_pct NUMERIC(10,4) DEFAULT 0;
    ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS actual_exit_target NUMERIC(20,8);
    ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS filled_at TIMESTAMPTZ;
    ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS id UUID;
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS member_id TEXT;
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS email TEXT;
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS plan_code TEXT NOT NULL DEFAULT 'ANNUAL_VISION';
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS network TEXT NOT NULL DEFAULT 'BNB Smart Chain (BEP20)';
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS amount_usd NUMERIC(12,4);
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS tx_hash TEXT;
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'UNDER_MANUAL_REVIEW';
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS reviewed_by TEXT;
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS from_address TEXT;
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS verified_amount_usdt NUMERIC(18,6);
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS verification_status TEXT;
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS verification_note TEXT;
    ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS id UUID;
    ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS actor TEXT;
    ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS action TEXT;
    ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS details JSONB;
    ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
    ALTER TABLE platform_entries ADD COLUMN IF NOT EXISTS id UUID;
    ALTER TABLE platform_entries ADD COLUMN IF NOT EXISTS member_id TEXT;
    ALTER TABLE platform_entries ADD COLUMN IF NOT EXISTS persona TEXT;
    ALTER TABLE platform_entries ADD COLUMN IF NOT EXISTS kind TEXT;
    ALTER TABLE platform_entries ADD COLUMN IF NOT EXISTS title TEXT NOT NULL DEFAULT '';
    ALTER TABLE platform_entries ADD COLUMN IF NOT EXISTS amount NUMERIC(18,4);
    ALTER TABLE platform_entries ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'USD';
    ALTER TABLE platform_entries ADD COLUMN IF NOT EXISTS due_date DATE;
    ALTER TABLE platform_entries ADD COLUMN IF NOT EXISTS data JSONB NOT NULL DEFAULT '{}'::jsonb;
    ALTER TABLE platform_entries ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
    ALTER TABLE platform_entries ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

    CREATE TABLE IF NOT EXISTS price_alerts (
      id UUID PRIMARY KEY, member_id TEXT NOT NULL, symbol TEXT NOT NULL,
      direction TEXT NOT NULL DEFAULT 'above', target_price NUMERIC(24,10) NOT NULL,
      status TEXT NOT NULL DEFAULT 'active', triggered_price NUMERIC(24,10),
      triggered_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS reminders (
      id UUID PRIMARY KEY, member_id TEXT NOT NULL, title TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'custom', amount NUMERIC(18,4), currency TEXT NOT NULL DEFAULT 'INR',
      due_date DATE NOT NULL, repeat_rule TEXT NOT NULL DEFAULT 'none',
      status TEXT NOT NULL DEFAULT 'active', note TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS lessons (
      id UUID PRIMARY KEY, title TEXT NOT NULL, category TEXT NOT NULL,
      description TEXT DEFAULT '', url TEXT DEFAULT '', sort_order INT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE lessons ADD COLUMN IF NOT EXISTS slug TEXT;
    ALTER TABLE lessons ADD COLUMN IF NOT EXISTS article TEXT DEFAULT '';
    ALTER TABLE lessons ADD COLUMN IF NOT EXISTS difficulty TEXT DEFAULT 'Beginner';
    ALTER TABLE lessons ADD COLUMN IF NOT EXISTS tags TEXT DEFAULT '';
    ALTER TABLE lessons ADD COLUMN IF NOT EXISTS reading_minutes INT NOT NULL DEFAULT 3;
    ALTER TABLE lessons ADD COLUMN IF NOT EXISTS long_video_url TEXT DEFAULT '';
    ALTER TABLE lessons ADD COLUMN IF NOT EXISTS short_instagram_url TEXT DEFAULT '';
    ALTER TABLE lessons ADD COLUMN IF NOT EXISTS short_youtube_url TEXT DEFAULT '';
    ALTER TABLE lessons ADD COLUMN IF NOT EXISTS planned_video TEXT DEFAULT '';
    ALTER TABLE lessons ADD COLUMN IF NOT EXISTS published BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE lessons ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
    CREATE UNIQUE INDEX IF NOT EXISTS idx_lessons_slug_unique ON lessons (slug);
    ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by TEXT;
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS referral_reward_days INT NOT NULL DEFAULT 7;
    ALTER TABLE price_alerts ADD COLUMN IF NOT EXISTS baseline_price NUMERIC(24,10);
    ALTER TABLE price_alerts ADD COLUMN IF NOT EXISTS armed BOOLEAN NOT NULL DEFAULT TRUE;
    CREATE TABLE IF NOT EXISTS schedule_tasks (
      id UUID PRIMARY KEY, member_id TEXT NOT NULL, title TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'Personal', start_date DATE NOT NULL,
      start_time TEXT NOT NULL DEFAULT '09:00', end_time TEXT,
      repeat_rule TEXT NOT NULL DEFAULT 'once', weekdays JSONB NOT NULL DEFAULT '[]'::jsonb,
      month_day INT, reminder_minutes INT NOT NULL DEFAULT 15, notes TEXT DEFAULT '',
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS schedule_done (
      id UUID PRIMARY KEY, member_id TEXT NOT NULL, task_id UUID NOT NULL,
      occurrence_date DATE NOT NULL, done_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (member_id, task_id, occurrence_date)
    );
    ALTER TABLE schedule_tasks ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'Personal';
    ALTER TABLE schedule_tasks ADD COLUMN IF NOT EXISTS end_time TEXT;
    ALTER TABLE schedule_tasks ADD COLUMN IF NOT EXISTS weekdays JSONB NOT NULL DEFAULT '[]'::jsonb;
    ALTER TABLE schedule_tasks ADD COLUMN IF NOT EXISTS month_day INT;
    ALTER TABLE schedule_tasks ADD COLUMN IF NOT EXISTS reminder_minutes INT NOT NULL DEFAULT 15;
    ALTER TABLE schedule_tasks ADD COLUMN IF NOT EXISTS notes TEXT DEFAULT '';
    ALTER TABLE schedule_tasks ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE schedule_tasks ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
    ALTER TABLE schedule_tasks ADD COLUMN IF NOT EXISTS end_date DATE;
    CREATE TABLE IF NOT EXISTS daily_work_log (
      id UUID PRIMARY KEY, log_date DATE NOT NULL, title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_work_log_date ON daily_work_log (log_date);
    CREATE TABLE IF NOT EXISTS expense_accounts (
      id UUID PRIMARY KEY, member_id TEXT NOT NULL, bank_name TEXT NOT NULL,
      purpose TEXT NOT NULL DEFAULT 'Other', currency TEXT NOT NULL DEFAULT 'INR',
      balance NUMERIC(18,2) NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS expenses (
      id UUID PRIMARY KEY, member_id TEXT NOT NULL, account_id UUID,
      kind TEXT NOT NULL DEFAULT 'expense', category TEXT NOT NULL DEFAULT 'Other',
      amount NUMERIC(18,2) NOT NULL, currency TEXT NOT NULL DEFAULT 'INR',
      entry_date DATE NOT NULL, note TEXT DEFAULT '', transfer_group UUID,
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS expense_budget (
      member_id TEXT PRIMARY KEY, currency TEXT NOT NULL DEFAULT 'INR',
      monthly_amount NUMERIC(18,2) NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE expense_accounts ADD COLUMN IF NOT EXISTS account_type TEXT NOT NULL DEFAULT 'Savings';
    ALTER TABLE expense_accounts ADD COLUMN IF NOT EXISTS last4 TEXT NOT NULL DEFAULT '';
    ALTER TABLE expense_accounts ADD COLUMN IF NOT EXISTS archived BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE expenses ADD COLUMN IF NOT EXISTS transfer_group UUID;
    CREATE INDEX IF NOT EXISTS idx_expenses_transfer_group ON expenses (transfer_group);
    CREATE INDEX IF NOT EXISTS idx_expense_accounts_member ON expense_accounts (member_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_expenses_member_date ON expenses (member_id, entry_date DESC);
    CREATE INDEX IF NOT EXISTS idx_schedule_member ON schedule_tasks (member_id, active, start_date);
    CREATE INDEX IF NOT EXISTS idx_schedule_done_member ON schedule_done (member_id, occurrence_date);
    CREATE INDEX IF NOT EXISTS idx_alerts_member ON price_alerts (member_id, status);
    CREATE INDEX IF NOT EXISTS idx_reminders_member ON reminders (member_id, due_date);
    CREATE INDEX IF NOT EXISTS idx_lessons_category ON lessons (category, sort_order);
    CREATE INDEX IF NOT EXISTS idx_visits_time ON page_visits (visited_at DESC);
    CREATE INDEX IF NOT EXISTS idx_trades_market ON trades (market_type, symbol);
    CREATE INDEX IF NOT EXISTS idx_entries_member ON platform_entries (member_id, persona, kind);
    CREATE INDEX IF NOT EXISTS idx_trades_member ON trades (member_id);
    CREATE INDEX IF NOT EXISTS idx_watchlist_member ON watchlist (member_id, symbol);
    CREATE TABLE IF NOT EXISTS community_messages (
      id UUID PRIMARY KEY, room TEXT NOT NULL, member_id TEXT NOT NULL,
      username TEXT NOT NULL DEFAULT '', handle TEXT NOT NULL DEFAULT '',
      is_guide BOOLEAN NOT NULL DEFAULT FALSE, guide_name TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL, word_count INT NOT NULL DEFAULT 0,
      deleted BOOLEAN NOT NULL DEFAULT FALSE, deleted_by TEXT,
      report_count INT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS community_moderation (
      member_id TEXT PRIMARY KEY, handle TEXT NOT NULL DEFAULT '',
      muted_until TIMESTAMPTZ, blocked BOOLEAN NOT NULL DEFAULT FALSE,
      reason TEXT NOT NULL DEFAULT '', updated_by TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS community_reports (
      id UUID PRIMARY KEY, message_id UUID NOT NULL,
      reporter_member_id TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (message_id, reporter_member_id)
    );
    CREATE TABLE IF NOT EXISTS community_seed_log (
      room TEXT NOT NULL, seed_date DATE NOT NULL,
      PRIMARY KEY (room, seed_date)
    );
    CREATE INDEX IF NOT EXISTS idx_community_room_time ON community_messages (room, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_community_member ON community_messages (member_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_community_reports_status ON community_reports (status, created_at DESC);
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS chat_enabled BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS chat_free_call_minutes INT NOT NULL DEFAULT 2;
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS chat_premium_call_minutes INT NOT NULL DEFAULT 30;
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS chat_call_gap_minutes INT NOT NULL DEFAULT 1;
    ALTER TABLE community_reports ADD COLUMN IF NOT EXISTS message_kind TEXT NOT NULL DEFAULT 'group';
    ALTER TABLE community_reports ADD COLUMN IF NOT EXISTS conversation_id UUID;
    ALTER TABLE community_reports ADD COLUMN IF NOT EXISTS reported_member_id TEXT;
    ALTER TABLE community_reports ADD COLUMN IF NOT EXISTS body_snapshot TEXT NOT NULL DEFAULT '';
    ALTER TABLE community_reports ADD COLUMN IF NOT EXISTS username_snapshot TEXT NOT NULL DEFAULT '';
    ALTER TABLE community_reports ADD COLUMN IF NOT EXISTS handle_snapshot TEXT NOT NULL DEFAULT '';
    ALTER TABLE community_reports ADD COLUMN IF NOT EXISTS room_snapshot TEXT NOT NULL DEFAULT '';
    CREATE TABLE IF NOT EXISTS chat_conversations (
      id UUID PRIMARY KEY, member_a TEXT NOT NULL, member_b TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), last_message_at TIMESTAMPTZ
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_conversation_pair ON chat_conversations (member_a, member_b);
    CREATE TABLE IF NOT EXISTS direct_messages (
      id UUID PRIMARY KEY, conversation_id UUID NOT NULL, sender_member_id TEXT NOT NULL,
      username TEXT NOT NULL DEFAULT '', handle TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL, word_count INT NOT NULL DEFAULT 0,
      deleted BOOLEAN NOT NULL DEFAULT FALSE, deleted_by TEXT,
      report_count INT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_direct_messages_conversation ON direct_messages (conversation_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_direct_messages_sender ON direct_messages (sender_member_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS chat_reads (
      conversation_id UUID NOT NULL, member_id TEXT NOT NULL,
      last_read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (conversation_id, member_id)
    );
    CREATE TABLE IF NOT EXISTS chat_user_blocks (
      blocker_member_id TEXT NOT NULL, blocked_member_id TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (blocker_member_id, blocked_member_id)
    );
    CREATE TABLE IF NOT EXISTS call_sessions (
      id UUID PRIMARY KEY, caller_member_id TEXT NOT NULL, callee_member_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ringing', limit_seconds INT NOT NULL DEFAULT 120,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), accepted_at TIMESTAMPTZ,
      expires_at TIMESTAMPTZ, ended_at TIMESTAMPTZ, end_reason TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_call_sessions_caller ON call_sessions (caller_member_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_call_sessions_callee ON call_sessions (callee_member_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_call_sessions_status ON call_sessions (status, created_at DESC);
    CREATE TABLE IF NOT EXISTS call_signals (
      id BIGSERIAL PRIMARY KEY, call_id UUID NOT NULL, sender_member_id TEXT NOT NULL,
      signal_type TEXT NOT NULL, payload TEXT NOT NULL DEFAULT 'null',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_call_signals_call ON call_signals (call_id, id);
    /* v5.16.0 profile system: text-only profile, no uploads. */
    ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name TEXT NOT NULL DEFAULT '';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS bio TEXT NOT NULL DEFAULT '';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_colour TEXT NOT NULL DEFAULT '#2563eb';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_handle_lower_unique ON users (LOWER(handle));
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_lower_unique ON users (LOWER(username));
    /* v5.16.0 forgot password: only the SHA-256 hash of a token is stored. */
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id UUID PRIMARY KEY, email TEXT NOT NULL, token_hash TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'forgot',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL, used_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_password_reset_email ON password_reset_tokens (email, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_password_reset_hash ON password_reset_tokens (token_hash);
    /* v5.17.0 Spot DCA holdings: one merged holding per coin, every buy
       and sell kept as history in spot_transactions. Additive only, the
       legacy spot rows in trades are backfilled, never deleted. */
    CREATE TABLE IF NOT EXISTS spot_transactions (
      id UUID PRIMARY KEY, member_id TEXT NOT NULL, symbol TEXT NOT NULL,
      side TEXT NOT NULL DEFAULT 'BUY',
      quantity NUMERIC(24,10) NOT NULL, price NUMERIC(24,10) NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      realised_pnl NUMERIC(18,4), avg_buy_price NUMERIC(24,10),
      notes TEXT NOT NULL DEFAULT '', is_favourite BOOLEAN NOT NULL DEFAULT FALSE,
      source TEXT NOT NULL DEFAULT 'holding', source_trade_id UUID,
      traded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE spot_transactions ADD COLUMN IF NOT EXISTS realised_pnl NUMERIC(18,4);
    ALTER TABLE spot_transactions ADD COLUMN IF NOT EXISTS avg_buy_price NUMERIC(24,10);
    ALTER TABLE spot_transactions ADD COLUMN IF NOT EXISTS notes TEXT NOT NULL DEFAULT '';
    ALTER TABLE spot_transactions ADD COLUMN IF NOT EXISTS is_favourite BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE spot_transactions ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'holding';
    ALTER TABLE spot_transactions ADD COLUMN IF NOT EXISTS source_trade_id UUID;
    CREATE INDEX IF NOT EXISTS idx_spot_tx_member ON spot_transactions (member_id, symbol, traded_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_spot_tx_source_trade ON spot_transactions (source_trade_id);
  `;
  /* Run each statement separately: one legacy-schema surprise must never
     roll back every migration or stop the server from starting. */
  for (const stmt of migrationSql.split(";").map((x) => x.trim()).filter(Boolean)) {
    try { await pool.query(stmt); }
    catch (err) { console.warn("Migration statement skipped:", stmt.slice(0, 80), "-", err.message); }
  }
  try {
    await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_tx_hash_unique ON payments (LOWER(tx_hash))");
  } catch (err) {
    console.warn("Unique tx_hash index not created (existing duplicates?):", err.message);
  }
  if (ADMIN_EMAIL && ADMIN_PASSWORD) {
    const handle = normalizeHandle(ADMIN_HANDLE || "@ashutoshadmin");
    const existing = await pool.query("SELECT password_hash FROM users WHERE email=$1", [ADMIN_EMAIL]);
    if (existing.rowCount === 0) {
      await pool.query(
        "INSERT INTO users (email,member_id,username,username_locked,handle,password_hash,role,plan) VALUES ($1,'PV-ADMIN',$2,TRUE,$3,$4,'admin','ANNUAL_VISION')",
        [ADMIN_EMAIL, handle.slice(1), handle, hashPassword(ADMIN_PASSWORD)]
      );
    } else if (ADMIN_RESET_PASSWORD || !String(existing.rows[0].password_hash || "").includes(":")) {
      await pool.query("UPDATE users SET role='admin', password_hash=$2 WHERE email=$1",
        [ADMIN_EMAIL, hashPassword(ADMIN_PASSWORD)]);
    } else {
      await pool.query("UPDATE users SET role='admin' WHERE email=$1", [ADMIN_EMAIL]);
    }
  }

  try {
    const noCode = await pool.query("SELECT email,handle,member_id FROM users WHERE referral_code IS NULL OR referral_code=''");
    for (const u of noCode.rows) {
      const base = String(u.handle||u.member_id||"PV").replace(/[^a-zA-Z0-9]/g,"").toUpperCase().slice(0,12) || "PV";
      let code = base, n = 1;
      while (true) {
        try { await pool.query("UPDATE users SET referral_code=$1 WHERE email=$2",[code,u.email]); break; }
        catch(e){ if(e.code!=="23505") throw e; n++; code = base+n; }
      }
    }
    await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_referral_code ON users (referral_code)");
  } catch(err){ console.warn("Referral code backfill skipped:",err.message); }
  try { await backfillSpotTransactions(); }
  catch (err) { console.warn("Spot holdings backfill skipped:", err.message); }
  console.log("PostgreSQL schema verified.");
}


/* Collision-proof member_id: next number after the highest existing
   PV-<number> suffix (count-based generation collided after deletions). */
async function nextMemberId() {
  const r = await pool.query("SELECT member_id FROM users WHERE member_id LIKE 'PV-%'");
  let max = 10000;
  for (const row of r.rows) {
    const m = /^PV-(\d+)$/.exec(String(row.member_id || ""));
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `PV-${max + 1}`;
}

async function authUser(req) {
  if (!pool) return { user: null, reason: "SERVICE_UNAVAILABLE" };
  const raw = req.headers.authorization || req.headers["x-auth-token"] || "";
  const token = raw.startsWith("Bearer ") ? raw.slice(7).trim() : String(raw).trim();
  if (!token) return { user: null, reason: "MISSING_TOKEN" };
  const r = await pool.query(
    `SELECT u.email,u.member_id,u.username,u.username_locked,u.handle,u.role,u.plan,
            u.starting_equity,u.last_active_at,u.created_at,u.base_currency,u.country,u.plan_expires_at,u.referral_code,u.referred_by,u.display_name,u.bio,u.profile_colour
     FROM sessions s JOIN users u ON u.email=s.email WHERE s.token=$1`, [token]);
  if (!r.rows[0]) return { user: null, reason: "SESSION_NOT_FOUND" };
  pool.query("UPDATE users SET last_active_at=NOW() WHERE email=$1", [r.rows[0].email]).catch(() => {});
  return { user: r.rows[0], reason: "OK" };
}

async function requireUser(req, res) {
  const { user, reason } = await authUser(req);
  if (!user) { sendJson(res, 401, { error: "Unauthorized", code: reason }); return null; }
  return user;
}

async function requireAdmin(req, res) {
  const user = await requireUser(req, res);
  if (!user) return null;
  if (user.role !== "admin") { sendJson(res, 403, { error: "Admin access required." }); return null; }
  return user;
}

/* Free vs Premium limits: free is useful, premium removes the ceiling.
   Admin is always exempt. Expired premium falls back to free limits. */
const PLAN_LIMITS = {
  free:    { bankAccounts:1, futuresTradesPerDay:3, priceAlerts:3, watchlist:5,
             scheduleTasks:20, goals:3, reminders:5, statementDownload:false, communityWords:33 },
  premium: { bankAccounts:20, futuresTradesPerDay:null, priceAlerts:50, watchlist:50,
             scheduleTasks:500, goals:50, reminders:100, statementDownload:true, communityWords:51 },
};
function isPremiumUser(user) {
  if (!user) return false;
  if (user.role === "admin") return true;
  if (!["QUARTER_PASS","ANNUAL_VISION"].includes(user.plan)) return false;
  if (user.plan_expires_at && new Date(user.plan_expires_at).getTime() < Date.now()) return false;
  return true;
}
/* Chat monthly reset (Asia/Kolkata): during a month, members see that
   month plus only the last day of the previous month. Anything older is
   physically deleted, with no backup, except reported messages keep a
   snapshot inside their report record for admin review. */
function chatRetentionCutoff(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata",
    year: "numeric", month: "2-digit" }).formatToParts(now);
  const year = Number(parts.find((x) => x.type === "year").value);
  const month = Number(parts.find((x) => x.type === "month").value);
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  const lastDay = new Date(Date.UTC(prevYear, prevMonth, 0)).getUTCDate();
  /* Midnight IST on that last day, expressed in UTC (IST = UTC+5:30). */
  return new Date(Date.UTC(prevYear, prevMonth - 1, lastDay) - 330 * 60000);
}
async function purgeChatHistory(force = false) {
  if (!pool) return;
  const cutoff = chatRetentionCutoff();
  const cutoffIso = cutoff.toISOString();
  if (!force && chatPurgeCutoff === cutoffIso && Date.now() - chatPurgeAt < 15000) return;
  chatPurgeAt = Date.now(); chatPurgeCutoff = cutoffIso;
  /* Preserve reported content as a snapshot before any deletion. */
  try {
    const pendingReports = (await pool.query(
      `SELECT id, message_id, body_snapshot, username_snapshot, handle_snapshot,
              room_snapshot, reported_member_id, conversation_id, message_kind
       FROM community_reports
       WHERE body_snapshot='' OR reported_member_id IS NULL`)).rows;
    for (const report of pendingReports) {
      const groupMsg = (await pool.query(
        "SELECT body, username, handle, room, member_id FROM community_messages WHERE id=$1",
        [report.message_id])).rows[0];
      const directMsg = groupMsg ? null : (await pool.query(
        "SELECT body, username, handle, sender_member_id, conversation_id FROM direct_messages WHERE id=$1",
        [report.message_id])).rows[0];
      if (!groupMsg && !directMsg) continue;
      await pool.query(
        `UPDATE community_reports SET body_snapshot=$2, username_snapshot=$3,
           handle_snapshot=$4, room_snapshot=$5, reported_member_id=$6,
           conversation_id=$7, message_kind=$8 WHERE id=$1`,
        [report.id,
         report.body_snapshot || (groupMsg ? groupMsg.body : directMsg.body),
         report.username_snapshot || (groupMsg ? groupMsg.username : directMsg.username),
         report.handle_snapshot || (groupMsg ? groupMsg.handle : directMsg.handle),
         report.room_snapshot || (groupMsg ? groupMsg.room : "personal"),
         report.reported_member_id || (groupMsg ? groupMsg.member_id : directMsg.sender_member_id),
         report.conversation_id || (directMsg ? directMsg.conversation_id : null),
         directMsg ? "direct" : (report.message_kind || "group")]).catch(() => {});
    }
  } catch { /* snapshot preservation must never block the reset */ }
  await pool.query("DELETE FROM community_messages WHERE created_at < $1", [cutoffIso]).catch(() => {});
  await pool.query("DELETE FROM direct_messages WHERE created_at < $1", [cutoffIso]).catch(() => {});
  const cutoffDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata",
    year: "numeric", month: "2-digit", day: "2-digit" }).format(cutoff);
  await pool.query("DELETE FROM community_seed_log WHERE seed_date < $1", [cutoffDate]).catch(() => {});
  await pool.query(
    `DELETE FROM call_signals WHERE call_id IN
       (SELECT id FROM call_sessions WHERE status IN ('ended','rejected','cancelled','missed')
          AND ended_at < NOW() - INTERVAL '5 minutes')`).catch(() => {});
  await pool.query(
    "DELETE FROM call_sessions WHERE status IN ('ended','rejected','cancelled','missed') AND created_at < $1",
    [cutoffIso]).catch(() => {});
}
function planLimits(user) { return isPremiumUser(user) ? PLAN_LIMITS.premium : PLAN_LIMITS.free; }
function limitReached(res, what, limit) {
  return sendJson(res, 403, { code:"PREMIUM_LIMIT", premiumRequired:true,
    error: "Free plan limit reached: " + what + " (" + limit + "). Upgrade to Premium (12 USDT/year) to unlock more." });
}
async function countRows(sql, params) {
  return (await pool.query(sql, params)).rows[0].c;
}

function serveStatic(res, file, type) {
  fs.readFile(path.join(ROOT, file), (err, buf) => {
    if (err) return sendJson(res, 404, { error: "Not found" });
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" });
    res.end(buf);
  });
}


/* ===== SEO / traffic readiness (v5.14.0) ===== */
const SITE_URL = (process.env.SITE_URL || "https://parth-vision.onrender.com").replace(/\/$/, "");
const SEO_TOOLS = [
  {slug:"position-size-calculator", name:"Position Size Calculator", phrase:"position size calculator",
   desc:"Calculate position size from account size, risk percentage, entry and stop loss before you trade. Free, with risk amount and risk-reward shown clearly."},
  {slug:"emi-calculator", name:"EMI Calculator", phrase:"EMI calculator",
   desc:"Calculate monthly EMI, total interest and total payment for a home, car or personal loan, and see how extra payments can shorten the loan."},
  {slug:"sip-calculator", name:"SIP Calculator", phrase:"SIP calculator",
   desc:"Estimate SIP maturity value from monthly investment, expected return assumption and years, including step-up SIP. Returns are assumptions, not promises."},
  {slug:"gst-calculator", name:"GST Calculator", phrase:"GST calculator",
   desc:"Add or remove GST and split CGST, SGST and IGST for Indian invoices in seconds. Free GST calculator for business and freelancers."},
  {slug:"trading-journal", name:"Trading Journal", phrase:"trading journal",
   desc:"Keep a disciplined trading journal for futures and spot trades with automatic pips, points and profit or loss calculation, mindset notes and reports."},
  {slug:"risk-calculator", name:"Risk Calculator", phrase:"risk calculator",
   desc:"Work out money risk, reward and risk-reward ratio before entry so one loss stays inside your plan. Free trading risk calculator."},
  {slug:"currency-converter", name:"Currency Converter", phrase:"currency converter",
   desc:"Convert INR, USD and other major currencies with the reference rate date shown honestly. Free currency converter inside Parth Vision."},
  {slug:"expense-tracker", name:"Daily Expense Tracker", phrase:"expense tracker",
   desc:"Track daily expenses, income and bank account balances with a monthly budget and premium bank-style statement download."},
];
function escHtml(v){return String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
function seoHead(title, desc, canonical, type="website", jsonLd=null){
  return `<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escHtml(title)}</title><meta name="description" content="${escHtml(desc)}">
<link rel="canonical" href="${escHtml(canonical)}"><meta name="robots" content="index,follow">
<meta name="theme-color" content="#04070f">
<meta property="og:type" content="${type}"><meta property="og:site_name" content="Parth Vision">
<meta property="og:title" content="${escHtml(title)}"><meta property="og:description" content="${escHtml(desc)}">
<meta property="og:url" content="${escHtml(canonical)}"><meta property="og:image" content="${SITE_URL}/og-image.jpg">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${escHtml(title)}">
<meta name="twitter:description" content="${escHtml(desc)}"><meta name="twitter:image" content="${SITE_URL}/og-image.jpg">
<link rel="icon" href="/og-image.jpg" type="image/jpeg">
${jsonLd?`<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g,"\\u003c")}<\/script>`:""}`;
}
function seoPage(title, desc, canonical, body, type="website", jsonLd=null){
  return `<!DOCTYPE html><html lang="en"><head>${seoHead(title,desc,canonical,type,jsonLd)}
<style>body{margin:0;background:#04070f;color:#eef4ff;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;line-height:1.7}
main{max-width:860px;margin:0 auto;padding:28px 22px 64px}h1{font-size:clamp(30px,5vw,46px);line-height:1.15;margin:18px 0 10px}
h2{color:#e8b64c;margin:30px 0 8px}a{color:#67c7ff}.brand{font-weight:800;letter-spacing:.08em;color:#e8b64c;text-decoration:none}
.lede{color:#a7b6d3;font-size:17px}.card{background:rgba(13,24,52,.72);border:1px solid rgba(103,199,255,.18);border-radius:16px;padding:18px 20px;margin:14px 0}
.cta{display:inline-block;background:#e8b64c;color:#04070f;font-weight:800;padding:12px 22px;border-radius:999px;text-decoration:none;margin:14px 10px 0 0}
.ghost{display:inline-block;border:1px solid rgba(103,199,255,.4);padding:12px 22px;border-radius:999px;text-decoration:none;margin-top:14px}
footer{color:#a7b6d3;border-top:1px solid rgba(103,199,255,.18);margin-top:44px;padding-top:18px;font-size:14px}
li{margin:6px 0}.tag{color:#67c7ff;font-size:13px;text-transform:uppercase;letter-spacing:.06em}</style></head>
<body><main><a class="brand" href="/">PARTH VISION</a>${body}
<footer>Trade With Purpose. Build With Vision. Education and risk awareness only — not financial advice, no signals, no profit promises.
<br><a href="/">Home</a> · <a href="/learn">Learn</a> · <a href="/#markets">Live Markets</a> · <a href="/#pricing">Pricing</a></footer>
</main></body></html>`;
}
function sendHtml(res, html, status=200){
  res.writeHead(status, {"Content-Type":"text/html; charset=utf-8","Cache-Control":"public, max-age=3600"});
  res.end(html);
}
function articleHtml(article){
  return String(article||"").split(/\n\n+/).map(block=>{
    const lines=block.split("\n").filter(Boolean);
    if(!lines.length) return "";
    const head=lines[0].trim();
    const known=["What it is","How it works","Worked example","Risks and the truth","Common mistakes","Checklist"];
    if(known.includes(head)){
      const rest=lines.slice(1);
      const items=rest.filter(l=>l.trim().startsWith("- "));
      const paras=rest.filter(l=>!l.trim().startsWith("- "));
      return `<h2>${escHtml(head)}</h2>`+paras.map(l=>`<p>${escHtml(l)}</p>`).join("")
        +(items.length?`<ul>${items.map(l=>`<li>${escHtml(l.trim().slice(2))}</li>`).join("")}</ul>`:"");
    }
    return lines.map(l=>`<p>${escHtml(l)}</p>`).join("");
  }).join("");
}
let _ogImage=null;
function ogImageBuffer(){
  if(_ogImage) return _ogImage;
  try{
    const html=fs.readFileSync(path.join(ROOT,"index.html"),"utf8");
    const m=html.match(/--logo:url\("\s*data:image\/jpeg;base64,([A-Za-z0-9+/=]+)"\)/);
    if(m) _ogImage=Buffer.from(m[1],"base64");
  }catch{}
  return _ogImage;
}
function sitemapXml(){
  const today=new Date().toISOString().slice(0,10);
  const urls=[{loc:SITE_URL+"/",pri:"1.0"},{loc:SITE_URL+"/learn",pri:"0.9"}];
  for(const t of SEO_TOOLS) urls.push({loc:`${SITE_URL}/tools/${t.slug}`,pri:"0.8"});
  for(const t of LEARN_TOPICS) urls.push({loc:`${SITE_URL}/learn/${t.slug}`,pri:"0.7"});
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`
    +urls.map(u=>`<url><loc>${u.loc}</loc><lastmod>${today}</lastmod><priority>${u.pri}</priority></url>`).join("\n")
    +`\n</urlset>\n`;
}

const DEFAULT_CONFIG = {
  quarterPassName: "Quarter Pass", annualVisionName: "Annual Vision",
  quarterPassPriceUsd: 4, annualListPriceUsd: 16, annualOfferPriceUsd: 12,
  annualDiscountPct: 25, network: "BNB Smart Chain (BEP20)", token: "USDT",
};
function paymentConfig(amountUsdt, receivingAddress) {
  const addr = isEvmAddress(receivingAddress) ? receivingAddress.trim()
    : isEvmAddress(ENV_PAYMENT_ADDRESS) ? ENV_PAYMENT_ADDRESS : null;
  return {
    amountUsdt: Number(amountUsdt) > 0 ? Number(amountUsdt) : 12,
    chain: "BNB Smart Chain (BEP20)", chainId: BSC_CHAIN_ID,
    token: "USDT", tokenContract: USDT_BEP20_CONTRACT, tokenDecimals: USDT_DECIMALS,
    receivingAddress: addr, configured: Boolean(addr),
  };
}

const DEFAULT_SITE = { announcement: "", maintenanceMode: false,
  features: { journal: true, dca: true, calculators: true, learn: true, markets: true }, tickerDisabled: [] };
function siteSettings(cfg) {
  if (!cfg) return DEFAULT_SITE;
  return { announcement: cfg.announcement || "", maintenanceMode: Boolean(cfg.maintenance_mode),
    features: { ...DEFAULT_SITE.features, ...(cfg.feature_toggles || {}) },
    tickerDisabled: Array.isArray(cfg.ticker_disabled) ? cfg.ticker_disabled : [] };
}
async function configPayload() {
  if (!pool) return { ...DEFAULT_CONFIG, payment: paymentConfig(ENV_PAYMENT_AMOUNT, null), site: DEFAULT_SITE, referralRewardDays: 7 };
  const cfg = (await pool.query("SELECT * FROM app_config WHERE id=1")).rows[0] || {};
  const q = num(cfg.quarter_pass_price_usd, 4), al = num(cfg.annual_list_price_usd, 16), ao = num(cfg.annual_offer_price_usd, 12);
  return {
    quarterPassName: cfg.quarter_pass_name || "Quarter Pass",
    annualVisionName: cfg.annual_vision_name || "Annual Vision",
    quarterPassPriceUsd: q, annualListPriceUsd: al, annualOfferPriceUsd: ao,
    annualDiscountPct: discountPct(al, ao),
    network: cfg.network || DEFAULT_CONFIG.network, token: cfg.token || "USDT",
    payment: paymentConfig(ao, cfg.payment_address), site: siteSettings(cfg), referralRewardDays: Number(cfg.referral_reward_days ?? 7),
  };
}


/* ---------- Market data (public, no login) ----------
   Crypto: Kraken public API (BNB via Binance public API when reachable).
   Forex: Frankfurter (ECB daily reference rates) — honest daily rates.
   Metals/oil/indices: Stooq quote CSV when reachable, else "—".
   Optional TWELVEDATA_API_KEY env upgrades forex/metals/indices to live.
   Nothing is ever invented: failed symbols return price:null. */
const MARKET_CACHE = new Map();
async function cachedFetch(key, ttlMs, producer) {
  const hit = MARKET_CACHE.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.data;
  try {
    const data = await producer();
    MARKET_CACHE.set(key, { at: Date.now(), data });
    return data;
  } catch (err) {
    if (hit) return hit.data; /* stale-on-error */
    throw err;
  }
}
async function fetchJson(url, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { "User-Agent": "ParthVision/5.1" } });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.json();
  } finally { clearTimeout(timer); }
}
async function fetchText(url, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { "User-Agent": "ParthVision/5.1" } });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.text();
  } finally { clearTimeout(timer); }
}
const CRYPTO = [
  ["BTC","Bitcoin","XBTUSD","XXBTZUSD"],["ETH","Ethereum","ETHUSD","XETHZUSD"],
  ["XRP","XRP","XRPUSD","XXRPZUSD"],["BNB","BNB","BNBUSD","BNBUSD"],
  ["SOL","Solana","SOLUSD","SOLUSD"],["DOGE","Dogecoin","DOGEUSD","XDGUSD"],
  ["ADA","Cardano","ADAUSD","ADAUSD"],["TRX","TRON","TRXUSD","TRXUSD"],
  ["LINK","Chainlink","LINKUSD","LINKUSD"],["AVAX","Avalanche","AVAXUSD","AVAXUSD"],
];
const FOREX = ["EUR/USD","GBP/USD","USD/JPY","USD/CHF","AUD/USD","USD/CAD","NZD/USD","USD/INR"];
const OTHERS = [
  ["XAU/USD","Gold","xauusd"],["XAG/USD","Silver","xagusd"],["WTI","Crude Oil","cl.f"],
  ["US100","Nasdaq 100","^ndq"],["SPX","S&P 500","^spx"],["DXY","US Dollar Index","dx.f"],
];
async function fxRates() {
  return cachedFetch("fx", 60 * 60 * 1000, async () => {
    const latest = await fetchJson("https://api.frankfurter.app/latest?from=USD");
    const d = new Date(latest.date + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() - 4);
    const from = d.toISOString().slice(0, 10);
    let prev = null;
    try {
      const hist = await fetchJson(`https://api.frankfurter.app/${from}..${latest.date}?from=USD`);
      const dates = Object.keys(hist.rates || {}).sort();
      if (dates.length >= 2) prev = hist.rates[dates[dates.length - 2]];
    } catch { /* change stays null */ }
    return { base: "USD", date: latest.date, rates: { USD: 1, ...latest.rates }, prevRates: prev };
  });
}
function fxPrice(rates, pair) {
  const [a, b] = pair.split("/");
  if (!rates[a] || !rates[b]) return null;
  return rates[b] / rates[a];
}
async function cryptoItems() {
  return cachedFetch("ticker-crypto", 1000, async () => {
    const items = [];
    let kraken = {};
    try {
      const pairs = CRYPTO.filter((c) => c[2]).map((c) => c[2]).join(",");
      const r = await fetchJson("https://api.kraken.com/0/public/Ticker?pair=" + pairs, 5000);
      kraken = r.result || {};
    } catch { /* items fall through as unavailable */ }
    for (const [sym, name, , key] of CRYPTO) {
      const t = key ? kraken[key] : null;
      if (t && t.c && t.o) {
        const price = Number(t.c[0]), open = Number(t.o);
        items.push({ symbol: sym, name, group: "crypto", price,
          changePct: open ? ((price - open) / open) * 100 : null, source: "Kraken" });
      } else items.push({ symbol: sym, name, group: "crypto", price: null, changePct: null, source: null });
    }
    return items;
  });
}
async function tickerPayload() {
  const [crypto, rest] = await Promise.all([
    cryptoItems().catch(() => CRYPTO.map(([sym,name]) => ({ symbol:sym, name, group:"crypto", price:null, changePct:null, source:null }))),
    cachedFetch("ticker-rest", 60 * 1000, async () => {
    const items = [];
    /* Forex via Frankfurter ECB daily reference */
    let fx = null;
    try { fx = await fxRates(); } catch { /* unavailable */ }
    for (const pair of FOREX) {
      const price = fx ? fxPrice(fx.rates, pair) : null;
      const prev = fx && fx.prevRates ? fxPrice({ USD: 1, ...fx.prevRates }, pair) : null;
      items.push({ symbol: pair, name: pair, group: "forex", price,
        changePct: price && prev ? ((price - prev) / prev) * 100 : null,
        source: price ? "ECB daily reference" : null });
    }
    /* Metals / oil / indices via Stooq when reachable */
    await Promise.all(OTHERS.map(async ([sym, name, stooq]) => {
      let price = null, changePct = null, source = null;
      if (sym === "XAU/USD" || sym === "XAG/USD") {
        try {
          const g = await fetchJson("https://api.gold-api.com/price/" + (sym === "XAU/USD" ? "XAU" : "XAG"), 6000);
          if (Number(g.price) > 0) { price = Number(g.price); source = "Gold-API"; }
        } catch { /* fall through to Stooq */ }
      }
      try {
        const csv = await fetchText("https://stooq.com/q/l/?s=" + encodeURIComponent(stooq) + "&f=sd2t2ohlcv&h&e=csv", 6000);
        const line = csv.trim().split("\n")[1];
        if (line) {
          const f = line.split(",");
          const open = Number(f[3]), close = Number(f[6]);
          if (Number.isFinite(close) && close > 0 && open > 0)
            changePct = ((close - open) / open) * 100;
          if (price === null && Number.isFinite(close) && close > 0) {
            price = close; source = "Stooq";
          }
        }
      } catch { /* unavailable */ }
      items.push({ symbol: sym, name, group: "markets", price, changePct, source: price ? source : null });
    }));
    /* DXY calculated from ECB reference rates using the standard ICE basket formula. */
    if (fx && fx.rates.EUR && fx.rates.JPY && fx.rates.GBP && fx.rates.CAD && fx.rates.SEK && fx.rates.CHF) {
      const dxy = (r) => 50.14348112 * Math.pow(1/r.EUR,-0.576) * Math.pow(r.JPY,0.136) *
        Math.pow(1/r.GBP,-0.119) * Math.pow(r.CAD,0.091) * Math.pow(r.SEK,0.042) * Math.pow(r.CHF,0.036);
      const price = dxy(fx.rates);
      const prev = fx.prevRates ? dxy({ USD:1, ...fx.prevRates }) : null;
      const idx = items.findIndex((i) => i.symbol === "DXY");
      if (idx >= 0) items[idx] = { symbol:"DXY", name:"US Dollar Index", group:"markets", price,
        changePct: prev ? ((price-prev)/prev)*100 : null, source:"Calculated from ECB rates" };
    }
    return items;
    }),
  ]);
  const items = [...crypto, ...rest];
  const order = [...CRYPTO.map((c) => c[0]), ...FOREX, ...OTHERS.map((o) => o[0])];
  items.sort((a, b) => order.indexOf(a.symbol) - order.indexOf(b.symbol));
  return { updatedAt: new Date().toISOString(), items,
    note: "Crypto updates every second via Kraken. Forex uses ECB daily reference rates. Gold and silver via Gold-API; oil and indices via Stooq when available. Prices are never invented." };
}
async function calendarPayload() {
  return cachedFetch("calendar", 30 * 1000, async () => {
    const rows = await fetchJson("https://nfs.faireconomy.media/ff_calendar_thisweek.json", 10000);
    const events = (Array.isArray(rows) ? rows : []).map((e) => ({
      title: e.title || "", currency: e.country || "", date: e.date || null,
      impact: e.impact || "Low", forecast: e.forecast || "", previous: e.previous || "",
      actual: e.actual || e.actualValue || e.actual_value || e.result || e.released || e.value || e.actuals || "",
    })).filter((e) => e.date);
    return { updatedAt: new Date().toISOString(), source: "Forex Factory weekly calendar feed", events };
  });
}
async function strengthPayload() {
  return cachedFetch("strength", 60 * 1000, async () => {
    const fx = await fxRates();
    if (!fx.prevRates) return { updatedAt: new Date().toISOString(), available: false, currencies: [] };
    const prev = { USD: 1, ...fx.prevRates };
    const codes = ["USD","EUR","GBP","JPY","CHF","AUD","CAD","NZD","INR"];
    /* Basket method: average % move of each currency vs the others,
       from ECB daily reference rates (today vs previous business day). */
    const value = (rates, code) => 1 / rates[code]; /* USD per unit */
    const currencies = codes.filter((c) => fx.rates[c] && prev[c]).map((code) => {
      const moves = codes.filter((o) => o !== code && fx.rates[o] && prev[o]).map((o) => {
        const now = value(fx.rates, code) / value(fx.rates, o);
        const before = value(prev, code) / value(prev, o);
        return ((now - before) / before) * 100;
      });
      const score = moves.length ? moves.reduce((a, b) => a + b, 0) / moves.length : 0;
      return { code, score: Number(score.toFixed(3)) };
    }).sort((a, b) => b.score - a.score);
    return { updatedAt: new Date().toISOString(), available: currencies.length > 0,
      basis: "ECB daily reference rates, latest vs previous business day", date: fx.date, currencies };
  });
}



/* ---------- Free features v5.3: alerts, reminders, learn, referral ---------- */
async function fearGreedPayload() {
  return cachedFetch("fear-greed", 30*60*1000, async () => {
    const r = await fetchJson("https://api.alternative.me/fng/?limit=1", 8000);
    const d = r && Array.isArray(r.data) ? r.data[0] : null;
    if (!d || !Number.isFinite(Number(d.value))) throw new Error("Fear and greed unavailable");
    return { available:true, value:Number(d.value), label:d.value_classification||"",
      updatedAt:new Date().toISOString(), source:"Alternative.me (free)" };
  });
}
function displaySafeCurrency(b){ return /^[A-Z]{3}$/.test(String(b.currency||"").toUpperCase()) ? String(b.currency).toUpperCase() : "INR"; }
function cleanSymbol(v){ return String(v||"").trim().toUpperCase().replace(/[^A-Z0-9\/]/g,"").slice(0,20); }
/* Alert crossing semantics: an alert rings ONLY when price crosses the target
   after creation. `armed` means price is currently on the waiting side
   (below target for "above", above target for "below"). If price is already
   beyond the target at creation, the alert is NOT armed and never rings
   until price comes back to the waiting side and crosses again. */
function alertCrossing(direction, target, price, armed) {
  const beyond = direction === "below" ? price <= target : price >= target;
  if (!beyond) return { trigger: false, armed: true };
  return { trigger: Boolean(armed), armed: false };
}
function tickerItemFor(bySym, symbol) {
  return bySym[symbol] || bySym[symbol.replace("USDT","")] || bySym[symbol.replace("USD","/USD")] || null;
}
async function checkAlerts(user) {
  const r = await pool.query("SELECT * FROM price_alerts WHERE member_id=$1 ORDER BY created_at DESC LIMIT 100",[user.member_id]);
  const active = r.rows.filter(a=>a.status==="active");
  if (active.length) {
    try {
      const tick = await tickerPayload();
      const bySym = Object.fromEntries((tick.items||[]).map(i=>[i.symbol,i]));
      for (const a of active) {
        const item = tickerItemFor(bySym, a.symbol);
        if (!item || item.price===null || item.price===undefined) continue;
        const price = Number(item.price), target = Number(a.target_price);
        if (a.baseline_price === null || a.baseline_price === undefined) {
          // Legacy alert without baseline: record it now, arm by current side, never ring on this check.
          const armed = a.direction === "below" ? price > target : price < target;
          await pool.query("UPDATE price_alerts SET baseline_price=$1,armed=$2 WHERE id=$3",[price,armed,a.id]);
          a.baseline_price = price; a.armed = armed;
          continue;
        }
        const { trigger, armed } = alertCrossing(a.direction, target, price, a.armed !== false);
        if (trigger) {
          await pool.query("UPDATE price_alerts SET status='triggered',armed=FALSE,triggered_price=$1,triggered_at=NOW() WHERE id=$2",[price,a.id]);
          a.status="triggered"; a.armed=false; a.triggered_price=price; a.triggered_at=new Date().toISOString();
        } else if (armed !== (a.armed !== false)) {
          await pool.query("UPDATE price_alerts SET armed=$1 WHERE id=$2",[armed,a.id]);
          a.armed = armed;
        }
      }
    } catch { /* alerts stay active; never invent a trigger */ }
  }
  return r.rows;
}
async function grantProDays(email, days) {
  const d = Math.max(0, Math.min(365, Math.round(Number(days)||0)));
  if (!d) return;
  const cur = await pool.query("SELECT plan_expires_at FROM users WHERE email=$1",[email]);
  if (!cur.rowCount) return;
  const base = Math.max(Date.now(), cur.rows[0].plan_expires_at ? new Date(cur.rows[0].plan_expires_at).getTime() : 0);
  const expiry = new Date(base + d*86400000).toISOString();
  await pool.query("UPDATE users SET plan='ANNUAL_VISION',plan_expires_at=$2 WHERE email=$1",[email,expiry]);
}

/* ---------- Trade auto-calculation (futures + spot) ----------
   Instrument conventions (shown to the user in the form):
   - Forex majors: pip 0.0001 (JPY pairs 0.01), point = pip/10,
     standard lot = 100,000 units of base currency.
   - Gold XAUUSD: pip 0.10, point 0.01, 1 lot = 100 oz.
   - Silver XAGUSD: pip 0.01, point 0.001, 1 lot = 5,000 oz.
   - Crypto / indices / oil / anything else: points = price difference,
     P&L = price difference x quantity.
   P&L is first computed in the instrument quote currency, then converted
   to the user's selected currency with ECB reference rates when needed. */
const FIAT_CODES = ["USD","EUR","GBP","JPY","CHF","AUD","CAD","NZD","INR","CNY","HKD","SGD","AED","KRW","ZAR","BRL","MXN","THB","MYR","IDR"];
function instrumentSpec(rawSymbol, marketType) {
  const sym = String(rawSymbol || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (/^(XAUUSD|GOLD|XAUUSDT)$/.test(sym)) return { kind:"gold", pip:0.1, point:0.01, unitsPerLot:100, quote:"USD", label:"Gold: 1 pip = 0.10, 1 lot = 100 oz" };
  if (/^(XAGUSD|SILVER|XAGUSDT)$/.test(sym)) return { kind:"silver", pip:0.01, point:0.001, unitsPerLot:5000, quote:"USD", label:"Silver: 1 pip = 0.01, 1 lot = 5,000 oz" };
  const base = sym.slice(0,3), quote = sym.slice(3,6);
  if (sym.length === 6 && FIAT_CODES.includes(base) && FIAT_CODES.includes(quote)) {
    const jpy = quote === "JPY";
    return { kind:"forex", pip: jpy ? 0.01 : 0.0001, point: jpy ? 0.001 : 0.00001,
      unitsPerLot:100000, quote, label:`Forex: 1 pip = ${jpy ? "0.01" : "0.0001"}, standard lot = 100,000 ${base}` };
  }
  if (/^(US100|NAS100|USTEC|SPX500|US500|US30|GER40|UK100)$/.test(sym))
    return { kind:"index", pip:1, point:1, unitsPerLot:1, quote:"USD", label:"Index: points = price difference, P&L = points x quantity" };
  if (/^(WTI|USOIL|BRENT|XTIUSD|UKOIL)$/.test(sym))
    return { kind:"oil", pip:0.01, point:0.01, unitsPerLot:1, quote:"USD", label:"Oil: P&L = price difference x quantity" };
  const q = sym.endsWith("USDT") || sym.endsWith("USDC") ? "USD" : (FIAT_CODES.includes(quote) && sym.length > 3 ? quote : "USD");
  return { kind: marketType === "spot" ? "spot" : "crypto", pip:1, point:1, unitsPerLot:1, quote:q,
    label:"P&L = price difference x quantity" };
}
function classifyResult({ side, entry, exit, sl, tp, trailing, pnl, exitReason }) {
  const long = side !== "SELL";
  const reason = String(exitReason || "auto").toLowerCase();
  if (reason === "tp") return "TP Hit";
  if (reason === "sl") return "SL Hit";
  if (reason === "trailing") return "Trailing SL";
  if (exit !== null && entry !== null) {
    if (tp !== null && (long ? exit >= tp : exit <= tp)) return "TP Hit";
    if (trailing !== null && (long ? exit <= trailing && trailing > entry : exit >= trailing && trailing < entry)) return "Trailing SL";
    if (sl !== null && (long ? exit <= sl : exit >= sl)) return "SL Hit";
  }
  if (pnl > 0) return "Win";
  if (pnl < 0) return "Loss";
  return "Breakeven";
}
async function calculateTrade(b) {
  const marketType = b.marketType === "spot" ? "spot" : "futures";
  const side = b.side === "SELL" ? "SELL" : "BUY";
  const sign = side === "SELL" ? -1 : 1;
  const entry = num(b.entryPrice), exit = num(b.exitPrice);
  const sl = num(b.slPrice), tp = num(b.tpPrice), trailing = num(b.trailingSl);
  const rawQuantity = num(b.quantity, num(b.lotSize, marketType === "spot" ? 0 : 0.01));
  const spec = instrumentSpec(b.symbol, marketType);
  /* Legacy/forex entries sometimes stored units (e.g. EUR/USD 10000) in the
     lot field. Anything above 1000 for a lot instrument is units, not lots:
     10000 units EUR/USD = 0.10 lot. This keeps P&L sane on old entries. */
  const lotKind = ["forex","gold","silver"].includes(spec.kind);
  const interpretedUnits = lotKind && rawQuantity > 1000;
  const quantity = interpretedUnits ? rawQuantity / spec.unitsPerLot : rawQuantity;
  const units = spec.unitsPerLot * quantity;
  const selected = /^[A-Z]{3}$/.test(String(b.currency || "USD").toUpperCase())
    ? String(b.currency).toUpperCase() : "USD";
  let rates = { USD: 1 };
  try { rates = (await fxRates()).rates; } catch { /* USD-only fallback */ }
  const conv = (amountQuote) => {
    if (amountQuote === null) return null;
    if (spec.quote === selected) return amountQuote;
    const rf = rates[spec.quote], rt = rates[selected];
    if (!rf || !rt) return null;
    return amountQuote / rf * rt;
  };
  if ((spec.kind === "crypto" || spec.kind === "spot") && entry) {
    spec.pip = entry >= 100 ? 1 : entry >= 10 ? 0.01 : entry >= 1 ? 0.001 : 0.0001;
    spec.point = spec.pip / 10;
  }
  const diff = entry !== null && exit !== null ? (exit - entry) * sign : null;
  const autoPnlQuote = diff === null ? null : diff * units;
  let autoPnl = conv(autoPnlQuote);
  let currency = selected;
  if (autoPnl === null && autoPnlQuote !== null) { autoPnl = autoPnlQuote; currency = spec.quote; }
  const riskQuote = entry !== null && sl !== null ? Math.abs(entry - sl) * units : null;
  const rewardQuote = entry !== null && tp !== null ? Math.abs(tp - entry) * units : null;
  let risk = conv(riskQuote); if (risk === null) risk = riskQuote;
  let reward = conv(rewardQuote); if (reward === null) reward = rewardQuote;
  const manualPnl = b.pnl === "" || b.pnl === null || b.pnl === undefined ? null : num(b.pnl);
  const pnl = manualPnl !== null ? manualPnl : (autoPnl ?? 0);
  const result = classifyResult({ side, entry, exit, sl, tp, trailing, pnl, exitReason: b.exitReason });
  return {
    marketType, side, entry, exit, sl, tp, trailing, quantity, rawQuantity, interpretedUnits, spec, currency,
    pips: diff === null ? 0 : diff / spec.pip,
    points: diff === null ? 0 : diff / spec.point,
    pctMove: diff === null || !entry ? null : (diff / entry) * 100,
    autoPnl, pnl, pnlManual: manualPnl !== null,
    riskAmount: risk, rewardAmount: reward,
    riskReward: risk && reward ? "1:" + (reward / risk).toFixed(2) : String(b.riskReward || ""),
    result,
  };
}


/* Recalculate legacy stored trades whose quantity was units, not lots. */
async function normalizeTradeRows(rows) {
  const out = [];
  for (const row of rows || []) {
    const qty = num(row.quantity, num(row.lot_size, 0));
    const spec = instrumentSpec(row.symbol, row.market_type);
    if (["forex","gold","silver"].includes(spec.kind) && qty > 1000 && !row.pnl_manual) {
      try {
        const calc = await calculateTrade({ symbol: row.symbol, marketType: row.market_type,
          side: row.side, entryPrice: row.entry_price, exitPrice: row.exit_price,
          slPrice: row.sl_price, tpPrice: row.tp_price, trailingSl: row.trailing_sl,
          quantity: qty, currency: row.currency || "USD" });
        out.push({ ...row, quantity: calc.quantity, lot_size: calc.quantity,
          pnl: calc.pnl, auto_pnl: calc.autoPnl, risk_amount: calc.riskAmount,
          reward_amount: calc.rewardAmount, result: calc.result,
          quantity_note: qty + " units = " + calc.quantity + " lot" });
        continue;
      } catch { /* fall through with stored row */ }
    }
    out.push(row);
  }
  return out;
}

/* ---------- Spot DCA holdings (v5.17.0) ----------
   One merged holding per coin per currency. Every buy and sell is a row
   in spot_transactions (the history). Quantity, average buy price, cost
   basis and realised P/L are always derived by replaying that history
   in date order, so a backdated buy or a deleted history entry can
   never leave stale totals behind. The same API serves the website and
   the future mobile app. Buys/sells also dual-write a legacy spot row
   into trades so older surfaces (admin counts, /api/trades) stay true. */
const SPOT_USD_BASES = ["BTC","ETH","SOL","XRP","BNB","DOGE","ADA","TRX","LINK","AVAX",
  "DOT","MATIC","POL","LTC","BCH","UNI","ATOM","NEAR","APT","ARB","OP","INJ","SUI",
  "PEPE","SHIB","XAU","XAG","TON","FIL","ETC","XLM","HBAR","VET","ICP","RENDER","FET"];
function normalizeSpotSymbol(raw) {
  let sym = String(raw || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (sym.endsWith("USDT") || sym.endsWith("USDC")) sym = sym.slice(0, -4);
  else if (sym.endsWith("USD") && SPOT_USD_BASES.includes(sym.slice(0, -3))) sym = sym.slice(0, -3);
  return sym.slice(0, 20);
}
function spotCurrencyOf(v) {
  const c = String(v || "USD").trim().toUpperCase();
  return /^[A-Z]{3}$/.test(c) ? c : "USD";
}
const spotRound = (v, d = 8) => v === null || v === undefined || !Number.isFinite(Number(v))
  ? null : Number(Number(v).toFixed(d));
function spotTxView(row, replay) {
  const qty = num(row.quantity, 0), price = num(row.price, 0);
  return {
    id: row.id, symbol: row.symbol, side: row.side,
    quantity: spotRound(qty, 10), price: spotRound(price, 10),
    amount: spotRound(qty * price, 4), currency: row.currency || "USD",
    date: row.traded_at, createdAt: row.created_at,
    avgBuyPrice: replay ? spotRound(replay.avgBuyPrice, 8) : spotRound(row.avg_buy_price, 8),
    realisedPnl: row.side === "SELL"
      ? spotRound(replay ? replay.realisedPnl : row.realised_pnl, 4) : null,
    notes: row.notes || "", isFavourite: Boolean(row.is_favourite),
    source: row.source || "holding",
  };
}
/* Replay history rows (any order) into one holding. Returns the holding
   plus per-row replay facts and whether quantity ever went negative. */
function computeSpotHolding(symbol, currency, rows) {
  const sorted = [...(rows || [])].sort((a, b) => {
    const dt = new Date(a.traded_at) - new Date(b.traded_at);
    if (dt) return dt;
    const dc = new Date(a.created_at || a.traded_at) - new Date(b.created_at || b.traded_at);
    return dc || String(a.id).localeCompare(String(b.id));
  });
  let qty = 0, costBasis = 0, realised = 0, boughtQty = 0, boughtAmount = 0;
  let soldQty = 0, soldAmount = 0, buys = 0, sells = 0, wentNegative = false;
  const history = [];
  for (const row of sorted) {
    const q = num(row.quantity, 0), price = num(row.price, 0);
    const avgBefore = qty > 0 ? costBasis / qty : 0;
    let replay;
    if (row.side === "SELL") {
      const pnl = q * (price - avgBefore);
      realised += pnl; soldQty += q; soldAmount += q * price; sells++;
      qty -= q; costBasis -= q * avgBefore;
      if (qty < -1e-9) wentNegative = true;
      if (Math.abs(qty) < 1e-12) { qty = 0; costBasis = 0; }
      replay = { avgBuyPrice: avgBefore, realisedPnl: pnl };
    } else {
      qty += q; costBasis += q * price;
      boughtQty += q; boughtAmount += q * price; buys++;
      replay = { avgBuyPrice: qty > 0 ? costBasis / qty : 0, realisedPnl: null };
    }
    history.push(spotTxView(row, replay));
  }
  const avg = qty > 0 ? costBasis / qty : (boughtQty > 0 ? boughtAmount / boughtQty : 0);
  return {
    holding: {
      symbol, currency,
      quantity: spotRound(qty, 10),
      averageBuyPrice: spotRound(avg, 8),
      totalInvested: spotRound(Math.max(costBasis, 0), 4),
      totalBoughtQuantity: spotRound(boughtQty, 10),
      totalBoughtAmount: spotRound(boughtAmount, 4),
      totalSoldQuantity: spotRound(soldQty, 10),
      totalSoldAmount: spotRound(soldAmount, 4),
      realisedPnl: spotRound(realised, 4),
      buyCount: buys, sellCount: sells,
      isFavourite: sorted.some((r) => r.is_favourite),
      closed: qty <= 0 && sells > 0,
      marketPrice: null, marketPriceSource: null,
      currentValue: null, unrealisedPnl: null, unrealisedPct: null,
      history,
    },
    wentNegative,
  };
}
async function fetchSpotRows(memberId) {
  const r = await pool.query(
    "SELECT * FROM spot_transactions WHERE member_id=$1 ORDER BY traded_at ASC, created_at ASC",
    [memberId]);
  return r.rows;
}
async function enrichSpotHoldings(holdings) {
  if (!holdings.length) return { holdings, priceUpdatedAt: null };
  let tick = null, rates = { USD: 1 };
  try { tick = await tickerPayload(); } catch { /* prices stay null, never invented */ }
  try { rates = (await fxRates()).rates || rates; } catch { /* USD only */ }
  const bySym = Object.fromEntries(((tick && tick.items) || []).map((i) => [i.symbol, i]));
  for (const h of holdings) {
    const item = tickerItemFor(bySym, h.symbol) || bySym[h.symbol + "/USD"] || null;
    if (!item || !(Number(item.price) > 0)) continue;
    const rate = rates[h.currency];
    if (!rate) continue;
    const marketPrice = Number(item.price) * rate; /* ticker prices are USD */
    h.marketPrice = spotRound(marketPrice, 8);
    h.marketPriceSource = item.source || "Market feed";
    if (h.quantity > 0) {
      h.currentValue = spotRound(h.quantity * marketPrice, 4);
      h.unrealisedPnl = spotRound(h.currentValue - h.totalInvested, 4);
      h.unrealisedPct = h.totalInvested > 0
        ? spotRound((h.unrealisedPnl / h.totalInvested) * 100, 4) : null;
    }
  }
  return { holdings, priceUpdatedAt: tick ? tick.updatedAt : null };
}
async function getSpotHoldings(memberId) {
  await backfillSpotTransactions(memberId);
  const rows = await fetchSpotRows(memberId);
  const groups = new Map();
  for (const row of rows) {
    const key = row.symbol + "|" + (row.currency || "USD");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const holdings = [...groups.entries()].map(([key, list]) => {
    const [symbol, currency] = key.split("|");
    return computeSpotHolding(symbol, currency, list).holding;
  }).sort((a, b) => (b.totalInvested || 0) - (a.totalInvested || 0) || a.symbol.localeCompare(b.symbol));
  const { priceUpdatedAt } = await enrichSpotHoldings(holdings);
  const totalsByCurrency = {};
  for (const h of holdings) {
    const t = totalsByCurrency[h.currency] = totalsByCurrency[h.currency] ||
      { currency: h.currency, totalInvested: 0, currentValue: 0, unrealisedPnl: 0,
        realisedPnl: 0, pricedHoldings: 0, holdings: 0 };
    t.holdings++;
    t.totalInvested += h.totalInvested || 0;
    t.realisedPnl += h.realisedPnl || 0;
    if (h.currentValue !== null) {
      t.currentValue += h.currentValue; t.unrealisedPnl += h.unrealisedPnl || 0; t.pricedHoldings++;
    }
  }
  for (const t of Object.values(totalsByCurrency)) {
    t.totalInvested = spotRound(t.totalInvested, 4);
    t.realisedPnl = spotRound(t.realisedPnl, 4);
    t.currentValue = t.pricedHoldings ? spotRound(t.currentValue, 4) : null;
    t.unrealisedPnl = t.pricedHoldings ? spotRound(t.unrealisedPnl, 4) : null;
  }
  return { holdings, totalsByCurrency, priceUpdatedAt };
}
/* Additive migration: legacy spot rows in trades become buy/sell history.
   Idempotent through source_trade_id. Runs at startup for everyone and
   lazily per member, so a spot row written by an older client is picked
   up on the next holdings read. Nothing is deleted or rewritten. */
async function backfillSpotTransactions(memberId, excludeTradeId) {
  if (!pool) return 0;
  const linked = new Set((await pool.query(
    "SELECT source_trade_id FROM spot_transactions WHERE source_trade_id IS NOT NULL"))
    .rows.map((r) => String(r.source_trade_id)));
  const all = memberId
    ? await pool.query(
        "SELECT * FROM trades WHERE market_type='spot' AND member_id=$1 ORDER BY traded_at ASC, created_at ASC",
        [memberId])
    : await pool.query(
        "SELECT * FROM trades WHERE market_type='spot' ORDER BY traded_at ASC, created_at ASC");
  const r = { rows: all.rows.filter((t) =>
    !linked.has(String(t.id)) && String(t.id) !== String(excludeTradeId || "")) };
  let added = 0;
  for (const t of r.rows) {
    const symbol = normalizeSpotSymbol(t.symbol);
    const qty = num(t.quantity, num(t.lot_size, 0));
    const side = t.side === "SELL" ? "SELL" : "BUY";
    const price = side === "SELL"
      ? num(t.exit_price, num(t.entry_price, 0)) : num(t.entry_price, 0);
    if (!symbol || !(qty > 0) || !(price > 0)) continue;
    await pool.query(
      `INSERT INTO spot_transactions
         (id,member_id,symbol,side,quantity,price,currency,notes,is_favourite,source,source_trade_id,traded_at,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'legacy_trade',$10,$11,$12)
       ON CONFLICT (source_trade_id) DO NOTHING`,
      [crypto.randomUUID(), t.member_id, symbol, side, qty, price,
       instrumentSpec(t.symbol, "spot").quote, String(t.notes || "").slice(0, 400),
       Boolean(t.is_favourite), t.id, t.traded_at || t.created_at || new Date(),
       t.created_at || t.traded_at || new Date()]);
    added++;
  }
  return added;
}
/* Record one buy or sell. Validates against the replayed holding, then
   writes the history row plus a dual-write legacy spot trade row.
   Returns { holding, transaction } or { error, status, code }. */
async function recordSpotTransaction(user, input) {
  const side = input.side === "SELL" ? "SELL" : "BUY";
  const symbol = normalizeSpotSymbol(input.symbol);
  const currency = spotCurrencyOf(input.currency);
  const quantity = num(input.quantity, 0), price = num(input.price, 0);
  if (!symbol) return { status: 400, error: "Coin / symbol is required." };
  if (!(quantity > 0)) return { status: 400, error: "Quantity must be above zero." };
  if (!(price > 0)) return { status: 400, error: (side === "SELL" ? "Sell" : "Buy") + " price must be above zero." };
  const when = input.date ? new Date(input.date) : new Date();
  if (Number.isNaN(when.getTime())) return { status: 400, error: "Please enter a valid date." };
  await backfillSpotTransactions(user.member_id, input.existingTradeId);
  const rows = (await fetchSpotRows(user.member_id))
    .filter((r) => r.symbol === symbol && (r.currency || "USD") === currency);
  const before = computeSpotHolding(symbol, currency, rows).holding;
  if (side === "SELL") {
    if (!rows.length || before.quantity <= 0)
      return { status: 400, code: "NO_HOLDING",
        error: "You do not hold any " + symbol + " yet. Add a buy first, then sell from the holding." };
    if (quantity > before.quantity + 1e-9)
      return { status: 400, code: "SELL_QTY_EXCEEDS_HOLDING",
        error: "You hold " + before.quantity + " " + symbol + ". Sell quantity cannot be more than your holding." };
  }
  const txId = crypto.randomUUID(), tradeId = input.existingTradeId || crypto.randomUUID();
  const avgBefore = before.quantity > 0 ? before.averageBuyPrice : 0;
  const realised = side === "SELL" ? quantity * (price - avgBefore) : null;
  /* A backdated sell must not make the replay negative at any point. */
  const candidate = { id: txId, symbol, side, quantity, price, currency,
    notes: String(input.notes || "").slice(0, 400),
    is_favourite: Boolean(input.isFavourite),
    source: input.source || "holding", traded_at: when, created_at: new Date() };
  if (computeSpotHolding(symbol, currency, [...rows, candidate]).wentNegative)
    return { status: 400, code: "SELL_QTY_EXCEEDS_HOLDING",
      error: "On that date your " + symbol + " holding was smaller than this sell quantity. Check the date or quantity." };
  await pool.query(
    `INSERT INTO spot_transactions
       (id,member_id,symbol,side,quantity,price,currency,realised_pnl,avg_buy_price,notes,is_favourite,source,source_trade_id,traded_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [txId, user.member_id, symbol, side, quantity, price, currency,
     realised === null ? null : spotRound(realised, 4),
     side === "SELL" ? spotRound(avgBefore, 8) : null,
     candidate.notes, candidate.is_favourite, candidate.source, tradeId, when]);
  if (!input.skipTradeRow) {
    const pct = side === "SELL" && avgBefore > 0 ? ((price - avgBefore) / avgBefore) * 100 : null;
    await pool.query(
      `INSERT INTO trades (id,member_id,symbol,side,mindset,entry_price,exit_price,lot_size,pips,points,pnl,auto_pnl,pnl_manual,pct_move,result,notes,traded_at,market_type,currency,quantity,is_favourite)
       VALUES ($1,$2,$3,$4,'Calm / Disciplined',$5,$6,$7,0,0,$8,$8,FALSE,$9,$10,$11,$12,'spot',$13,$7,$14)`,
      [tradeId, user.member_id, symbol, side,
       side === "SELL" ? avgBefore : price,
       side === "SELL" ? price : null,
       quantity, realised === null ? 0 : spotRound(realised, 4),
       pct === null ? null : spotRound(pct, 4),
       side === "SELL" ? (realised > 0 ? "Win" : realised < 0 ? "Loss" : "Breakeven") : "Breakeven",
       candidate.notes, when, currency, candidate.is_favourite]);
  }
  const after = (await getSpotHoldings(user.member_id)).holdings
    .find((h) => h.symbol === symbol && h.currency === currency);
  const transaction = after ? after.history.find((h) => h.id === txId) : null;
  return { holding: after, transaction, tradeId };
}

const LEARN_TOPICS = [{"slug": "risk-management-and-position-size", "title": "Risk Management and Position Size", "category": "Trading Basics", "description": "How to decide how much to risk on one trade before you enter, so one loss cannot damage your whole account.", "difficulty": "Beginner", "tags": ["risk management", "position size", "capital protection"], "reading_minutes": 3, "planned_video": "Reel 10 / Long 1", "article": "What it is\nRisk management means deciding, before any trade, the maximum money you are willing to lose if the idea is wrong. Position size is the quantity you buy or sell to keep that loss inside your limit. It is the main skill that separates a planned process from gambling on direction.\n\nHow it works\nFirst choose a risk percentage, commonly a small fraction of the account for beginners. Multiply account size by that percentage to get money risk. Then measure the distance from entry to stop loss. Divide money risk by that distance, adjusting for the contract or lot value, to get position size. If the stop is wider, size must become smaller; the money risk stays the same.\n\nWorked example\nExample only: Account is $1,000 and risk is 1%, so money risk is $10. Entry is $100 and stop loss is $98, a $2 distance. Position size is $10 divided by $2, equal to 5 units. If price hits the stop, loss is about $10 before fees and slippage, not a random larger amount.\n\nRisks and the truth\nPosition sizing does not make a bad strategy profitable, and it does not remove loss. Gaps, slippage, fees and sudden news can make the actual loss bigger than planned. The truth is simple: small, controlled losses keep you in the game long enough to learn and improve.\n\nCommon mistakes\n- Risking a fixed lot size on every trade regardless of stop distance\n- Increasing size after a loss to recover quickly\n- Ignoring fees, spread and slippage in the risk calculation\n\nChecklist\n- Write account size and risk percentage before entry\n- Calculate size from stop distance, not from confidence\n- Reduce size when volatility or news risk is high\n\nSources to verify: SEBI investor education material on risk; US CFTC customer advisories on leverage and loss risk."}, {"slug": "stop-loss-take-profit-and-risk-reward", "title": "Stop Loss, Take Profit and Risk-Reward", "category": "Trading Basics", "description": "What stop loss, take profit and risk-reward ratio really mean, and why the ratio alone never guarantees a result.", "difficulty": "Beginner", "tags": ["stop loss", "take profit", "risk-reward"], "reading_minutes": 3, "planned_video": "Reel 34", "article": "What it is\nA stop loss is a pre-decided exit price where a trade idea is treated as wrong. A take profit is a pre-decided exit where gains are booked. Risk-reward compares the distance to the stop with the distance to the target, for example risking $1 to aim for $2.\n\nHow it works\nPlace the stop where the trade logic fails, such as beyond a key level, not where the loss merely feels comfortable. Place the target where price may realistically reach, such as a previous high or low. Then divide reward distance by risk distance. If the ratio is poor, skip the trade or wait for a better entry instead of forcing it.\n\nWorked example\nExample only: Entry is $50, stop loss is $48 and target is $54. Risk is $2 per unit and reward is $4 per unit, so risk-reward is 1:2. With 10 units, planned loss is $20 and planned gain is $40, before spread, fees and slippage. This is arithmetic, not a promise that price will reach $54.\n\nRisks and the truth\nA good ratio with a very low win rate can still lose money, and a modest ratio with a high win rate can work. Stops can also be slipped through during fast moves. Never move a stop further away just to avoid accepting a planned loss.\n\nCommon mistakes\n- Setting targets with no chart reason behind them\n- Moving the stop loss away when price approaches it\n- Judging a strategy by ratio alone and ignoring win rate\n\nChecklist\n- Define entry, stop and target before placing the order\n- Check the ratio and skip poor setups\n- Record the planned and actual result in your journal\n\nSources to verify: Exchange and broker education pages on order types; SEBI investor education material on trading risk."}, {"slug": "candlesticks-and-trend-basics", "title": "Candlesticks and Trend Basics", "category": "Trading Basics", "description": "How to read a candlestick and identify uptrend, downtrend and sideways movement without overcomplicating the chart.", "difficulty": "Beginner", "tags": ["candlesticks", "trend", "chart basics"], "reading_minutes": 3, "planned_video": "New short + long video needed", "article": "What it is\nA candlestick shows four prices for one time period: open, high, low and close. The body is between open and close, and the wicks show how far price travelled. A trend is the general direction of price over many candles, not the colour of one candle.\n\nHow it works\nIn an uptrend, price generally makes higher highs and higher lows. In a downtrend, it makes lower highs and lower lows. In a sideways market, highs and lows stay inside a range. Beginners should first name the trend on a higher timeframe, then look at smaller candles only for timing, instead of reacting to every candle.\n\nWorked example\nExample only: On a daily chart, price rises from $80 to $90, pulls back to $85, then rises to $98. Highs and lows are both rising, so the daily trend is up. A single red candle during the pullback does not change that trend by itself. This describes structure only; it does not predict the next move.\n\nRisks and the truth\nCandlestick names and patterns do not predict the future with certainty. The same pattern works differently in a trend, in a range and during major news. Treat candles as information about buyer and seller pressure, never as a signal to buy or sell blindly.\n\nCommon mistakes\n- Trading every named pattern without checking the trend\n- Using a one-minute chart while ignoring the daily direction\n- Calling one strong candle a trend reversal\n\nChecklist\n- Mark higher highs and lows, or lower highs and lows\n- Decide trend, range or unclear before any entry\n- Wait for confirmation instead of chasing one candle\n\nSources to verify: Exchange education material on chart types; SEBI investor education material on technical analysis limits."}, {"slug": "support-resistance-and-false-breakouts", "title": "Support, Resistance and False Breakouts", "category": "Trading Basics", "description": "Why price often reacts near old highs and lows, and how false breakouts trap traders who chase every move.", "difficulty": "Intermediate", "tags": ["support", "resistance", "breakout"], "reading_minutes": 3, "planned_video": "New short + long video needed", "article": "What it is\nSupport is a price area where falls have stopped before, and resistance is an area where rises have stopped before. They are zones, not exact lines. A false breakout happens when price moves beyond a zone briefly, attracts buyers or sellers, then returns back inside.\n\nHow it works\nMark zones where price reversed more than once or spent significant time. When price approaches a zone, watch behaviour: rejection, slow acceptance beyond it, or a retest. Many traders wait for a candle close beyond the zone and a successful retest instead of entering on the first spike, because spikes often reverse quickly.\n\nWorked example\nExample only: Price was rejected near $120 three times, making it resistance. It spikes to $122 during news, then closes back at $118. A trader who bought the spike at $122 with a stop at $119 risks $3 per unit on a move that never accepted above resistance. Waiting for a close and retest would have avoided that entry.\n\nRisks and the truth\nSupport and resistance do not hold forever, and strong news can break any level. Drawing too many lines creates confusion and false confidence. A level is useful only when it changes your plan: entry, stop, target or the decision to stay out.\n\nCommon mistakes\n- Treating a level as an exact single price\n- Buying the first spike through resistance without confirmation\n- Drawing lines until every price looks important\n\nChecklist\n- Mark only clear, repeated reaction zones\n- Wait for close and retest after a breakout\n- Plan the invalidation point before entering\n\nSources to verify: Exchange education material on market structure; CFTC advisories on volatile market conditions."}, {"slug": "trading-journal-and-expectancy", "title": "Trading Journal and Expectancy", "category": "Trading Basics", "description": "How a trading journal turns opinions into numbers, and how expectancy shows whether a method has any edge.", "difficulty": "Intermediate", "tags": ["trading journal", "expectancy", "performance"], "reading_minutes": 3, "planned_video": "Reel 9 / Reel 13", "article": "What it is\nA trading journal is a record of every trade: setup, entry, stop, target, size, result, fees and the reason for taking it. Expectancy is the average result per trade after wins, losses and costs. Together they show whether a method is actually working.\n\nHow it works\nRecord trades the same day, including mistakes and emotions, not only profitable trades. After a meaningful sample, calculate win rate, average win and average loss. Expectancy equals win rate multiplied by average win, minus loss rate multiplied by average loss. Review by setup and time of day to find what to keep and what to stop.\n\nWorked example\nExample only: From 100 trades, 40 win an average of $30 and 60 lose an average of $15. Expectancy is 0.40 times $30 minus 0.60 times $15, which is $12 minus $9, equal to $3 per trade before extra costs. A small sample of five trades would not prove the same thing.\n\nRisks and the truth\nA positive past expectancy does not guarantee future profit, because markets and behaviour change. A journal filled only with winning screenshots is marketing, not data. Honest records often reveal overtrading, revenge trading and rule-breaking as the real problem.\n\nCommon mistakes\n- Recording only winning trades and deleting losses\n- Changing strategy after every two or three trades\n- Ignoring fees and funding costs in results\n\nChecklist\n- Log every trade with setup, risk and result\n- Review at least 50 to 100 trades before judging a method\n- Write one improvement rule after each weekly review\n\nSources to verify: SEBI investor education material on record keeping; exchange performance-reporting guidance."}, {"slug": "bitcoin-and-crypto-basics", "title": "Bitcoin and Crypto Basics", "category": "Crypto", "description": "What Bitcoin and crypto assets are, how supply and demand move price, and what beginners must understand before buying.", "difficulty": "Beginner", "tags": ["bitcoin", "crypto basics", "blockchain"], "reading_minutes": 3, "planned_video": "Long 2", "article": "What it is\nBitcoin is a digital asset recorded on a public blockchain, a shared ledger maintained by a network instead of one company. Other crypto assets may be currencies, platform tokens or application tokens, each with different supply rules, uses and risks. Buying crypto is not the same as buying a share in a company.\n\nHow it works\nPrice moves mainly through supply and demand on exchanges: more aggressive buying than selling pushes price up, and the reverse pushes it down. Bitcoin supply issuance is limited by its protocol rules, but limited supply does not guarantee a higher price. Always check what the asset does, its total supply, liquidity and who controls it.\n\nWorked example\nExample only: If an asset trades at $100 and rises to $120, that is a 20% rise. A $50 purchase at $100 buys 0.5 units, worth $60 at $120 before fees. If price falls to $80 instead, the same holding is worth $40. Both directions must be planned before buying.\n\nRisks and the truth\nCrypto prices can fall sharply in hours, projects can fail, and regulation differs by country. Past rallies prove nothing about the future. Never buy only because a coin is trending on social media or because someone promised fixed returns from it.\n\nCommon mistakes\n- Buying a coin without knowing its supply or purpose\n- Confusing a token with ownership of a company\n- Investing money needed for near-term expenses\n\nChecklist\n- Read the project documents and supply schedule\n- Check liquidity and exchange listing quality\n- Start with an amount whose full loss you can bear\n\nSources to verify: US SEC and CFTC investor alerts on crypto assets; RBI public statements on virtual digital assets."}, {"slug": "spot-dca-and-average-price", "title": "Spot, DCA and Average Price", "category": "Crypto", "description": "How spot buying and dollar-cost averaging work, how average price is calculated, and where DCA cannot protect you.", "difficulty": "Beginner", "tags": ["spot", "DCA", "average price"], "reading_minutes": 3, "planned_video": "Reel 53", "article": "What it is\nSpot buying means purchasing the actual asset for immediate ownership, without leverage. DCA, or dollar-cost averaging, means buying a fixed amount at regular intervals instead of one lump sum. Your average price is total money spent divided by total units received.\n\nHow it works\nDCA reduces the pressure of timing one perfect entry, because some purchases happen at higher prices and some at lower prices. It works only with a fixed schedule and amount decided in advance. Keep a record of each buy, fees included, so the true average price is known rather than guessed from memory.\n\nWorked example\nExample only: You buy $100 at $50, receiving 2 units, then $100 at $25, receiving 4 units. Total spent is $200 for 6 units, so average price is about $33.33 before fees. Price must rise above that level, after selling fees, for the position to show a profit.\n\nRisks and the truth\nDCA does not turn a weak or fraudulent asset into a good one, and averaging down forever can concentrate too much money in one falling coin. Set a maximum total allocation first. If the reason for holding disappears, continuing to buy is not discipline.\n\nCommon mistakes\n- Averaging down without any maximum allocation limit\n- Forgetting fees when calculating average price\n- Using DCA as an excuse to never review the asset\n\nChecklist\n- Fix amount, interval and maximum total allocation\n- Track total spent and total units after every buy\n- Review the asset thesis at set intervals\n\nSources to verify: Exchange spot-trading documentation; SEBI investor education material on systematic investing concepts."}, {"slug": "stablecoins-and-depeg-risk", "title": "Stablecoins and Depeg Risk", "category": "Crypto", "description": "What stablecoins are, how they try to hold a fixed value, and why a depeg can cause sudden losses.", "difficulty": "Intermediate", "tags": ["stablecoin", "depeg", "USDT"], "reading_minutes": 3, "planned_video": "Reel 11", "article": "What it is\nA stablecoin is a crypto token designed to track a reference value, usually one US dollar. Issuers claim backing from reserves such as cash and short-term government securities, or in some designs from other crypto collateral. Designed to be stable is not the same as guaranteed stable.\n\nHow it works\nWhen market price rises above $1, arbitrageurs can create or buy cheaper supply and sell it; when it falls below $1, redemption should pull it back. This mechanism depends on reserve quality, redemption access and trust. During panic, selling pressure can push price below $1, which is called a depeg.\n\nWorked example\nExample only: You hold 1,000 stablecoins bought near $1 each, expecting about $1,000 of value. In a depeg to $0.90, market value becomes about $900. If it recovers to $1, value returns; if the issuer fails, recovery may be partial or zero. The $100 difference is the depeg risk in action.\n\nRisks and the truth\nStablecoins are not bank deposits and usually carry no government deposit insurance. Reserve reports vary in quality and frequency. Keeping your entire trading capital in one stablecoin on one exchange concentrates issuer, exchange and regulatory risk in one place.\n\nCommon mistakes\n- Treating every stablecoin as equal to cash in a bank\n- Ignoring reserve reports and redemption rules\n- Holding all funds in one coin on one platform\n\nChecklist\n- Check issuer, reserves and attestation reports\n- Split holdings across safer storage options\n- Keep emergency money outside crypto entirely\n\nSources to verify: US Federal Reserve and Treasury material on stablecoins; issuer reserve attestation reports."}, {"slug": "crypto-futures-leverage-and-funding-rate", "title": "Crypto Futures, Leverage and Funding Rate", "category": "Crypto", "description": "How crypto futures and leverage magnify both gains and losses, and why funding rate is a real recurring cost.", "difficulty": "Intermediate", "tags": ["futures", "leverage", "funding rate"], "reading_minutes": 4, "planned_video": "Reel 4 / Reel 14", "article": "What it is\nCrypto futures let you take a position on price movement without owning the coin, including betting on a fall. Leverage lets a small margin control a larger position. Funding rate is a periodic payment between long and short traders that keeps perpetual futures prices close to spot price.\n\nHow it works\nWith 10x leverage, a $100 margin controls a $1,000 position. A 1% price move changes position value by about $10, which is 10% of margin. Funding is charged or received at set intervals, often every eight hours, based on position size and the current rate. Liquidation closes the position when margin is nearly exhausted.\n\nWorked example\nExample only: Example only: margin is $100 at 10x, so position size is $1,000. If price moves 5% against you, loss is about $50, half the margin, before fees and funding. A move of roughly 10% against the position can wipe out the margin and trigger liquidation, depending on exchange rules.\n\nRisks and the truth\nLeverage does not improve a strategy; it only magnifies outcomes and speeds up liquidation. Funding costs quietly eat returns during long holds. Most beginners should master spot and risk sizing first, and anyone using futures must understand liquidation price before entry.\n\nCommon mistakes\n- Choosing leverage from confidence instead of stop distance\n- Ignoring funding rate on positions held for days\n- Adding margin to a losing trade without a plan\n\nChecklist\n- Calculate liquidation price before entering\n- Use low leverage or none while learning\n- Include fees and funding in every result\n\nSources to verify: CFTC advisories on leveraged crypto trading; exchange futures and funding-rate documentation."}, {"slug": "wallet-safety-seed-phrase-and-scams", "title": "Wallet Safety, Seed Phrase and Scams", "category": "Crypto", "description": "How wallets and seed phrases work, and the simple rules that prevent most crypto theft and scams.", "difficulty": "Beginner", "tags": ["wallet", "seed phrase", "security"], "reading_minutes": 3, "planned_video": "New short + long video needed", "article": "What it is\nA crypto wallet stores the private keys that control your assets; the coins themselves live on the blockchain. A seed phrase, usually 12 or 24 words, can recreate those keys on any device. Anyone who gets the seed phrase can take everything, with no bank to reverse it.\n\nHow it works\nHot wallets stay connected to the internet and suit small, active amounts. Hardware wallets keep keys offline and suit long-term storage. Write the seed phrase on paper or metal, store it privately in more than one safe place, and never type it into a website, form or chat. Legitimate support teams never ask for it.\n\nWorked example\nExample only: If a wallet holds $2,000 and the seed phrase is photographed and uploaded to cloud storage, one hacked account can expose the full $2,000. Moving only $100 to a hot wallet for daily use limits online exposure to $100 while the rest stays in cold storage. Security is mostly about limiting what can be reached.\n\nRisks and the truth\nMost crypto losses come from phishing links, fake support accounts, guaranteed-return schemes and copied wallet apps, not from breaking blockchain cryptography. Transactions are usually irreversible. Slow down whenever someone creates urgency around sending funds or sharing words.\n\nCommon mistakes\n- Storing the seed phrase in screenshots or cloud notes\n- Entering seed words on a website to verify a wallet\n- Trusting direct messages offering recovery or profit help\n\nChecklist\n- Keep seed phrase offline and never share it\n- Verify app and website addresses from official sources\n- Use a hardware wallet for long-term holdings\n\nSources to verify: US FTC and CISA guidance on phishing and account security; hardware wallet manufacturer documentation."}, {"slug": "forex-basics-pairs-pip-and-lot", "title": "Forex Basics: Pairs, Pip and Lot", "category": "Forex & Gold", "description": "How currency pairs are quoted, what a pip measures, and how lot size decides the money value of each move.", "difficulty": "Beginner", "tags": ["forex", "pip", "lot size"], "reading_minutes": 3, "planned_video": "Long 5", "article": "What it is\nForex trades one currency against another as a pair, such as EUR/USD. The first currency is the base and the second is the quote, so the price shows how many US dollars one euro costs. A pip is the standard small unit of price movement, usually the fourth decimal place.\n\nHow it works\nLot size decides how much each pip is worth. A standard lot is 100,000 units, a mini lot is 10,000 and a micro lot is 1,000. For pairs quoted in US dollars, one pip on a standard lot is about $10, on a mini lot about $1 and on a micro lot about $0.10. Always confirm pip value on your platform.\n\nWorked example\nExample only: EUR/USD moves from 1.1000 to 1.1010, a rise of 10 pips. On a mini lot worth about $1 per pip, that move equals about $10 before spread and swap. The same 10 pips on a standard lot equals about $100, showing why lot size, not prediction alone, controls risk.\n\nRisks and the truth\nForex is leveraged, so small moves can create large losses, and many retail traders lose money. Spreads widen during news, and unregulated brokers add counterparty risk. Learn pip value and size with practice trades before risking real capital.\n\nCommon mistakes\n- Trading a standard lot because the account allows it\n- Not knowing the pip value of the chosen pair\n- Ignoring spread when planning a short-term trade\n\nChecklist\n- Confirm pip value for every pair and lot size\n- Start with micro lots while learning\n- Check broker regulation in your country\n\nSources to verify: US CFTC and NFA forex investor advisories; central bank currency education material."}, {"slug": "gold-xauusd-lot-size-truth", "title": "Gold (XAUUSD) Lot Size Truth", "category": "Forex & Gold", "description": "Why gold moves punish oversized lots, and how to calculate XAUUSD position size from stop distance.", "difficulty": "Intermediate", "tags": ["gold", "XAUUSD", "lot size"], "reading_minutes": 3, "planned_video": "Reel 12 / Long 3", "article": "What it is\nXAUUSD is the price of one troy ounce of gold in US dollars. On most platforms, one standard lot of gold equals 100 ounces, so a $1 move in gold price changes a one-lot position by about $100. That contract size is why gold feels fast and dangerous with big lots.\n\nHow it works\nCalculate size from risk, not habit. Decide money risk, measure stop distance in dollars of gold price, then divide. Because each 0.01 lot is one ounce, a $1 move on 0.01 lot is about $1. Wider stops need smaller lots. During CPI, FOMC and other major news, gold can move many dollars in minutes and spreads can widen sharply.\n\nWorked example\nExample only: Account is $1,000 and risk is 1%, so risk is $10. Entry is $2,300 with a stop at $2,290, a $10 distance. A 0.01 lot loses about $10 over that distance, so 0.01 lot fits the plan. A 0.10 lot would risk about $100, which is 10% of the account on one trade.\n\nRisks and the truth\nGold rewards patience and punishes oversized positions. A correct direction with excessive size can still end in a margin call during a normal pullback. There is no lot size that is safe for every account; safety comes from the risk calculation.\n\nCommon mistakes\n- Using the same gold lot size on every account balance\n- Placing stops too tight for gold volatility\n- Trading full size during major US news releases\n\nChecklist\n- Confirm contract size on your broker platform\n- Divide money risk by stop distance for size\n- Reduce size or stay out during major news\n\nSources to verify: CME Group gold contract specifications; CFTC advisories on leveraged commodity trading."}, {"slug": "spread-swap-and-hidden-costs", "title": "Spread, Swap and Hidden Costs", "category": "Forex & Gold", "description": "The trading costs beyond commission: spread, swap, slippage and funding, and how they change real results.", "difficulty": "Beginner", "tags": ["spread", "swap", "trading costs"], "reading_minutes": 3, "planned_video": "Reel 5", "article": "What it is\nSpread is the difference between buy and sell price, paid the moment you enter. Swap, or rollover, is the overnight interest adjustment for holding a forex or gold position past the daily cutoff. Slippage is the difference between expected and actual fill price, common in fast markets.\n\nHow it works\nCosts compound with frequency. A scalper paying spread fifty times a day needs a much bigger edge than a swing trader paying it twice a week. Swap can be a cost or a small credit depending on direction and interest-rate difference, and it is often tripled on one weekday to cover the weekend. Check the contract specification before holding overnight.\n\nWorked example\nExample only: A trade aims for a $30 gain but pays $4 spread, $3 commission and $2 negative swap, leaving $21 before slippage. If the same trade loses, the planned $20 loss becomes about $29 after those costs. Ignoring costs makes a backtest look better than live trading will feel.\n\nRisks and the truth\nBrokers advertise low spreads that may apply only in calm conditions. During news, spreads and slippage can multiply. Any strategy that only works before costs is not a working strategy, and high-frequency trading multiplies this problem.\n\nCommon mistakes\n- Backtesting without spread, commission or swap\n- Holding positions overnight without checking swap\n- Trading during news without expecting wider spreads\n\nChecklist\n- Read the contract specification for each instrument\n- Include all costs in journal results\n- Compare total cost, not headline spread alone\n\nSources to verify: Broker contract specifications; CFTC and NFA material on forex trading costs."}, {"slug": "news-trading-cpi-nfp-and-fomc", "title": "News Trading: CPI, NFP and FOMC", "category": "Forex & Gold", "description": "What CPI, NFP and FOMC releases measure, why markets jump on them, and how to respect news risk.", "difficulty": "Intermediate", "tags": ["CPI", "NFP", "FOMC"], "reading_minutes": 4, "planned_video": "Reel 15 / Reel 61", "article": "What it is\nCPI measures consumer price inflation, NFP reports US job creation outside farming, and the FOMC is the Federal Reserve committee that sets US interest-rate policy. These releases change expectations about rates, the dollar and gold, so markets often move sharply within seconds.\n\nHow it works\nMarkets react less to the headline number and more to the surprise versus forecast, plus revisions and guidance. A strong inflation print can push rate expectations up, supporting the dollar and pressuring gold, but positioning can reverse the first move. Spreads widen and slippage increases exactly when beginners most want to click.\n\nWorked example\nExample only: Gold trades at $2,300 before CPI. Inflation prints higher than forecast and gold drops to $2,282 within a minute, an $18 move. On a 0.05 lot position, that is about $90 of movement before slippage. A stop placed $5 away may fill far beyond its level in such conditions.\n\nRisks and the truth\nNews trading is not free money from a calendar. The first spike frequently reverses, and execution quality is at its worst. Many disciplined traders reduce size, widen planned risk honestly, or simply wait until spreads normalise after the release.\n\nCommon mistakes\n- Entering seconds before a release with full size\n- Assuming the first spike shows the final direction\n- Using tight stops during maximum volatility\n\nChecklist\n- Check the economic calendar before every session\n- Reduce size or stand aside for major releases\n- Wait for spreads to normalise before judging direction\n\nSources to verify: US Bureau of Labor Statistics release pages; Federal Reserve FOMC statements and calendars."}, {"slug": "forex-sessions-and-currency-strength", "title": "Forex Sessions and Currency Strength", "category": "Forex & Gold", "description": "How Asian, London and New York sessions change volatility, and how currency strength adds context to pair selection.", "difficulty": "Intermediate", "tags": ["sessions", "currency strength", "volatility"], "reading_minutes": 3, "planned_video": "Long 5 / New short needed", "article": "What it is\nForex trades around the clock on weekdays, but activity concentrates in regional sessions. The Asian session is often quieter for dollar pairs, London brings heavy volume, and the London-New York overlap is usually the most active period. Session timing affects spread, range and breakout quality.\n\nHow it works\nCurrency strength compares how one currency performs against several others at the same time. If the dollar is rising against the euro, pound and yen together, dollar strength is broad rather than pair-specific. Traders use this context to avoid fighting a strong currency with a weak one, while still needing entry, stop and risk rules.\n\nWorked example\nExample only: During a quiet Asian session, EUR/USD moves 15 pips in three hours. In the London-New York overlap it moves 55 pips in one hour after US data. The same $10 risk with a 10-pip stop needs a smaller lot than with a 30-pip stop, so session volatility must enter the size calculation.\n\nRisks and the truth\nSession patterns are tendencies, not laws, and major news can make any hour volatile. Strength meters lag price and can flip quickly. Use sessions and strength as context for planning, never as a standalone reason to enter a trade.\n\nCommon mistakes\n- Trading breakouts in dead hours with wide spreads\n- Buying a weak currency only because it looks cheap\n- Treating a strength meter reading as a signal\n\nChecklist\n- Note session times in your own timezone\n- Check which currencies are broadly strong or weak\n- Match strategy and stop size to session volatility\n\nSources to verify: Bank for International Settlements foreign exchange surveys; Federal Reserve currency material."}, {"slug": "mlm-business-plan-7-questions-before-joining", "title": "MLM / Business Plan: 7 Questions Before Joining", "category": "Business Models", "description": "Seven practical questions to ask before joining any MLM or business plan, so decisions rest on numbers, not pressure.", "difficulty": "Beginner", "tags": ["MLM", "business plan", "due diligence"], "reading_minutes": 3, "planned_video": "Reel 6 / Long 4", "article": "What it is\nMLM, or multi-level marketing, pays participants for product sales and for sales made by people they recruit. Some models sell genuine products; others depend mainly on new joining fees. Before joining, you need clear answers, in writing, not motivational stories.\n\nHow it works\nAsk seven questions. What exactly is sold, and would outsiders buy it without the income plan? What is the total joining and monthly cost? How many active members actually earn profit after expenses? What percentage of revenue comes from retail customers? What are refund and exit rules? Is income mainly from recruitment? Who legally owns and regulates the company?\n\nWorked example\nExample only: A plan costs ₹10,000 to join and ₹2,000 monthly for products. After six months you have spent ₹22,000 before travel and phone costs. If commissions total ₹9,000 in that period, you are down ₹13,000 even though the dashboard shows earnings. Net profit after all costs is the only honest number.\n\nRisks and the truth\nIncome claims in presentations usually show top earners, not typical results. Recruitment-driven models need endless new joiners and eventually slow down. Pressure to join today, borrow money or hide doubts from family is a warning sign, not an opportunity.\n\nCommon mistakes\n- Joining because a friend showed one payout screenshot\n- Counting gross commission as profit\n- Borrowing money to buy a higher joining package\n\nChecklist\n- Get costs, refund rules and income data in writing\n- Calculate break-even after every expense\n- Take time away from the presenter before deciding\n\nSources to verify: US FTC guidance on multi-level marketing; SEBI and RBI warnings on unregulated deposit schemes."}, {"slug": "binary-plan-maths", "title": "Binary Plan Maths", "category": "Business Models", "description": "How binary compensation plans calculate commissions, and why the weaker leg and matching limits decide real income.", "difficulty": "Intermediate", "tags": ["binary plan", "compensation", "MLM maths"], "reading_minutes": 3, "planned_video": "Reel 16", "article": "What it is\nA binary plan places each member into two legs, left and right, under a sponsor. Commission is usually paid on matched volume between the two legs, often based on the weaker leg. Unmatched volume may carry forward, flush out or expire depending on company rules.\n\nHow it works\nBecause payment follows the weaker side, building one huge leg alone earns little. Companies also apply pairing ratios, daily or weekly caps, and qualification conditions such as personal purchases. The advertised percentage means little until you know which volume counts, what flushes, and what you must spend monthly to stay qualified.\n\nWorked example\nExample only: Your left leg generates 10,000 points and the right leg 4,000 points. With matching on the weaker leg, only 4,000 points match, leaving 6,000 unmatched. At a 10% matching rate, commission is based on 4,000 points, not 14,000. If unmatched points flush weekly, the extra left volume earns nothing.\n\nRisks and the truth\nBinary structures can look explosive in presentations because early diagrams assume perfect balanced growth, which rarely happens. Most members struggle to build both legs. Judge the plan by typical member earnings after costs, not by the maximum theoretical payout.\n\nCommon mistakes\n- Assuming both legs will grow evenly forever\n- Ignoring caps, flushing and qualification purchases\n- Recruiting family only to balance legs\n\nChecklist\n- Read matching, capping and flushing rules carefully\n- Model income using the weaker leg only\n- Subtract monthly qualification cost from commission\n\nSources to verify: US FTC business guidance on MLM compensation claims; company plan documents and income disclosures."}, {"slug": "joining-fees-rank-and-break-even", "title": "Joining Fees, Rank and Break-Even", "category": "Business Models", "description": "How to calculate the true break-even point of a business plan after joining fees, renewals and rank maintenance costs.", "difficulty": "Beginner", "tags": ["joining fee", "rank", "break-even"], "reading_minutes": 3, "planned_video": "New short + long video needed", "article": "What it is\nJoining fees, starter packages, monthly purchases and rank-maintenance targets are the real cost of many business plans. Rank titles sound impressive, but each rank often requires team volume that must be maintained every month. Break-even is the point where total income finally exceeds total spending.\n\nHow it works\nList every cost for twelve months: joining, products, travel, events, training, phone and interest if you borrowed. Then compare with realistic commission, not the rank bonus shown on stage. If income stops when recruitment stops, you have bought a job of constant recruiting, not a passive asset.\n\nWorked example\nExample only: Joining costs ₹15,000, monthly purchases are ₹3,000 and travel averages ₹1,000 monthly. Twelve-month cost is ₹15,000 plus ₹48,000, equal to ₹63,000. Earning ₹4,000 monthly commission gives ₹48,000 in a year, still ₹15,000 below break-even. The plan must earn over ₹5,250 monthly just to cover costs.\n\nRisks and the truth\nRanks can be lost when volume drops, and companies can change plans or shut down. Sunk cost makes people spend more to justify earlier spending. Decide your maximum loss and review date before joining, while you are still thinking clearly.\n\nCommon mistakes\n- Counting only the joining fee as total cost\n- Chasing rank with personal purchases at month end\n- Continuing only because money is already spent\n\nChecklist\n- Write twelve-month total cost before joining\n- Set a break-even deadline and maximum loss\n- Track net profit monthly, not rank alone\n\nSources to verify: US FTC guidance on business opportunity costs; company refund and compensation documents."}, {"slug": "passive-income-truth", "title": "Passive Income Truth", "category": "Business Models", "description": "What passive income really requires: capital, assets, maintenance and risk, rather than money appearing without work.", "difficulty": "Beginner", "tags": ["passive income", "assets", "cash flow"], "reading_minutes": 3, "planned_video": "Reel 7", "article": "What it is\nPassive income is money earned with limited ongoing effort, usually because capital or an asset does the work. Examples include interest, dividends, rent and royalties. It is rarely effort-free at the start: you either invest money, build an asset, or both, and you keep managing risk.\n\nHow it works\nEvery passive source has a source of payment. Interest comes from a borrower, rent from a tenant, dividends from company profits and network income from other people's purchases. Ask who pays, why they pay, and what happens when they stop. If nobody can explain the source clearly, the income is probably coming from new participants.\n\nWorked example\nExample only: ₹1,00,000 invested at an assumed 8% yearly return produces about ₹8,000 a year, roughly ₹667 a month, before tax and inflation. Expecting ₹10,000 monthly from the same capital means expecting 120% yearly, which signals extreme risk or a scam rather than a normal investment.\n\nRisks and the truth\nTruly passive usually means low effort, not zero effort or zero risk. Tenants leave, dividends get cut and platforms close. Be suspicious of any plan where income is called passive but requires daily recruiting, posting or buying to stay qualified.\n\nCommon mistakes\n- Calling recruitment income passive income\n- Expecting high monthly income from tiny capital\n- Ignoring tax, inflation and maintenance costs\n\nChecklist\n- Identify exactly who pays the income\n- Compare promised return with safe interest rates\n- Plan maintenance time and exit options\n\nSources to verify: SEBI investor education material on income products; RBI guidance on deposit and investment risks."}, {"slug": "scam-maths-guaranteed-daily-returns", "title": "Scam Maths: Guaranteed Daily Returns", "category": "Business Models", "description": "Simple compounding maths that exposes guaranteed daily return claims, and why such schemes must eventually collapse.", "difficulty": "Beginner", "tags": ["scam awareness", "daily returns", "compounding"], "reading_minutes": 3, "planned_video": "Reel 19", "article": "What it is\nMany scams promise a fixed daily return, such as 1% or 2% per day, presented as small and safe. Compounding makes daily percentages explode: money doubles roughly every 72 divided by the daily rate, so 2% daily doubles in about 36 days.\n\nHow it works\nNo legitimate business can guarantee such growth for thousands of members. Early payouts in these schemes usually come from deposits of newer members, a Ponzi structure. It works only while new money grows faster than withdrawals, and it collapses when recruitment slows or big withdrawals arrive.\n\nWorked example\nExample only: ₹10,000 growing at 2% daily becomes about ₹20,000 in 36 days, roughly ₹1,45,000 in 135 days and over ₹13,00,000 within a year if compounded. Ask what real business earns that reliably after paying the company, promoters and members. The maths itself is the warning.\n\nRisks and the truth\nGuaranteed and high return cannot honestly exist together; higher return always carries higher risk. Screenshots of payouts prove only that some people were paid, not where the money came from. Never borrow or use emergency funds for such schemes.\n\nCommon mistakes\n- Believing small daily percentages are automatically safe\n- Trusting payout screenshots without a revenue source\n- Reinvesting everything because withdrawals worked once\n\nChecklist\n- Compound the promised rate for one year\n- Ask what real business generates the return\n- Check regulator warnings before depositing\n\nSources to verify: SEBI and RBI public warnings on Ponzi schemes; US SEC investor alerts on guaranteed returns."}, {"slug": "emergency-fund-and-budget-50-30-20", "title": "Emergency Fund and Budget 50-30-20", "category": "Financial Knowledge", "description": "How an emergency fund and the 50-30-20 budget rule protect a household before investing or trading begins.", "difficulty": "Beginner", "tags": ["emergency fund", "budget", "50-30-20"], "reading_minutes": 3, "planned_video": "Reel 20 / Reel 32", "article": "What it is\nAn emergency fund is cash kept for job loss, medical needs or urgent repairs, separate from investments. The 50-30-20 rule is a simple budget guide: about 50% of take-home income for needs, 30% for wants and 20% for savings and debt repayment. It is a starting framework, not a law.\n\nHow it works\nFirst track one month of real spending, then classify needs such as rent, food, transport and insurance. Build a starter emergency fund of one month of expenses, clear expensive debt, then grow the fund toward three to six months depending on job stability. Keep it in a savings account or similarly accessible, low-risk place.\n\nWorked example\nExample only: Monthly take-home income is ₹50,000. The rule suggests ₹25,000 for needs, ₹15,000 for wants and ₹10,000 for savings or extra debt payment. If essential expenses are ₹30,000, a three-month emergency fund target is ₹90,000. Saving ₹10,000 monthly reaches it in about nine months, ignoring interest.\n\nRisks and the truth\nWithout an emergency fund, one shock forces loans, credit-card debt or selling investments at a bad time. In expensive cities, needs may exceed 50% for a period; adjust the ratio honestly instead of abandoning budgeting. The goal is a system you can actually maintain.\n\nCommon mistakes\n- Investing or trading before any emergency cash exists\n- Calling subscriptions and eating out essential needs\n- Keeping emergency money in volatile assets\n\nChecklist\n- Track spending for one full month\n- Open a separate account for emergency savings\n- Automate saving on salary day\n\nSources to verify: RBI financial literacy material; SEBI investor education guidance on budgeting and emergency funds."}, {"slug": "sip-step-up-and-compounding", "title": "SIP, Step-Up and Compounding", "category": "Financial Knowledge", "description": "How SIP investing, annual step-ups and compounding build long-term wealth, and why returns are never guaranteed.", "difficulty": "Beginner", "tags": ["SIP", "step-up", "compounding"], "reading_minutes": 3, "planned_video": "Reel 23 / New long video needed", "article": "What it is\nA SIP, or systematic investment plan, invests a fixed amount regularly into a mutual fund. A step-up SIP increases that amount each year, usually with salary growth. Compounding means returns themselves earn returns over time, so long durations matter more than small timing decisions.\n\nHow it works\nRegular investing buys more units when prices are low and fewer when prices are high, averaging purchase cost over time. Step-ups raise total invested amount without a painful one-time jump. Fund choice, expense ratio, asset allocation and staying invested through falls matter as much as the SIP amount itself.\n\nWorked example\nExample only: Investing ₹10,000 monthly for 15 years means ₹18,00,000 invested. At an assumed 12% yearly return, value would be roughly ₹50,00,000, but actual market returns vary and can be lower or negative over periods. Adding a 10% yearly step-up increases both invested amount and final value substantially under the same assumption.\n\nRisks and the truth\nMutual fund returns are market-linked and never guaranteed, and past performance does not assure future results. SIPs suit long goals, not money needed next year. Stopping SIPs in every market fall destroys the averaging benefit the system was designed to create.\n\nCommon mistakes\n- Expecting fixed, guaranteed returns from equity SIPs\n- Stopping investments whenever markets fall\n- Choosing funds only by last year return ranking\n\nChecklist\n- Match fund type to goal duration and risk capacity\n- Set an annual step-up linked to income growth\n- Review allocation yearly, not daily\n\nSources to verify: SEBI and AMFI investor education material on mutual funds and SIP risks."}, {"slug": "emi-flat-vs-reducing-interest", "title": "EMI: Flat vs Reducing Interest", "category": "Financial Knowledge", "description": "Why a flat interest rate costs far more than the same reducing-balance rate, with a clear EMI comparison.", "difficulty": "Beginner", "tags": ["EMI", "flat interest", "reducing balance"], "reading_minutes": 3, "planned_video": "Reel 103", "article": "What it is\nEMI is the fixed monthly payment on a loan, covering principal and interest. With reducing-balance interest, interest is charged only on the outstanding principal, which falls every month. With flat interest, interest is charged on the original loan amount for the whole tenure, making it much more expensive.\n\nHow it works\nAlways compare loans by total amount payable and annual percentage rate, not by the headline rate alone. A flat rate must be roughly converted to understand its true cost; the effective reducing rate is often close to double the flat rate, depending on tenure. Ask for the amortisation schedule showing interest in each EMI.\n\nWorked example\nExample only: Borrow ₹1,00,000 for two years. At 10% flat yearly, interest is ₹20,000 and EMI is ₹5,000. At 10% reducing yearly, total interest is about ₹10,700 and EMI is about ₹4,614. Same headline rate, but flat interest costs roughly ₹9,300 more. This example excludes processing fees.\n\nRisks and the truth\nLow EMI can hide high total cost when tenure is stretched, and processing fees, insurance and prepayment charges add more. A loan that looks cheap monthly can be expensive overall. Never sign without the total payable figure in writing.\n\nCommon mistakes\n- Comparing flat and reducing rates as if equal\n- Judging a loan only by EMI size\n- Ignoring processing and prepayment charges\n\nChecklist\n- Ask for total amount payable in writing\n- Compare effective annual rate across lenders\n- Check prepayment rules before signing\n\nSources to verify: RBI fair lending and loan disclosure guidelines; bank loan amortisation schedules."}, {"slug": "loan-vs-invest-decision", "title": "Loan vs Invest Decision", "category": "Financial Knowledge", "description": "How to decide between prepaying a loan and investing the same money, using interest cost, risk and liquidity.", "difficulty": "Intermediate", "tags": ["loan prepayment", "investing", "EMI vs SIP"], "reading_minutes": 3, "planned_video": "Reel 106", "article": "What it is\nWhen spare money is available, many people must choose between prepaying a loan and investing. Prepayment earns a guaranteed saving equal to the loan interest avoided. Investing offers possibly higher returns, but with market risk and no guarantee, so the comparison must include risk and liquidity.\n\nHow it works\nCompare the loan interest rate with realistic after-tax investment return. Clearing high-interest debt, such as credit-card or personal-loan balances, usually beats investing. For lower-rate home loans, some people invest while keeping EMI manageable. Emergency fund and insurance should come before aggressive prepayment, because prepaid money is hard to withdraw in a crisis.\n\nWorked example\nExample only: You have ₹1,00,000 extra. Prepaying a 12% loan saves about ₹12,000 of interest over a year, guaranteed. Investing might earn an assumed 12%, also ₹12,000, but could earn less or fall in value. Equal numbers are not equal when one side is certain and the other is not. Tax treatment changes the final comparison.\n\nRisks and the truth\nInvesting borrowed money, or keeping expensive debt to invest, magnifies risk. Emotional comfort also matters: being debt-free has value beyond arithmetic. Decide with full numbers, including tax, charges and emergency needs, rather than copying someone else strategy.\n\nCommon mistakes\n- Investing while carrying high-interest card debt\n- Prepaying everything and leaving no emergency cash\n- Comparing guaranteed interest saved with hoped returns\n\nChecklist\n- List every loan rate and balance\n- Secure emergency fund before aggressive prepayment\n- Compare after-tax, risk-adjusted outcomes\n\nSources to verify: RBI financial literacy material on borrowing costs; SEBI investor education guidance on risk and return."}, {"slug": "inflation-and-real-returns", "title": "Inflation and Real Returns", "category": "Financial Knowledge", "description": "Why inflation silently reduces purchasing power, and how real return shows whether money is actually growing.", "difficulty": "Beginner", "tags": ["inflation", "real return", "purchasing power"], "reading_minutes": 3, "planned_video": "Reel 88", "article": "What it is\nInflation is the general rise in prices over time, which reduces what each rupee can buy. Real return is investment return after adjusting for inflation. A deposit can grow in nominal terms while quietly losing purchasing power if its interest rate is below inflation.\n\nHow it works\nApproximate real return by subtracting inflation from nominal return. If a deposit pays 6% and inflation is 5%, real gain is roughly 1% before tax. After tax on interest, real gain may be near zero. Long-term goals such as retirement and education therefore need assets with a chance of beating inflation, accepting suitable risk.\n\nWorked example\nExample only: ₹1,00,000 kept in cash for ten years at 6% yearly inflation has purchasing power of roughly ₹55,800 in today terms. The notes still show ₹1,00,000, but they buy little more than half as much. Investing must first beat inflation and tax before it truly builds wealth. This is an illustration, not a forecast.\n\nRisks and the truth\nChasing high returns only to beat inflation can lead to scams and unsuitable risk. Inflation also differs by household: rent, education and medical costs may rise faster than the official average. Plan using your own major expenses, and review assumptions regularly.\n\nCommon mistakes\n- Judging growth only by nominal account balance\n- Keeping long-term goal money idle in cash\n- Taking extreme risk in the name of beating inflation\n\nChecklist\n- Calculate real return after inflation and tax\n- Match investments to goal duration\n- Review goal costs as prices change\n\nSources to verify: RBI monetary policy and inflation publications; National Statistical Office consumer price index releases."}, {"slug": "bitcoin-btc-fundamental-research", "title": "Bitcoin (BTC) — Fundamental Research", "category": "Crypto Coins Fundamental", "description": "What Bitcoin really is, its fixed supply, who uses it, and the risks behind the biggest crypto asset.", "difficulty": "Beginner", "tags": ["bitcoin", "BTC", "digital gold", "supply"], "reading_minutes": 4, "planned_video": "Long 2 / New coin-series short needed", "article": "What it is\nBitcoin is the first cryptocurrency, launched in 2009. It is a decentralised payment network and digital asset with no company, CEO or central bank behind it. Its main use today is as a scarce digital store of value and settlement network, not daily shopping.\n\nHow it works\nTransactions are recorded on a public blockchain secured by miners using proof-of-work. New bitcoin is issued as mining reward, and this reward halves roughly every four years in an event called the halving. Total supply is hard-capped at 21 million BTC, which is the core of its scarcity story.\n\nWorked example\nExample only: If demand stayed equal while new supply halves, scarcity pressure rises — but demand never stays equal. In past cycles BTC fell more than 70% from peak to bottom, so scarcity alone never prevented deep crashes.\n\nRisks and the truth\nCoin research is education only, not a buy or sell recommendation. Prices can fall 50-90% in crypto cycles, projects can fail, and regulation or hacks can change everything quickly. Never invest money you cannot afford to lose, and never trust guaranteed-return claims. Bitcoin-specific risks: extreme volatility, custody mistakes, regulatory changes, and concentration of large holders.\n\nCommon mistakes\n- Buying only because price is rising fast\n- Keeping large amounts on an exchange without understanding custody risk\n- Treating Bitcoin like a guaranteed savings account\n\nChecklist\n- Read the official project docs, not only social media\n- Check supply, unlock schedule and top-holder concentration\n- Verify contract address and exchange listing from official links\n\nSources to verify: Bitcoin whitepaper (bitcoin.org); official network data from public block explorers.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "ethereum-eth-fundamental-research", "title": "Ethereum (ETH) — Fundamental Research", "category": "Crypto Coins Fundamental", "description": "Ethereum as a smart-contract platform: use cases, supply after the Merge, staking and risks.", "difficulty": "Intermediate", "tags": ["ethereum", "ETH", "smart contracts", "staking"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nEthereum is a programmable blockchain. Developers build applications — DeFi, NFTs, stablecoins, games — using smart contracts, and ETH is the fuel (gas) paid to run them. It is more like a global computer platform than only a coin.\n\nHow it works\nSince the Merge in 2022 Ethereum uses proof-of-stake: validators lock ETH to secure the network and earn rewards. Part of every transaction fee is burned, so supply can shrink in busy periods and grow slowly in quiet periods. There is no fixed supply cap like Bitcoin.\n\nWorked example\nExample only: A DeFi swap may cost a few dollars of gas in quiet times and many times more when the network is congested. That fee is paid in ETH regardless of whether your trade profits.\n\nRisks and the truth\nCoin research is education only, not a buy or sell recommendation. Prices can fall 50-90% in crypto cycles, projects can fail, and regulation or hacks can change everything quickly. Never invest money you cannot afford to lose, and never trust guaranteed-return claims. Ethereum-specific risks: smart-contract bugs, Layer-2 competition, staking lock-up and validator penalties, and regulatory uncertainty around staking.\n\nCommon mistakes\n- Confusing ETH the asset with every token built on Ethereum\n- Ignoring gas fees on small transactions\n- Staking on unknown platforms promising very high yield\n\nChecklist\n- Read the official project docs, not only social media\n- Check supply, unlock schedule and top-holder concentration\n- Verify contract address and exchange listing from official links\n\nSources to verify: ethereum.org official documentation; Ethereum Foundation blog.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "solana-sol-fundamental-research", "title": "Solana (SOL) — Fundamental Research", "category": "Crypto Coins Fundamental", "description": "Solana's speed-focused design, real usage, inflation and outage/centralisation risks.", "difficulty": "Intermediate", "tags": ["solana", "SOL", "fast blockchain"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nSolana is a high-speed blockchain built for fast, low-fee applications such as payments, DeFi, NFTs and consumer apps. SOL is used for fees and staking.\n\nHow it works\nIt combines proof-of-stake with a timestamp method called proof-of-history to process many transactions quickly and cheaply. Supply is inflationary: new SOL is issued as staking rewards, with inflation scheduled to decline over time toward a long-term rate, partly offset by fee burning.\n\nWorked example\nExample only: A transfer that costs dollars on a congested network may cost a fraction of a cent on Solana — but cheap and fast does not automatically mean the token price must rise.\n\nRisks and the truth\nCoin research is education only, not a buy or sell recommendation. Prices can fall 50-90% in crypto cycles, projects can fail, and regulation or hacks can change everything quickly. Never invest money you cannot afford to lose, and never trust guaranteed-return claims. Solana-specific risks: past network outages, validator hardware costs, large token unlocks, and dependence on a smaller validator set than Bitcoin or Ethereum.\n\nCommon mistakes\n- Assuming fast technology guarantees token returns\n- Ignoring unlock schedules of early investors\n- Using unofficial wallet links from search ads\n\nChecklist\n- Read the official project docs, not only social media\n- Check supply, unlock schedule and top-holder concentration\n- Verify contract address and exchange listing from official links\n\nSources to verify: Solana official documentation and network status page; Solana Foundation reports.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "bnb-chain-bnb-fundamental-research", "title": "BNB Chain (BNB) — Fundamental Research", "category": "Crypto Coins Fundamental", "description": "BNB's exchange-linked utility, burn mechanism and centralisation trade-offs.", "difficulty": "Intermediate", "tags": ["BNB", "BNB Chain", "Binance"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nBNB is the native coin of BNB Chain, a smart-contract blockchain closely associated with the Binance ecosystem. It is used for gas fees, staking and various exchange-linked utilities.\n\nHow it works\nBNB Chain uses a limited validator set, which makes it fast and cheap but more centralised than Ethereum. BNB has a burn programme that periodically destroys coins, aiming to reduce total supply toward 100 million over time.\n\nWorked example\nExample only: If a chain is fast because few validators approve blocks, users gain low fees but accept more trust in those validators — that trade-off is the real research point.\n\nRisks and the truth\nCoin research is education only, not a buy or sell recommendation. Prices can fall 50-90% in crypto cycles, projects can fail, and regulation or hacks can change everything quickly. Never invest money you cannot afford to lose, and never trust guaranteed-return claims. BNB-specific risks: regulatory action against the associated exchange, centralisation, and dependence on one ecosystem's health.\n\nCommon mistakes\n- Treating exchange-linked coins as risk-free\n- Not checking which network (BEP20 vs ERC20) you are sending on\n- Ignoring regulator news about the parent exchange\n\nChecklist\n- Read the official project docs, not only social media\n- Check supply, unlock schedule and top-holder concentration\n- Verify contract address and exchange listing from official links\n\nSources to verify: BNB Chain official documentation; BNB burn announcements from official channels.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "xrp-fundamental-research", "title": "XRP — Fundamental Research", "category": "Crypto Coins Fundamental", "description": "XRP and Ripple's payment story, escrow supply, legal history and risks.", "difficulty": "Intermediate", "tags": ["XRP", "Ripple", "payments"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nXRP is the native asset of the XRP Ledger, designed for fast, low-cost cross-border value transfer. Ripple, a payments company, is the best-known builder and a large holder, but the ledger itself is open-source.\n\nHow it works\nTotal supply was created at launch at 100 billion XRP; no new XRP is mined, and a small amount is burned per transaction. Ripple holds a large share in escrow and releases portions monthly, which is a key supply factor to track. XRP also went through a long US legal case with the SEC over securities status.\n\nWorked example\nExample only: A bank payment that takes days through correspondent banking is the problem XRP targets in seconds — but banks adopting a technology does not automatically mean they must buy and hold XRP.\n\nRisks and the truth\nCoin research is education only, not a buy or sell recommendation. Prices can fall 50-90% in crypto cycles, projects can fail, and regulation or hacks can change everything quickly. Never invest money you cannot afford to lose, and never trust guaranteed-return claims. XRP-specific risks: escrow releases adding sellable supply, legal/regulatory outcomes in different countries, and adoption depending on institutions.\n\nCommon mistakes\n- Confusing Ripple the company with XRP the asset\n- Ignoring escrow release data\n- Buying on court-case headlines without reading them\n\nChecklist\n- Read the official project docs, not only social media\n- Check supply, unlock schedule and top-holder concentration\n- Verify contract address and exchange listing from official links\n\nSources to verify: XRPL official documentation; Ripple escrow reports; court and regulator releases.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "dogecoin-doge-fundamental-research", "title": "Dogecoin (DOGE) — Fundamental Research", "category": "Crypto Coins Fundamental", "description": "Dogecoin: meme origin, unlimited supply, community power and speculation risk.", "difficulty": "Beginner", "tags": ["dogecoin", "DOGE", "meme coin"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nDogecoin started in 2013 as a joke based on the Doge meme. It became a real, functioning payment coin with a large community, but it has no smart-contract platform or company roadmap like Ethereum or Solana.\n\nHow it works\nIt uses proof-of-work mining similar to Litecoin. Unlike Bitcoin there is no supply cap: about 5 billion new DOGE are issued every year forever, so supply keeps inflating and price needs constant new demand just to stand still in percentage terms.\n\nWorked example\nExample only: If supply grows roughly 3-4% a year and demand stays flat, each coin's share of total value shrinks. Meme-driven spikes can be huge — and reversals equally huge.\n\nRisks and the truth\nCoin research is education only, not a buy or sell recommendation. Prices can fall 50-90% in crypto cycles, projects can fail, and regulation or hacks can change everything quickly. Never invest money you cannot afford to lose, and never trust guaranteed-return claims. Dogecoin-specific risks: value driven mainly by attention and celebrity posts, unlimited inflation, and very thin development compared with major platforms.\n\nCommon mistakes\n- Buying after a viral post at peak excitement\n- Assuming a low per-coin price means it is cheap\n- Putting savings into a meme asset\n\nChecklist\n- Read the official project docs, not only social media\n- Check supply, unlock schedule and top-holder concentration\n- Verify contract address and exchange listing from official links\n\nSources to verify: Dogecoin official site and GitHub; block explorer supply data.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "cardano-ada-fundamental-research", "title": "Cardano (ADA) — Fundamental Research", "category": "Crypto Coins Fundamental", "description": "Cardano's research-first approach, staking, supply cap and slow-delivery debate.", "difficulty": "Intermediate", "tags": ["cardano", "ADA", "staking"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nCardano is a proof-of-stake smart-contract blockchain built with a research-first, peer-reviewed development style. ADA is used for fees, staking and governance.\n\nHow it works\nMaximum supply is capped at 45 billion ADA. Staking is liquid: ADA stays in your wallet and can be moved anytime, which is user-friendly. Critics say development and ecosystem growth have been slower than rivals; supporters say careful engineering avoids costly failures.\n\nWorked example\nExample only: Liquid staking means you can earn staking rewards without locking coins in a contract — but rewards are paid in ADA, so if ADA price falls more than rewards, you still lose in rupee or dollar terms.\n\nRisks and the truth\nCoin research is education only, not a buy or sell recommendation. Prices can fall 50-90% in crypto cycles, projects can fail, and regulation or hacks can change everything quickly. Never invest money you cannot afford to lose, and never trust guaranteed-return claims. Cardano-specific risks: slower adoption, competition from faster ecosystems, and governance transition uncertainty.\n\nCommon mistakes\n- Judging only by academic papers, not real usage\n- Ignoring total value locked and active users\n- Staking through fake pool websites\n\nChecklist\n- Read the official project docs, not only social media\n- Check supply, unlock schedule and top-holder concentration\n- Verify contract address and exchange listing from official links\n\nSources to verify: Cardano official documentation; Input Output research library; on-chain explorers.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "chainlink-link-fundamental-research", "title": "Chainlink (LINK) — Fundamental Research", "category": "Crypto Coins Fundamental", "description": "Chainlink oracles: why blockchains need real-world data, LINK token role and risks.", "difficulty": "Intermediate", "tags": ["chainlink", "LINK", "oracle"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nChainlink is an oracle network. Smart contracts cannot see outside data like prices, weather or sports results by themselves; Chainlink nodes fetch that data and deliver it on-chain. LINK is the token used to pay node operators and secure the network.\n\nHow it works\nTotal LINK supply is capped at 1 billion. A large portion was allocated to the company and ecosystem funds, so vesting and releases matter. Its main adoption signal is integration count across DeFi protocols that depend on its price feeds.\n\nWorked example\nExample only: A lending app liquidates loans based on a price feed. If that feed is wrong or manipulated, users lose money — that is why oracle reliability is a real, paid-for service.\n\nRisks and the truth\nCoin research is education only, not a buy or sell recommendation. Prices can fall 50-90% in crypto cycles, projects can fail, and regulation or hacks can change everything quickly. Never invest money you cannot afford to lose, and never trust guaranteed-return claims. Chainlink-specific risks: competition from other oracles and Layer-1 native feeds, token value capture debate, and company-held supply releases.\n\nCommon mistakes\n- Assuming every integration means large LINK buying\n- Ignoring token unlock and allocation data\n- Confusing data usage growth with guaranteed price growth\n\nChecklist\n- Read the official project docs, not only social media\n- Check supply, unlock schedule and top-holder concentration\n- Verify contract address and exchange listing from official links\n\nSources to verify: Chainlink official documentation and data feed pages; token allocation disclosures.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "avalanche-avax-fundamental-research", "title": "Avalanche (AVAX) — Fundamental Research", "category": "Crypto Coins Fundamental", "description": "Avalanche subnets, speed, supply cap and ecosystem risks explained simply.", "difficulty": "Intermediate", "tags": ["avalanche", "AVAX", "subnets"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nAvalanche is a smart-contract platform known for fast transaction finality and 'subnets' — custom blockchains that can have their own rules and validators while connecting to the main network. AVAX is used for fees, staking and subnet validation.\n\nHow it works\nMaximum supply is capped at 720 million AVAX, and transaction fees are burned, which reduces supply over time. Staking requires locking AVAX for a chosen period, unlike Cardano's liquid model.\n\nWorked example\nExample only: A game studio could run its own subnet so game transactions do not compete with DeFi traffic — flexibility is the selling point, but each subnet must attract its own validators and users.\n\nRisks and the truth\nCoin research is education only, not a buy or sell recommendation. Prices can fall 50-90% in crypto cycles, projects can fail, and regulation or hacks can change everything quickly. Never invest money you cannot afford to lose, and never trust guaranteed-return claims. Avalanche-specific risks: strong Layer-1 competition, subnet adoption uncertainty, and staking lock-up during price falls.\n\nCommon mistakes\n- Locking staking without checking unlock date\n- Ignoring ecosystem activity versus marketing\n- Sending AVAX on the wrong chain type (C-Chain vs X/P-Chain)\n\nChecklist\n- Read the official project docs, not only social media\n- Check supply, unlock schedule and top-holder concentration\n- Verify contract address and exchange listing from official links\n\nSources to verify: Avalanche official documentation; subnet and staking guides from Ava Labs.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "polygon-pol-fundamental-research", "title": "Polygon (POL) — Fundamental Research", "category": "Crypto Coins Fundamental", "description": "Polygon's Ethereum scaling story, MATIC-to-POL migration and Layer-2 competition.", "difficulty": "Intermediate", "tags": ["polygon", "POL", "MATIC", "layer 2"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nPolygon builds scaling technology for Ethereum. Its best-known chain is a low-fee network where many Indian and global apps deployed because Ethereum mainnet fees were high. The token migrated from MATIC to POL as part of Polygon 2.0.\n\nHow it works\nPOL is designed to secure multiple Polygon chains through staking. Unlike old MATIC's fixed cap story, POL has a small annual emission for validator rewards and treasury, so supply grows slowly — a change every holder should understand before judging it.\n\nWorked example\nExample only: If Ethereum fees are $5 and Polygon fees are a few paise, small payments and games become practical — but many rival Layer-2 networks now offer the same, so competition is the research question.\n\nRisks and the truth\nCoin research is education only, not a buy or sell recommendation. Prices can fall 50-90% in crypto cycles, projects can fail, and regulation or hacks can change everything quickly. Never invest money you cannot afford to lose, and never trust guaranteed-return claims. Polygon-specific risks: intense Layer-2 competition, migration confusion between MATIC and POL, and dependence on Ethereum's roadmap.\n\nCommon mistakes\n- Buying old MATIC contracts from unofficial sources\n- Ignoring emission change from MATIC to POL\n- Assuming past adoption guarantees future dominance\n\nChecklist\n- Read the official project docs, not only social media\n- Check supply, unlock schedule and top-holder concentration\n- Verify contract address and exchange listing from official links\n\nSources to verify: Polygon official documentation and migration guides; Ethereum Layer-2 data dashboards.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "blockchain-kya-hai-simple-explanation", "title": "Blockchain — What It Really Is", "category": "Blockchain Basics", "description": "Blocks, chains, decentralisation and what blockchain can and cannot do, in simple words.", "difficulty": "Beginner", "tags": ["blockchain", "decentralisation", "ledger"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nA blockchain is a shared record book copied across many computers. Entries are grouped into blocks, each block contains a fingerprint (hash) of the previous block, forming a chain. Changing an old entry breaks the fingerprints, so tampering is easy to detect.\n\nHow it works\nNo single office controls the record; thousands of independent computers verify new entries using rules called consensus. This makes the system transparent and hard to shut down, but also slower and more expensive than a normal database.\n\nWorked example\nExample only: A bank ledger can be edited by the bank. A public blockchain ledger can be read by anyone and edited by no one alone — that is the real difference, not magic money creation.\n\nRisks and the truth\nBlockchain does not make a bad project good. Many tokens use the word only for marketing. Transactions are usually irreversible, so mistakes and scams cannot be undone by a support team.\n\nCommon mistakes\n- Believing every 'blockchain project' is genuine\n- Confusing blockchain technology with one coin's price\n- Ignoring fees and confirmation times\n\nChecklist\n- Explain it in one line before investing\n- Check if the project really needs a blockchain\n- Verify transactions on a public explorer\n\nSources to verify: Bitcoin and Ethereum official documentation; NIST blockchain technology overview.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "crypto-wallet-types-and-seed-phrase", "title": "Crypto Wallets and Seed Phrase Safety", "category": "Blockchain Basics", "description": "Hot vs cold wallets, what a seed phrase is, and how most crypto theft actually happens.", "difficulty": "Beginner", "tags": ["wallet", "seed phrase", "security"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nA crypto wallet does not store coins; it stores the private keys that prove ownership on the blockchain. A seed phrase (usually 12 or 24 words) can recreate those keys on any device — whoever has the words owns the funds.\n\nHow it works\nHot wallets are apps connected to the internet: convenient, more exposed. Cold wallets keep keys offline on a hardware device: safer for large amounts, less convenient. Exchange accounts are not your wallet at all; the exchange holds the keys.\n\nWorked example\nExample only: If you type your seed phrase into a fake 'support' website, funds can move within minutes and no bank can reverse it. Genuine support will never ask for the phrase.\n\nRisks and the truth\nMost crypto loss is not hacking of the blockchain; it is phishing, fake apps, copied addresses and seed-phrase leaks. Losing the phrase with no backup means permanent loss.\n\nCommon mistakes\n- Storing seed phrase in phone photos or cloud notes\n- Downloading wallet apps from ads instead of official links\n- Keeping life savings in a hot wallet\n\nChecklist\n- Write seed phrase on paper, store safely offline\n- Test recovery with a small amount first\n- Bookmark official wallet and exchange sites\n\nSources to verify: Official wallet documentation (hardware and software vendors); CFTC and FTC crypto scam advisories.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "gas-fees-why-transactions-cost", "title": "Gas Fees — Why Crypto Transactions Cost Money", "category": "Blockchain Basics", "description": "What gas is, why fees spike, and how to avoid paying more than your transaction is worth.", "difficulty": "Beginner", "tags": ["gas fees", "transaction cost"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nGas is the fee paid to the network's validators or miners for processing your transaction and running smart-contract code. Simple transfers use little gas; complex DeFi actions use much more.\n\nHow it works\nFees rise when many users compete for limited block space, for example during a popular token launch or market crash. Layer-2 networks batch many transactions together to make each one cheaper.\n\nWorked example\nExample only: Moving $20 of tokens while mainnet gas is $15 destroys 75% of value in fees. The same move on a Layer-2 might cost a few cents — network choice is a money decision.\n\nRisks and the truth\nFailed transactions can still consume gas. Approving unlimited token spending to save future gas is convenient but dangerous if that contract is later exploited.\n\nCommon mistakes\n- Transacting small amounts on congested mainnet\n- Approving unlimited allowances on unknown sites\n- Not checking fee estimate before confirming\n\nChecklist\n- Check gas before every transaction\n- Use Layer-2 or off-peak hours for small amounts\n- Revoke old token approvals periodically\n\nSources to verify: Ethereum.org gas documentation; public gas trackers.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "layer-1-vs-layer-2-explained", "title": "Layer 1 vs Layer 2 — Simple Explanation", "category": "Blockchain Basics", "description": "Base chains versus scaling layers, with bridge risks and how to choose a network.", "difficulty": "Intermediate", "tags": ["layer 1", "layer 2", "scaling", "bridge"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nLayer 1 is the base blockchain itself, like Bitcoin, Ethereum or Solana. It provides security and final settlement. Layer 2 is a network built on top that processes transactions faster and cheaper, then reports back to Layer 1.\n\nHow it works\nThink of Layer 1 as the main highway settlement and Layer 2 as fast service lanes. Popular Ethereum Layer-2s include rollups that bundle hundreds of transactions into one proof submitted to Ethereum.\n\nWorked example\nExample only: Sending funds on the wrong network is a classic loss: the same address format may exist on many chains, and recovery may be impossible if the receiving platform does not support that network.\n\nRisks and the truth\nBridges moving assets between chains have been hacked for large amounts. Every extra layer adds smart-contract and operator trust assumptions that must be understood.\n\nCommon mistakes\n- Sending on a network the receiver does not support\n- Bridging through unknown websites\n- Assuming Layer-2 means zero risk\n\nChecklist\n- Confirm network on both sides before sending\n- Use official bridges and small test amounts\n- Keep a list of which assets sit on which chain\n\nSources to verify: Ethereum.org Layer-2 documentation; L2BEAT risk framework.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "defi-and-staking-truth", "title": "DeFi and Staking — Yield Truth", "category": "Blockchain Basics", "description": "Where DeFi and staking yield really comes from, and why high APY is a warning sign.", "difficulty": "Intermediate", "tags": ["DeFi", "staking", "yield", "APY"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nDeFi (decentralised finance) means lending, borrowing and trading through smart contracts instead of a bank or broker. Staking means locking coins to help secure a proof-of-stake network in exchange for rewards.\n\nHow it works\nYield always has a source: borrowers paying interest, trading fees, network inflation, or new-token incentives. If a platform promises 100% yearly with no clear source, the source is usually later depositors or a token that will be printed and dumped.\n\nWorked example\nExample only: 20% APY paid in a token that falls 50% in price is still a loss in rupee terms. Always convert yield into real money terms and subtract price change and fees.\n\nRisks and the truth\nSmart-contract bugs, oracle failures, depegs and rug pulls have wiped out DeFi users repeatedly. Staking can lock funds during crashes, and slashing can cut principal for validator faults.\n\nCommon mistakes\n- Chasing the highest APY without asking its source\n- Depositing into unaudited contracts\n- Forgetting lock-up periods before staking\n\nChecklist\n- Identify the yield source in one sentence\n- Check audits, age and total value locked\n- Start tiny and test withdrawal first\n\nSources to verify: Ethereum.org DeFi and staking guides; regulator investor alerts on crypto yield products.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "exchange-vs-self-custody-and-scams", "title": "Exchange vs Self-Custody and Crypto Scams", "category": "Blockchain Basics", "description": "'Not your keys, not your coins' explained, plus the scam patterns that trap beginners.", "difficulty": "Beginner", "tags": ["exchange", "self custody", "scams"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nOn an exchange, the company holds your crypto and you hold an account claim. In self-custody, you hold the keys and full responsibility. Both have risks; the right choice depends on amount, skill and discipline.\n\nHow it works\nExchanges can freeze withdrawals, get hacked or go bankrupt — users then queue as creditors. Self-custody removes that counterparty risk but adds personal risk: lost seed phrase or one phishing click can empty the wallet.\n\nWorked example\nExample only: A common scam shows fake profit in a trading app and asks for a 'withdrawal tax' deposit. Real platforms deduct fees from balance; they never ask for extra crypto to release your own money.\n\nRisks and the truth\nGuaranteed daily returns, celebrity deepfake giveaways, WhatsApp/Telegram 'mentors' and recovery agents are the top traps. Pressure to act fast is itself the red flag.\n\nCommon mistakes\n- Keeping all funds on one exchange forever\n- Trusting profit screenshots in chat groups\n- Paying extra to 'unlock' withdrawals\n\nChecklist\n- Split funds: small trading amount on exchange, long-term in self-custody\n- Enable hardware/app-based 2FA, not only SMS\n- Verify every link from official sources\n\nSources to verify: FTC and CFTC crypto scam guidance; exchange proof-of-reserves disclosures.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "cpi-inflation-news-forex-impact", "title": "CPI News — How Inflation Data Moves Forex and Gold", "category": "Forex News Analysis", "description": "Reading CPI like a trader: expectation vs actual, Fed reaction, dollar and gold impact.", "difficulty": "Intermediate", "tags": ["CPI", "inflation", "forex news", "gold"], "reading_minutes": 4, "planned_video": "Reel 15 / New long needed", "article": "What it is\nCPI (Consumer Price Index) measures how fast consumer prices are rising. For forex, what matters is not the number alone but the surprise: actual inflation versus what the market already expected.\n\nHow it works\nHigher-than-expected CPI usually means the central bank may keep interest rates higher for longer, which can strengthen that currency and pressure gold. Lower-than-expected CPI can do the opposite. The first move often reverses as traders read details like core CPI.\n\nWorked example\nExample only: CPI expected 3.0%, actual 3.4% — dollar often jumps and gold dips in the first minutes, spreads widen, and stop losses get slipped. The same headline with actual 2.7% can reverse everything.\n\nRisks and the truth\nNews spikes cause slippage: your stop may fill far from its price. Trading the first seconds of CPI without a plan is gambling on a coin flip with wider costs.\n\nCommon mistakes\n- Trading CPI without checking the expected value\n- Using full lot size during the release\n- Ignoring core CPI and revisions\n\nChecklist\n- Note forecast, previous and actual before deciding\n- Reduce size or stay out during the spike\n- Wait for spread to normalise before entry\n\nSources to verify: US Bureau of Labor Statistics CPI releases; Federal Reserve statements.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "nfp-jobs-report-forex-impact", "title": "NFP — Jobs Report and Market Reaction", "category": "Forex News Analysis", "description": "Non-Farm Payrolls explained: why one jobs number shakes USD, gold and indices.", "difficulty": "Intermediate", "tags": ["NFP", "jobs report", "USD"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nNFP (Non-Farm Payrolls) is the monthly US jobs report showing how many jobs were added outside farming, plus unemployment rate and wage growth. It is one of the biggest scheduled movers for USD pairs and gold.\n\nHow it works\nStrong jobs and rising wages can push the Fed toward tighter policy, often supporting the dollar. Weak jobs can do the reverse. But the three parts can conflict — for example strong jobs with falling wages — causing whipsaw moves both ways.\n\nWorked example\nExample only: NFP prints far above forecast, gold drops sharply, then unemployment rises in the same report and gold recovers within minutes. Traders who chased the first candle got trapped twice.\n\nRisks and the truth\nNFP minutes have the widest spreads and fastest reversals of the month. A strategy that works in calm markets can fail purely due to execution cost during NFP.\n\nCommon mistakes\n- Reading only the headline jobs number\n- Placing pending orders both sides without spread awareness\n- Revenge trading after a news whipsaw\n\nChecklist\n- Read jobs, unemployment and wages together\n- Check revisions to previous months\n- Journal every news trade separately\n\nSources to verify: US Bureau of Labor Statistics Employment Situation; Federal Reserve communications.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "fomc-fed-interest-rate-decisions", "title": "FOMC and Interest Rate Decisions", "category": "Forex News Analysis", "description": "How Fed rate decisions, dot plots and press conferences move currencies and gold.", "difficulty": "Intermediate", "tags": ["FOMC", "Fed", "interest rate"], "reading_minutes": 4, "planned_video": "Reel 61 / New long needed", "article": "What it is\nThe FOMC is the US Federal Reserve committee that sets the benchmark interest rate. Higher rates generally attract money into dollar assets; lower rates can weaken the dollar and support gold, but expectations matter more than the decision itself.\n\nHow it works\nIf a rate hike is fully expected, the dollar may fall after it is announced — 'buy the rumour, sell the fact'. The statement wording, dot plot (future rate projections) and press conference often move markets more than the rate change.\n\nWorked example\nExample only: Rates stay unchanged as expected, but the Fed hints at future cuts. Gold can rally hard even though 'nothing changed', because the expected path changed.\n\nRisks and the truth\nPress conferences create two-way volatility for an hour. Position size that is safe normally can be dangerous during FOMC, especially with leverage.\n\nCommon mistakes\n- Trading only the headline rate decision\n- Ignoring the dot plot and press conference\n- Holding oversized positions through FOMC\n\nChecklist\n- Write market expectation before the event\n- Track statement language changes\n- Reduce risk before, not during, the event\n\nSources to verify: Federal Reserve FOMC statements, projections and press conferences.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "dxy-dollar-index-explained", "title": "DXY — Dollar Index Explained", "category": "Forex News Analysis", "description": "What DXY measures, why gold and crypto watch it, and its limits.", "difficulty": "Beginner", "tags": ["DXY", "dollar index"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nDXY measures the US dollar against a basket of major currencies, heavily weighted toward the euro. Rising DXY means a stronger dollar overall; falling DXY means a weaker dollar.\n\nHow it works\nGold, oil and crypto are priced in dollars, so a strong dollar often pressures them, while a weak dollar can support them. It is a tendency, not a law: gold can rise with DXY during fear events when both are bought as safety.\n\nWorked example\nExample only: DXY rises because the euro falls on European news, even with no US news. Gold traders who only watch DXY without knowing why it moved can misread the signal.\n\nRisks and the truth\nDXY is a basket, not the whole world; it says little directly about USD/INR. Correlation breaks exactly when traders rely on it most, during crises.\n\nCommon mistakes\n- Treating DXY-gold inverse relation as guaranteed\n- Ignoring which currency drives DXY\n- Using DXY alone as an entry signal\n\nChecklist\n- Check DXY direction before USD trades\n- Ask why DXY is moving today\n- Combine with yields and news context\n\nSources to verify: ICE US Dollar Index methodology; Federal Reserve exchange rate data.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "gold-and-news-relation", "title": "Gold and News — Why XAUUSD Reacts So Fast", "category": "Forex News Analysis", "description": "Real yields, dollar, fear and central-bank buying: the real drivers behind gold moves.", "difficulty": "Intermediate", "tags": ["gold", "XAUUSD", "news", "real yields"], "reading_minutes": 4, "planned_video": "Long 3 / New short needed", "article": "What it is\nGold pays no interest, so its biggest driver is real yield: interest rates minus inflation. When real yields fall, holding gold becomes more attractive versus bonds; when real yields rise, gold faces pressure.\n\nHow it works\nGold also reacts to dollar strength, geopolitical fear, and central-bank buying. News that raises rate expectations (hot CPI, hawkish Fed) often hits gold; news that raises fear or cut expectations often lifts it.\n\nWorked example\nExample only: War headlines can spike gold up even while the dollar also rises, because both are safety assets. A trader using only 'dollar up, gold down' logic gets confused in exactly those moments.\n\nRisks and the truth\nGold's daily range is large; a 0.01 lot still moves about $1 per $1 price change (100 oz contract). Oversizing gold is one of the fastest ways beginners blow accounts.\n\nCommon mistakes\n- Trading gold with forex-pair lot habits\n- Ignoring real yields and only watching headlines\n- Chasing fear spikes after the move\n\nChecklist\n- Check DXY and US yields before gold trades\n- Calculate dollar risk per $1 move\n- Respect news-day volatility in size\n\nSources to verify: World Gold Council demand reports; US Treasury real yield data.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "economic-calendar-kaise-padhein", "title": "How to Read an Economic Calendar", "category": "Forex News Analysis", "description": "Impact levels, forecast vs actual, and a safe routine for news days.", "difficulty": "Beginner", "tags": ["economic calendar", "news trading"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nAn economic calendar lists scheduled data releases with time, currency, impact level, forecast, previous and actual values. High-impact USD events move almost everything; low-impact events rarely matter.\n\nHow it works\nYour routine: check the calendar before the session, mark high-impact times for your pairs, decide in advance whether you will trade, reduce size or stay out. After release, compare actual with forecast — surprise size drives the move.\n\nWorked example\nExample only: Two events at the same time, CPI and retail sales, can push opposite directions. The calendar warned you; a trader who did not check blames 'manipulation' for predictable chaos.\n\nRisks and the truth\nCalendar times shift with daylight saving changes, and actual values can be revised later. News trading risk is execution: spreads widen and stops slip exactly when price moves fastest.\n\nCommon mistakes\n- Trading without checking today's calendar\n- Confusing event timezone with local time\n- Treating every red folder as a trading opportunity\n\nChecklist\n- Check calendar at session start daily\n- Set alerts 15 minutes before high impact\n- Write news plan before the release\n\nSources to verify: Official release schedules from BLS, Federal Reserve, ECB and RBI.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "ctc-vs-in-hand-salary", "title": "CTC vs In-Hand Salary — Real Maths", "category": "Salary Person", "description": "Why a ₹12 lakh CTC is not ₹1 lakh per month, and how to read an offer letter.", "difficulty": "Beginner", "tags": ["CTC", "in-hand", "salary"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nCTC (Cost to Company) is everything the company spends on you: basic salary, allowances, employer PF, gratuity, insurance and sometimes variable bonus. In-hand is what reaches your bank after employee PF, tax and other deductions.\n\nHow it works\nExample structure: basic is often 40-50% of CTC, employer PF and gratuity are inside CTC but not monthly cash, and variable pay may come yearly or not at all if targets miss. Two offers with same CTC can give very different monthly salary.\n\nWorked example\nExample only: ₹12,00,000 CTC may mean roughly ₹75,000-85,000 monthly in-hand depending on structure, not ₹1,00,000. Always ask for the detailed salary breakup before resigning from a current job.\n\nRisks and the truth\nJoining bonuses often have repayment clauses if you leave early. ESOPs and variable pay are not guaranteed cash and should not be counted for EMI decisions.\n\nCommon mistakes\n- Comparing offers only by CTC headline\n- Counting variable pay as fixed salary\n- Not asking for salary breakup in writing\n\nChecklist\n- Ask for fixed vs variable split\n- Calculate monthly in-hand from breakup\n- Check PF, gratuity and bonus conditions\n\nSources to verify: EPFO and Income Tax Department guidance; your offer letter breakup.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "pf-epf-provident-fund-basics", "title": "PF / EPF — Your Retirement Money Explained", "category": "Salary Person", "description": "Employee and employer PF contributions, interest, withdrawal rules and UAN care.", "difficulty": "Beginner", "tags": ["PF", "EPF", "retirement", "UAN"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nEPF is a retirement savings scheme for salaried employees. You contribute 12% of basic salary plus dearness allowance, and your employer contributes a matching amount split between EPF and the pension scheme EPS.\n\nHow it works\nThe balance earns interest declared yearly by the government, and it is one of the safest long-term savings for employees. Your UAN stays the same across jobs; transferring PF between employers keeps compounding uninterrupted.\n\nWorked example\nExample only: Basic salary ₹30,000 means employee PF ₹3,600 monthly. Over a 30-year career with increments, this forced saving quietly becomes a large retirement corpus — if not withdrawn at every job change.\n\nRisks and the truth\nWithdrawing PF at every switch destroys compounding and may attract tax if withdrawn before five years of service. Keep KYC, nomination and bank details updated to avoid claim rejection.\n\nCommon mistakes\n- Withdrawing PF for small expenses\n- Not transferring PF after job change\n- Ignoring nomination and KYC updates\n\nChecklist\n- Activate and secure your UAN\n- Transfer PF on every job switch\n- Check passbook yearly\n\nSources to verify: EPFO official member services and interest rate notifications.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "income-tax-basics-salaried", "title": "Income Tax Basics for Salaried Persons", "category": "Salary Person", "description": "Old vs new regime, TDS, Form 16 and deductions every salary person should know.", "difficulty": "Beginner", "tags": ["income tax", "TDS", "Form 16", "regime"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nSalaried tax is mostly collected monthly as TDS by your employer based on your declared investments and chosen regime. The new regime offers lower rates with fewer deductions; the old regime allows deductions like 80C, HRA and home-loan interest.\n\nHow it works\nThe right regime depends on your deductions: high HRA, 80C and loan interest can favour old regime; few deductions usually favour new. Filing a return is still required even if TDS was deducted, to claim refunds and keep records clean.\n\nWorked example\nExample only: Two employees with same salary can pay different tax if one claims HRA and 80C under old regime while the other uses new regime rates. Compare both calculations before declaring to your employer.\n\nRisks and the truth\nWrong declarations cause higher TDS later or tax notices. Crypto and F&O income have special tax treatment in India and must be reported honestly; hiding income is far costlier than paying tax.\n\nCommon mistakes\n- Not comparing old vs new regime yearly\n- Missing Form 16 and AIS reconciliation\n- Hiding trading or crypto income\n\nChecklist\n- Compare regimes before declaration deadline\n- Match Form 16, AIS and bank interest\n- File return even if TDS is done\n\nSources to verify: Income Tax Department official portal and regime comparison guidance.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "salary-budget-system", "title": "Salary Budget System That Actually Works", "category": "Salary Person", "description": "Pay-yourself-first budgeting, emergency fund order and controlling lifestyle inflation.", "difficulty": "Beginner", "tags": ["salary budget", "emergency fund", "savings"], "reading_minutes": 4, "planned_video": "Reel 20 / Reel 32", "article": "What it is\nA salary budget fails when saving is whatever is left at month-end. The working order is reverse: salary arrives, savings and investments move out first, bills and spending live on the rest.\n\nHow it works\nBuild in this order: one month emergency buffer, clear high-interest debt, grow emergency fund to 3-6 months of expenses, then long-term investing like SIP and PF top-up. Track spending for one month before judging where money leaks.\n\nWorked example\nExample only: ₹60,000 salary with 20% saved first means ₹12,000 invested monthly. At an assumed 12% yearly return for 20 years that is roughly ₹1.18 crore — an illustration of consistency, not a guaranteed return.\n\nRisks and the truth\nLifestyle inflation eats every increment: salary doubles, spending doubles, savings stay flat. Fix a rule that at least half of every raise goes to savings before lifestyle upgrades.\n\nCommon mistakes\n- Saving only month-end leftovers\n- Investing before emergency fund exists\n- Upgrading lifestyle with every increment\n\nChecklist\n- Automate savings on salary day\n- Keep emergency fund in savings account or liquid fund\n- Raise SIP with every increment\n\nSources to verify: RBI financial education material; SEBI investor awareness resources.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "increment-negotiation-and-side-income-truth", "title": "Increment, Negotiation and Side Income Truth", "category": "Salary Person", "description": "How increments really work, negotiating with data, and honest side-income maths.", "difficulty": "Beginner", "tags": ["increment", "negotiation", "side income"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nIncrements depend on company budget, your performance rating, market salary for your role and manager advocacy. A 5% increment when inflation is 6% is a real pay cut, which is why market correction through job switch often beats loyalty.\n\nHow it works\nNegotiate with evidence: measurable results, market data for your role, and a clear ask. For side income, count hours honestly — a side hustle earning ₹10,000 for 60 hours is ₹167 per hour before costs and tax.\n\nWorked example\nExample only: Trading as side income with borrowed money or office hours usually destroys both salary focus and capital. Skill-based side income (freelancing your job skill) has far better odds than speculation.\n\nRisks and the truth\nCheck your employment contract for moonlighting clauses before side work. Side income is taxable and must be reported; ignoring this creates notices later.\n\nCommon mistakes\n- Negotiating without performance data\n- Counting side income without hours and costs\n- Breaking employment contract clauses\n\nChecklist\n- Document achievements through the year\n- Research market salary before appraisal\n- Report side income in tax return\n\nSources to verify: Your employment contract; Income Tax Department guidance on other income.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "student-pocket-money-and-first-bank-account", "title": "Student Money: Pocket Money and First Bank Account", "category": "Student", "description": "Budgeting pocket money, choosing a first account and building a savings habit early.", "difficulty": "Beginner", "tags": ["student", "pocket money", "bank account"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nStudent money management is training for salary life. Split pocket money into needs (travel, food, recharge), wants (outings, subscriptions) and a small savings part, even if it is only 10%.\n\nHow it works\nA basic savings account with UPI and a debit card is enough; avoid credit cards and pay-later products as a student. The habit of tracking every expense for one month teaches more than any finance video.\n\nWorked example\nExample only: ₹5,000 monthly pocket money, saving ₹500 for 12 months builds ₹6,000 emergency money — enough for a phone repair without borrowing from friends or apps.\n\nRisks and the truth\nLoan apps targeting students charge extreme interest and harass contacts on default. No gadget is worth a debt trap before your first salary.\n\nCommon mistakes\n- Spending first, saving never\n- Using pay-later and loan apps\n- Not tracking small daily expenses\n\nChecklist\n- Track expenses for 30 days\n- Save 10% before spending\n- Keep one simple bank account\n\nSources to verify: RBI financial literacy material for students; bank account terms.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "upi-and-online-safety-students", "title": "UPI and Online Safety for Students", "category": "Student", "description": "QR scams, fake payment screenshots, OTP fraud and safe digital payment habits.", "difficulty": "Beginner", "tags": ["UPI", "online safety", "scams"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nUPI fraud works through urgency and confusion: fake QR codes that take money instead of giving, payment-request links disguised as refunds, and callers asking for OTP or PIN. Receiving money never requires entering your PIN.\n\nHow it works\nAlways verify payment in your own bank app, not a screenshot. Sellers should use their own QR and check credit; buyers should confirm receiver name before paying. Screen-sharing apps during banking calls are a major red flag.\n\nWorked example\nExample only: A 'buyer' sends a QR and says scan to receive ₹10,000. Scanning and entering PIN actually sends money. This single trick empties student accounts every day in India.\n\nRisks and the truth\nIf fraud happens, report immediately to your bank and the national cybercrime helpline 1930; speed improves recovery chances. Never share OTP, PIN or CVV with anyone claiming to be bank staff.\n\nCommon mistakes\n- Entering PIN to receive money\n- Trusting payment screenshots\n- Sharing OTP with 'bank officers'\n\nChecklist\n- Verify credit in your own app\n- Never share OTP or PIN\n- Report fraud on 1930 immediately\n\nSources to verify: NPCI UPI safety guidance; National Cyber Crime Reporting Portal.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "skill-vs-degree-student-guide", "title": "Skill vs Degree — Honest Student Guide", "category": "Student", "description": "What degrees actually give, which skills pay, and how to combine both without wasting years.", "difficulty": "Beginner", "tags": ["skill", "degree", "career", "student"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nA degree gives eligibility, network and structured basics; skills give employability and income. The honest answer is not either-or: the degree opens the door, demonstrable skill decides salary and growth.\n\nHow it works\nEmployers test what you can do: projects, internships, communication and problem solving. A student who builds real projects during college usually beats a topper with only theory in private-sector hiring, while government jobs still run on degrees and exams.\n\nWorked example\nExample only: Two graduates apply for a data job. One shows three real projects and an internship; the other shows only marks. The project student gets interviewed first in most private companies.\n\nRisks and the truth\nExpensive private degrees funded by large loans need salary maths before admission. Course-selling influencers profit from your fear; verify placement claims from actual alumni.\n\nCommon mistakes\n- Collecting certificates without projects\n- Taking huge loans without salary research\n- Copying career choices from influencers\n\nChecklist\n- Build projects every semester\n- Do internships before final year\n- Verify placement claims independently\n\nSources to verify: UGC and AICTE institution disclosures; company job descriptions for skill demand.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "student-loan-and-fno-crypto-trap", "title": "Student Loan Truth and the F&O / Crypto Trap", "category": "Student", "description": "Education loan maths, and why leveraged trading destroys student capital and studies.", "difficulty": "Beginner", "tags": ["student loan", "F&O", "crypto trap"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nAn education loan is useful only if the course realistically raises income enough to repay with interest. Compare total repayment, moratorium interest and realistic starting salary — not the college brochure's highest package.\n\nHow it works\nF&O and leveraged crypto trading are marketed to students as quick income. SEBI studies have repeatedly shown the large majority of individual F&O traders lose money. Borrowed money, pocket money and exam time lost make the damage double.\n\nWorked example\nExample only: ₹20,000 pocket-money capital in options can go to near zero in a few expiry trades. The same ₹20,000 in a skill course or index SIP keeps future options open.\n\nRisks and the truth\nTrading addiction signs: hiding losses, borrowing to recover, checking charts in class. If trading controls your mood and studies, stop and talk to someone — capital can return, years cannot.\n\nCommon mistakes\n- Taking loans for low-return courses\n- Trading F&O with pocket or borrowed money\n- Hiding losses from family\n\nChecklist\n- Calculate total loan repayment before signing\n- No leverage while studying\n- Learn markets with paper trading and journal\n\nSources to verify: SEBI studies on individual F&O trader losses; RBI education loan guidance.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "business-cashflow-vs-profit", "title": "Business Cashflow vs Profit", "category": "Business", "description": "Why profitable businesses still run out of cash, and how to track money movement weekly.", "difficulty": "Beginner", "tags": ["cashflow", "profit", "business"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nProfit is sales minus costs on paper. Cashflow is actual money entering and leaving the bank. A business can show profit while dying because customers pay late but rent, salaries and suppliers demand payment now.\n\nHow it works\nTrack a simple weekly cashflow: opening balance, expected receipts with dates, fixed outflows, and closing balance. Offer small early-payment discounts or take advances to shorten the gap between delivery and payment.\n\nWorked example\nExample only: ₹10 lakh monthly sales at 20% margin is ₹2 lakh profit, but if customers pay after 60 days while expenses are ₹8 lakh monthly, the business needs roughly ₹16 lakh working capital to survive its own growth.\n\nRisks and the truth\nMixing personal and business money hides the real picture. Separate accounts and a weekly cash review prevent most small-business surprises.\n\nCommon mistakes\n- Celebrating sales while bank balance falls\n- Giving long credit without limits\n- Mixing personal and business accounts\n\nChecklist\n- Weekly cashflow sheet with dates\n- Advance or milestone payments\n- Separate business bank account\n\nSources to verify: MSME and RBI financial literacy material for small businesses.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "revenue-vs-profit-and-margin", "title": "Revenue vs Profit and Margin Maths", "category": "Business", "description": "Gross margin, net margin and break-even: the three numbers every owner must know.", "difficulty": "Beginner", "tags": ["revenue", "margin", "break-even"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nRevenue is total sales. Gross profit is revenue minus direct cost of goods or service. Net profit is what remains after rent, salaries, marketing, interest and tax. Margin percentages show how much of each rupee survives.\n\nHow it works\nBreak-even sales equal fixed costs divided by gross margin percentage. Below that level the business loses money even while looking busy; above it, each extra sale contributes directly to profit.\n\nWorked example\nExample only: Fixed costs ₹2,00,000 monthly and 40% gross margin means break-even sales of ₹5,00,000. At ₹4,00,000 sales the business is busy and still losing money.\n\nRisks and the truth\nDiscounting to increase revenue can destroy margin faster than volume replaces it. A 10% discount on a 30% margin product needs roughly 50% more volume just to stand still.\n\nCommon mistakes\n- Chasing revenue without margin\n- Discounting without volume maths\n- Not knowing break-even sales\n\nChecklist\n- Calculate gross and net margin monthly\n- Know break-even before hiring or expanding\n- Price from costs plus margin, not competitor fear\n\nSources to verify: Basic accounting references; MSME cost and pricing guides.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "gst-and-invoice-basics-business", "title": "GST and Invoice Basics for Business", "category": "Business", "description": "When GST registration is needed, input credit, and invoice discipline that prevents payment delays.", "difficulty": "Beginner", "tags": ["GST", "invoice", "business tax"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nGST registration becomes mandatory beyond turnover thresholds that differ for goods and services, and for inter-state and e-commerce selling in many cases. Registered businesses collect GST from customers and claim input tax credit on purchases.\n\nHow it works\nA proper invoice carries GSTIN, invoice number, date, buyer details, HSN/SAC, taxable value and tax split (CGST/SGST or IGST). Clear payment terms on the invoice — due date, late fee, bank details — reduce payment delays more than reminder calls.\n\nWorked example\nExample only: Selling ₹1,00,000 plus 18% GST means collecting ₹1,18,000, but GST paid on inputs can be offset, so net GST payable is only on value added. Pricing without understanding this breaks margins.\n\nRisks and the truth\nLate GST filing attracts fees and interest, and mismatched invoices block buyers' input credit, damaging relationships. Take a CA's help for registration and monthly filing discipline.\n\nCommon mistakes\n- Collecting GST without registration clarity\n- Invoices without payment terms\n- Missing filing deadlines\n\nChecklist\n- Confirm registration need with a CA\n- Use numbered invoices with due dates\n- Reconcile purchases monthly for input credit\n\nSources to verify: GST portal official guidance and notifications.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "business-loan-and-working-capital", "title": "Business Loan and Working Capital Truth", "category": "Business", "description": "Term loan vs working capital, interest cost maths and when debt helps or kills.", "difficulty": "Beginner", "tags": ["business loan", "working capital", "EMI"], "reading_minutes": 4, "planned_video": "Reel 103 / New long needed", "article": "What it is\nA term loan funds assets like machines or setup and is repaid over years. Working capital funds the gap between paying suppliers and receiving customer money. Using a long-term loan for daily expenses, or short-term debt for assets, creates repayment mismatch.\n\nHow it works\nCompare total interest cost, not only EMI. A lower EMI from longer tenure can cost far more overall. Lenders check bank statements, GST returns, existing EMIs and credit history — clean records get cheaper money.\n\nWorked example\nExample only: ₹10 lakh at 14% for 3 years costs roughly ₹2.3 lakh total interest. If the funded activity earns less than that after costs, the loan destroys value even if EMI feels manageable.\n\nRisks and the truth\nPersonal guarantees and pledged property mean business failure can reach family assets. Borrow against confirmed orders and receivables, not hope.\n\nCommon mistakes\n- Borrowing for expenses, not assets or orders\n- Comparing only EMI, not total interest\n- Pledging home without worst-case plan\n\nChecklist\n- Match loan type to purpose\n- Calculate total interest before signing\n- Keep GST and bank records clean\n\nSources to verify: RBI lending guidance; bank sanction letter terms.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}, {"slug": "inventory-and-marketing-budget", "title": "Inventory and Marketing Budget Control", "category": "Business", "description": "Dead stock, reorder discipline and marketing spend that is measured, not guessed.", "difficulty": "Beginner", "tags": ["inventory", "marketing budget", "business"], "reading_minutes": 4, "planned_video": "New short + long video needed", "article": "What it is\nInventory is cash sitting on shelves. Dead stock older than 90 days usually needs discounting to convert back to cash, because styles, expiry and technology reduce its value every month.\n\nHow it works\nMarketing budget should be a planned percentage of revenue with tracking per channel: cost per lead, cost per sale and repeat purchase rate. Spend that cannot be measured will quietly eat margin.\n\nWorked example\nExample only: ₹3 lakh dead stock sold at 30% discount returns ₹2.1 lakh cash for fast-moving products. Holding it for a year hoping for full price often returns less after storage and damage.\n\nRisks and the truth\nOverstocking before festivals or trends without sell-through data locks working capital. Influencer and ad spends without tracking codes are donations, not marketing.\n\nCommon mistakes\n- Buying stock on supplier pressure\n- No dead-stock review\n- Marketing without tracking results\n\nChecklist\n- Monthly stock ageing report\n- Reorder points from actual sales data\n- Track every marketing channel's cost per sale\n\nSources to verify: MSME inventory and marketing guides; your own sales records.\n\nResearch updated Dec 2026. Facts, rules and project data change — verify the latest from official sources before any decision. Education only, not financial advice."}];
const LEARN_CATEGORIES = ["Trading Basics","Crypto","Crypto Coins Fundamental","Blockchain Basics","Forex & Gold","Forex News Analysis","Business Models","Financial Knowledge","Salary Person","Student","Business"];
function learnRow(t,i){return {id:t.slug,slug:t.slug,title:t.title,category:t.category,description:t.description,article:t.article,difficulty:t.difficulty,tags:(t.tags||[]).join(", "),reading_minutes:t.reading_minutes,long_video_url:"",short_instagram_url:"",short_youtube_url:"",planned_video:t.planned_video,published:true,sort_order:i+1,url:""};}
function validVideoUrl(u){u=String(u||"").trim();return !u||/^https:\/\/(www\.)?(youtube\.com|youtu\.be|instagram\.com)\//i.test(u);}
let learnSeeded=false, learnCache=null, learnCacheAt=0;
async function seedLearnTopics(force){
  if(!pool) return LEARN_TOPICS.map(learnRow);
  if(!force && learnCache && Date.now()-learnCacheAt<300000) return learnCache;
  if(learnSeeded && !force){
    const r0=await pool.query("SELECT * FROM lessons ORDER BY category,sort_order,created_at");
    learnCache=r0.rows; learnCacheAt=Date.now(); return learnCache;
  }
  for(let i=0;i<LEARN_TOPICS.length;i++){const t=LEARN_TOPICS[i];
    await pool.query(`INSERT INTO lessons (id,title,category,description,url,sort_order,slug,article,difficulty,tags,reading_minutes,planned_video,published)
      VALUES ($1,$2,$3,$4,'',$5,$6,$7,$8,$9,$10,$11,TRUE) ON CONFLICT (slug) DO NOTHING`,
      [crypto.randomUUID(),t.title,t.category,t.description,i+1,t.slug,t.article,t.difficulty,(t.tags||[]).join(", "),t.reading_minutes,t.planned_video]).catch(e=>console.warn("Learn seed skipped:",t.slug,e.message));
  }
  /* Legacy starter cards are superseded by researched topics: unpublish, never delete. */
  await pool.query("UPDATE lessons SET published=FALSE WHERE slug IS NULL").catch(()=>{});
  const r=await pool.query("SELECT * FROM lessons ORDER BY category,sort_order,created_at");
  learnSeeded=true; learnCache=r.rows; learnCacheAt=Date.now();
  return r.rows;
}
async function learnPayload(q,category,admin){
  let rows=await seedLearnTopics(admin);
  if(!admin) rows=rows.filter(r=>r.published!==false);
  if(category && LEARN_CATEGORIES.includes(category)) rows=rows.filter(r=>r.category===category);
  if(q){const s=String(q).toLowerCase();rows=rows.filter(r=>[r.title,r.description,r.article,r.tags,r.category].join(" ").toLowerCase().includes(s));}
  return rows;
}

const server = http.createServer(async (req, res) => {
  res._pvReq = req;
  applySecurityHeaders(req, res);
  if (req.method === "OPTIONS") return sendJson(res, 204, {});
  if (req.method === "HEAD") { /* crawlers/uptime tools: same status/headers as GET, no body */
    req.method = "GET";
    const origEnd = res.end.bind(res);
    res.end = (chunk, enc, cb) => origEnd(typeof enc === "function" ? enc : cb);
  }
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const p = url.pathname;
  try {
    if (req.method === "GET" && (p === "/" || p === "/index.html")) return serveStatic(res, "index.html", "text/html; charset=utf-8");
    if (req.method === "GET" && p === "/sw.js") return serveStatic(res, "sw.js", "application/javascript; charset=utf-8");


    /* SEO public routes */
    if (req.method === "GET" && p === "/robots.txt") {
      res.writeHead(200, {"Content-Type":"text/plain; charset=utf-8","Cache-Control":"public, max-age=86400"});
      return res.end(`User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ${SITE_URL}/sitemap.xml\n`);
    }
    if (req.method === "GET" && p === "/sitemap.xml") {
      res.writeHead(200, {"Content-Type":"application/xml; charset=utf-8","Cache-Control":"public, max-age=3600"});
      return res.end(sitemapXml());
    }
    if (req.method === "GET" && (p === "/og-image.jpg" || p === "/favicon.ico")) {
      const buf = ogImageBuffer();
      if (!buf) return sendJson(res, 404, { error: "Not found" });
      res.writeHead(200, {"Content-Type":"image/jpeg","Cache-Control":"public, max-age=604800, immutable"});
      return res.end(buf);
    }
    if (req.method === "GET" && p === "/learn") {
      const byCat = {};
      for (const t of LEARN_TOPICS) (byCat[t.category] ||= []).push(t);
      const body = `<h1>Learn Trading, Crypto, Forex and Money — Free Research Library</h1>
<p class="lede">${LEARN_TOPICS.length} researched topics in simple English: trading basics, crypto and blockchain, forex and gold news, salary, student and business finance. Education and risk awareness only.</p>
<a class="cta" href="/#learn">Open Learn in Parth Vision</a>`
        + Object.entries(byCat).map(([cat,items])=>`<h2>${escHtml(cat)}</h2>`+items.map(t=>
          `<div class="card"><a href="/learn/${t.slug}"><strong>${escHtml(t.title)}</strong></a><br><span class="lede">${escHtml(t.description)}</span></div>`).join("")).join("");
      return sendHtml(res, seoPage("Learn Trading, Crypto, Forex and Money | Parth Vision",
        `${LEARN_TOPICS.length} free researched topics on trading, crypto, forex, salary, student and business finance. Simple English, worked examples, risks and checklists.`,
        SITE_URL+"/learn", body));
    }
    if (req.method === "GET" && p.startsWith("/learn/")) {
      const slug = decodeURIComponent(p.slice(7)).replace(/\/$/,"");
      const t = LEARN_TOPICS.find(x=>x.slug===slug);
      if (!t) return sendHtml(res, seoPage("Topic not found | Parth Vision","This Learn topic does not exist.",
        SITE_URL+"/learn", `<h1>Topic not found</h1><p class="lede">Browse all topics in the Learn library.</p><a class="cta" href="/learn">All Learn topics</a>`), 404);
      const related = LEARN_TOPICS.filter(x=>x.category===t.category && x.slug!==t.slug).slice(0,4);
      const body = `<p class="tag">${escHtml(t.category)} · ${escHtml(t.difficulty||"")} · ${t.reading_minutes||3} min read</p>
<h1>${escHtml(t.title)}</h1><p class="lede">${escHtml(t.description)}</p>
<a class="cta" href="/#learn">Read and watch in Parth Vision</a><a class="ghost" href="/learn">All topics</a>
${articleHtml(t.article)}
<h2>Keep learning</h2><ul>${related.map(r=>`<li><a href="/learn/${r.slug}">${escHtml(r.title)}</a></li>`).join("")}</ul>`;
      return sendHtml(res, seoPage(`${t.title} | Parth Vision Learn`, t.description,
        `${SITE_URL}/learn/${t.slug}`, body, "article",
        {"@context":"https://schema.org","@type":"Article","headline":t.title,"description":t.description,
         "author":{"@type":"Organization","name":"Parth Vision"},"publisher":{"@type":"Organization","name":"Parth Vision","logo":SITE_URL+"/og-image.jpg"},
         "mainEntityOfPage":`${SITE_URL}/learn/${t.slug}`,"articleSection":t.category,"keywords":(t.tags||[]).join(", ")}));
    }
    if (req.method === "GET" && p.startsWith("/tools/")) {
      const slug = decodeURIComponent(p.slice(7)).replace(/\/$/,"");
      const t = SEO_TOOLS.find(x=>x.slug===slug);
      if (!t) return sendHtml(res, seoPage("Tool not found | Parth Vision","This tool does not exist.",
        SITE_URL+"/#tools", `<h1>Tool not found</h1><a class="cta" href="/#tools">All free tools</a>`), 404);
      const others = SEO_TOOLS.filter(x=>x.slug!==t.slug);
      const body = `<p class="tag">Free tool</p><h1>${escHtml(t.name)} — Free Online</h1>
<p class="lede">${escHtml(t.desc)}</p>
<a class="cta" href="/#tools">Open the free ${escHtml(t.phrase)}</a><a class="ghost" href="/learn">Learn the concept first</a>
<div class="card"><strong>Honest note:</strong> calculator results use the numbers and assumptions you enter. They are education tools, not financial advice and not a promise of any outcome.</div>
<h2>More free tools</h2><ul>${others.map(o=>`<li><a href="/tools/${o.slug}">${escHtml(o.name)}</a></li>`).join("")}</ul>`;
      return sendHtml(res, seoPage(`${t.name} — Free Online | Parth Vision`, t.desc,
        `${SITE_URL}/tools/${t.slug}`, body, "website",
        {"@context":"https://schema.org","@type":"WebApplication","name":t.name,"url":`${SITE_URL}/tools/${t.slug}`,
         "applicationCategory":"FinanceApplication","operatingSystem":"Web",
         "offers":{"@type":"Offer","price":"0","priceCurrency":"USD"},
         "publisher":{"@type":"Organization","name":"Parth Vision"}}));
    }
    if (req.method === "GET" && p === "/api/health") {
      return sendJson(res, 200, {
        ok: true, service: "parth-vision", version: "5.17.1",
        database: pool ? "connected" : "unavailable",
        features: ["public-overview","member-app","multi-currency","futures-journal","spot-dca-journal","spot-dca-holdings","dca-calculator","markets-ticker","economic-calendar","currency-strength","entries","trades","dca","watchlist","dca-plans","payments","wallet-payments","admin-panel","price-alerts","watchlist-live","fear-greed","reminders","budget-planner","invoice-gst","goal-tracker","loan-vs-invest","currency-converter","learn-lessons","learn-research","referral","help-assistant","schedule-planning","daily-work-log","daily-expenses","expense-statement","premium-limits","chat-v2","personal-messages","audio-calling","profile-system","people-search","forgot-password","security-headers"],
      });
    }
    if (req.method === "GET" && p === "/api/config") return sendJson(res, 200, { config: await configPayload() });

    if (req.method === "GET" && p === "/api/market/ticker") {
      try { return sendJson(res, 200, await tickerPayload()); }
      catch { return sendJson(res, 200, { updatedAt: new Date().toISOString(), items: [], note: "Market data temporarily unavailable." }); }
    }
    if (req.method === "GET" && p === "/api/market/ohlc") {
      const sym = String(url.searchParams.get("symbol") || "").toUpperCase().replace(/USDT$/, "");
      const tf = [15,60,240,1440].includes(Number(url.searchParams.get("tf"))) ? Number(url.searchParams.get("tf")) : 60;
      const entry = CRYPTO.find((c) => c[0] === sym);
      if (!entry) return sendJson(res, 200, { available:false, symbol:sym, tf,
        note:"OHLC strip is live for crypto (Kraken). For forex/gold the free feed gives price only — use the chart candle values." });
      try {
        const data = await cachedFetch("ohlc-" + entry[2] + "-" + tf, 30000, async () => {
          const r = await fetchJson("https://api.kraken.com/0/public/OHLC?pair=" + entry[2] + "&interval=" + tf, 6000);
          const rows = r.result && r.result[entry[3]];
          if (!rows || !rows.length) throw new Error("no rows");
          const last = rows[rows.length - 1];
          return { available:true, symbol:sym, tf, source:"Kraken",
            open:Number(last[1]), high:Number(last[2]), low:Number(last[3]), close:Number(last[4]),
            candleStart:new Date(Number(last[0]) * 1000).toISOString() };
        });
        return sendJson(res, 200, data);
      } catch { return sendJson(res, 200, { available:false, symbol:sym, tf, note:"OHLC temporarily unavailable." }); }
    }
    if (req.method === "GET" && p === "/api/market/calendar") {
      try { return sendJson(res, 200, await calendarPayload()); }
      catch { return sendJson(res, 200, { updatedAt: new Date().toISOString(), events: [], note: "Calendar feed temporarily unavailable." }); }
    }
    if (req.method === "GET" && p === "/api/market/strength") {
      try { return sendJson(res, 200, await strengthPayload()); }
      catch { return sendJson(res, 200, { updatedAt: new Date().toISOString(), available: false, currencies: [] }); }
    }
    if (req.method === "GET" && p === "/api/fx") {
      try { const fx = await fxRates(); return sendJson(res, 200, { base: fx.base, date: fx.date, rates: fx.rates }); }
      catch { return sendJson(res, 200, { base: "USD", date: null, rates: { USD: 1 }, note: "Exchange rates temporarily unavailable." }); }
    }


    if (req.method === "GET" && p === "/api/market/fear-greed") {
      try { return sendJson(res, 200, await fearGreedPayload()); }
      catch { return sendJson(res, 200, { available:false, value:null, label:"", note:"Fear & Greed data temporarily unavailable." }); }
    }
    if (req.method === "GET" && p === "/api/learn") {
      return sendJson(res, 200, { lessons: await learnPayload(url.searchParams.get("q")||"", url.searchParams.get("category")||"", false) });
    }

    /* Forgot password (v5.16.0): the response is always the same generic
       message whether or not the account exists, so this endpoint can
       never be used to check which emails/handles are registered. With
       RESEND_API_KEY configured the reset link is emailed; without it the
       request waits in the Admin Panel for the admin to generate the
       link/code. Rate-limited per IP and per identifier. */
    if (req.method === "POST" && p === "/api/auth/forgot") {
      const generic = { ok: true,
        message: "If an account matches, a password reset link has been prepared. "
          + "Check your email if email reset is enabled, or contact Parth Vision support "
          + "with your handle to get your reset link. The link works for 1 hour.",
        emailConfigured: Boolean(String(process.env.RESEND_API_KEY || "").trim()) };
      let b = {};
      try { b = await readBody(req); } catch { return sendJson(res, 200, generic); }
      const id = String(b.email || b.identifier || "").trim().toLowerCase().slice(0, 160);
      const ip = clientIp(req);
      if (!id || rateLimited("forgot:id:" + ip + ":" + id, 5, 3600000)
          || rateLimited("forgot:ip:" + ip, 20, 3600000) || !pool)
        return sendJson(res, 200, generic);
      try {
        const found = await pool.query(
          `SELECT email FROM users WHERE email=$1 OR LOWER(handle)=LOWER($2)
           OR LOWER(username)=LOWER($3) LIMIT 1`,
          [id, normalizeHandle(id), id.replace(/^@/, "")]);
        if (found.rowCount) {
          const { token } = await createResetToken(found.rows[0].email, "forgot");
          await sendResetEmail(found.rows[0].email, token);
        }
      } catch (err) { console.warn("Forgot-password handling skipped:", err.message); }
      return sendJson(res, 200, generic);
    }
    if (req.method === "POST" && p === "/api/auth/reset") {
      if (rateLimited("reset:ip:" + clientIp(req), 10, 3600000)) return tooMany(res);
      if (!pool) return sendJson(res, 503, { error: "Accounts are not active on this server yet.", code: "SERVICE_UNAVAILABLE" });
      const b = await readBody(req);
      let token = String(b.token || b.code || "").trim();
      const linkMatch = token.match(/[?&]reset=([0-9a-f]{64})/i);
      if (linkMatch) token = linkMatch[1];
      const newPassword = String(b.newPassword || b.password || "");
      if (!/^[0-9a-f]{64}$/i.test(token))
        return sendJson(res, 400, { error: "This reset link is invalid or has expired. Please request a new one." });
      if (newPassword.length < 8 || newPassword.length > 128)
        return sendJson(res, 400, { error: "New password must be between 8 and 128 characters." });
      const row = (await pool.query(
        "SELECT * FROM password_reset_tokens WHERE token_hash=$1", [resetTokenHash(token.toLowerCase())])).rows[0];
      if (!row || row.used_at || new Date(row.expires_at).getTime() < Date.now())
        return sendJson(res, 400, { error: "This reset link is invalid or has expired. Please request a new one." });
      await pool.query("UPDATE users SET password_hash=$1 WHERE email=$2",
        [hashPassword(newPassword), row.email]);
      await pool.query("UPDATE password_reset_tokens SET used_at=NOW() WHERE email=$1 AND used_at IS NULL",
        [row.email]);
      /* Every old session ends: a reset must lock out whoever had the old password. */
      await pool.query("DELETE FROM sessions WHERE email=$1", [row.email]);
      await pool.query("INSERT INTO audit_logs (id,actor,action,details) VALUES ($1,$2,'password-reset',$3)",
        [crypto.randomUUID(), row.email, JSON.stringify({ source: row.source })]).catch(() => {});
      return sendJson(res, 200, { ok: true, message: "Password changed. Please log in with your new password." });
    }
    /* Handle availability (signup + profile edit). Public, rate-limited,
       reveals only whether one handle can be used. */
    if (req.method === "GET" && (p === "/api/auth/handle-available" || p === "/api/profile/handle-available")) {
      if (rateLimited("handle-check:ip:" + clientIp(req), 60, 60000)) return tooMany(res);
      if (!pool) return sendJson(res, 503, { error: "Accounts are not active on this server yet.", code: "SERVICE_UNAVAILABLE" });
      const handle = normalizeHandle(url.searchParams.get("handle") || "");
      const name = handle.slice(1);
      if (!validHandleName(name))
        return sendJson(res, 200, { handle, valid: false, available: false,
          reason: RESERVED_HANDLES.has(name) ? "That handle is reserved."
            : "Use 3-30 characters: start with a letter, then letters, numbers or underscore." });
      const { user } = await authUser(req).catch(() => ({ user: null }));
      if (user && String(user.handle || "").toLowerCase() === handle)
        return sendJson(res, 200, { handle, valid: true, available: true, reason: "This is your current handle." });
      const taken = await pool.query(
        "SELECT 1 FROM users WHERE LOWER(handle)=LOWER($1) OR LOWER(username)=LOWER($2) LIMIT 1",
        [handle, name]);
      return sendJson(res, 200, { handle, valid: true, available: !taken.rowCount,
        reason: taken.rowCount ? "That handle is already taken." : "Handle is available." });
    }

    if (!pool && p.startsWith("/api/")) {
      return sendJson(res, 503, { error: "Accounts are not active on this server yet. The database connection is pending — please try again after setup is complete.", code: "SERVICE_UNAVAILABLE" });
    }

    if (req.method === "POST" && p === "/api/visit") {
      if (rateLimited("visit:ip:" + clientIp(req), 120, 60000)) return tooMany(res);
      const b = await readBody(req);
      const { user } = await authUser(req).catch(() => ({ user: null }));
      await pool.query("INSERT INTO page_visits (id,path,member_id,user_agent,referrer) VALUES ($1,$2,$3,$4,$5)",
        [crypto.randomUUID(), String(b.path || "/").slice(0, 120), user ? user.member_id : null,
         String(req.headers["user-agent"] || "").slice(0, 300),
         String(b.referrer || req.headers.referer || "").slice(0, 300)]);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && p === "/api/auth/signup") {
      if (rateLimited("signup:ip:" + clientIp(req), 20, 3600000)) return tooMany(res);
      const b = await readBody(req);
      const email = String(b.email || "").trim().toLowerCase();
      const password = String(b.password || "");
      const handle = normalizeHandle(b.handle);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 160)
        return sendJson(res, 400, { error: "Valid email is required." });
      if (password.length < 8 || password.length > 128)
        return sendJson(res, 400, { error: "Password must be between 8 and 128 characters." });
      if (!validHandleName(handle.slice(1)))
        return sendJson(res, 400, { error: RESERVED_HANDLES.has(handle.slice(1))
          ? "That handle is reserved. Please choose another."
          : "Handle must be 3-30 characters: start with a letter, then letters, numbers or underscore." });
      /* Username and handle share one login namespace: a new handle must not
         collide with an existing username (or handle), otherwise the login
         identifier would be ambiguous between two accounts. */
      const conflict = await pool.query(
        "SELECT 1 FROM users WHERE email=$1 OR LOWER(handle)=LOWER($2) OR LOWER(username)=LOWER($3) LIMIT 1",
        [email, handle, handle.slice(1)]);
      if (conflict.rowCount) return sendJson(res, 409, { error: "Email or handle already registered." });
      const isAdmin = Boolean(ADMIN_EMAIL && email === ADMIN_EMAIL);
      const refCodeInput = String(b.ref || b.referralCode || "").trim().toUpperCase().replace(/[^A-Z0-9]/g,"").slice(0,24);
      let referrer = null;
      if (refCodeInput) {
        const rr = await pool.query("SELECT email,referral_code FROM users WHERE referral_code=$1 LIMIT 1",[refCodeInput]);
        if (rr.rowCount && rr.rows[0].email !== email) referrer = rr.rows[0];
      }
      const myRefBase = handle.replace(/[^a-z0-9]/g,"").toUpperCase().slice(0,12) || "PV";
      let ins = null;
      for (let attempt = 0; attempt < 6 && !ins; attempt++) {
        try {
          ins = await pool.query(
            `INSERT INTO users (email,member_id,username,username_locked,handle,password_hash,role,plan,referral_code,referred_by)
             VALUES ($1,$2,$3,FALSE,$4,$5,$6,$7,$8,$9)
             RETURNING email,member_id,username,username_locked,handle,role,plan,starting_equity,last_active_at,referral_code,referred_by,display_name,bio,profile_colour`,
            [email, isAdmin ? "PV-ADMIN" : await nextMemberId(), handle.slice(1), handle, hashPassword(password),
             isAdmin ? "admin" : "member", isAdmin ? "ANNUAL_VISION" : "PENDING_PLAN",
             attempt === 0 ? myRefBase : myRefBase + (attempt + 1), referrer ? referrer.referral_code : null]);
        } catch (err) {
          if (!err || err.code !== "23505") throw err;
          const again = await pool.query(
            "SELECT 1 FROM users WHERE email=$1 OR LOWER(handle)=LOWER($2) OR LOWER(username)=LOWER($3) LIMIT 1",
            [email, handle, handle.slice(1)]);
          if (again.rowCount) return sendJson(res, 409, { error: "Email or handle already registered. Please log in instead." });
          /* member_id raced with another signup: regenerate and retry. */
        }
      }
      if (!ins) return sendJson(res, 500, { error: "Could not create your account right now. Please try again in a moment." });
      if (referrer && !isAdmin) {
        try {
          const cfg = await configPayload();
          const days = Number(cfg.referralRewardDays ?? 7);
          if (days > 0) { await grantProDays(email, days); await grantProDays(referrer.email, days);
            const fresh = await pool.query("SELECT plan,plan_expires_at FROM users WHERE email=$1",[email]);
            if (fresh.rows[0]) { ins.rows[0].plan = fresh.rows[0].plan; ins.rows[0].plan_expires_at = fresh.rows[0].plan_expires_at; } }
        } catch(err){ console.warn("Referral reward skipped:",err.message); }
      }
      const token = crypto.randomBytes(32).toString("hex");
      await pool.query("INSERT INTO sessions (token,email) VALUES ($1,$2)", [token, email]);
      return sendJson(res, 201, { token, user: ins.rows[0] });
    }

    if (req.method === "POST" && p === "/api/auth/login") {
      const b = await readBody(req);
      const id = String(b.identifier || "").trim().toLowerCase().slice(0, 160);
      if (String(b.password || "").length > 128)
        return sendJson(res, 401, { error: "Invalid credentials." });
      if (rateLimited("login:id:" + clientIp(req) + ":" + id, 10, 900000)
          || rateLimited("login:ip:" + clientIp(req), 60, 900000)) return tooMany(res);
      const handleId = normalizeHandle(id);
      const found = await pool.query(
        `SELECT * FROM users WHERE email=$1 OR LOWER(username)=LOWER($1) OR LOWER(handle)=LOWER($1)
         OR ($2<>'' AND LOWER(handle)=LOWER($2))
         ORDER BY CASE WHEN email=$1 THEN 0
                       WHEN $2<>'' AND LOWER(handle)=LOWER($2) THEN 1
                       WHEN LOWER(handle)=LOWER($1) THEN 2 ELSE 3 END LIMIT 1`, [id, handleId]);
      if (!found.rowCount || !verifyPassword(b.password, found.rows[0].password_hash)) {
        return sendJson(res, 401, { error: "Invalid credentials." });
      }
      const siteCfg = await configPayload();
      if (siteCfg.site.maintenanceMode && found.rows[0].role !== "admin") {
        return sendJson(res, 503, { error: "Parth Vision is under maintenance. Please try again shortly.", code: "MAINTENANCE" });
      }
      const user = { ...found.rows[0] };
      delete user.password_hash;
      const token = crypto.randomBytes(32).toString("hex");
      await pool.query("INSERT INTO sessions (token,email) VALUES ($1,$2)", [token, user.email]);
      await pool.query("UPDATE users SET last_active_at=NOW() WHERE email=$1", [user.email]);
      return sendJson(res, 200, { token, user });
    }

    if (req.method === "GET" && p === "/api/me") {
      const user = await requireUser(req, res);
      if (user) return sendJson(res, 200, { user });
      return;
    }

    if (req.method === "POST" && p === "/api/account/settings") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const cur = String(b.baseCurrency || user.base_currency || "INR").toUpperCase().slice(0, 3);
      const country = String(b.country ?? user.country ?? "").slice(0, 60);
      const upd = await pool.query(
        "UPDATE users SET base_currency=$1, country=$2 WHERE email=$3 RETURNING base_currency, country",
        [cur, country, user.email]);
      return sendJson(res, 200, { settings: upd.rows[0] });
    }
    if (req.method === "POST" && p === "/api/account/lock-username") {
      const user = await requireUser(req, res); if (!user) return;
      if (user.username_locked) return sendJson(res, 409, { error: "Username is permanently locked." });
      const uname = String((await readBody(req)).username || "").trim().toLowerCase().replace(/[^a-z0-9_]/g, "");
      if (uname.length < 3) return sendJson(res, 400, { error: "Username must be at least 3 characters." });
      const dup = await pool.query(
        "SELECT 1 FROM users WHERE (LOWER(username)=LOWER($1) OR LOWER(handle)=LOWER($3)) AND email<>$2",
        [uname, user.email, "@" + uname]);
      if (dup.rowCount) return sendJson(res, 409, { error: "Username already taken." });
      const upd = await pool.query("UPDATE users SET username=$1, username_locked=TRUE WHERE email=$2 RETURNING username, username_locked", [uname, user.email]);
      return sendJson(res, 200, upd.rows[0]);
    }

    if (req.method === "POST" && p === "/api/account/password") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const row = (await pool.query("SELECT password_hash FROM users WHERE email=$1", [user.email])).rows[0];
      if (!verifyPassword(b.oldPassword, row.password_hash)) return sendJson(res, 400, { error: "Old password is incorrect." });
      if (String(b.newPassword || "").length < 8) return sendJson(res, 400, { error: "New password must be at least 8 characters." });
      await pool.query("UPDATE users SET password_hash=$1 WHERE email=$2", [hashPassword(b.newPassword), user.email]);
      return sendJson(res, 200, { ok: true });
    }

    /* ---------- Profile system (v5.16.0) ---------- */
    if (req.method === "GET" && p === "/api/profile") {
      const user = await requireUser(req, res); if (!user) return;
      return sendJson(res, 200, { profile: {
        ...publicProfileRow(user, user.member_id),
        email: user.email, usernameLocked: Boolean(user.username_locked),
        plan: user.plan, baseCurrency: user.base_currency, country: user.country,
      } });
    }
    if ((req.method === "PUT" || req.method === "POST") && p === "/api/profile") {
      const user = await requireUser(req, res); if (!user) return;
      if (rateLimited("profile:" + user.member_id, 30, 3600000)) return tooMany(res);
      const b = await readBody(req);
      const sets = [], params = [];
      const addSet = (col, val) => { params.push(val); sets.push(col + "=$" + params.length); };
      if (b.displayName !== undefined || b.display_name !== undefined) {
        const raw = String(b.displayName ?? b.display_name ?? "");
        if (raw.trim().length > 60)
          return sendJson(res, 400, { error: "Display name must be 60 characters or less." });
        addSet("display_name", cleanDisplayName(raw));
      }
      if (b.bio !== undefined) {
        if (String(b.bio).length > 280)
          return sendJson(res, 400, { error: "Bio must be 280 characters or less." });
        addSet("bio", cleanBio(b.bio));
      }
      const colourInput = b.profileColour ?? b.profile_colour ?? b.colour ?? b.color;
      if (colourInput !== undefined) {
        const colour = cleanProfileColour(colourInput);
        if (!colour) return sendJson(res, 400, { error: "Please choose a profile colour from the list." });
        addSet("profile_colour", colour);
      }
      const handleInput = b.handle ?? b.username;
      if (handleInput !== undefined && String(handleInput).trim() !== "") {
        const handle = normalizeHandle(handleInput);
        if (!validHandleName(handle.slice(1)))
          return sendJson(res, 400, { error: RESERVED_HANDLES.has(handle.slice(1))
            ? "That handle is reserved. Please choose another."
            : "Handle must be 3-30 characters: start with a letter, then letters, numbers or underscore." });
        if (handle !== String(user.handle || "").toLowerCase()) {
          if (user.username_locked)
            return sendJson(res, 409, { error: "Your username is permanently locked, so the handle cannot change. Display name, bio and colour can still change." });
          const taken = await pool.query(
            `SELECT 1 FROM users WHERE (LOWER(handle)=LOWER($1) OR LOWER(username)=LOWER($2))
             AND email<>$3 LIMIT 1`, [handle, handle.slice(1), user.email]);
          if (taken.rowCount) return sendJson(res, 409, { error: "That handle is already taken." });
          /* Handle and username stay one login namespace. */
          addSet("handle", handle);
          addSet("username", handle.slice(1));
        }
      }
      if (!sets.length) return sendJson(res, 400, { error: "Nothing to update." });
      params.push(user.email);
      let upd;
      try {
        upd = await pool.query(
          `UPDATE users SET ${sets.join(",")} WHERE email=$${params.length}
           RETURNING email,member_id,username,username_locked,handle,role,plan,plan_expires_at,
                     created_at,display_name,bio,profile_colour,base_currency,country`, params);
      } catch (err) {
        if (err && err.code === "23505")
          return sendJson(res, 409, { error: "That handle is already taken." });
        throw err;
      }
      const row = upd.rows[0];
      return sendJson(res, 200, {
        profile: { ...publicProfileRow(row, row.member_id), email: row.email,
          usernameLocked: Boolean(row.username_locked), plan: row.plan },
        user: row,
      });
    }
    if (req.method === "GET" && p === "/api/people/search") {
      const user = await requireUser(req, res); if (!user) return;
      if (rateLimited("people-search:" + user.member_id, 60, 60000)) return tooMany(res);
      const q = String(url.searchParams.get("q") || "").trim().toLowerCase()
        .replace(/^@/, "").replace(/[%_\\]/g, "").slice(0, 40);
      if (q.length < 2) return sendJson(res, 200, { people: [] });
      const like = "%" + q + "%";
      const rows = (await pool.query(
        `SELECT member_id,username,handle,role,plan,plan_expires_at,created_at,
                display_name,bio,profile_colour
         FROM users
         WHERE LOWER(COALESCE(display_name,'')) LIKE $1
            OR LOWER(COALESCE(username,'')) LIKE $1
            OR LOWER(COALESCE(handle,'')) LIKE $2
         ORDER BY CASE WHEN LOWER(username)=$3 OR LOWER(handle)=$4 THEN 0 ELSE 1 END,
                  last_active_at DESC
         LIMIT 20`, [like, "%@" + q + "%", q, "@" + q])).rows;
      return sendJson(res, 200, { people: rows.map((r) => publicProfileRow(r, user.member_id)) });
    }
    const peopleMatch = p.match(/^\/api\/people\/([^/]+)$/);
    if (req.method === "GET" && peopleMatch) {
      if (rateLimited("people-profile:ip:" + clientIp(req), 120, 60000)) return tooMany(res);
      const handle = normalizeHandle(decodeURIComponent(peopleMatch[1]));
      if (!handle) return sendJson(res, 404, { error: "Member not found." });
      const row = (await pool.query(
        `SELECT member_id,username,handle,role,plan,plan_expires_at,created_at,
                display_name,bio,profile_colour
         FROM users WHERE LOWER(handle)=LOWER($1) OR LOWER(username)=LOWER($2) LIMIT 1`,
        [handle, handle.slice(1)])).rows[0];
      if (!row) return sendJson(res, 404, { error: "Member not found." });
      const { user } = await authUser(req).catch(() => ({ user: null }));
      /* Public fields only: never email or any personal/financial data. */
      return sendJson(res, 200, { profile: publicProfileRow(row, user && user.member_id) });
    }

    /* Generic persona entries: one API powers Job, Business, SIP, EMI,
       Money goals/reminders and trader notes/withdrawals. */
    if (p === "/api/entries" && req.method === "GET") {
      const user = await requireUser(req, res); if (!user) return;
      const persona = url.searchParams.get("persona") || "";
      const kind = url.searchParams.get("kind") || "";
      const clauses = ["member_id=$1"], params = [user.member_id];
      if (PERSONAS.includes(persona)) { params.push(persona); clauses.push(`persona=$${params.length}`); }
      if (kind) { params.push(kind.slice(0, 40)); clauses.push(`kind=$${params.length}`); }
      const r = await pool.query(
        `SELECT * FROM platform_entries WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC LIMIT 500`, params);
      return sendJson(res, 200, { entries: r.rows });
    }
    if (p === "/api/entries" && req.method === "POST") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const persona = String(b.persona || "").toLowerCase();
      const kind = String(b.kind || "").toLowerCase();
      if (!PERSONAS.includes(persona) || !ENTRY_KINDS[persona].includes(kind)) {
        return sendJson(res, 400, { error: "Valid persona and kind are required.", personas: ENTRY_KINDS });
      }
      if (kind === "goal" && user.role !== "admin") {
        const goalLimit = planLimits(user).goals;
        const gc = await countRows(
          "SELECT COUNT(*)::int AS c FROM platform_entries WHERE member_id=$1 AND kind='goal'",
          [user.member_id]);
        if (gc >= goalLimit) {
          if (!isPremiumUser(user)) return limitReached(res, "goals", goalLimit);
          return sendJson(res, 403, { code: "PLAN_LIMIT", premiumRequired: false,
            error: "Premium plan limit reached: goals (" + goalLimit + "). Delete a goal to add a new one." });
        }
      }
      const ins = await pool.query(
        `INSERT INTO platform_entries (id,member_id,persona,kind,title,amount,currency,due_date,data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [crypto.randomUUID(), user.member_id, persona, kind,
         String(b.title || "").slice(0, 160), num(b.amount),
         /^[A-Z]{3}$/.test(String(b.currency || "USD").toUpperCase()) ? String(b.currency).toUpperCase() : "USD",
         b.dueDate || null, JSON.stringify(b.data && typeof b.data === "object" ? b.data : {})]);
      return sendJson(res, 201, { entry: ins.rows[0] });
    }
    const entryMatch = p.match(/^\/api\/entries\/([0-9a-f-]{36})$/i);
    if (entryMatch && req.method === "DELETE") {
      const user = await requireUser(req, res); if (!user) return;
      const del = await pool.query("DELETE FROM platform_entries WHERE id=$1 AND member_id=$2", [entryMatch[1], user.member_id]);
      return del.rowCount ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: "Entry not found." });
    }
    if (entryMatch && req.method === "PATCH") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const upd = await pool.query(
        `UPDATE platform_entries SET title=COALESCE($3,title), amount=COALESCE($4,amount),
         due_date=COALESCE($5,due_date), data=COALESCE($6,data),
         currency=COALESCE($7,currency), updated_at=NOW()
         WHERE id=$1 AND member_id=$2 RETURNING *`,
        [entryMatch[1], user.member_id,
         b.title !== undefined ? String(b.title).slice(0, 160) : null,
         num(b.amount), b.dueDate || null,
         b.data && typeof b.data === "object" ? JSON.stringify(b.data) : null,
         /^[A-Z]{3}$/.test(String(b.currency || "").toUpperCase()) ? String(b.currency).toUpperCase() : null]);
      return upd.rowCount ? sendJson(res, 200, { entry: upd.rows[0] }) : sendJson(res, 404, { error: "Entry not found." });
    }

    if (req.method === "GET" && p === "/api/summary") {
      const user = await requireUser(req, res); if (!user) return;
      const [entries, trades] = await Promise.all([
        pool.query("SELECT persona,kind,currency,COUNT(*)::int AS count,COALESCE(SUM(amount),0) AS total FROM platform_entries WHERE member_id=$1 GROUP BY persona,kind,currency", [user.member_id]),
        pool.query("SELECT * FROM trades WHERE member_id=$1", [user.member_id]),
      ]);
      const normTrades = await normalizeTradeRows(trades.rows);
      return sendJson(res, 200, { entries: entries.rows,
        trades: { count: normTrades.length, pnl: normTrades.reduce((a,t)=>a+num(t.pnl,0),0) },
        plan: user.plan });
    }

    if (req.method === "GET" && p === "/api/trades") {
      const user = await requireUser(req, res); if (!user) return;
      const mt = url.searchParams.get("marketType");
      const r = mt === "spot" || mt === "futures"
        ? await pool.query("SELECT * FROM trades WHERE member_id=$1 AND market_type=$2 ORDER BY traded_at DESC", [user.member_id, mt])
        : await pool.query("SELECT * FROM trades WHERE member_id=$1 ORDER BY traded_at DESC", [user.member_id]);
      return sendJson(res, 200, { trades: await normalizeTradeRows(r.rows) });
    }
    const tradeMatch = p.match(/^\/api\/trades\/([0-9a-f-]{36})$/i);
    if (tradeMatch && req.method === "DELETE") {
      const user = await requireUser(req, res); if (!user) return;
      const existing = await pool.query("SELECT * FROM trades WHERE id=$1 AND member_id=$2", [tradeMatch[1], user.member_id]);
      if (!existing.rowCount) return sendJson(res, 404, { error: "Trade not found." });
      if (existing.rows[0].market_type === "spot") {
        /* Deleting a spot buy/sell also removes its holding history entry,
           unless a later sell depends on that buy. */
        await backfillSpotTransactions(user.member_id);
        const linked = await pool.query(
          "SELECT * FROM spot_transactions WHERE source_trade_id=$1 AND member_id=$2",
          [tradeMatch[1], user.member_id]);
        if (linked.rowCount) {
          const row = linked.rows[0];
          const rest = (await fetchSpotRows(user.member_id)).filter((r) =>
            r.symbol === row.symbol && (r.currency || "USD") === (row.currency || "USD") && r.id !== row.id);
          if (computeSpotHolding(row.symbol, row.currency || "USD", rest).wentNegative)
            return sendJson(res, 409, { code: "HISTORY_IN_USE",
              error: "A later sell uses this buy. Delete that sell from the holding history first." });
          await pool.query("DELETE FROM spot_transactions WHERE id=$1 AND member_id=$2", [row.id, user.member_id]);
        }
      }
      const del = await pool.query("DELETE FROM trades WHERE id=$1 AND member_id=$2", [tradeMatch[1], user.member_id]);
      return del.rowCount ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: "Trade not found." });
    }
    if (tradeMatch && req.method === "PATCH") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const upd = await pool.query(
        `UPDATE trades SET is_favourite=COALESCE($3,is_favourite), notes=COALESCE($4,notes),
         pnl=COALESCE($5,pnl), exit_price=COALESCE($6,exit_price)
         WHERE id=$1 AND member_id=$2 RETURNING *`,
        [tradeMatch[1], user.member_id,
         typeof b.isFavourite === "boolean" ? b.isFavourite : null,
         b.notes !== undefined ? String(b.notes).slice(0, 400) : null,
         num(b.pnl), num(b.exitPrice)]);
      if (upd.rowCount && upd.rows[0].market_type === "spot") {
        await backfillSpotTransactions(user.member_id);
        await pool.query(
          `UPDATE spot_transactions SET is_favourite=COALESCE($3,is_favourite), notes=COALESCE($4,notes)
           WHERE source_trade_id=$1 AND member_id=$2`,
          [tradeMatch[1], user.member_id,
           typeof b.isFavourite === "boolean" ? b.isFavourite : null,
           b.notes !== undefined ? String(b.notes).slice(0, 400) : null]).catch(() => {});
      }
      return upd.rowCount ? sendJson(res, 200, { trade: (await normalizeTradeRows(upd.rows))[0] }) : sendJson(res, 404, { error: "Trade not found." });
    }
    if (req.method === "POST" && p === "/api/trades") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const marketType = b.marketType === "spot" ? "spot" : "futures";
      const symbol = String(b.symbol || "").trim().toUpperCase().replace(/\s+/g, "");
      if (!symbol) return sendJson(res, 400, { error: "Symbol or pair is required." });
      if (marketType === "futures" && !isPremiumUser(user)) {
        /* Free futures limit is 3 per trading day (the date the trade was
           taken, traded_at) AND at most 3 futures entries created per
           calendar day (created_at, UTC date). The created-today cap stops
           the backdating bypass: spreading entries over many past dates in
           one sitting still stops at 3 created today, so historical
           backfill on the free plan takes one day per 3 entries. */
        const limit = PLAN_LIMITS.free.futuresTradesPerDay;
        const todayStr = new Date().toISOString().slice(0,10);
        const whenCheck = b.tradedAt ? new Date(b.tradedAt) : new Date();
        const tradeDay = Number.isNaN(whenCheck.getTime()) ? todayStr : whenCheck.toISOString().slice(0,10);
        const perTradeDay = (await pool.query(
          "SELECT COUNT(*)::int AS c FROM trades WHERE member_id=$1 AND market_type='futures' AND traded_at::date=$2::date",
          [user.member_id, tradeDay])).rows[0].c;
        const createdToday = (await pool.query(
          "SELECT COUNT(*)::int AS c FROM trades WHERE member_id=$1 AND market_type='futures' AND created_at::date=$2::date",
          [user.member_id, todayStr])).rows[0].c;
        if (perTradeDay >= limit || createdToday >= limit)
          return sendJson(res, 429, { code:"PREMIUM_LIMIT", premiumRequired:true,
            error: "Free plan daily futures journal limit reached (3 per day). Premium members get unlimited journal entries — upgrade in Membership (12 USDT/year)." });
      }
      const calc = await calculateTrade({ ...b, symbol, marketType });
      const lotKind = ["forex","gold","silver"].includes(calc.spec.kind);
      if (lotKind && calc.rawQuantity > 100 && calc.rawQuantity <= 1000 && !b.confirmLargeLot) {
        return sendJson(res, 400, { code: "CONFIRM_LARGE_LOT",
          error: `Quantity ${calc.rawQuantity} is treated as ${calc.rawQuantity} lots (= ${(calc.rawQuantity*calc.spec.unitsPerLot).toLocaleString()} units), not units. Confirm if you really mean lots. Above 1000 is treated as units automatically.` });
      }
      const when = b.tradedAt ? new Date(b.tradedAt) : new Date();
      const ins = await pool.query(
        `INSERT INTO trades (id,member_id,symbol,side,mindset,entry_price,exit_price,sl_price,trailing_sl,tp_price,lot_size,pips,points,pnl,auto_pnl,pnl_manual,risk_amount,reward_amount,pct_move,result,risk_reward,notes,traded_at,market_type,currency,leverage,quantity,is_favourite)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28) RETURNING *`,
        [crypto.randomUUID(), user.member_id, symbol, calc.side,
         String(b.mindset || "Calm / Disciplined").slice(0, 80),
         calc.entry, calc.exit, calc.sl, calc.trailing, calc.tp,
         calc.quantity, Number(calc.pips.toFixed(4)), Number(calc.points.toFixed(4)),
         Number(calc.pnl.toFixed(4)),
         calc.autoPnl === null ? null : Number(calc.autoPnl.toFixed(4)), calc.pnlManual,
         calc.riskAmount === null ? null : Number(calc.riskAmount.toFixed(4)),
         calc.rewardAmount === null ? null : Number(calc.rewardAmount.toFixed(4)),
         calc.pctMove === null ? null : Number(calc.pctMove.toFixed(4)),
         calc.result, calc.riskReward, String(b.notes || "").slice(0, 400),
         Number.isNaN(when.getTime()) ? new Date() : when,
         marketType, calc.currency, num(b.leverage), calc.quantity, Boolean(b.isFavourite)]);
      let spotHolding = null;
      if (marketType === "spot") {
        /* The same buy/sell also becomes holding history, merged into the
           one holding for that coin. The legacy trade row above is linked
           so the backfill never double-counts it. */
        const qty = calc.quantity;
        const price = calc.side === "SELL" ? (calc.exit ?? calc.entry) : calc.entry;
        if (qty > 0 && price > 0) {
          const rec = await recordSpotTransaction(user, {
            side: calc.side, symbol, quantity: qty, price,
            currency: calc.spec.quote, date: when,
            notes: String(b.notes || "").slice(0, 400),
            isFavourite: Boolean(b.isFavourite), source: "legacy_trade_api",
            skipTradeRow: true, existingTradeId: ins.rows[0].id,
          });
          if (rec.error) {
            await pool.query("DELETE FROM trades WHERE id=$1 AND member_id=$2",
              [ins.rows[0].id, user.member_id]).catch(() => {});
            return sendJson(res, rec.status || 400, { code: rec.code, error: rec.error });
          }
          await pool.query("UPDATE spot_transactions SET source_trade_id=$1 WHERE id=$2",
            [ins.rows[0].id, rec.transaction.id]).catch(() => {});
          spotHolding = rec.holding;
        }
      }
      return sendJson(res, 201, { trade: ins.rows[0], holding: spotHolding,
        calculation: { pips: calc.pips, points: calc.points, autoPnl: calc.autoPnl,
          riskAmount: calc.riskAmount, rewardAmount: calc.rewardAmount,
          riskReward: calc.riskReward, pctMove: calc.pctMove, result: calc.result,
          assumption: calc.spec.label } });
    }


    /* ----- Spot DCA holdings API (v5.17.0, website + mobile app) -----
       GET    /api/spot-holdings                 holdings + history + live price
       POST   /api/spot-holdings/buy             {symbol, quantity, price, date?, notes?, isFavourite?, currency?}
       POST   /api/spot-holdings/sell            {symbol, quantity, price, date?, notes?, currency?}
       DELETE /api/spot-holdings/history/:id     remove one buy/sell entry
       PATCH  /api/spot-holdings/:symbol         {isFavourite, currency?} */
    if (req.method === "GET" && p === "/api/spot-holdings") {
      const user = await requireUser(req, res); if (!user) return;
      return sendJson(res, 200, await getSpotHoldings(user.member_id));
    }
    if (req.method === "POST" && (p === "/api/spot-holdings/buy" || p === "/api/spot-holdings/sell")) {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const rec = await recordSpotTransaction(user, {
        side: p.endsWith("/sell") ? "SELL" : "BUY",
        symbol: b.symbol, quantity: b.quantity,
        price: b.price ?? b.buyPrice ?? b.sellPrice ?? b.entryPrice,
        currency: b.currency, date: b.date || b.tradedAt,
        notes: b.notes, isFavourite: b.isFavourite,
      });
      if (rec.error) return sendJson(res, rec.status || 400, { code: rec.code, error: rec.error });
      return sendJson(res, 201, { holding: rec.holding, transaction: rec.transaction });
    }
    const spotHistoryMatch = p.match(/^\/api\/spot-holdings\/history\/([0-9a-f-]{36})$/i);
    if (spotHistoryMatch && req.method === "DELETE") {
      const user = await requireUser(req, res); if (!user) return;
      await backfillSpotTransactions(user.member_id);
      const found = await pool.query(
        "SELECT * FROM spot_transactions WHERE id=$1 AND member_id=$2",
        [spotHistoryMatch[1], user.member_id]);
      if (!found.rowCount) return sendJson(res, 404, { error: "History entry not found." });
      const row = found.rows[0];
      const rest = (await fetchSpotRows(user.member_id)).filter((r) =>
        r.symbol === row.symbol && (r.currency || "USD") === (row.currency || "USD") && r.id !== row.id);
      if (computeSpotHolding(row.symbol, row.currency || "USD", rest).wentNegative)
        return sendJson(res, 409, { code: "HISTORY_IN_USE",
          error: "A later sell uses this buy. Delete that sell first, then this entry." });
      await pool.query("DELETE FROM spot_transactions WHERE id=$1 AND member_id=$2", [row.id, user.member_id]);
      if (row.source_trade_id)
        await pool.query("DELETE FROM trades WHERE id=$1 AND member_id=$2 AND market_type='spot'",
          [row.source_trade_id, user.member_id]).catch(() => {});
      const data = await getSpotHoldings(user.member_id);
      return sendJson(res, 200, { ok: true, ...data,
        holding: data.holdings.find((h) => h.symbol === row.symbol && h.currency === (row.currency || "USD")) || null });
    }
    const spotSymbolMatch = p.match(/^\/api\/spot-holdings\/([A-Za-z0-9]{2,20})$/);
    if (spotSymbolMatch && req.method === "PATCH") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const symbol = normalizeSpotSymbol(spotSymbolMatch[1]);
      const currency = spotCurrencyOf(b.currency);
      await backfillSpotTransactions(user.member_id);
      const upd = await pool.query(
        "UPDATE spot_transactions SET is_favourite=$3 WHERE member_id=$1 AND symbol=$2 AND currency=$4",
        [user.member_id, symbol, Boolean(b.isFavourite), currency]);
      if (!upd.rowCount) return sendJson(res, 404, { error: "Holding not found." });
      const data = await getSpotHoldings(user.member_id);
      return sendJson(res, 200, { ok: true,
        holding: data.holdings.find((h) => h.symbol === symbol && h.currency === currency) || null });
    }

    if (req.method === "GET" && p === "/api/dca") {
      const user = await requireUser(req, res); if (!user) return;
      const r = await pool.query("SELECT * FROM dca_lots WHERE member_id=$1 ORDER BY created_at DESC", [user.member_id]);
      return sendJson(res, 200, { lots: r.rows });
    }
    if (req.method === "POST" && p === "/api/dca") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const entry = num(b.entryPrice, 0), amount = num(b.amountUsd, 0), exit = num(b.exitPct, 5);
      if (entry <= 0 || amount <= 0 || exit <= 0) return sendJson(res, 400, { error: "Valid values required." });
      const ins = await pool.query(
        "INSERT INTO dca_lots (id,member_id,asset,entry_price,amount_usd,exit_pct) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *",
        [crypto.randomUUID(), user.member_id, String(b.asset || "SOLUSDT").toUpperCase(), entry, amount, exit]);
      return sendJson(res, 201, { lot: ins.rows[0] });
    }

    if (req.method === "GET" && p === "/api/watchlist") {
      const user = await requireUser(req, res); if (!user) return;
      const r = await pool.query("SELECT * FROM watchlist WHERE member_id=$1 ORDER BY created_at DESC", [user.member_id]);
      return sendJson(res, 200, { items: r.rows });
    }
    if (req.method === "POST" && p === "/api/watchlist") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const symbol = String(b.symbol || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (!symbol) return sendJson(res, 400, { error: "Valid symbol required." });
      const exists = await pool.query("SELECT * FROM watchlist WHERE member_id=$1 AND symbol=$2 LIMIT 1", [user.member_id, symbol]);
      if (exists.rowCount) return sendJson(res, 200, { item: exists.rows[0] });
      const wlLimit = planLimits(user).watchlist;
      const wlCount = await countRows("SELECT COUNT(*)::int AS c FROM watchlist WHERE member_id=$1",[user.member_id]);
      if (wlCount >= wlLimit) return limitReached(res, "watchlist symbols", wlLimit);
      const ins = await pool.query(
        "INSERT INTO watchlist (id,member_id,symbol,alert_above,alert_below) VALUES ($1,$2,$3,$4,$5) RETURNING *",
        [crypto.randomUUID(), user.member_id, symbol, num(b.alertAbove), num(b.alertBelow)]);
      return sendJson(res, 201, { item: ins.rows[0] });
    }

    if (req.method === "GET" && p === "/api/dca-plans") {
      const user = await requireUser(req, res); if (!user) return;
      const r = await pool.query("SELECT * FROM dca_plans WHERE member_id=$1 ORDER BY created_at DESC, tranche_no ASC", [user.member_id]);
      return sendJson(res, 200, { plans: r.rows });
    }
    if (req.method === "POST" && p === "/api/dca-plans") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const symbol = String(b.symbol || "SOLUSDT").toUpperCase().replace(/[^A-Z0-9]/g, "");
      const total = num(b.totalCapitalUsd, 0), entry = num(b.entryPrice, 0);
      const dip = num(b.dipPct, 10), exit = num(b.exitGainPct, 5);
      const n = Math.min(5, Math.max(1, Math.round(num(b.tranches, 4))));
      if (!symbol || total <= 0 || entry <= 0) return sendJson(res, 400, { error: "Valid symbol, capital, and entry price required." });
      const allocEach = Number((total / n).toFixed(2));
      const dupe = await pool.query(
        `SELECT * FROM dca_plans WHERE member_id=$1 AND symbol=$2 AND allocation_usd=$3
         AND dip_pct=$4 AND exit_gain_pct=$5 AND created_at > NOW() - INTERVAL '10 minutes'
         ORDER BY tranche_no ASC`, [user.member_id, symbol, allocEach, dip, exit]);
      if (dupe.rowCount >= n) return sendJson(res, 200, { plans: dupe.rows.slice(0, n), deduped: true });
      await pool.query(
        "INSERT INTO watchlist (id,member_id,symbol) SELECT $1,$2,$3 WHERE NOT EXISTS (SELECT 1 FROM watchlist WHERE member_id=$2 AND symbol=$3)",
        [crypto.randomUUID(), user.member_id, symbol]);
      const alloc = Number((total / n).toFixed(2)), created = [];
      for (let i = 0; i < n; i++) {
        const buy = Number((entry * Math.pow(1 - dip / 100, i)).toFixed(4));
        const ins = await pool.query(
          `INSERT INTO dca_plans (id,member_id,symbol,tranche_no,allocation_usd,planned_buy_price,planned_qty,dip_pct,exit_gain_pct,target_exit_price,status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'PLANNED') RETURNING *`,
          [crypto.randomUUID(), user.member_id, symbol, i + 1, alloc, buy,
           Number((alloc / buy).toFixed(6)), dip, exit, Number((buy * (1 + exit / 100)).toFixed(4))]);
        created.push(ins.rows[0]);
      }
      return sendJson(res, 201, { plans: created });
    }
    if (req.method === "POST" && p === "/api/dca-plans/fill") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const actualBuy = num(b.actualBuyPrice, 0), actualQty = num(b.actualQty, 0);
      if (!b.planId || actualBuy <= 0 || actualQty <= 0) return sendJson(res, 400, { error: "Actual buy price and quantity required." });
      const existing = await pool.query("SELECT * FROM dca_plans WHERE id=$1 AND member_id=$2", [b.planId, user.member_id]);
      if (!existing.rowCount) return sendJson(res, 404, { error: "Plan not found." });
      const target = Number((actualBuy * (1 + num(existing.rows[0].exit_gain_pct, 5) / 100)).toFixed(4));
      const upd = await pool.query(
        `UPDATE dca_plans SET status='WATCHING',actual_buy_price=$1,actual_qty=$2,slippage_pct=$3,actual_exit_target=$4,filled_at=NOW()
         WHERE id=$5 AND member_id=$6 RETURNING *`,
        [actualBuy, actualQty, num(b.slippagePct, 0), target, b.planId, user.member_id]);
      return sendJson(res, 200, { plan: upd.rows[0] });
    }


    if (req.method === "DELETE" && p.startsWith("/api/dca-plans/")) {
      const user = await requireUser(req, res); if (!user) return;
      const del = await pool.query("DELETE FROM dca_plans WHERE id=$1 AND member_id=$2",[p.split("/").pop(),user.member_id]);
      const r = await pool.query("SELECT * FROM dca_plans WHERE member_id=$1 ORDER BY created_at DESC, tranche_no ASC",[user.member_id]);
      return sendJson(res, del.rowCount ? 200 : 404, del.rowCount ? { ok:true, plans:r.rows } : { error:"DCA plan not found." });
    }

    if (req.method === "POST" && p === "/api/dca-plans/dedupe") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      if (b.confirm !== true) return sendJson(res, 400, { error: "Confirmation required." });
      const rows = (await pool.query(
        "SELECT * FROM dca_plans WHERE member_id=$1 ORDER BY created_at ASC, tranche_no ASC",
        [user.member_id])).rows;
      const seen = new Set(), remove = [];
      for (const r of rows) {
        const key = [r.symbol, r.tranche_no, r.allocation_usd, r.dip_pct, r.exit_gain_pct,
          r.planned_buy_price].join("|");
        if (seen.has(key)) remove.push(r); else seen.add(key);
      }
      for (const r of remove)
        await pool.query("DELETE FROM dca_plans WHERE id=$1 AND member_id=$2",[r.id,user.member_id]);
      return sendJson(res, 200, { ok:true, removed: remove.length });
    }
    if (req.method === "POST" && p === "/api/bulk-delete") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const scope = String(b.scope || "");
      let del;
      if (scope === "futures" || scope === "spot") {
        del = await pool.query("DELETE FROM trades WHERE member_id=$1 AND market_type=$2",[user.member_id,scope]);
        if (scope === "spot")
          await pool.query("DELETE FROM spot_transactions WHERE member_id=$1",[user.member_id]).catch(() => {});
      } else if (scope === "dca-plans") {
        del = await pool.query("DELETE FROM dca_plans WHERE member_id=$1",[user.member_id]);
      } else if (["job","business","sip","emi","money"].includes(scope)) {
        del = await pool.query("DELETE FROM platform_entries WHERE member_id=$1 AND persona=$2",[user.member_id,scope]);
      } else if (scope === "reminders") {
        del = await pool.query("DELETE FROM reminders WHERE member_id=$1",[user.member_id]);
      } else return sendJson(res, 400, { error: "Unknown section." });
      return sendJson(res, 200, { ok:true, deleted: del.rowCount || 0 });
    }
    if (req.method === "GET" && p === "/api/alerts") {
      const user = await requireUser(req, res); if (!user) return;
      return sendJson(res, 200, { alerts: await checkAlerts(user) });
    }
    if (req.method === "POST" && p === "/api/alerts") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const alertLimit = planLimits(user).priceAlerts;
      const alertCount = await countRows(
        "SELECT COUNT(*)::int AS c FROM price_alerts WHERE member_id=$1 AND status='active'",[user.member_id]);
      if (alertCount >= alertLimit) return limitReached(res, "active price alerts", alertLimit);
      const symbol = cleanSymbol(b.symbol), target = num(b.targetPrice, 0);
      const direction = b.direction === "below" ? "below" : "above";
      if (!symbol || !(target > 0)) return sendJson(res, 400, { error: "Choose a symbol and a target price above zero." });
      let baseline = null, armed = true, hint = null;
      try {
        const tick = await tickerPayload();
        const bySym = Object.fromEntries((tick.items||[]).map(i=>[i.symbol,i]));
        const item = tickerItemFor(bySym, symbol);
        if (item && item.price !== null && item.price !== undefined) {
          baseline = Number(item.price);
          armed = direction === "below" ? baseline > target : baseline < target;
          if (!armed) hint = direction === "below"
            ? "Price is already below your target, so this alert will not ring now. It will ring only if price goes back above the target and then crosses below it again."
            : "Price is already above your target, so this alert will not ring now. It will ring only if price comes back below the target and then crosses above it again.";
        }
      } catch { /* baseline unknown: alert arms on first check, never rings instantly */ }
      const ins = await pool.query(
        "INSERT INTO price_alerts (id,member_id,symbol,direction,target_price,baseline_price,armed) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *",
        [crypto.randomUUID(), user.member_id, symbol, direction, target, baseline, armed]);
      const all = await pool.query("SELECT * FROM price_alerts WHERE member_id=$1 ORDER BY created_at DESC LIMIT 100",[user.member_id]);
      return sendJson(res, 201, { alert: ins.rows[0], alerts: all.rows, hint });
    }
    if (req.method === "DELETE" && p.startsWith("/api/alerts/")) {
      const user = await requireUser(req, res); if (!user) return;
      await pool.query("DELETE FROM price_alerts WHERE id=$1 AND member_id=$2",[p.split("/").pop(),user.member_id]);
      return sendJson(res, 200, { ok:true, alerts: await checkAlerts(user) });
    }
    if (req.method === "GET" && p === "/api/reminders") {
      const user = await requireUser(req, res); if (!user) return;
      const r = await pool.query("SELECT * FROM reminders WHERE member_id=$1 ORDER BY due_date ASC, created_at DESC LIMIT 200",[user.member_id]);
      return sendJson(res, 200, { reminders: r.rows });
    }
    if (req.method === "POST" && p === "/api/reminders") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const title = String(b.title||"").trim().slice(0,120);
      const kind = ["bill","emi","sip","custom"].includes(b.kind) ? b.kind : "custom";
      const due = String(b.dueDate||"").slice(0,10);
      if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(due)) return sendJson(res, 400, { error: "Reminder title and due date are required." });
      const remLimit = planLimits(user).reminders;
      const remCount = await countRows(
        "SELECT COUNT(*)::int AS c FROM reminders WHERE member_id=$1 AND status='active'",[user.member_id]);
      if (remCount >= remLimit) return limitReached(res, "active reminders", remLimit);
      const ins = await pool.query(
        `INSERT INTO reminders (id,member_id,title,kind,amount,currency,due_date,repeat_rule,note)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [crypto.randomUUID(),user.member_id,title,kind,num(b.amount),String(b.currency||displaySafeCurrency(b)).toUpperCase().slice(0,3),due,
         ["none","monthly","yearly"].includes(b.repeatRule)?b.repeatRule:"none",String(b.note||"").slice(0,300)]);
      return sendJson(res, 201, { reminder: ins.rows[0] });
    }
    if (req.method === "PATCH" && p.startsWith("/api/reminders/")) {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const status = b.status === "done" ? "done" : "active";
      const cur = await pool.query("SELECT * FROM reminders WHERE id=$1 AND member_id=$2",[p.split("/").pop(),user.member_id]);
      if (!cur.rowCount) return sendJson(res, 404, { error: "Reminder not found." });
      const row = cur.rows[0];
      if (status === "done" && (row.repeat_rule === "monthly" || row.repeat_rule === "yearly")) {
        const dueStr = row.due_date instanceof Date ? row.due_date.toISOString().slice(0,10) : String(row.due_date).slice(0,10);
        const due = new Date(dueStr + "T12:00:00Z");
        const day = due.getUTCDate();
        if (row.repeat_rule === "monthly") due.setUTCMonth(due.getUTCMonth() + 1);
        else due.setUTCFullYear(due.getUTCFullYear() + 1);
        if (due.getUTCDate() !== day) due.setUTCDate(0); /* clamp month-end */
        const next = due.toISOString().slice(0,10);
        const upd = await pool.query("UPDATE reminders SET status='active',due_date=$1 WHERE id=$2 AND member_id=$3 RETURNING *",[next,row.id,user.member_id]);
        return sendJson(res, 200, { reminder: upd.rows[0], advancedTo: next });
      }
      const upd = await pool.query("UPDATE reminders SET status=$1 WHERE id=$2 AND member_id=$3 RETURNING *",[status,row.id,user.member_id]);
      return sendJson(res, 200, { reminder: upd.rows[0] });
    }
    if (req.method === "DELETE" && p.startsWith("/api/reminders/")) {
      const user = await requireUser(req, res); if (!user) return;
      await pool.query("DELETE FROM reminders WHERE id=$1 AND member_id=$2",[p.split("/").pop(),user.member_id]);
      return sendJson(res, 200, { ok:true });
    }
    if (req.method === "DELETE" && p.startsWith("/api/watchlist/")) {
      const user = await requireUser(req, res); if (!user) return;
      await pool.query("DELETE FROM watchlist WHERE id=$1 AND member_id=$2",[p.split("/").pop(),user.member_id]);
      const r = await pool.query("SELECT * FROM watchlist WHERE member_id=$1 ORDER BY created_at DESC",[user.member_id]);
      return sendJson(res, 200, { ok:true, items:r.rows });
    }

    /* Schedule Planning: per-user tasks with repeat rules + done ticks. */
    const SCHED_CATS = ["Work","Trading","Family","Health","Content","Personal"];
    const validDateStr = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v||"")) && !Number.isNaN(new Date(v+"T00:00:00Z").getTime());
    const validTimeStr = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v||""));
    const schedDateStr = (v) => v instanceof Date ? v.toISOString().slice(0,10) : String(v||"").slice(0,10);
    const normTask = (t) => t ? { ...t, start_date: schedDateStr(t.start_date), end_date: t.end_date ? schedDateStr(t.end_date) : null } : t;
    function cleanScheduleTask(b) {
      const title = String(b.title||"").trim().slice(0,140);
      const startDate = String(b.startDate||b.start_date||"").slice(0,10);
      const startTime = String(b.startTime||b.start_time||"09:00").slice(0,5);
      const endTime = b.endTime||b.end_time ? String(b.endTime||b.end_time).slice(0,5) : null;
      const repeat = ["once","daily","weekly","monthly"].includes(b.repeatRule||b.repeat_rule) ? (b.repeatRule||b.repeat_rule) : "once";
      let weekdays = Array.isArray(b.weekdays) ? [...new Set(b.weekdays.map(Number).filter(n=>Number.isInteger(n)&&n>=0&&n<=6))] : [];
      if (repeat==="weekly" && !weekdays.length && validDateStr(startDate))
        weekdays = [new Date(startDate+"T00:00:00Z").getUTCDay()];
      const monthDay = repeat==="monthly"
        ? Math.min(31, Math.max(1, Math.round(num(b.monthDay||b.month_day, validDateStr(startDate)?Number(startDate.slice(8,10)):1)))) : null;
      const reminder = [0,5,15,30,60].includes(Number(b.reminderMinutes??b.reminder_minutes))
        ? Number(b.reminderMinutes??b.reminder_minutes) : 15;
      if (!title || !validDateStr(startDate) || !validTimeStr(startTime)) return null;
      if (endTime && !validTimeStr(endTime)) return null;
      const endDateRaw = b.endDate||b.end_date ? String(b.endDate||b.end_date).slice(0,10) : null;
      return { title, category: SCHED_CATS.includes(b.category)?b.category:"Personal",
        startDate, startTime, endTime, repeat, weekdays, monthDay, reminder,
        endDate: endDateRaw && validDateStr(endDateRaw) && endDateRaw >= startDate ? endDateRaw : null,
        notes: String(b.notes||"").slice(0,400) };
    }
    function expandSchedule(tasks, doneSet, fromStr, toStr) {
      const out = [];
      const from = new Date(fromStr+"T00:00:00Z"), to = new Date(toStr+"T00:00:00Z");
      if (Number.isNaN(from.getTime())||Number.isNaN(to.getTime())||to<from) return out;
      const span = Math.min(366, Math.round((to-from)/86400000)+1);
      for (const t of tasks) {
        if (t.active === false) continue;
        const start = new Date(schedDateStr(t.start_date)+"T00:00:00Z");
        const weekdays = Array.isArray(t.weekdays) ? t.weekdays.map(Number) : [];
        for (let i=0;i<span;i++) {
          const d = new Date(from.getTime()+i*86400000);
          if (d < start) continue;
          if (t.end_date && d > new Date(schedDateStr(t.end_date)+"T00:00:00Z")) continue;
          const ds = d.toISOString().slice(0,10);
          let hit = false;
          if (t.repeat_rule==="once") hit = ds === schedDateStr(t.start_date);
          else if (t.repeat_rule==="daily") hit = true;
          else if (t.repeat_rule==="weekly") hit = weekdays.includes(d.getUTCDay());
          else if (t.repeat_rule==="monthly") {
            const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth()+1, 0)).getUTCDate();
            hit = d.getUTCDate() === Math.min(Number(t.month_day||start.getUTCDate()), lastDay);
          }
          if (!hit) continue;
          out.push({ taskId:t.id, title:t.title, category:t.category, date:ds,
            startTime:t.start_time, endTime:t.end_time, repeatRule:t.repeat_rule,
            reminderMinutes:Number(t.reminder_minutes||0), notes:t.notes||"",
            done: doneSet.has(t.id+"|"+ds) });
        }
      }
      return out.sort((a,b)=>(a.date+a.startTime).localeCompare(b.date+b.startTime));
    }
    async function schedulePayload(user, fromStr, toStr) {
      const tasks = (await pool.query(
        "SELECT * FROM schedule_tasks WHERE member_id=$1 AND active=TRUE ORDER BY start_time ASC, created_at ASC LIMIT 500",
        [user.member_id])).rows;
      const done = (await pool.query(
        "SELECT task_id, occurrence_date FROM schedule_done WHERE member_id=$1 AND occurrence_date BETWEEN $2 AND $3",
        [user.member_id, fromStr, toStr])).rows;
      const doneSet = new Set(done.map(d=>d.task_id+"|"+schedDateStr(d.occurrence_date)));
      return { tasks: tasks.map(normTask), occurrences: expandSchedule(tasks, doneSet, fromStr, toStr) };
    }

    /* Parth Vision launch plan till 15 Jan 2027 (IST times as local schedule times). */
    const LAUNCH_PLAN = (() => {
      const t = [];
      const add = (title, category, startDate, startTime, notes) =>
        t.push({ title, category, startDate, startTime, endTime:null, repeatRule:"once",
          weekdays:[], monthDay:null, reminderMinutes:15, notes: notes || "" });
      add("Website glitch fixes + testing report review","Work","2026-12-30","10:00","v5.6 fixes live check");
      add("Instagram profile setup decision — name field, bio, highlights","Content","2026-12-30","12:00","@parthvision.pv");
      add("Launch final check — reels, covers, captions ready verify","Content","2026-12-31","18:00");
      const reels = [[1,1],[2,8],[3,3],[4,6],[5,12],[6,4],[7,11],[8,7],[9,13],[10,2],[11,5],[12,10],[13,14],[14,9],[15,15]];
      for (const [day, reel] of reels) {
        const date = "2027-01-" + String(day).padStart(2,"0");
        const dow = new Date(date + "T00:00:00Z").getUTCDay();
        const time = (dow === 0 || dow === 6) ? "20:00" : "19:30";
        const extra = day === 1 ? " — Hype nahi System (Launch Day)" : "";
        add("Upload Reel " + reel + extra + " — Instagram @parthvision.pv + YouTube Shorts @PARTHVISION-PC",
          "Content", date, time, "Daily reel upload");
        add("Performance report check — views, watch time, shares/saves","Content",date,"21:00");
      }
      add("YouTube Long Video 1 — Trading mein Loss kyun hota hai","Content","2027-01-03","11:00","Sunday long video");
      add("YouTube Long Video 2 — Crypto mein paisa lagane se pehle 7 sawaal","Content","2027-01-10","11:00","Sunday long video");
      t.push({ title:"Daily Update likho — aaj ka kaam, research, naye topics, video growth plan",
        category:"Work", startDate:"2026-12-30", startTime:"21:00", endTime:"21:30",
        repeatRule:"daily", weekdays:[], monthDay:null, reminderMinutes:15, endDate:"2027-01-15",
        notes:"Schedule Planning → Daily Update tab me short update likho" });
      add("First 14 reels performance report — kaun si chali, kyun, best time aage","Work","2027-01-15","21:30");
      return t;
    })();
    const titleTokens = (t) => new Set(String(t||"").toLowerCase()
      .replace(/[^a-z0-9\u0900-\u097f ]+/g," ").split(/\s+/)
      .filter(w=>w.length>2 && !["the","and","for","with","parth","vision","instagram","youtube"].includes(w)));
    const titlesSimilar = (a,b) => {
      const A=titleTokens(a), B=titleTokens(b);
      if (!A.size || !B.size) return false;
      let inter=0; A.forEach(w=>{ if(B.has(w)) inter++; });
      return inter / Math.min(A.size,B.size) >= 0.55;
    };
    async function seedLaunchPlan(user) {
      const existing = (await pool.query(
        "SELECT title, start_date, start_time, repeat_rule FROM schedule_tasks WHERE member_id=$1 AND active=TRUE",
        [user.member_id])).rows;
      let added = 0;
      for (const item of LAUNCH_PLAN) {
        const dupe = existing.some(r => schedDateStr(r.start_date) === item.startDate &&
          String(r.start_time).slice(0,5) === item.startTime &&
          (r.title === item.title || titlesSimilar(r.title, item.title)));
        if (dupe) continue;
        await pool.query(
          `INSERT INTO schedule_tasks (id,member_id,title,category,start_date,start_time,end_time,repeat_rule,weekdays,month_day,reminder_minutes,notes,end_date)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [crypto.randomUUID(),user.member_id,item.title,item.category,item.startDate,item.startTime,item.endTime||null,
           item.repeatRule||"once","[]",null,15,item.notes,item.endDate||null]);
        added++;
      }
      return { added, total: LAUNCH_PLAN.length };
    }
    if (req.method === "GET" && p === "/api/schedule") {
      const user = await requireUser(req, res); if (!user) return;
      const today = new Date().toISOString().slice(0,10);
      const from = validDateStr(url.searchParams.get("from")) ? url.searchParams.get("from") : today;
      const to = validDateStr(url.searchParams.get("to")) ? url.searchParams.get("to") : from;
      if (String(user.handle || "").toLowerCase() === "@parthvisionpv") {
        try { await seedLaunchPlan(user); } catch { /* template button remains available */ }
      }
      return sendJson(res, 200, await schedulePayload(user, from, to));
    }
    if (req.method === "POST" && p === "/api/schedule/launch-plan") {
      const user = await requireUser(req, res); if (!user) return;
      const r = await seedLaunchPlan(user);
      return sendJson(res, 200, { ok:true, added:r.added, total:r.total,
        message: r.added ? "Parth Vision Launch Plan added (" + r.added + " entries)."
          : "Launch Plan already in your schedule — nothing duplicated." });
    }
    if (req.method === "POST" && p === "/api/schedule/tasks") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const list = Array.isArray(b.tasks) ? b.tasks.slice(0,30) : [b];
      const schedLimit = planLimits(user).scheduleTasks;
      const schedCount = await countRows(
        "SELECT COUNT(*)::int AS c FROM schedule_tasks WHERE member_id=$1 AND active=TRUE",[user.member_id]);
      if (schedCount + list.length > schedLimit) return limitReached(res, "schedule tasks", schedLimit);
      const created = [];
      for (const item of list) {
        const c = cleanScheduleTask(item);
        if (!c) return sendJson(res, 400, { error: "Task title, valid date and start time (HH:MM) are required." });
        const ins = await pool.query(
          `INSERT INTO schedule_tasks (id,member_id,title,category,start_date,start_time,end_time,repeat_rule,weekdays,month_day,reminder_minutes,notes,end_date)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
          [crypto.randomUUID(),user.member_id,c.title,c.category,c.startDate,c.startTime,c.endTime,
           c.repeat,JSON.stringify(c.weekdays),c.monthDay,c.reminder,c.notes,c.endDate]);
        created.push(normTask(ins.rows[0]));
      }
      return sendJson(res, 201, { tasks: created, task: created[0] });
    }
    const schedMatch = p.match(/^\/api\/schedule\/tasks\/([0-9a-f-]{36})$/i);
    if (schedMatch && req.method === "PATCH") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const existing = await pool.query("SELECT * FROM schedule_tasks WHERE id=$1 AND member_id=$2",[schedMatch[1],user.member_id]);
      if (!existing.rowCount) return sendJson(res, 404, { error: "Schedule task not found." });
      const cur = existing.rows[0];
      const c = cleanScheduleTask({ title:b.title??cur.title, category:b.category??cur.category,
        startDate:b.startDate??schedDateStr(cur.start_date), startTime:b.startTime??cur.start_time,
        endTime:b.endTime!==undefined?b.endTime:cur.end_time, repeatRule:b.repeatRule??cur.repeat_rule,
        weekdays:b.weekdays??cur.weekdays, monthDay:b.monthDay??cur.month_day,
        reminderMinutes:b.reminderMinutes??cur.reminder_minutes, notes:b.notes??cur.notes,
        endDate:b.endDate!==undefined?b.endDate:(cur.end_date?schedDateStr(cur.end_date):null) });
      if (!c) return sendJson(res, 400, { error: "Task title, valid date and start time (HH:MM) are required." });
      const upd = await pool.query(
        `UPDATE schedule_tasks SET title=$3,category=$4,start_date=$5,start_time=$6,end_time=$7,
         repeat_rule=$8,weekdays=$9,month_day=$10,reminder_minutes=$11,notes=$12,end_date=$13,updated_at=NOW()
         WHERE id=$1 AND member_id=$2 RETURNING *`,
        [schedMatch[1],user.member_id,c.title,c.category,c.startDate,c.startTime,c.endTime,
         c.repeat,JSON.stringify(c.weekdays),c.monthDay,c.reminder,c.notes,c.endDate]);
      return sendJson(res, 200, { task: normTask(upd.rows[0]) });
    }
    if (schedMatch && req.method === "DELETE") {
      const user = await requireUser(req, res); if (!user) return;
      await pool.query("DELETE FROM schedule_done WHERE task_id=$1 AND member_id=$2",[schedMatch[1],user.member_id]);
      const del = await pool.query("DELETE FROM schedule_tasks WHERE id=$1 AND member_id=$2",[schedMatch[1],user.member_id]);
      return del.rowCount ? sendJson(res, 200, { ok:true }) : sendJson(res, 404, { error: "Schedule task not found." });
    }

    if (req.method === "POST" && p === "/api/schedule/dedupe") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      if (b.confirm !== true) return sendJson(res, 400, { error: "Confirmation required." });
      const rows = (await pool.query(
        "SELECT * FROM schedule_tasks WHERE member_id=$1 AND active=TRUE ORDER BY created_at ASC",
        [user.member_id])).rows;
      const keep = [], remove = [];
      for (const r of rows) {
        const dup = keep.some(k => schedDateStr(k.start_date) === schedDateStr(r.start_date) &&
          String(k.start_time).slice(0,5) === String(r.start_time).slice(0,5) &&
          (k.repeat_rule||"once") === (r.repeat_rule||"once") &&
          (k.title === r.title || titlesSimilar(k.title, r.title)));
        if (dup) remove.push(r); else keep.push(r);
      }
      for (const r of remove) {
        await pool.query("DELETE FROM schedule_done WHERE task_id=$1 AND member_id=$2",[r.id,user.member_id]);
        await pool.query("DELETE FROM schedule_tasks WHERE id=$1 AND member_id=$2",[r.id,user.member_id]);
      }
      return sendJson(res, 200, { ok:true, removed: remove.length,
        titles: remove.map(r=>r.title) });
    }
    if (req.method === "POST" && p === "/api/schedule/done") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const date = String(b.occurrenceDate||"").slice(0,10);
      if (!b.taskId || !validDateStr(date)) return sendJson(res, 400, { error: "Task and occurrence date are required." });
      const own = await pool.query("SELECT id FROM schedule_tasks WHERE id=$1 AND member_id=$2",[b.taskId,user.member_id]);
      if (!own.rowCount) return sendJson(res, 404, { error: "Schedule task not found." });
      if (b.done === false) {
        await pool.query("DELETE FROM schedule_done WHERE member_id=$1 AND task_id=$2 AND occurrence_date=$3",
          [user.member_id,b.taskId,date]);
        return sendJson(res, 200, { ok:true, done:false });
      }
      await pool.query(
        `INSERT INTO schedule_done (id,member_id,task_id,occurrence_date) VALUES ($1,$2,$3,$4)
         ON CONFLICT (member_id,task_id,occurrence_date) DO NOTHING`,
        [crypto.randomUUID(),user.member_id,b.taskId,date]);
      return sendJson(res, 200, { ok:true, done:true });
    }
    /* Daily Expenses: expense/income tracking + bank account records.
       Record only — bank name, purpose and user-entered fund balance.
       Account numbers/passwords are never asked for or stored. */
    const EXP_CATS = ["Food","Travel","Bills","Shopping","Health","Family","Business","Other"];
    const EXP_PURPOSES = ["Salary","Business","Savings","Trading","Other"];
    const EXP_ACC_TYPES = ["Savings","Current","Salary","Business","Trading","Wallet","Other"];
    const cleanLast4 = (v) => {
      if (v === undefined || v === null || String(v).trim() === "") return "";
      const d = String(v).trim();
      return /^\d{4}$/.test(d) ? d : null; /* exactly last 4, never full number */
    };
    const EXP_CURRENCIES = ["INR","USD","EUR","GBP","AED","SGD","AUD","JPY","CAD","CHF","NZD","CNY","HKD","KRW","ZAR","BRL","MXN","THB","MYR","IDR"];
    const expCur = (v) => EXP_CURRENCIES.includes(String(v||"").toUpperCase()) ? String(v).toUpperCase() : "INR";
    const normAccount = (a) => ({ id:a.id, bankName:a.bank_name, purpose:a.purpose,
      accountType:a.account_type||"Savings", last4:a.last4||"", archived:!!a.archived,
      currency:a.currency, balance:Number(a.balance||0) });
    const normExpense = (e) => ({ id:e.id, accountId:e.account_id, kind:e.kind,
      category:e.category, amount:Number(e.amount||0), currency:e.currency,
      date:schedDateStr(e.entry_date), note:e.note||"",
      transferGroup:e.transfer_group||null });
    async function expensesPayload(user) {
      const accounts = (await pool.query(
        "SELECT * FROM expense_accounts WHERE member_id=$1 ORDER BY created_at ASC LIMIT 50",
        [user.member_id])).rows.map(normAccount);
      const items = (await pool.query(
        "SELECT * FROM expenses WHERE member_id=$1 ORDER BY entry_date DESC, created_at DESC LIMIT 1000",
        [user.member_id])).rows.map(normExpense);
      const bud = (await pool.query(
        "SELECT * FROM expense_budget WHERE member_id=$1",[user.member_id])).rows[0];
      /* Heatmap-ready: per-day expense totals for the last 370 days. */
      const heat = {};
      for (const e of items) if (e.kind === "expense")
        heat[e.date] = (heat[e.date]||0) + e.amount;
      return { accounts, items, premium: isPremiumUser(user), limits: planLimits(user),
        budget: bud ? { currency:bud.currency, monthlyAmount:Number(bud.monthly_amount||0) }
                    : { currency:"INR", monthlyAmount:0 },
        expenseDays: heat };
    }
    function cleanExpense(b) {
      const kind = b.kind === "income" ? "income" : "expense";
      const amount = Math.round(Number(b.amount) * 100) / 100;
      const date = String(b.date||b.entryDate||"").slice(0,10);
      if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) return null;
      if (!validDateStr(date)) return null;
      return { kind, amount, date,
        category: kind === "income" ? "Income"
          : (EXP_CATS.includes(b.category) ? b.category : "Other"),
        currency: expCur(b.currency),
        accountId: /^[0-9a-f-]{36}$/i.test(String(b.accountId||"")) ? b.accountId : null,
        note: String(b.note||"").trim().slice(0,200) };
    }
    /* Balance effect of an entry on its account: expense deducts, income adds.
       Only when entry currency matches the account currency (no silent FX). */
    async function applyBalance(memberId, entry, sign, exec) {
      if (!entry.accountId) return;
      const db = exec || pool;
      /* adjustment/transfer entries store a signed amount; income/expense positive */
      const base = (entry.kind === "adjustment" || entry.kind === "transfer")
        ? entry.amount
        : (entry.kind === "income" ? entry.amount : -entry.amount);
      const delta = base * sign;
      await db.query(
        `UPDATE expense_accounts SET balance = balance + $3, updated_at = NOW()
         WHERE id=$1 AND member_id=$2 AND currency=$4`,
        [entry.accountId, memberId, delta, entry.currency]);
    }
    if (p === "/api/expenses" || p.startsWith("/api/expenses/")) {
      const user = await requireUser(req, res); if (!user) return;
      if (req.method === "GET" && p === "/api/expenses")
        return sendJson(res, 200, await expensesPayload(user));
      if (req.method === "POST" && p === "/api/expenses/accounts") {
        const b = await readBody(req);
        const bankName = String(b.bankName||"").trim().slice(0,60);
        if (!bankName) return sendJson(res, 400, { error: "Bank name is required." });
        /* Only active accounts count toward the plan limit: archiving an
           account frees its slot, so a free member can replace it. */
        const count = await pool.query(
          "SELECT COUNT(*)::int AS c FROM expense_accounts WHERE member_id=$1 AND archived=FALSE",[user.member_id]);
        const accLimit = planLimits(user).bankAccounts;
        if (count.rows[0].c >= accLimit) {
          if (!isPremiumUser(user))
            return sendJson(res, 403, { code:"PREMIUM_LIMIT", premiumRequired:true,
              error: "Free plan includes 1 bank account record. Premium members can add up to 20 accounts (salary, business, savings, trading) — upgrade in Membership (12 USDT/year). Your existing account stays fully usable." });
          return sendJson(res, 400, { error: "Maximum 20 account records are supported." });
        }
        const balance = Math.round(Number(b.balance||0) * 100) / 100;
        if (!Number.isFinite(balance) || Math.abs(balance) > 1000000000)
          return sendJson(res, 400, { error: "Enter a valid current fund balance." });
        const last4 = cleanLast4(b.last4);
        if (last4 === null)
          return sendJson(res, 400, { error: "Enter only the last 4 digits of the account (for example 1234). Never enter the full account number." });
        const accountType = EXP_ACC_TYPES.includes(b.accountType) ? b.accountType : "Savings";
        if (last4) {
          const dup = await pool.query(
            `SELECT id FROM expense_accounts WHERE member_id=$1 AND archived=FALSE
               AND lower(bank_name)=lower($2) AND account_type=$3 AND last4=$4`,
            [user.member_id, bankName, accountType, last4]);
          if (dup.rowCount)
            return sendJson(res, 400, { error: "This account already exists: " + bankName + " " + accountType + " ••••" + last4 + ". Use Add Fund on that account instead of adding it again." });
        }
        const ins = await pool.query(
          `INSERT INTO expense_accounts (id,member_id,bank_name,purpose,currency,balance,account_type,last4)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [crypto.randomUUID(), user.member_id, bankName,
           EXP_PURPOSES.includes(b.purpose) ? b.purpose : "Other",
           expCur(b.currency), balance, accountType, last4]);
        return sendJson(res, 201, { account: normAccount(ins.rows[0]),
          ...(await expensesPayload(user)) });
      }
      const fundMatch = p.match(/^\/api\/expenses\/accounts\/([0-9a-f-]{36})\/fund$/i);
      if (fundMatch && req.method === "POST") {
        const acc = (await pool.query(
          "SELECT * FROM expense_accounts WHERE id=$1 AND member_id=$2",
          [fundMatch[1], user.member_id])).rows[0];
        if (!acc) return sendJson(res, 404, { error: "Account record not found." });
        const b = await readBody(req);
        const amount = Math.round(Number(b.amount) * 100) / 100;
        const date = String(b.date || new Date().toISOString().slice(0,10)).slice(0,10);
        if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000 || !validDateStr(date))
          return sendJson(res, 400, { error: "Enter an amount above 0 and a valid date." });
        const remove = b.mode === "remove";
        const signed = remove ? -amount : amount;
        /* Every Add Fund accumulates on top of the current balance and is
           recorded in history as an adjustment (not income/expense). */
        const ins = await pool.query(
          `INSERT INTO expenses (id,member_id,account_id,kind,category,amount,currency,entry_date,note)
           VALUES ($1,$2,$3,'adjustment',$4,$5,$6,$7,$8) RETURNING *`,
          [crypto.randomUUID(), user.member_id, acc.id,
           remove ? "Fund Removed" : "Fund Added", signed, acc.currency, date,
           String(b.note||"").trim().slice(0,200)]);
        await pool.query(
          "UPDATE expense_accounts SET balance = balance + $3, updated_at=NOW() WHERE id=$1 AND member_id=$2",
          [acc.id, user.member_id, signed]);
        const fresh = (await pool.query(
          "SELECT * FROM expense_accounts WHERE id=$1 AND member_id=$2",
          [acc.id, user.member_id])).rows[0];
        return sendJson(res, 201, { item: normExpense(ins.rows[0]),
          account: normAccount(fresh), ...(await expensesPayload(user)) });
      }
      if (req.method === "POST" && p === "/api/expenses/transfer") {
        const b = await readBody(req);
        const amount = Math.round(Number(b.amount) * 100) / 100;
        const date = String(b.date || new Date().toISOString().slice(0,10)).slice(0,10);
        if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000 || !validDateStr(date))
          return sendJson(res, 400, { error: "Enter an amount above 0 and a valid date." });
        if (!b.fromId || !b.toId || b.fromId === b.toId)
          return sendJson(res, 400, { error: "Choose two different accounts for the transfer." });
        const from = (await pool.query(
          "SELECT * FROM expense_accounts WHERE id=$1 AND member_id=$2 AND archived=FALSE",
          [b.fromId, user.member_id])).rows[0];
        const to = (await pool.query(
          "SELECT * FROM expense_accounts WHERE id=$1 AND member_id=$2 AND archived=FALSE",
          [b.toId, user.member_id])).rows[0];
        if (!from || !to) return sendJson(res, 400, { error: "Selected account was not found." });
        if (from.currency !== to.currency)
          return sendJson(res, 400, { error: "Transfer works between accounts of the same currency (" + from.currency + " to " + to.currency + " is not supported). Add fund manually after converting." });
        if (Number(from.balance) < amount)
          return sendJson(res, 400, { error: "Not enough balance in " + from.bank_name + " for this transfer. Current balance is " + Number(from.balance).toFixed(2) + " " + from.currency + "." });
        const note = String(b.note||"").trim().slice(0,200);
        /* Both sides share one transfer_group and are written in a single
           transaction, so a transfer can later be deleted as a pair and
           can never half-apply. */
        const transferGroup = crypto.randomUUID();
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await client.query(
            `INSERT INTO expenses (id,member_id,account_id,kind,category,amount,currency,entry_date,note,transfer_group)
             VALUES ($1,$2,$3,'transfer','Transfer Out',$4,$5,$6,$7,$8)`,
            [crypto.randomUUID(), user.member_id, from.id, -amount, from.currency, date,
             note || ("To " + to.bank_name + (to.last4 ? " ••••"+to.last4 : "")), transferGroup]);
          await client.query(
            `INSERT INTO expenses (id,member_id,account_id,kind,category,amount,currency,entry_date,note,transfer_group)
             VALUES ($1,$2,$3,'transfer','Transfer In',$4,$5,$6,$7,$8)`,
            [crypto.randomUUID(), user.member_id, to.id, amount, to.currency, date,
             note || ("From " + from.bank_name + (from.last4 ? " ••••"+from.last4 : "")), transferGroup]);
          await client.query("UPDATE expense_accounts SET balance = balance - $3, updated_at=NOW() WHERE id=$1 AND member_id=$2",
            [from.id, user.member_id, amount]);
          await client.query("UPDATE expense_accounts SET balance = balance + $3, updated_at=NOW() WHERE id=$1 AND member_id=$2",
            [to.id, user.member_id, amount]);
          await client.query("COMMIT");
        } catch (err) {
          try { await client.query("ROLLBACK"); } catch {}
          throw err;
        } finally { client.release(); }
        return sendJson(res, 201, { ok:true, transferGroup, ...(await expensesPayload(user)) });
      }
      const accMatch = p.match(/^\/api\/expenses\/accounts\/([0-9a-f-]{36})$/i);
      if (accMatch && (req.method === "PATCH" || req.method === "DELETE")) {
        const cur = (await pool.query(
          "SELECT * FROM expense_accounts WHERE id=$1 AND member_id=$2",
          [accMatch[1], user.member_id])).rows[0];
        if (!cur) return sendJson(res, 404, { error: "Account record not found." });
        if (req.method === "DELETE") {
          await pool.query("UPDATE expenses SET account_id=NULL WHERE account_id=$1 AND member_id=$2",
            [accMatch[1], user.member_id]);
          await pool.query("DELETE FROM expense_accounts WHERE id=$1 AND member_id=$2",
            [accMatch[1], user.member_id]);
          return sendJson(res, 200, { ok:true, ...(await expensesPayload(user)) });
        }
        const b = await readBody(req);
        if (cur.archived && b.archived === false && user.role !== "admin") {
          const activeCount = await countRows(
            "SELECT COUNT(*)::int AS c FROM expense_accounts WHERE member_id=$1 AND archived=FALSE",
            [user.member_id]);
          const accLimit = planLimits(user).bankAccounts;
          if (activeCount >= accLimit) {
            if (!isPremiumUser(user))
              return sendJson(res, 403, { code:"PREMIUM_LIMIT", premiumRequired:true,
                error: "Free plan includes 1 active bank account record. Archive or delete the current account before restoring this one, or upgrade to Premium (12 USDT/year) for up to 20 accounts." });
            return sendJson(res, 400, { error: "Maximum 20 active account records are supported. Archive or delete an account before restoring this one." });
          }
        }
        const bankName = String(b.bankName ?? cur.bank_name).trim().slice(0,60);
        if (!bankName) return sendJson(res, 400, { error: "Bank name is required." });
        const balance = b.balance === undefined ? Number(cur.balance)
          : Math.round(Number(b.balance) * 100) / 100;
        if (!Number.isFinite(balance) || Math.abs(balance) > 1000000000)
          return sendJson(res, 400, { error: "Enter a valid current fund balance." });
        const last4 = b.last4 === undefined ? (cur.last4||"") : cleanLast4(b.last4);
        if (last4 === null)
          return sendJson(res, 400, { error: "Enter only the last 4 digits of the account (for example 1234). Never enter the full account number." });
        const accountType = EXP_ACC_TYPES.includes(b.accountType) ? b.accountType : (cur.account_type||"Savings");
        if (last4) {
          const dup = await pool.query(
            `SELECT id FROM expense_accounts WHERE member_id=$1 AND id<>$5 AND archived=FALSE
               AND lower(bank_name)=lower($2) AND account_type=$3 AND last4=$4`,
            [user.member_id, bankName, accountType, last4, accMatch[1]]);
          if (dup.rowCount)
            return sendJson(res, 400, { error: "Another account already exists with the same bank, type and last 4 digits." });
        }
        const upd = await pool.query(
          `UPDATE expense_accounts SET bank_name=$3, purpose=$4, currency=$5,
             balance=$6, account_type=$7, last4=$8, archived=$9, updated_at=NOW()
           WHERE id=$1 AND member_id=$2 RETURNING *`,
          [accMatch[1], user.member_id, bankName,
           EXP_PURPOSES.includes(b.purpose) ? b.purpose : cur.purpose,
           b.currency ? expCur(b.currency) : cur.currency, balance, accountType, last4,
           typeof b.archived === "boolean" ? b.archived : !!cur.archived]);
        return sendJson(res, 200, { account: normAccount(upd.rows[0]),
          ...(await expensesPayload(user)) });
      }
      if (req.method === "GET" && p === "/api/expenses/statement") {
        /* Bank-statement-style report: PREMIUM ONLY. Free users get a clear
           locked response, never the data. */
        if (!isPremiumUser(user))
          return sendJson(res, 403, { code:"PREMIUM_REQUIRED", premiumRequired:true,
            error: "Statement download is a Premium feature. Upgrade in Membership (12 USDT/year) to download bank-statement-style reports (PDF/CSV) for any account and date range." });
        const from = String(url.searchParams.get("from")||"").slice(0,10);
        const to = String(url.searchParams.get("to")||"").slice(0,10);
        const accountId = String(url.searchParams.get("accountId")||"");
        if (!validDateStr(from) || !validDateStr(to) || from > to)
          return sendJson(res, 400, { error: "Choose a valid statement date range (from and to)." });
        let accRow = null;
        if (accountId) {
          accRow = (await pool.query(
            "SELECT * FROM expense_accounts WHERE id=$1 AND member_id=$2",
            [accountId, user.member_id])).rows[0];
          if (!accRow) return sendJson(res, 404, { error: "Account record not found." });
        }
        const rows = (await pool.query(
          `SELECT * FROM expenses WHERE member_id=$1 AND entry_date BETWEEN $2 AND $3
             ${accRow ? "AND account_id=$4" : ""}
           ORDER BY entry_date ASC, created_at ASC LIMIT 5000`,
          accRow ? [user.member_id, from, to, accRow.id] : [user.member_id, from, to])).rows.map(normExpense);
        const signed = (e) => (e.kind==="adjustment"||e.kind==="transfer") ? e.amount
          : (e.kind==="income" ? e.amount : -e.amount);
        /* Running balance only makes sense per account in its own currency.
           Opening = current balance minus every signed entry after 'from'. */
        let opening = null, closing = null;
        if (accRow) {
          const after = (await pool.query(
            "SELECT * FROM expenses WHERE member_id=$1 AND account_id=$2 AND entry_date >= $3",
            [user.member_id, accRow.id, from])).rows.map(normExpense);
          opening = Math.round((Number(accRow.balance) - after.reduce((a,e)=>a+signed(e),0))*100)/100;
          closing = Math.round((opening + rows.reduce((a,e)=>a+signed(e),0))*100)/100;
        }
        let running = opening;
        const txns = rows.map(e=>{ const s = signed(e);
          if (running !== null) running = Math.round((running + s)*100)/100;
          return { ...e, signedAmount:s, runningBalance:running }; });
        const totals = {
          income: Math.round(rows.filter(e=>e.kind==="income").reduce((a,e)=>a+e.amount,0)*100)/100,
          expense: Math.round(rows.filter(e=>e.kind==="expense").reduce((a,e)=>a+e.amount,0)*100)/100,
          count: rows.length };
        if (url.searchParams.get("format") === "csv") {
          const escCsv = (v) => '"' + String(v??"").replace(/"/g,'""') + '"';
          const lines = [
            "Parth Vision - Account Statement",
            "Account," + escCsv(accRow ? accRow.bank_name + (accRow.last4 ? " ****"+accRow.last4 : "") + " (" + (accRow.account_type||"Savings") + ")" : "All accounts"),
            "Period," + from + " to " + to,
            "Currency," + (accRow ? accRow.currency : "mixed"),
            opening!==null ? "Opening balance," + opening.toFixed(2) : "",
            closing!==null ? "Closing balance," + closing.toFixed(2) : "",
            "",
            "Date,Type,Category,Note,Amount,Running balance",
            ...txns.map(t=>[t.date,t.kind,t.category,escCsv(t.note),t.signedAmount.toFixed(2),
              t.runningBalance===null?"":t.runningBalance.toFixed(2)].join(",")),
            "",
            "Total income," + totals.income.toFixed(2),
            "Total expense," + totals.expense.toFixed(2),
          ].filter(l=>l!=="");
          res.writeHead(200, { "Content-Type":"text/csv; charset=utf-8",
            "Content-Disposition":'attachment; filename="parth-vision-statement-'+from+'-to-'+to+'.csv"' });
          return res.end(lines.join("\n"));
        }
        return sendJson(res, 200, { statement: {
          account: accRow ? normAccount(accRow) : null, from, to,
          currency: accRow ? accRow.currency : null,
          openingBalance: opening, closingBalance: closing, totals, transactions: txns } });
      }
      if (req.method === "POST" && p === "/api/expenses/budget") {
        const b = await readBody(req);
        const monthly = Math.round(Number(b.monthlyAmount||0) * 100) / 100;
        if (!Number.isFinite(monthly) || monthly < 0 || monthly > 100000000)
          return sendJson(res, 400, { error: "Enter a valid monthly budget." });
        await pool.query(
          `INSERT INTO expense_budget (member_id,currency,monthly_amount,updated_at)
           VALUES ($1,$2,$3,NOW())
           ON CONFLICT (member_id) DO UPDATE SET currency=$2, monthly_amount=$3, updated_at=NOW()`,
          [user.member_id, expCur(b.currency), monthly]);
        return sendJson(res, 200, { ok:true, ...(await expensesPayload(user)) });
      }
      if (req.method === "POST" && p === "/api/expenses") {
        const b = await readBody(req);
        const c = cleanExpense(b);
        if (!c) return sendJson(res, 400, { error: "Amount (above 0) and a valid date are required." });
        let accRow = null;
        if (c.accountId) {
          accRow = (await pool.query(
            "SELECT * FROM expense_accounts WHERE id=$1 AND member_id=$2",
            [c.accountId, user.member_id])).rows[0];
          if (!accRow) return sendJson(res, 400, { error: "Selected account was not found." });
          if (accRow.archived) return sendJson(res, 400, { error: "This account is archived. Restore it before adding entries." });
          if (accRow.currency !== c.currency)
            return sendJson(res, 400, { error: "Currency mismatch: this account is in " + accRow.currency + " but the entry is in " + c.currency + ". Change the entry currency to " + accRow.currency + " so the balance updates correctly." });
        }
        const ins = await pool.query(
          `INSERT INTO expenses (id,member_id,account_id,kind,category,amount,currency,entry_date,note)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
          [crypto.randomUUID(), user.member_id, c.accountId, c.kind, c.category,
           c.amount, c.currency, c.date, c.note]);
        await applyBalance(user.member_id, c, 1);
        let warning = null;
        if (accRow && c.kind === "expense" && Number(accRow.balance) - c.amount < 0)
          warning = "Balance of " + accRow.bank_name + " is now negative. Please check the amount or add fund.";
        const freshAcc = accRow ? (await pool.query(
          "SELECT * FROM expense_accounts WHERE id=$1 AND member_id=$2",
          [accRow.id, user.member_id])).rows[0] : null;
        return sendJson(res, 201, { item: normExpense(ins.rows[0]), warning,
          accountBalance: freshAcc ? { accountId:freshAcc.id,
            label: freshAcc.bank_name + (freshAcc.last4 ? " ••••"+freshAcc.last4 : ""),
            balance: Number(freshAcc.balance), currency: freshAcc.currency } : null,
          ...(await expensesPayload(user)) });
      }
      const expMatch = p.match(/^\/api\/expenses\/([0-9a-f-]{36})$/i);
      if (expMatch && (req.method === "PATCH" || req.method === "DELETE")) {
        const curRow = (await pool.query(
          "SELECT * FROM expenses WHERE id=$1 AND member_id=$2",
          [expMatch[1], user.member_id])).rows[0];
        if (!curRow) return sendJson(res, 404, { error: "Expense entry not found." });
        const cur = normExpense(curRow);
        if (req.method === "PATCH" && (cur.kind === "adjustment" || cur.kind === "transfer"))
          return sendJson(res, 400, { error: "Fund and transfer entries cannot be edited. Delete the entry and add it again if needed." });
        if (req.method === "DELETE") {
          if (cur.kind === "transfer") {
            /* A transfer is a pair: deleting one side alone would create
               or destroy money. Find the matching side (by transfer_group,
               or by opposite amount/date/currency for transfers recorded
               before groups existed) and unwind both balances together in
               one transaction. If no pair exists, block the delete. */
            let pairRow = null;
            if (curRow.transfer_group) {
              pairRow = (await pool.query(
                `SELECT * FROM expenses WHERE member_id=$1 AND transfer_group=$2 AND id<>$3
                 ORDER BY created_at ASC LIMIT 1`,
                [user.member_id, curRow.transfer_group, cur.id])).rows[0] || null;
            }
            if (!pairRow) {
              pairRow = (await pool.query(
                `SELECT * FROM expenses WHERE member_id=$1 AND kind='transfer' AND id<>$2
                   AND amount=$3 AND currency=$4 AND entry_date=$5
                   AND ($6::uuid IS NULL OR account_id IS NULL OR account_id<>$6::uuid)
                 ORDER BY created_at ASC LIMIT 1`,
                [user.member_id, cur.id, -cur.amount, cur.currency, cur.date,
                 cur.accountId])).rows[0] || null;
            }
            if (!pairRow)
              return sendJson(res, 400, { error: "This transfer entry has no matching pair, so it cannot be deleted safely. Deleting one side alone would change your total balance incorrectly." });
            const pair = normExpense(pairRow);
            const client = await pool.connect();
            try {
              await client.query("BEGIN");
              await client.query("DELETE FROM expenses WHERE member_id=$1 AND id IN ($2,$3)",
                [user.member_id, cur.id, pair.id]);
              await applyBalance(user.member_id, cur, -1, client);
              await applyBalance(user.member_id, pair, -1, client);
              await client.query("COMMIT");
            } catch (err) {
              try { await client.query("ROLLBACK"); } catch {}
              throw err;
            } finally { client.release(); }
            return sendJson(res, 200, { ok:true, transferPairDeleted:true,
              ...(await expensesPayload(user)) });
          }
          await pool.query("DELETE FROM expenses WHERE id=$1 AND member_id=$2",
            [expMatch[1], user.member_id]);
          await applyBalance(user.member_id, cur, -1);
          return sendJson(res, 200, { ok:true, ...(await expensesPayload(user)) });
        }
        const b = await readBody(req);
        const c = cleanExpense({ kind:b.kind ?? cur.kind, amount:b.amount ?? cur.amount,
          date:b.date ?? cur.date, category:b.category ?? cur.category,
          currency:b.currency ?? cur.currency,
          accountId:b.accountId !== undefined ? b.accountId : cur.accountId,
          note:b.note ?? cur.note });
        if (!c) return sendJson(res, 400, { error: "Amount (above 0) and a valid date are required." });
        if (c.accountId) {
          const own = (await pool.query(
            "SELECT * FROM expense_accounts WHERE id=$1 AND member_id=$2",
            [c.accountId, user.member_id])).rows[0];
          if (!own) return sendJson(res, 400, { error: "Selected account was not found." });
          if (own.currency !== c.currency)
            return sendJson(res, 400, { error: "Currency mismatch: this account is in " + own.currency + " but the entry is in " + c.currency + "." });
        }
        await applyBalance(user.member_id, cur, -1);
        const upd = await pool.query(
          `UPDATE expenses SET account_id=$3, kind=$4, category=$5, amount=$6,
             currency=$7, entry_date=$8, note=$9, updated_at=NOW()
           WHERE id=$1 AND member_id=$2 RETURNING *`,
          [expMatch[1], user.member_id, c.accountId, c.kind, c.category,
           c.amount, c.currency, c.date, c.note]);
        await applyBalance(user.member_id, c, 1);
        return sendJson(res, 200, { item: normExpense(upd.rows[0]),
          ...(await expensesPayload(user)) });
      }
      return sendJson(res, 404, { error: "Not found." });
    }
    if (req.method === "GET" && p === "/api/notifications") {
      const user = await requireUser(req, res); if (!user) return;
      const alerts = await checkAlerts(user);
      const rem = await pool.query(
        "SELECT * FROM reminders WHERE member_id=$1 AND status='active' AND due_date <= CURRENT_DATE + INTERVAL '7 days' ORDER BY due_date ASC LIMIT 50",[user.member_id]);
      const triggered = alerts.filter(a=>a.status==="triggered");
      const todayStr = new Date().toISOString().slice(0,10);
      const tomorrowStr = new Date(Date.now()+86400000).toISOString().slice(0,10);
      let scheduleDue = [];
      try {
        const sp = await schedulePayload(user, todayStr, tomorrowStr);
        const nowMs = Date.now();
        scheduleDue = sp.occurrences.filter(o=>{
          if (o.done) return false;
          const startMs = new Date(o.date+"T"+o.startTime+":00").getTime();
          return startMs - (o.reminderMinutes||0)*60000 <= nowMs && startMs + 3600000 >= nowMs;
        });
      } catch { scheduleDue = []; }
      return sendJson(res, 200, { count: triggered.length + rem.rows.length + scheduleDue.length,
        triggeredAlerts: triggered, dueReminders: rem.rows, scheduleDue });
    }
    if (req.method === "GET" && p === "/api/referral") {
      const user = await requireUser(req, res); if (!user) return;
      let code = user.referral_code;
      if (!code) {
        code = String(user.handle||user.member_id||"PV").replace(/[^a-zA-Z0-9]/g,"").toUpperCase().slice(0,12)||"PV";
        try { await pool.query("UPDATE users SET referral_code=$1 WHERE email=$2",[code,user.email]); }
        catch { code = code + Math.floor(100+Math.random()*900);
          await pool.query("UPDATE users SET referral_code=$1 WHERE email=$2",[code,user.email]).catch(()=>{}); }
      }
      const invited = await pool.query("SELECT COUNT(*)::int AS cnt FROM users WHERE referred_by=$1",[code]);
      const cfg = await configPayload();
      return sendJson(res, 200, { code, invited: invited.rows[0].cnt, rewardDays: cfg.referralRewardDays });
    }

    /* ---------- Chat v2: Personal + group rooms + audio calls ----------
       Icon-only entry in the member app opens an Instagram-DM-style popup.
       Text only. Username + badge on every message. Free 33 words /
       Premium 51 words, enforced on the server. Word filter blocks abuse
       and signal-selling. Monthly reset (Asia/Kolkata midnight): only the
       previous month's last-day messages carry into the new month; older
       messages are physically deleted with no backup, except a reported
       message keeps its snapshot in the report record for the admin.
       Audio calls are WebRTC peer-to-peer: no audio, recording or call
       content touches this server. Only light signaling (offer/answer/ICE)
       passes through and is deleted when the call ends. Free 2 minutes /
       Premium 30 minutes, auto-cut, then a 1-minute gap (admin can change
       these limits). Free STUN only: some strict networks need a TURN
       relay, which is not configured, so those calls may not connect. */
    const CHAT_ROOMS = [
      ["trading","Trading"],["crypto","Crypto"],["forex","Forex"],
      ["student","Student"],["salary","Salary"],["business","Business"],
      ["general","General"],
    ];
    const CHAT_SEEDS = {
      trading: [
        "Today's question: what is your maximum risk on one trade, and how do you decide it before entry?",
        "Today's question: which mistake cost you the most recently — late entry, no stop loss, or revenge trading?",
        "Today's question: do you write your plan before the market opens, or decide during the move?",
        "Today's question: what does your journal say is your best setup, and what is the proof?",
      ],
      crypto: [
        "Today's question: before buying any coin, what three fundamentals do you check first?",
        "Today's question: exchange wallet or self-custody — where do you keep long-term coins, and why?",
        "Today's question: what is your DCA rule when price falls 20 percent in a week?",
        "Today's question: which coin narrative sounds too good to be true right now, and why?",
      ],
      forex: [
        "Today's question: CPI or NFP — which news moves your pair the most, and how do you prepare?",
        "Today's question: how do you calculate lot size for Gold before placing the trade?",
        "Today's question: what is your rule for trading during high-impact news — trade it or wait?",
        "Today's question: which session do you trade, and why does it suit your pair?",
      ],
      student: [
        "Today's question: what one skill are you learning this month that can earn before any investment?",
        "Today's question: how do you protect your UPI and bank account from fraud calls and links?",
        "Today's question: pocket money rule — how much do you save first, and where?",
        "Today's question: what is the biggest money trap you see students falling into today?",
      ],
      salary: [
        "Today's question: CTC versus in-hand — what surprised you most in your first salary slip?",
        "Today's question: what is your monthly savings rate, and what helped you raise it?",
        "Today's question: PF, NPS or SIP — where does your first investment rupee go, and why?",
        "Today's question: how many months of expenses is your emergency fund today?",
      ],
      business: [
        "Today's question: cashflow or profit — which one do you check every week, and how?",
        "Today's question: what is your break-even sales number for this month?",
        "Today's question: how do you follow up late payments without damaging the relationship?",
        "Today's question: what percentage of sales do you keep aside for GST and tax?",
      ],
      general: [
        "Welcome to Parth Vision. Introduce yourself: your city, your goal, and one money habit you are building.",
        "Today's question: what is one disciplined money habit that changed your month?",
        "Today's question: Learn, Plan, Execute, Record, Analyze, Improve, Grow — which step is weakest for you?",
        "Today's question: what topic should Parth Vision research next for members?",
      ],
    };
    function chatWordCount(text) {
      const t = String(text || "").trim();
      return t ? t.split(/\s+/).filter(Boolean).length : 0;
    }
    const CHAT_ABUSE = ["fuck","fucking","bitch","bastard","asshole","chutiya","chutiye",
      "madarchod","bhenchod","behenchod","gaand","gandu","randi","harami","kamina","saala kutta"];
    const CHAT_SELLING = ["guaranteed profit","profit guarantee","guaranteed return",
      "100% profit","100% sure","sure shot","sureshot","jackpot call","paid signal",
      "signal group","vip signal","premium signal","dm me for","join my channel",
      "join my group","double your money","fixed profit","daily income guarantee",
      "earn daily guaranteed","no loss","loss proof","account management service",
      "send me your money","invest with me","t.me/","wa.me/","whatsapp me","telegram me"];
    function chatFilterHit(text) {
      const low = " " + String(text || "").toLowerCase().replace(/[^a-z0-9%./ ]+/g, " ") + " ";
      for (const w of CHAT_ABUSE) if (low.includes(" " + w + " ") || low.includes(" " + w)) return "abuse";
      for (const phrase of CHAT_SELLING) if (low.includes(phrase)) return "selling";
      if (/https?:\/\/|www\./i.test(text)) return "link";
      return null;
    }
    function chatRateLimited(memberId) {
      const now = Date.now();
      const hits = (communityPostHits.get(memberId) || []).filter((t) => now - t < 60000);
      hits.push(now); communityPostHits.set(memberId, hits);
      return hits.length > 6;
    }
    async function chatSettings() {
      const cfg = (await pool.query(
        "SELECT chat_enabled, chat_free_call_minutes, chat_premium_call_minutes, chat_call_gap_minutes FROM app_config WHERE id=1"
      ).catch(() => ({ rows: [] }))).rows[0] || {};
      return {
        enabled: cfg.chat_enabled !== false,
        freeCallMinutes: Math.min(120, Math.max(1, Number(cfg.chat_free_call_minutes ?? 2) || 2)),
        premiumCallMinutes: Math.min(240, Math.max(1, Number(cfg.chat_premium_call_minutes ?? 30) || 30)),
        callGapMinutes: Math.min(60, Math.max(0, Number(cfg.chat_call_gap_minutes ?? 1) || 0)),
      };
    }
    async function chatModeration(memberId) {
      const r = await pool.query("SELECT * FROM community_moderation WHERE member_id=$1", [memberId]);
      return r.rows[0] || null;
    }
    function chatUserRow(u) {
      if (!u) return null;
      return {
        memberId: u.member_id,
        username: u.username || String(u.handle || "").replace(/^@/, ""),
        displayName: u.display_name || u.username || String(u.handle || "").replace(/^@/, ""),
        profileColour: u.profile_colour || "#2563eb",
        handle: u.handle || "",
        premium: isPremiumUser(u), admin: u.role === "admin",
        lastActiveAt: u.last_active_at || null,
      };
    }
    async function chatUserByMemberId(memberId) {
      const r = await pool.query(
        "SELECT member_id,username,handle,role,plan,plan_expires_at,last_active_at,display_name,profile_colour FROM users WHERE member_id=$1",
        [memberId]);
      return r.rows[0] || null;
    }
    async function chatPairBlocked(a, b) {
      const r = await pool.query(
        "SELECT 1 FROM chat_user_blocks WHERE (blocker_member_id=$1 AND blocked_member_id=$2) OR (blocker_member_id=$2 AND blocked_member_id=$1) LIMIT 1",
        [a, b]);
      return r.rowCount > 0;
    }
    /* Shared message validation: word limit, filter, mute/block, rate limit.
       Returns an error object to send, or null when the message may post. */
    async function chatValidatePost(user, body) {
      if (!body) return { status: 400, error: "Write a message first." };
      if (body.length > 1000)
        return { status: 400, error: "Message is too long. Keep it short and clear." };
      const words = chatWordCount(body);
      const limit = planLimits(user).communityWords;
      if (words > limit)
        return { status: 403, code: "CHAT_WORD_LIMIT", premiumRequired: !isPremiumUser(user),
          wordLimit: limit, wordCount: words,
          error: isPremiumUser(user)
            ? "Premium messages can be up to " + limit + " words. Yours is " + words + " words — please shorten it."
            : "Free messages can be up to " + limit + " words. Yours is " + words + " words — shorten it, or upgrade to Premium for " + PLAN_LIMITS.premium.communityWords + " words." };
      const hit = chatFilterHit(body);
      if (hit === "abuse")
        return { status: 400, code: "CHAT_FILTER",
          error: "This message was blocked by the word filter. Please keep the language respectful." };
      if (hit === "selling")
        return { status: 400, code: "CHAT_FILTER",
          error: "Signal-selling and guaranteed-profit claims are not allowed here. Share learning and process, not promises." };
      if (hit === "link")
        return { status: 400, code: "CHAT_FILTER",
          error: "Links are not allowed in chat. Write your point in plain text." };
      const mod = await chatModeration(user.member_id);
      if (mod && mod.blocked)
        return { status: 403, code: "CHAT_BLOCKED",
          error: "Your chat access is blocked by the admin. Contact Parth Vision if you believe this is a mistake." };
      if (mod && mod.muted_until && new Date(mod.muted_until) > new Date())
        return { status: 403, code: "CHAT_MUTED", mutedUntil: mod.muted_until,
          error: "You are muted in chat until " + new Date(mod.muted_until).toLocaleString("en-IN") + "." };
      if (user.role !== "admin" && chatRateLimited(user.member_id))
        return { status: 429, code: "CHAT_RATE_LIMIT",
          error: "You are posting too fast. Please wait a minute before the next message." };
      return null;
    }
    function sendChatError(res, e) {
      const { status, ...rest } = e;
      return sendJson(res, status, rest);
    }
    function groupMsgRow(m) {
      const premium = m.is_guide ? false : isPremiumUser(
        { role: m.live_role, plan: m.live_plan, plan_expires_at: m.live_expires });
      return {
        id: m.id, room: m.room, memberId: m.member_id,
        username: m.is_guide ? m.guide_name : (m.live_username || m.username || String(m.handle || "").replace(/^@/, "")),
        handle: m.is_guide ? "@parthvision.pv" : (m.live_handle || m.handle),
        displayName: m.is_guide ? m.guide_name : (m.live_display_name || m.live_username || m.username),
        profileColour: m.live_colour || "#2563eb",
        premium, admin: m.live_role === "admin", guide: Boolean(m.is_guide),
        body: m.deleted ? "" : m.body, deleted: Boolean(m.deleted),
        wordCount: m.word_count, reportCount: m.report_count,
        createdAt: m.created_at,
      };
    }
    const GROUP_SELECT = `SELECT m.*, u.username AS live_username, u.handle AS live_handle,
      u.display_name AS live_display_name, u.profile_colour AS live_colour,
      u.role AS live_role, u.plan AS live_plan, u.plan_expires_at AS live_expires
      FROM community_messages m LEFT JOIN users u ON u.member_id = m.member_id`;
    function istToday() {
      return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata",
        year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    }
    async function chatSeedToday(room) {
      const today = istToday();
      const existing = await pool.query(
        "SELECT 1 FROM community_seed_log WHERE room=$1 AND seed_date=$2 LIMIT 1", [room, today]);
      if (existing.rowCount) return;
      const ins = await pool.query(
        "INSERT INTO community_seed_log (room,seed_date) VALUES ($1,$2) ON CONFLICT (room,seed_date) DO NOTHING RETURNING room",
        [room, today]);
      if (!ins.rowCount) return;
      const seeds = CHAT_SEEDS[room] || CHAT_SEEDS.general;
      const dayNo = Math.floor(Date.now() / 86400000);
      const guide = dayNo % 2 === 0 ? "Smart Questioner" : "Premium Mentor";
      const body = seeds[dayNo % seeds.length];
      await pool.query(
        `INSERT INTO community_messages (id,room,member_id,username,handle,is_guide,guide_name,body,word_count)
         VALUES ($1,$2,'PV-GUIDE',$3,'@parthvision.pv',TRUE,$3,$4,$5)`,
        [crypto.randomUUID(), room, guide, body, chatWordCount(body)]);
    }
    /* ---- Personal (DM) helpers ---- */
    function dmMsgRow(m) {
      return {
        id: m.id, conversationId: m.conversation_id, memberId: m.sender_member_id,
        username: m.live_username || m.username || String(m.handle || "").replace(/^@/, ""),
        displayName: m.live_display_name || m.live_username || m.username,
        profileColour: m.live_colour || "#2563eb",
        handle: m.live_handle || m.handle,
        premium: isPremiumUser({ role: m.live_role, plan: m.live_plan, plan_expires_at: m.live_expires }),
        admin: m.live_role === "admin", guide: false,
        body: m.deleted ? "" : m.body, deleted: Boolean(m.deleted),
        wordCount: m.word_count, reportCount: m.report_count,
        createdAt: m.created_at,
      };
    }
    const DM_SELECT = `SELECT m.*, u.username AS live_username, u.handle AS live_handle,
      u.display_name AS live_display_name, u.profile_colour AS live_colour,
      u.role AS live_role, u.plan AS live_plan, u.plan_expires_at AS live_expires
      FROM direct_messages m LEFT JOIN users u ON u.member_id = m.sender_member_id`;
    async function chatConversationFor(user, conversationId) {
      const r = await pool.query("SELECT * FROM chat_conversations WHERE id=$1", [conversationId]);
      const c = r.rows[0];
      if (!c || (c.member_a !== user.member_id && c.member_b !== user.member_id)) return null;
      return c;
    }
    async function chatConversationPayload(user, c) {
      const otherId = c.member_a === user.member_id ? c.member_b : c.member_a;
      const other = await chatUserByMemberId(otherId);
      const last = (await pool.query(
        "SELECT body, sender_member_id, deleted, created_at FROM direct_messages WHERE conversation_id=$1 ORDER BY created_at DESC LIMIT 1",
        [c.id])).rows[0] || null;
      const read = (await pool.query(
        "SELECT last_read_at FROM chat_reads WHERE conversation_id=$1 AND member_id=$2",
        [c.id, user.member_id])).rows[0];
      const unread = (await pool.query(
        `SELECT COUNT(*)::int AS cnt FROM direct_messages
         WHERE conversation_id=$1 AND sender_member_id<>$2 AND deleted=FALSE
           AND ($3::timestamptz IS NULL OR created_at > $3)`,
        [c.id, user.member_id, read ? read.last_read_at : null])).rows[0].cnt;
      const iBlocked = (await pool.query(
        "SELECT 1 FROM chat_user_blocks WHERE blocker_member_id=$1 AND blocked_member_id=$2 LIMIT 1",
        [user.member_id, otherId])).rowCount > 0;
      return {
        id: c.id, other: chatUserRow(other),
        lastMessage: last ? (last.deleted ? "Message deleted" : last.body) : "",
        lastMessageAt: last ? last.created_at : c.created_at,
        lastFromMe: last ? last.sender_member_id === user.member_id : false,
        unread, blockedByMe: iBlocked,
        blocked: await chatPairBlocked(user.member_id, otherId),
      };
    }
    async function chatConversationList(user) {
      const rows = (await pool.query(
        `SELECT * FROM chat_conversations WHERE member_a=$1 OR member_b=$1
         ORDER BY COALESCE(last_message_at, created_at) DESC LIMIT 100`,
        [user.member_id])).rows;
      const out = [];
      for (const c of rows) out.push(await chatConversationPayload(user, c));
      return out;
    }
    async function chatMarkRead(user, conversationId) {
      await pool.query(
        `INSERT INTO chat_reads (conversation_id,member_id,last_read_at) VALUES ($1,$2,NOW())
         ON CONFLICT (conversation_id,member_id) DO UPDATE SET last_read_at=NOW()`,
        [conversationId, user.member_id]).catch(() => {});
    }
    /* ---- Audio call helpers (signaling only, no media on server) ---- */
    async function chatExpireCalls() {
      await pool.query(
        `UPDATE call_sessions SET status='missed', ended_at=NOW(), end_reason='no-answer'
         WHERE status='ringing' AND created_at < NOW() - INTERVAL '45 seconds'`).catch(() => {});
      const expired = (await pool.query(
        `UPDATE call_sessions SET status='ended', ended_at=NOW(), end_reason='limit'
         WHERE status='active' AND expires_at IS NOT NULL AND expires_at <= NOW()
         RETURNING id`).catch(() => ({ rows: [] }))).rows;
      for (const row of expired)
        await pool.query("DELETE FROM call_signals WHERE call_id=$1", [row.id]).catch(() => {});
      await pool.query(
        `DELETE FROM call_signals WHERE call_id IN
           (SELECT id FROM call_sessions WHERE status IN ('ended','rejected','cancelled','missed')
              AND ended_at < NOW() - INTERVAL '5 minutes')`).catch(() => {});
    }
    function callRow(r, meId) {
      const other = r.caller_member_id === meId
        ? { memberId: r.callee_member_id, username: r.callee_username, handle: r.callee_handle,
            premium: isPremiumUser({ role: r.callee_role, plan: r.callee_plan, plan_expires_at: r.callee_expires }),
            admin: r.callee_role === "admin" }
        : { memberId: r.caller_member_id, username: r.caller_username, handle: r.caller_handle,
            premium: isPremiumUser({ role: r.caller_role, plan: r.caller_plan, plan_expires_at: r.caller_expires }),
            admin: r.caller_role === "admin" };
      return {
        id: r.id, status: r.status, direction: r.caller_member_id === meId ? "outgoing" : "incoming",
        callerMemberId: r.caller_member_id, calleeMemberId: r.callee_member_id, other,
        limitSeconds: r.limit_seconds, createdAt: r.created_at,
        acceptedAt: r.accepted_at, expiresAt: r.expires_at,
        endedAt: r.ended_at, endReason: r.end_reason || "",
        serverNow: new Date().toISOString(),
      };
    }
    const CALL_SELECT = `SELECT s.*,
      cu.username AS caller_username, cu.handle AS caller_handle, cu.role AS caller_role,
      cu.plan AS caller_plan, cu.plan_expires_at AS caller_expires,
      tu.username AS callee_username, tu.handle AS callee_handle, tu.role AS callee_role,
      tu.plan AS callee_plan, tu.plan_expires_at AS callee_expires
      FROM call_sessions s
      LEFT JOIN users cu ON cu.member_id = s.caller_member_id
      LEFT JOIN users tu ON tu.member_id = s.callee_member_id`;
    async function chatCallFor(user, callId) {
      const r = await pool.query(CALL_SELECT + " WHERE s.id=$1", [callId]);
      const row = r.rows[0];
      if (!row || (row.caller_member_id !== user.member_id && row.callee_member_id !== user.member_id))
        return null;
      return row;
    }

    const isChatPath = p.startsWith("/api/chat/") || p.startsWith("/api/community/") ||
      p === "/api/admin/chat" || p.startsWith("/api/admin/chat/") ||
      p === "/api/admin/community" || p.startsWith("/api/admin/community/");
    if (isChatPath) await purgeChatHistory().catch(() => {});

    if (p === "/api/chat/bootstrap" && req.method === "GET") {
      const user = await requireUser(req, res); if (!user) return;
      const settings = await chatSettings();
      const counts = await pool.query(
        "SELECT room, COUNT(*)::int AS cnt FROM community_messages WHERE deleted=FALSE GROUP BY room");
      const byRoom = Object.fromEntries(counts.rows.map((r) => [r.room, r.cnt]));
      const mod = await chatModeration(user.member_id);
      const conversations = await chatConversationList(user);
      return sendJson(res, 200, {
        settings,
        rooms: CHAT_ROOMS.map(([key, label]) => ({ key, label, messages: byRoom[key] || 0 })),
        conversations,
        unreadTotal: conversations.reduce((sum, c) => sum + (c.unread || 0), 0),
        wordLimit: planLimits(user).communityWords, premium: isPremiumUser(user),
        admin: user.role === "admin",
        mutedUntil: mod && mod.muted_until && new Date(mod.muted_until) > new Date() ? mod.muted_until : null,
        blocked: Boolean(mod && mod.blocked),
        retentionNote: "Messages reset every month. Only the last day of the previous month carries over.",
      });
    }
    if (p === "/api/chat/users" && req.method === "GET") {
      const user = await requireUser(req, res); if (!user) return;
      if (rateLimited("chat-search:" + user.member_id, 60, 60000)) return tooMany(res);
      const q = String(url.searchParams.get("q") || "").trim().toLowerCase().replace(/^@/, "");
      if (q.length < 2) return sendJson(res, 200, { users: [] });
      const rows = (await pool.query(
        `SELECT member_id,username,handle,role,plan,plan_expires_at,last_active_at,display_name,profile_colour FROM users
         WHERE member_id<>$1 AND (LOWER(username) LIKE $2 OR LOWER(handle) LIKE $3)
         ORDER BY CASE WHEN LOWER(username)=$4 OR LOWER(handle)=$5 THEN 0 ELSE 1 END, last_active_at DESC
         LIMIT 20`,
        [user.member_id, "%" + q + "%", "%" + q + "%", q, "@" + q])).rows;
      const users = [];
      for (const u of rows) {
        const row = chatUserRow(u);
        row.blocked = await chatPairBlocked(user.member_id, u.member_id);
        users.push(row);
      }
      return sendJson(res, 200, { users });
    }
    if (p === "/api/chat/conversations" && req.method === "GET") {
      const user = await requireUser(req, res); if (!user) return;
      return sendJson(res, 200, { conversations: await chatConversationList(user) });
    }
    if (p === "/api/chat/conversations" && req.method === "POST") {
      const user = await requireUser(req, res); if (!user) return;
      const settings = await chatSettings();
      if (!settings.enabled)
        return sendJson(res, 403, { code: "CHAT_DISABLED", error: "Chat is temporarily switched off by the admin." });
      const b = await readBody(req);
      const otherId = String(b.memberId || "").trim();
      if (!otherId || otherId === user.member_id)
        return sendJson(res, 400, { error: "Choose another member to message." });
      const other = await chatUserByMemberId(otherId);
      if (!other) return sendJson(res, 404, { error: "Member not found." });
      if (await chatPairBlocked(user.member_id, otherId))
        return sendJson(res, 403, { code: "CHAT_USER_BLOCKED",
          error: "This conversation is blocked. Unblock the member to message again." });
      const [a, bb] = [user.member_id, otherId].sort();
      let conv = (await pool.query(
        "SELECT * FROM chat_conversations WHERE member_a=$1 AND member_b=$2", [a, bb])).rows[0];
      if (!conv) {
        conv = (await pool.query(
          "INSERT INTO chat_conversations (id,member_a,member_b) VALUES ($1,$2,$3) RETURNING *",
          [crypto.randomUUID(), a, bb])).rows[0];
      }
      return sendJson(res, 200, { conversation: await chatConversationPayload(user, conv) });
    }
    const dmConvMatch = p.match(/^\/api\/chat\/conversations\/([0-9a-f-]{36})(\/messages|\/read)?$/i);
    if (dmConvMatch && req.method === "GET" && dmConvMatch[2] === "/messages") {
      const user = await requireUser(req, res); if (!user) return;
      const conv = await chatConversationFor(user, dmConvMatch[1]);
      if (!conv) return sendJson(res, 404, { error: "Conversation not found." });
      const before = String(url.searchParams.get("before") || "");
      const after = String(url.searchParams.get("after") || "");
      let rows;
      if (after) {
        rows = (await pool.query(DM_SELECT +
          " WHERE m.conversation_id=$1 AND m.created_at > $2 ORDER BY m.created_at ASC LIMIT 100",
          [conv.id, after])).rows;
        return sendJson(res, 200, { messages: rows.map(dmMsgRow), hasMore: false,
          wordLimit: planLimits(user).communityWords, premium: isPremiumUser(user) });
      }
      rows = before
        ? (await pool.query(DM_SELECT +
            " WHERE m.conversation_id=$1 AND m.created_at < $2 ORDER BY m.created_at DESC LIMIT 51",
            [conv.id, before])).rows
        : (await pool.query(DM_SELECT +
            " WHERE m.conversation_id=$1 ORDER BY m.created_at DESC LIMIT 51",
            [conv.id])).rows;
      const hasMore = rows.length > 50;
      rows = rows.slice(0, 50).reverse();
      await chatMarkRead(user, conv.id);
      return sendJson(res, 200, { messages: rows.map(dmMsgRow), hasMore,
        wordLimit: planLimits(user).communityWords, premium: isPremiumUser(user) });
    }
    if (dmConvMatch && req.method === "POST" && dmConvMatch[2] === "/read") {
      const user = await requireUser(req, res); if (!user) return;
      const conv = await chatConversationFor(user, dmConvMatch[1]);
      if (!conv) return sendJson(res, 404, { error: "Conversation not found." });
      await chatMarkRead(user, conv.id);
      return sendJson(res, 200, { ok: true });
    }
    if (dmConvMatch && req.method === "POST" && dmConvMatch[2] === "/messages") {
      const user = await requireUser(req, res); if (!user) return;
      const settings = await chatSettings();
      if (!settings.enabled)
        return sendJson(res, 403, { code: "CHAT_DISABLED", error: "Chat is temporarily switched off by the admin." });
      const conv = await chatConversationFor(user, dmConvMatch[1]);
      if (!conv) return sendJson(res, 404, { error: "Conversation not found." });
      const otherId = conv.member_a === user.member_id ? conv.member_b : conv.member_a;
      if (await chatPairBlocked(user.member_id, otherId))
        return sendJson(res, 403, { code: "CHAT_USER_BLOCKED",
          error: "This conversation is blocked. Unblock the member to message again." });
      const b = await readBody(req);
      const body = String(b.body || "").replace(/\s+/g, " ").trim();
      const invalid = await chatValidatePost(user, body);
      if (invalid) return sendChatError(res, invalid);
      const dup = await pool.query(
        `SELECT 1 FROM direct_messages WHERE conversation_id=$1 AND sender_member_id=$2
           AND LOWER(body)=LOWER($3) AND deleted=FALSE
           AND created_at > NOW() - INTERVAL '2 minutes' LIMIT 1`,
        [conv.id, user.member_id, body]);
      if (dup.rowCount)
        return sendJson(res, 409, { code: "CHAT_DUPLICATE",
          error: "You just sent this same message. Please add something new." });
      const ins = await pool.query(
        `INSERT INTO direct_messages (id,conversation_id,sender_member_id,username,handle,body,word_count)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [crypto.randomUUID(), conv.id, user.member_id,
         user.username || String(user.handle || "").replace(/^@/, ""), user.handle || "",
         body, chatWordCount(body)]);
      await pool.query("UPDATE chat_conversations SET last_message_at=NOW() WHERE id=$1", [conv.id]);
      await chatMarkRead(user, conv.id);
      const row = (await pool.query(DM_SELECT + " WHERE m.id=$1", [ins.rows[0].id])).rows[0];
      return sendJson(res, 201, { message: dmMsgRow(row) });
    }
    const dmMsgMatch = p.match(/^\/api\/chat\/direct-messages\/([0-9a-f-]{36})(\/report)?$/i);
    if (dmMsgMatch && req.method === "DELETE" && !dmMsgMatch[2]) {
      const user = await requireUser(req, res); if (!user) return;
      const msg = (await pool.query("SELECT * FROM direct_messages WHERE id=$1", [dmMsgMatch[1]])).rows[0];
      if (!msg) return sendJson(res, 404, { error: "Message not found." });
      if (msg.sender_member_id !== user.member_id && user.role !== "admin")
        return sendJson(res, 403, { error: "You can delete only your own messages." });
      await pool.query("UPDATE direct_messages SET deleted=TRUE, deleted_by=$2 WHERE id=$1",
        [msg.id, user.member_id]);
      return sendJson(res, 200, { ok: true });
    }
    if (dmMsgMatch && req.method === "POST" && dmMsgMatch[2]) {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const msg = (await pool.query(
        "SELECT * FROM direct_messages WHERE id=$1 AND deleted=FALSE", [dmMsgMatch[1]])).rows[0];
      if (!msg) return sendJson(res, 404, { error: "Message not found." });
      const conv = await chatConversationFor(user, msg.conversation_id);
      if (!conv) return sendJson(res, 403, { error: "You cannot report a message outside your conversations." });
      if (msg.sender_member_id === user.member_id)
        return sendJson(res, 400, { error: "You cannot report your own message." });
      try {
        await pool.query(
          `INSERT INTO community_reports
             (id,message_id,reporter_member_id,reason,message_kind,conversation_id,
              reported_member_id,body_snapshot,username_snapshot,handle_snapshot,room_snapshot)
           VALUES ($1,$2,$3,$4,'direct',$5,$6,$7,$8,$9,'personal')`,
          [crypto.randomUUID(), msg.id, user.member_id, String(b.reason || "").slice(0, 200),
           msg.conversation_id, msg.sender_member_id, msg.body, msg.username, msg.handle]);
      } catch (err) {
        if (err && err.code === "23505")
          return sendJson(res, 409, { error: "You already reported this message. The admin will review it." });
        throw err;
      }
      await pool.query("UPDATE direct_messages SET report_count=report_count+1 WHERE id=$1", [msg.id]);
      return sendJson(res, 201, { ok: true, message: "Reported. The admin will review this message." });
    }
    const chatUserAction = p.match(/^\/api\/chat\/users\/([^/]+)\/(block|report)$/);
    if (chatUserAction && req.method === "POST") {
      const user = await requireUser(req, res); if (!user) return;
      const targetId = decodeURIComponent(chatUserAction[1]);
      const b = await readBody(req);
      if (!targetId || targetId === user.member_id)
        return sendJson(res, 400, { error: "Choose another member." });
      const target = await chatUserByMemberId(targetId);
      if (!target) return sendJson(res, 404, { error: "Member not found." });
      if (chatUserAction[2] === "block") {
        if (target.role === "admin" && b.blocked !== false)
          return sendJson(res, 400, { error: "The admin account cannot be blocked. Report the concern instead." });
        if (b.blocked === false) {
          await pool.query(
            "DELETE FROM chat_user_blocks WHERE blocker_member_id=$1 AND blocked_member_id=$2",
            [user.member_id, targetId]);
          return sendJson(res, 200, { ok: true, blocked: false });
        }
        await pool.query(
          `INSERT INTO chat_user_blocks (blocker_member_id,blocked_member_id) VALUES ($1,$2)
           ON CONFLICT (blocker_member_id,blocked_member_id) DO NOTHING`,
          [user.member_id, targetId]);
        return sendJson(res, 200, { ok: true, blocked: true });
      }
      const existing = await pool.query(
        `SELECT 1 FROM community_reports WHERE reporter_member_id=$1 AND reported_member_id=$2
           AND message_kind='user' AND status='open' LIMIT 1`,
        [user.member_id, targetId]);
      if (existing.rowCount)
        return sendJson(res, 409, { error: "You already reported this member. The admin will review it." });
      await pool.query(
        `INSERT INTO community_reports
           (id,message_id,reporter_member_id,reason,message_kind,reported_member_id,
            username_snapshot,handle_snapshot,room_snapshot)
         VALUES ($1,$2,$3,$4,'user',$5,$6,$7,'personal')`,
        [crypto.randomUUID(), crypto.randomUUID(), user.member_id,
         String(b.reason || "").slice(0, 200), targetId,
         target.username || "", target.handle || ""]);
      return sendJson(res, 201, { ok: true, message: "Reported. The admin will review this member." });
    }

    /* Group rooms (existing /api/community paths kept working) */
    if ((p === "/api/community/rooms" || p === "/api/chat/rooms") && req.method === "GET") {
      const user = await requireUser(req, res); if (!user) return;
      const counts = await pool.query(
        "SELECT room, COUNT(*)::int AS cnt FROM community_messages WHERE deleted=FALSE GROUP BY room");
      const byRoom = Object.fromEntries(counts.rows.map((r) => [r.room, r.cnt]));
      const mod = await chatModeration(user.member_id);
      return sendJson(res, 200, {
        rooms: CHAT_ROOMS.map(([key, label]) => ({ key, label, messages: byRoom[key] || 0 })),
        wordLimit: planLimits(user).communityWords, premium: isPremiumUser(user),
        admin: user.role === "admin",
        mutedUntil: mod && mod.muted_until && new Date(mod.muted_until) > new Date() ? mod.muted_until : null,
        blocked: Boolean(mod && mod.blocked),
      });
    }
    if ((p === "/api/community/messages" || p === "/api/chat/group/messages") && req.method === "GET") {
      const user = await requireUser(req, res); if (!user) return;
      const room = String(url.searchParams.get("room") || "general").toLowerCase();
      if (!CHAT_ROOMS.some(([k]) => k === room))
        return sendJson(res, 400, { error: "Unknown group." });
      await chatSeedToday(room).catch(() => {});
      const before = String(url.searchParams.get("before") || "");
      const after = String(url.searchParams.get("after") || "");
      if (after) {
        const rows = (await pool.query(GROUP_SELECT +
          " WHERE m.room=$1 AND m.created_at > $2 ORDER BY m.created_at ASC LIMIT 100",
          [room, after])).rows;
        return sendJson(res, 200, { room, messages: rows.map(groupMsgRow), hasMore: false,
          wordLimit: planLimits(user).communityWords, premium: isPremiumUser(user) });
      }
      let rows = before
        ? (await pool.query(GROUP_SELECT +
            " WHERE m.room=$1 AND m.created_at < $2 ORDER BY m.created_at DESC LIMIT 51",
            [room, before])).rows
        : (await pool.query(GROUP_SELECT +
            " WHERE m.room=$1 ORDER BY m.created_at DESC LIMIT 51", [room])).rows;
      const hasMore = rows.length > 50;
      rows = rows.slice(0, 50).reverse();
      return sendJson(res, 200, { room, messages: rows.map(groupMsgRow), hasMore,
        wordLimit: planLimits(user).communityWords, premium: isPremiumUser(user) });
    }
    if ((p === "/api/community/messages" || p === "/api/chat/group/messages") && req.method === "POST") {
      const user = await requireUser(req, res); if (!user) return;
      const settings = await chatSettings();
      if (!settings.enabled)
        return sendJson(res, 403, { code: "CHAT_DISABLED", error: "Chat is temporarily switched off by the admin." });
      const b = await readBody(req);
      const room = String(b.room || "general").toLowerCase();
      const body = String(b.body || "").replace(/\s+/g, " ").trim();
      if (!CHAT_ROOMS.some(([k]) => k === room))
        return sendJson(res, 400, { error: "Unknown group." });
      const invalid = await chatValidatePost(user, body);
      if (invalid) return sendChatError(res, invalid);
      const dup = await pool.query(
        `SELECT 1 FROM community_messages WHERE member_id=$1 AND LOWER(body)=LOWER($2)
         AND deleted=FALSE AND created_at > NOW() - INTERVAL '2 minutes' LIMIT 1`,
        [user.member_id, body]);
      if (dup.rowCount)
        return sendJson(res, 409, { code: "CHAT_DUPLICATE",
          error: "You just posted this same message. Please add something new." });
      const ins = await pool.query(
        `INSERT INTO community_messages (id,room,member_id,username,handle,body,word_count)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [crypto.randomUUID(), room, user.member_id,
         user.username || String(user.handle || "").replace(/^@/, ""), user.handle || "",
         body, chatWordCount(body)]);
      const row = (await pool.query(GROUP_SELECT + " WHERE m.id=$1", [ins.rows[0].id])).rows[0];
      return sendJson(res, 201, { message: groupMsgRow(row) });
    }
    const groupMsgMatch = p.match(/^\/api\/(?:community|chat\/group)\/messages\/([0-9a-f-]{36})(\/report)?$/i);
    if (groupMsgMatch && req.method === "DELETE" && !groupMsgMatch[2]) {
      const user = await requireUser(req, res); if (!user) return;
      const msg = (await pool.query("SELECT * FROM community_messages WHERE id=$1", [groupMsgMatch[1]])).rows[0];
      if (!msg) return sendJson(res, 404, { error: "Message not found." });
      if (msg.member_id !== user.member_id && user.role !== "admin")
        return sendJson(res, 403, { error: "You can delete only your own messages." });
      await pool.query("UPDATE community_messages SET deleted=TRUE, deleted_by=$2 WHERE id=$1",
        [msg.id, user.member_id]);
      return sendJson(res, 200, { ok: true });
    }
    if (groupMsgMatch && req.method === "POST" && groupMsgMatch[2]) {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const msg = (await pool.query(
        "SELECT * FROM community_messages WHERE id=$1 AND deleted=FALSE", [groupMsgMatch[1]])).rows[0];
      if (!msg) return sendJson(res, 404, { error: "Message not found." });
      if (msg.member_id === user.member_id)
        return sendJson(res, 400, { error: "You cannot report your own message." });
      if (msg.is_guide)
        return sendJson(res, 400, { error: "Guide questions cannot be reported." });
      try {
        await pool.query(
          `INSERT INTO community_reports
             (id,message_id,reporter_member_id,reason,message_kind,reported_member_id,
              body_snapshot,username_snapshot,handle_snapshot,room_snapshot)
           VALUES ($1,$2,$3,$4,'group',$5,$6,$7,$8,$9)`,
          [crypto.randomUUID(), msg.id, user.member_id, String(b.reason || "").slice(0, 200),
           msg.member_id, msg.body, msg.username, msg.handle, msg.room]);
      } catch (err) {
        if (err && err.code === "23505")
          return sendJson(res, 409, { error: "You already reported this message. The admin will review it." });
        throw err;
      }
      await pool.query("UPDATE community_messages SET report_count=report_count+1 WHERE id=$1", [msg.id]);
      return sendJson(res, 201, { ok: true, message: "Reported. The admin will review this message." });
    }

    /* Audio calls: create / incoming / actions / signaling */
    if (p === "/api/chat/calls" && req.method === "POST") {
      const user = await requireUser(req, res); if (!user) return;
      const settings = await chatSettings();
      if (!settings.enabled)
        return sendJson(res, 403, { code: "CHAT_DISABLED", error: "Chat and calling are temporarily switched off by the admin." });
      const b = await readBody(req);
      const calleeId = String(b.calleeMemberId || "").trim();
      if (!calleeId || calleeId === user.member_id)
        return sendJson(res, 400, { error: "Choose another member to call." });
      const callee = await chatUserByMemberId(calleeId);
      if (!callee) return sendJson(res, 404, { error: "Member not found." });
      if (await chatPairBlocked(user.member_id, calleeId))
        return sendJson(res, 403, { code: "CHAT_USER_BLOCKED",
          error: "This member is blocked, so the call cannot start." });
      const mod = await chatModeration(user.member_id);
      if (mod && mod.blocked)
        return sendJson(res, 403, { code: "CHAT_BLOCKED",
          error: "Your chat access is blocked by the admin, so calling is not available." });
      if (mod && mod.muted_until && new Date(mod.muted_until) > new Date())
        return sendJson(res, 403, { code: "CHAT_MUTED", mutedUntil: mod.muted_until,
          error: "You are muted in chat until " + new Date(mod.muted_until).toLocaleString("en-IN") + ", so calling is paused too." });
      await chatExpireCalls();
      const busy = await pool.query(
        `SELECT 1 FROM call_sessions WHERE status IN ('ringing','active')
           AND (caller_member_id IN ($1,$2) OR callee_member_id IN ($1,$2)) LIMIT 1`,
        [user.member_id, calleeId]);
      if (busy.rowCount)
        return sendJson(res, 409, { code: "CALL_BUSY",
          error: "A call is already in progress. End it before starting another call." });
      if (settings.callGapMinutes > 0) {
        const recent = (await pool.query(
          `SELECT ended_at FROM call_sessions
           WHERE accepted_at IS NOT NULL AND ended_at IS NOT NULL
             AND (caller_member_id IN ($1,$2) OR callee_member_id IN ($1,$2))
           ORDER BY ended_at DESC LIMIT 1`,
          [user.member_id, calleeId])).rows[0];
        if (recent) {
          const waitMs = new Date(recent.ended_at).getTime() +
            settings.callGapMinutes * 60000 - Date.now();
          if (waitMs > 0)
            return sendJson(res, 429, { code: "CALL_GAP", retryAfterSeconds: Math.ceil(waitMs / 1000),
              error: "Please wait " + Math.ceil(waitMs / 1000) + " seconds before the next call. " +
                "There is a " + settings.callGapMinutes + "-minute gap between calls." });
        }
      }
      const callerMinutes = isPremiumUser(user) ? settings.premiumCallMinutes : settings.freeCallMinutes;
      const calleeMinutes = isPremiumUser(callee) ? settings.premiumCallMinutes : settings.freeCallMinutes;
      const limitSeconds = Math.min(callerMinutes, calleeMinutes) * 60;
      const ins = await pool.query(
        `INSERT INTO call_sessions (id,caller_member_id,callee_member_id,status,limit_seconds)
         VALUES ($1,$2,$3,'ringing',$4) RETURNING id`,
        [crypto.randomUUID(), user.member_id, calleeId, limitSeconds]);
      const row = await chatCallFor(user, ins.rows[0].id);
      return sendJson(res, 201, { call: callRow(row, user.member_id), settings });
    }
    if (p === "/api/chat/calls/incoming" && req.method === "GET") {
      const user = await requireUser(req, res); if (!user) return;
      await chatExpireCalls();
      const rows = (await pool.query(CALL_SELECT +
        ` WHERE (s.callee_member_id=$1 AND s.status='ringing')
             OR ((s.caller_member_id=$1 OR s.callee_member_id=$1) AND s.status='active')
           ORDER BY s.created_at DESC LIMIT 5`, [user.member_id])).rows;
      const conversations = await chatConversationList(user);
      return sendJson(res, 200, {
        calls: rows.map((r) => callRow(r, user.member_id)),
        unreadTotal: conversations.reduce((sum, c) => sum + (c.unread || 0), 0),
      });
    }
    const callMatch = p.match(/^\/api\/chat\/calls\/([0-9a-f-]{36})(\/action|\/signals)?$/i);
    if (callMatch && req.method === "GET" && !callMatch[2]) {
      const user = await requireUser(req, res); if (!user) return;
      await chatExpireCalls();
      const row = await chatCallFor(user, callMatch[1]);
      if (!row) return sendJson(res, 404, { error: "Call not found." });
      return sendJson(res, 200, { call: callRow(row, user.member_id) });
    }
    if (callMatch && req.method === "POST" && callMatch[2] === "/action") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const action = String(b.action || "");
      await chatExpireCalls();
      const row = await chatCallFor(user, callMatch[1]);
      if (!row) return sendJson(res, 404, { error: "Call not found." });
      if (action === "accept") {
        if (row.callee_member_id !== user.member_id || row.status !== "ringing")
          return sendJson(res, 409, { error: "This call can no longer be accepted." });
        await pool.query(
          `UPDATE call_sessions SET status='active', accepted_at=NOW(),
             expires_at=NOW() + ($2 || ' seconds')::interval WHERE id=$1`,
          [row.id, String(row.limit_seconds)]);
      } else if (action === "reject") {
        if (row.callee_member_id !== user.member_id || row.status !== "ringing")
          return sendJson(res, 409, { error: "This call can no longer be rejected." });
        await pool.query(
          "UPDATE call_sessions SET status='rejected', ended_at=NOW(), end_reason='rejected' WHERE id=$1",
          [row.id]);
        await pool.query("DELETE FROM call_signals WHERE call_id=$1", [row.id]).catch(() => {});
      } else if (action === "cancel") {
        if (row.caller_member_id !== user.member_id || row.status !== "ringing")
          return sendJson(res, 409, { error: "This call can no longer be cancelled." });
        await pool.query(
          "UPDATE call_sessions SET status='cancelled', ended_at=NOW(), end_reason='cancelled' WHERE id=$1",
          [row.id]);
        await pool.query("DELETE FROM call_signals WHERE call_id=$1", [row.id]).catch(() => {});
      } else if (action === "end") {
        if (!["ringing","active"].includes(row.status))
          return sendJson(res, 200, { call: callRow(row, user.member_id) });
        await pool.query(
          "UPDATE call_sessions SET status='ended', ended_at=NOW(), end_reason='ended' WHERE id=$1",
          [row.id]);
        await pool.query("DELETE FROM call_signals WHERE call_id=$1", [row.id]).catch(() => {});
      } else {
        return sendJson(res, 400, { error: "Unknown call action." });
      }
      const fresh = await chatCallFor(user, row.id);
      return sendJson(res, 200, { call: callRow(fresh, user.member_id) });
    }
    if (callMatch && req.method === "POST" && callMatch[2] === "/signals") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const type = String(b.type || "");
      if (!["offer","answer","ice"].includes(type))
        return sendJson(res, 400, { error: "Unknown signal type." });
      const payload = JSON.stringify(b.payload ?? null);
      if (payload.length > 30000)
        return sendJson(res, 400, { error: "Signal is too large." });
      await chatExpireCalls();
      const row = await chatCallFor(user, callMatch[1]);
      if (!row) return sendJson(res, 404, { error: "Call not found." });
      if (!["ringing","active"].includes(row.status))
        return sendJson(res, 409, { code: "CALL_ENDED", error: "This call has ended." });
      const ins = await pool.query(
        `INSERT INTO call_signals (call_id,sender_member_id,signal_type,payload)
         VALUES ($1,$2,$3,$4) RETURNING id`,
        [row.id, user.member_id, type, payload]);
      return sendJson(res, 201, { ok: true, signalId: Number(ins.rows[0].id) });
    }
    if (callMatch && req.method === "GET" && callMatch[2] === "/signals") {
      const user = await requireUser(req, res); if (!user) return;
      await chatExpireCalls();
      const row = await chatCallFor(user, callMatch[1]);
      if (!row) return sendJson(res, 404, { error: "Call not found." });
      const after = Math.max(0, Number(url.searchParams.get("after") || 0) || 0);
      const rows = (await pool.query(
        `SELECT id, signal_type, payload, created_at FROM call_signals
         WHERE call_id=$1 AND sender_member_id<>$2 AND id>$3
         ORDER BY id ASC LIMIT 100`,
        [row.id, user.member_id, after])).rows;
      return sendJson(res, 200, {
        call: callRow(row, user.member_id),
        signals: rows.map((s) => {
          let payload = null;
          try { payload = JSON.parse(s.payload); } catch { payload = null; }
          return { id: Number(s.id), type: s.signal_type, payload, createdAt: s.created_at };
        }),
      });
    }

    /* Admin: chat + calling control */
    if ((p === "/api/admin/chat" || p === "/api/admin/community") && req.method === "GET") {
      const admin = await requireAdmin(req, res); if (!admin) return;
      await chatExpireCalls();
      const reports = await pool.query(
        `SELECT r.id, r.reason, r.status, r.created_at, r.reporter_member_id,
                r.message_id, r.message_kind, r.conversation_id, r.reported_member_id,
                COALESCE(NULLIF(r.body_snapshot,''), m.body, d.body, '') AS body,
                COALESCE(NULLIF(r.username_snapshot,''), m.username, d.username, '') AS username,
                COALESCE(NULLIF(r.handle_snapshot,''), m.handle, d.handle, '') AS handle,
                COALESCE(NULLIF(r.room_snapshot,''), m.room, 'personal') AS room,
                COALESCE(m.report_count, d.report_count, 1) AS report_count,
                COALESCE(r.reported_member_id, m.member_id, d.sender_member_id) AS member_id
         FROM community_reports r
         LEFT JOIN community_messages m ON m.id = r.message_id
         LEFT JOIN direct_messages d ON d.id = r.message_id
         WHERE r.status='open' ORDER BY r.created_at DESC LIMIT 100`);
      const moderated = await pool.query(
        `SELECT * FROM community_moderation
         WHERE blocked=TRUE OR (muted_until IS NOT NULL AND muted_until > NOW())
         ORDER BY updated_at DESC LIMIT 100`);
      const activityUsers = (await pool.query(
        `SELECT member_id, username, handle, role, plan, last_active_at, created_at
         FROM users ORDER BY last_active_at DESC LIMIT 50`)).rows;
      const groupCounts = Object.fromEntries((await pool.query(
        "SELECT member_id, COUNT(*)::int AS cnt, MAX(created_at) AS last_at FROM community_messages WHERE deleted=FALSE GROUP BY member_id"
      )).rows.map((x) => [x.member_id, x]));
      const directCounts = Object.fromEntries((await pool.query(
        "SELECT sender_member_id AS member_id, COUNT(*)::int AS cnt, MAX(created_at) AS last_at FROM direct_messages WHERE deleted=FALSE GROUP BY sender_member_id"
      )).rows.map((x) => [x.member_id, x]));
      const callCounts = {};
      for (const row of (await pool.query(
        "SELECT caller_member_id, callee_member_id, created_at FROM call_sessions")).rows) {
        for (const id of [row.caller_member_id, row.callee_member_id]) {
          if (!callCounts[id]) callCounts[id] = { cnt: 0, last_at: null };
          callCounts[id].cnt++;
          if (!callCounts[id].last_at || row.created_at > callCounts[id].last_at)
            callCounts[id].last_at = row.created_at;
        }
      }
      const reportCounts = Object.fromEntries((await pool.query(
        "SELECT reported_member_id AS member_id, COUNT(*)::int AS cnt FROM community_reports WHERE status='open' AND reported_member_id IS NOT NULL GROUP BY reported_member_id"
      )).rows.map((x) => [x.member_id, x.cnt]));
      const activityRows = activityUsers.map((u) => {
        const lastCandidates = [groupCounts[u.member_id]?.last_at,
          directCounts[u.member_id]?.last_at, callCounts[u.member_id]?.last_at,
          u.last_active_at].filter(Boolean).map((x) => new Date(x).getTime());
        return {
          memberId: u.member_id, username: u.username, handle: u.handle,
          role: u.role, plan: u.plan, lastActiveAt: u.last_active_at,
          groupMessages: groupCounts[u.member_id]?.cnt || 0,
          directMessages: directCounts[u.member_id]?.cnt || 0,
          calls: callCounts[u.member_id]?.cnt || 0,
          openReports: reportCounts[u.member_id] || 0,
          _sortAt: Math.max(...lastCandidates, 0),
        };
      }).sort((a, b) => b._sortAt - a._sortAt)
        .map(({ _sortAt, ...rest }) => rest);
      const calls = await pool.query(CALL_SELECT + " ORDER BY s.created_at DESC LIMIT 50");
      const stats = (await pool.query(
        `SELECT
           (SELECT COUNT(*)::int FROM community_messages WHERE deleted=FALSE) AS group_messages,
           (SELECT COUNT(*)::int FROM direct_messages WHERE deleted=FALSE) AS direct_messages,
           (SELECT COUNT(*)::int FROM chat_conversations) AS conversations,
           (SELECT COUNT(*)::int FROM call_sessions WHERE status IN ('ringing','active')) AS live_calls,
           (SELECT COUNT(*)::int FROM call_sessions) AS total_calls,
           (SELECT COUNT(*)::int FROM community_reports WHERE status='open') AS open_reports`
      )).rows[0];
      return sendJson(res, 200, {
        settings: await chatSettings(),
        reports: reports.rows, moderated: moderated.rows,
        activity: activityRows,
        calls: calls.rows.map((r) => ({
          id: r.id, status: r.status, limitSeconds: r.limit_seconds,
          caller: { memberId: r.caller_member_id, username: r.caller_username, handle: r.caller_handle },
          callee: { memberId: r.callee_member_id, username: r.callee_username, handle: r.callee_handle },
          createdAt: r.created_at, acceptedAt: r.accepted_at, endedAt: r.ended_at,
          endReason: r.end_reason || "",
          durationSeconds: r.accepted_at && r.ended_at
            ? Math.max(0, Math.round((new Date(r.ended_at) - new Date(r.accepted_at)) / 1000)) : null,
        })),
        stats: {
          groupMessages: stats.group_messages, directMessages: stats.direct_messages,
          conversations: stats.conversations, liveCalls: stats.live_calls,
          totalCalls: stats.total_calls, openReports: stats.open_reports,
        },
        privacyNote: "Activity shows counts and call timing only. Personal message text is shown here only when a member reports it. Call audio is never recorded or stored.",
      });
    }
    if (p === "/api/admin/chat/settings" && req.method === "POST") {
      const admin = await requireAdmin(req, res); if (!admin) return;
      const b = await readBody(req);
      const freeMin = Math.min(120, Math.max(1, Math.round(num(b.freeCallMinutes, 2))));
      const premiumMin = Math.min(240, Math.max(1, Math.round(num(b.premiumCallMinutes, 30))));
      const gapMin = Math.min(60, Math.max(0, Math.round(num(b.callGapMinutes, 1))));
      const enabled = b.enabled !== false;
      await pool.query(
        `UPDATE app_config SET chat_enabled=$1, chat_free_call_minutes=$2,
           chat_premium_call_minutes=$3, chat_call_gap_minutes=$4, updated_at=NOW() WHERE id=1`,
        [enabled, freeMin, premiumMin, gapMin]);
      await pool.query("INSERT INTO audit_logs (id,actor,action,details) VALUES ($1,$2,'chat-settings',$3)",
        [crypto.randomUUID(), admin.email,
         JSON.stringify({ enabled, freeMin, premiumMin, gapMin })]);
      return sendJson(res, 200, { ok: true, settings: await chatSettings() });
    }
    if ((p === "/api/admin/chat/moderate" || p === "/api/admin/community/moderate") && req.method === "POST") {
      const admin = await requireAdmin(req, res); if (!admin) return;
      const b = await readBody(req);
      const memberId = String(b.memberId || "").trim();
      const action = String(b.action || "");
      if (!memberId || !["mute60","mute24h","unmute","block","unblock"].includes(action))
        return sendJson(res, 400, { error: "Member and a valid moderation action are required." });
      const target = (await pool.query(
        "SELECT member_id,handle,role FROM users WHERE member_id=$1", [memberId])).rows[0];
      if (!target) return sendJson(res, 404, { error: "Member not found." });
      if (target.role === "admin")
        return sendJson(res, 400, { error: "The admin account cannot be muted or blocked." });
      const mutedUntil = action === "mute60" ? new Date(Date.now() + 3600000).toISOString()
        : action === "mute24h" ? new Date(Date.now() + 86400000).toISOString() : undefined;
      await pool.query(
        `INSERT INTO community_moderation (member_id,handle,muted_until,blocked,reason,updated_by,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,NOW())
         ON CONFLICT (member_id) DO UPDATE SET handle=EXCLUDED.handle,
           muted_until=CASE WHEN $7 THEN EXCLUDED.muted_until ELSE community_moderation.muted_until END,
           blocked=CASE WHEN $8 THEN EXCLUDED.blocked ELSE community_moderation.blocked END,
           reason=EXCLUDED.reason, updated_by=EXCLUDED.updated_by, updated_at=NOW()`,
        [memberId, target.handle || "", mutedUntil || null,
         action === "block" ? true : false, String(b.reason || "").slice(0, 200), admin.email,
         ["mute60","mute24h","unmute"].includes(action),
         ["block","unblock"].includes(action)]);
      await pool.query("INSERT INTO audit_logs (id,actor,action,details) VALUES ($1,$2,$3,$4)",
        [crypto.randomUUID(), admin.email, "chat-" + action,
         JSON.stringify({ memberId, handle: target.handle })]);
      const mod = await chatModeration(memberId);
      return sendJson(res, 200, { ok: true, moderation: mod });
    }
    const chatReportResolve = p.match(/^\/api\/admin\/(?:chat|community)\/reports\/([0-9a-f-]{36})\/resolve$/i);
    if (chatReportResolve && req.method === "POST") {
      const admin = await requireAdmin(req, res); if (!admin) return;
      const b = await readBody(req);
      const report = (await pool.query(
        "SELECT * FROM community_reports WHERE id=$1", [chatReportResolve[1]])).rows[0];
      if (!report) return sendJson(res, 404, { error: "Report not found." });
      if (b.action === "delete-message") {
        await pool.query("UPDATE community_messages SET deleted=TRUE, deleted_by=$2 WHERE id=$1",
          [report.message_id, admin.member_id]);
        await pool.query("UPDATE direct_messages SET deleted=TRUE, deleted_by=$2 WHERE id=$1",
          [report.message_id, admin.member_id]);
        await pool.query(
          "UPDATE community_reports SET status='resolved' WHERE message_id=$1 AND status='open'",
          [report.message_id]);
      } else {
        await pool.query("UPDATE community_reports SET status='dismissed' WHERE id=$1",
          [report.id]);
      }
      return sendJson(res, 200, { ok: true });
    }


    /* Daily Work Log (admin/owner only) */
    async function seedWorkLog(){
      await pool.query(`INSERT INTO daily_work_log (id,log_date,title,body) VALUES ($1,'2026-12-30',$2,$3)
        ON CONFLICT (log_date) DO NOTHING`,
        [crypto.randomUUID(), "30 Dec 2026 — Launch ki taiyaari, Learn research 61 topics", "Today done:\n- Website glitch fixes (20 testing issues) live and re-tested\n- Schedule Planning with Launch Plan till 15 Jan\n- Help Assistant (Hindi/English/Hinglish)\n- Cinematic 3D homepage, premium logo movement, avatar guides\n- Chart header: stacked 1H/4H countdown, OHLC, icon buttons, live price sync\n- Ticker time label above strip, time only\nResearch:\n- Learn research library expanded 25 to 61 topics: coin fundamentals (BTC, ETH, SOL, BNB, XRP, DOGE, ADA, LINK, AVAX, POL), blockchain, forex news (CPI/NFP/FOMC/DXY/gold), salary, student, business\nNew topics to bring:\n- Coin-series shorts, salary/student/business shorts, CPI-NFP-FOMC long videos\nVideo growth plan:\n- Avatar reel render scheduled this morning; weekly avatar reel in the bank\n- Daily reel 7:30 PM IST (weekend 8 PM), Sunday long video, daily performance check\nNext:\n- 1 Jan 2027 launch: Reel 1 on Instagram + YouTube Shorts\n- Upload ke baad Learn topics par video links lagana"]);
    }
    if (p === "/api/admin/work-log" || p.startsWith("/api/admin/work-log/")) {
      const wlUser = await requireUser(req, res); if (!wlUser) return;
      const isOwner = wlUser.role === "admin" ||
        String(wlUser.handle||"").toLowerCase() === "@parthvisionpv";
      if (!isOwner) return sendJson(res, 403, { error: "Daily Update is for the Parth Vision owner account." });
      const admin = wlUser;
      await seedWorkLog().catch(()=>{});
      if (req.method === "GET" && p === "/api/admin/work-log") {
        const r = await pool.query("SELECT * FROM daily_work_log ORDER BY log_date DESC LIMIT 365");
        return sendJson(res, 200, { entries: r.rows.map(x=>({id:x.id,date:schedDateStr(x.log_date),title:x.title,body:x.body})) });
      }
      if (req.method === "POST" && p === "/api/admin/work-log") {
        const b = await readBody(req);
        if (!validDateStr(b.date) || !String(b.title||"").trim())
          return sendJson(res, 400, { error: "Date and title are required." });
        const ins = await pool.query(`INSERT INTO daily_work_log (id,log_date,title,body) VALUES ($1,$2,$3,$4)
          ON CONFLICT (log_date) DO UPDATE SET title=EXCLUDED.title, body=EXCLUDED.body, updated_at=NOW() RETURNING *`,
          [crypto.randomUUID(), b.date, String(b.title).slice(0,200), String(b.body||"").slice(0,8000)]);
        const x=ins.rows[0];
        return sendJson(res, 201, { entry:{id:x.id,date:schedDateStr(x.log_date),title:x.title,body:x.body} });
      }
      const wm = p.match(/^\/api\/admin\/work-log\/([0-9a-f-]{36})$/i);
      if (wm && req.method === "DELETE") {
        await pool.query("DELETE FROM daily_work_log WHERE id=$1",[wm[1]]);
        return sendJson(res, 200, { ok:true });
      }
      return sendJson(res, 405, { error: "Method not allowed." });
    }
    if (req.method === "GET" && p === "/api/admin/lessons") {
      const admin = await requireAdmin(req, res); if (!admin) return;
      return sendJson(res, 200, { lessons: await learnPayload("", "", true) });
    }
    if ((req.method === "POST" && p === "/api/admin/lessons") || (req.method === "PUT" && p.startsWith("/api/admin/lessons/"))) {
      const admin = await requireAdmin(req, res); if (!admin) return;
      const b = await readBody(req);
      const title = String(b.title||"").trim().slice(0,160);
      const category = LEARN_CATEGORIES.includes(b.category) ? b.category : "Financial Knowledge";
      if (!title) return sendJson(res, 400, { error: "Topic title is required." });
      for (const k of ["longVideoUrl","shortInstagramUrl","shortYoutubeUrl"])
        if (!validVideoUrl(b[k])) return sendJson(res, 400, { error: "Video links must be a YouTube or Instagram https link, or empty." });
      const vals=[title,category,String(b.description||"").slice(0,600),Math.round(num(b.sortOrder,0)),
        String(b.article||"").slice(0,20000),["Beginner","Intermediate","Advanced"].includes(b.difficulty)?b.difficulty:"Beginner",
        String(b.tags||"").slice(0,300),Math.max(1,Math.min(60,Math.round(num(b.readingMinutes,3)))),
        String(b.longVideoUrl||"").trim().slice(0,500),String(b.shortInstagramUrl||"").trim().slice(0,500),
        String(b.shortYoutubeUrl||"").trim().slice(0,500),String(b.plannedVideo||"").slice(0,300),b.published!==false];
      if (req.method === "POST") {
        const slug=(String(b.slug||title).toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"").slice(0,80))+"-"+Math.floor(1000+Math.random()*9000);
        const ins=await pool.query(`INSERT INTO lessons (id,title,category,description,url,sort_order,slug,article,difficulty,tags,reading_minutes,long_video_url,short_instagram_url,short_youtube_url,planned_video,published)
          VALUES ($1,$2,$3,$4,'',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
          [crypto.randomUUID(),vals[0],vals[1],vals[2],vals[3],slug,vals[4],vals[5],vals[6],vals[7],vals[8],vals[9],vals[10],vals[11],vals[12]]);
        return sendJson(res, 201, { lesson: ins.rows[0] });
      }
      const id=p.split("/").pop();
      const upd=await pool.query(`UPDATE lessons SET title=$1,category=$2,description=$3,sort_order=$4,article=$5,difficulty=$6,tags=$7,reading_minutes=$8,long_video_url=$9,short_instagram_url=$10,short_youtube_url=$11,planned_video=$12,published=$13,updated_at=NOW() WHERE id=$14 RETURNING *`,
        [...vals,id]);
      if(!upd.rows.length) return sendJson(res,404,{error:"Topic not found."});
      return sendJson(res, 200, { lesson: upd.rows[0] });
    }
    if (req.method === "DELETE" && p.startsWith("/api/admin/lessons/")) {
      const admin = await requireAdmin(req, res); if (!admin) return;
      await pool.query("DELETE FROM lessons WHERE id=$1",[p.split("/").pop()]);
      return sendJson(res, 200, { ok:true });
    }
    if (req.method === "POST" && p === "/api/admin/referral-settings") {
      const admin = await requireAdmin(req, res); if (!admin) return;
      const b = await readBody(req);
      const days = Math.max(0, Math.min(365, Math.round(num(b.rewardDays, 7))));
      await pool.query("UPDATE app_config SET referral_reward_days=$1,updated_at=NOW() WHERE id=1",[days]);
      return sendJson(res, 200, { referralRewardDays: days });
    }

    if (req.method === "POST" && p === "/api/payments") {
      const user = await requireUser(req, res); if (!user) return;
      if (paymentRateLimited(user.member_id + ":" + (req.socket.remoteAddress || ""))) {
        return sendJson(res, 429, { error: "Too many payment submissions. Please wait a few minutes and try again." });
      }
      const b = await readBody(req);
      const txHash = String(b.txHash || "").trim().toLowerCase();
      const planCode = b.planCode === "QUARTER_PASS" ? "QUARTER_PASS" : "ANNUAL_VISION";
      if (!isTxHash(txHash)) return sendJson(res, 400, { error: "A valid BEP20 transaction hash (0x + 64 hex characters) is required." });
      const claimedFrom = isEvmAddress(b.fromAddress) ? String(b.fromAddress).trim() : null;
      const cfg = await configPayload();
      const amount = planCode === "QUARTER_PASS" ? cfg.quarterPassPriceUsd : cfg.payment.amountUsdt;
      const requiredWei = usdtToWei(amount);
      if (requiredWei === null) return sendJson(res, 500, { error: "Plan price is not configured correctly." });

      /* Replay protection: a hash can only ever pay once. The same member may
         resubmit their own still-unverified hash to re-run verification. */
      const existing = (await pool.query("SELECT * FROM payments WHERE LOWER(tx_hash)=LOWER($1) LIMIT 1", [txHash])).rows[0];
      if (existing && existing.member_id !== user.member_id) {
        return sendJson(res, 409, { error: "Transaction hash already submitted." });
      }
      if (existing && existing.status === "APPROVED") {
        return sendJson(res, 200, { payment: existing, verified: true, message: "Payment already verified and plan active." });
      }

      let verdict;
      if (!cfg.payment.configured) {
        verdict = { state: "unavailable", reason: "Receiving address not configured by admin yet." };
      } else {
        verdict = await verifyUsdtPayment(txHash, cfg.payment.receivingAddress, requiredWei);
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        let payment;
        if (existing) {
          payment = (await client.query("SELECT * FROM payments WHERE id=$1 FOR UPDATE", [existing.id])).rows[0];
        } else {
          payment = (await client.query(
            `INSERT INTO payments (id,member_id,email,plan_code,network,amount_usd,tx_hash,status,from_address)
             VALUES ($1,$2,$3,$4,$5,$6,$7,'UNDER_MANUAL_REVIEW',$8) RETURNING *`,
            [crypto.randomUUID(), user.member_id, user.email, planCode, cfg.network, amount, txHash, claimedFrom])).rows[0];
        }
        if (verdict.state === "verified") {
          payment = (await client.query(
            `UPDATE payments SET status='APPROVED', reviewed_by='auto-onchain', reviewed_at=NOW(),
             from_address=COALESCE($2,from_address), verified_amount_usdt=$3,
             verification_status='VERIFIED_ONCHAIN', verification_note=NULL
             WHERE id=$1 RETURNING *`,
            [payment.id, verdict.from, weiToUsdt(verdict.amountWei)])).rows[0];
          await client.query("UPDATE users SET plan=$1, plan_expires_at=NOW() + INTERVAL '1 year' WHERE email=$2", [payment.plan_code, payment.email]);
        } else {
          const note = verdict.state === "pending" ? "Transaction not confirmed on-chain yet."
            : verdict.state === "failed" ? "Transaction failed on-chain."
            : verdict.reason || "Could not verify on-chain; queued for admin review.";
          payment = (await client.query(
            `UPDATE payments SET status='UNDER_MANUAL_REVIEW',
             verification_status=$2, verification_note=$3 WHERE id=$1 RETURNING *`,
            [payment.id, verdict.state.toUpperCase(), note])).rows[0];
        }
        await client.query("COMMIT");
        const verified = verdict.state === "verified";
        return sendJson(res, existing ? 200 : 201, {
          payment, verified,
          message: verified
            ? "Payment verified on-chain. Your plan is now active."
            : "Payment submitted. It will activate after on-chain verification or admin review.",
        });
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        if (err && err.code === "23505") return sendJson(res, 409, { error: "Transaction hash already submitted." });
        throw err;
      } finally { client.release(); }
    }


    if (req.method === "GET" && p === "/api/admin/weekly-report") {
      const admin = await requireAdmin(req, res); if (!admin) return;
      const q = async (sql, params=[]) => (await pool.query(sql, params)).rows;
      const [visits, signups, premium, topPages, sources] = await Promise.all([
        q(`SELECT COUNT(*) FILTER (WHERE visited_at>=NOW()-INTERVAL '7 days')::int AS this_week,
                  COUNT(*) FILTER (WHERE visited_at>=NOW()-INTERVAL '14 days' AND visited_at<NOW()-INTERVAL '7 days')::int AS prev_week
           FROM page_visits`),
        q(`SELECT COUNT(*) FILTER (WHERE created_at>=NOW()-INTERVAL '7 days')::int AS this_week,
                  COUNT(*) FILTER (WHERE created_at>=NOW()-INTERVAL '14 days' AND created_at<NOW()-INTERVAL '7 days')::int AS prev_week,
                  COUNT(*)::int AS total FROM users`),
        q(`SELECT COUNT(*) FILTER (WHERE created_at>=NOW()-INTERVAL '7 days')::int AS this_week,
                  COUNT(*) FILTER (WHERE created_at>=NOW()-INTERVAL '14 days' AND created_at<NOW()-INTERVAL '7 days')::int AS prev_week,
                  COALESCE(SUM(amount_usd) FILTER (WHERE created_at>=NOW()-INTERVAL '7 days' AND status IN ('VERIFIED_ONCHAIN','APPROVED')),0)::float AS revenue_this_week
           FROM payments`),
        q(`SELECT path, COUNT(*)::int AS cnt FROM page_visits WHERE visited_at>=NOW()-INTERVAL '7 days'
           GROUP BY path ORDER BY cnt DESC LIMIT 10`),
        q(`SELECT COALESCE(NULLIF(referrer,''),'direct') AS source, COUNT(*)::int AS cnt FROM page_visits
           WHERE visited_at>=NOW()-INTERVAL '7 days' GROUP BY source ORDER BY cnt DESC LIMIT 10`),
      ]);
      const report = { generatedAt: new Date().toISOString(), period: "last 7 days vs previous 7 days",
        visitors: visits[0], signups: signups[0], premiumPurchases: premium[0],
        topPages, sources,
        note: "Visitors are page visits recorded by the site. Search impressions and clicks come from Google Search Console after verification." };
      if (url.searchParams.get("format") === "csv") {
        const rows = [["metric","this_week","prev_week"],
          ["visitors",visits[0].this_week,visits[0].prev_week],
          ["signups",signups[0].this_week,signups[0].prev_week],
          ["premium_purchases",premium[0].this_week,premium[0].prev_week],
          ["premium_revenue_usdt",premium[0].revenue_this_week,""],
          [],["top_page","visits"],...topPages.map(r=>[r.path,r.cnt]),
          [],["source","visits"],...sources.map(r=>[r.source,r.cnt])];
        const csv = rows.map(r=>r.map(v=>`"${String(v??"").replace(/"/g,'""')}"`).join(",")).join("\n");
        res.writeHead(200, {"Content-Type":"text/csv; charset=utf-8",
          "Content-Disposition":'attachment; filename="parth-vision-weekly-report.csv"'});
        return res.end(csv);
      }
      return sendJson(res, 200, { report });
    }
    if (req.method === "GET" && p === "/api/admin/overview") {
      const admin = await requireAdmin(req, res); if (!admin) return;
      const [users, payments, visits, visitsToday, hourly, mindset] = await Promise.all([
        pool.query(`SELECT email,member_id,username,handle,role,plan,last_active_at,created_at
          FROM users ORDER BY created_at DESC`),
        pool.query("SELECT * FROM payments ORDER BY created_at DESC"),
        pool.query("SELECT COUNT(*)::int AS cnt FROM page_visits"),
        pool.query("SELECT COUNT(*)::int AS cnt FROM page_visits WHERE visited_at::date=timezone('UTC', NOW())::date"),
        pool.query(`SELECT EXTRACT(HOUR FROM timezone('Asia/Kolkata', visited_at))::int AS hr,COUNT(*)::int AS cnt
          FROM page_visits WHERE visited_at>=NOW()-INTERVAL '7 days' GROUP BY hr ORDER BY hr`),
        pool.query("SELECT mindset,COUNT(*)::int AS cnt FROM trades GROUP BY mindset ORDER BY cnt DESC"),
      ]);
      for (const u of users.rows) {
        const ref = new Date(u.last_active_at || u.created_at).getTime();
        u.inactive_days = Number.isFinite(ref) ? Math.max(0, Math.floor((Date.now() - ref) / 86400000)) : 0;
      }
      const members = users.rows.filter((u) => u.role === "member");
      return sendJson(res, 200, {
        stats: {
          totalUsers: members.length,
          newLast7d: members.filter((u) => Date.now() - new Date(u.created_at).getTime() <= 7 * 86400000).length,
          activeLast30d: members.filter((u) => Number(u.inactive_days) <= 30).length,
          premiumCount: members.filter((u) => ["QUARTER_PASS", "ANNUAL_VISION"].includes(u.plan)).length,
          visitsTotal: visits.rows[0].cnt, visitsToday: visitsToday.rows[0].cnt,
        },
        hourlyTraffic: hourly.rows, mindsetStats: mindset.rows,
        users: users.rows, inactive120: members.filter((u) => Number(u.inactive_days) >= 120),
        payments: payments.rows, config: await configPayload(),
      });
    }
    if (req.method === "POST" && p === "/api/admin/pricing") {
      const admin = await requireAdmin(req, res); if (!admin) return;
      const b = await readBody(req);
      const q = num(b.quarterPassPriceUsd, 4), al = num(b.annualListPriceUsd, 16), ao = num(b.annualOfferPriceUsd, 12);
      if (q <= 0 || al <= 0 || ao <= 0) return sendJson(res, 400, { error: "Prices must be positive." });
      await pool.query("UPDATE app_config SET quarter_pass_price_usd=$1,annual_list_price_usd=$2,annual_offer_price_usd=$3,updated_at=NOW() WHERE id=1", [q, al, ao]);
      return sendJson(res, 200, { config: await configPayload(), annualDiscountPct: discountPct(al, ao) });
    }
    if (req.method === "POST" && p === "/api/admin/payment-settings") {
      const admin = await requireAdmin(req, res); if (!admin) return;
      const b = await readBody(req);
      const address = String(b.receivingAddress ?? "").trim();
      const amount = num(b.amountUsdt, null);
      if (address && !isEvmAddress(address)) {
        return sendJson(res, 400, { error: "Receiving address must be a valid EVM address (0x + 40 hex characters)." });
      }
      if (amount === null || amount <= 0 || amount > 10000 || usdtToWei(amount) === null) {
        return sendJson(res, 400, { error: "Plan amount must be a positive USDT amount." });
      }
      await pool.query(
        "UPDATE app_config SET payment_address=$1, annual_offer_price_usd=$2, updated_at=NOW() WHERE id=1",
        [address || null, amount]);
      await pool.query("INSERT INTO audit_logs (id,actor,action,details) VALUES ($1,$2,'payment-settings',$3)",
        [crypto.randomUUID(), admin.email, JSON.stringify({ receivingAddress: address || null, amountUsdt: amount })]);
      return sendJson(res, 200, { config: await configPayload() });
    }
    if (req.method === "POST" && p === "/api/admin/payments/review") {
      const admin = await requireAdmin(req, res); if (!admin) return;
      const b = await readBody(req);
      const status = b.decision === "APPROVE" ? "APPROVED" : "REJECTED";
      const upd = await pool.query("UPDATE payments SET status=$1,reviewed_by=$2,reviewed_at=NOW() WHERE id=$3 RETURNING *",
        [status, admin.email, b.paymentId]);
      if (!upd.rowCount) return sendJson(res, 404, { error: "Payment not found." });
      if (status === "APPROVED") await pool.query("UPDATE users SET plan=$1, plan_expires_at=NOW() + INTERVAL '1 year' WHERE email=$2", [upd.rows[0].plan_code, upd.rows[0].email]);
      return sendJson(res, 200, { payment: upd.rows[0] });
    }

    if (req.method === "GET" && p === "/api/admin/dashboard") {
      const admin = await requireAdmin(req, res); if (!admin) return;
      const range = ["today","7d","30d","custom"].includes(url.searchParams.get("range")) ? url.searchParams.get("range") : "7d";
      const fromParam = url.searchParams.get("from"), toParam = url.searchParams.get("to");
      const rangeClause = range === "today" ? "visited_at >= timezone('Asia/Kolkata', DATE_TRUNC('day', timezone('Asia/Kolkata', NOW())))"
        : range === "30d" ? "visited_at >= NOW() - INTERVAL '30 days'"
        : range === "custom" && fromParam ? "visited_at >= $1::timestamptz AND visited_at < COALESCE($2::timestamptz, NOW())"
        : "visited_at >= NOW() - INTERVAL '7 days'";
      const rangeParams = range === "custom" && fromParam ? [fromParam, toParam || null] : [];
      const [users, visits, hourly, daily, topPages, devices, sources, paymentsAgg, pairs, coins, splits, dcaAgg] = await Promise.all([
        pool.query(`SELECT
          COUNT(*) FILTER (WHERE role='member')::int AS total_users,
          COUNT(*) FILTER (WHERE role='member' AND last_active_at >= timezone('Asia/Kolkata', DATE_TRUNC('day', timezone('Asia/Kolkata', NOW()))))::int AS active_today,
          COUNT(*) FILTER (WHERE role='member' AND last_active_at >= NOW() - INTERVAL '7 days')::int AS active_7d,
          COUNT(*) FILTER (WHERE role='member' AND last_active_at >= NOW() - INTERVAL '30 days')::int AS active_30d,
          COUNT(*) FILTER (WHERE role='member' AND plan IN ('QUARTER_PASS','ANNUAL_VISION'))::int AS pro_members,
          COUNT(*) FILTER (WHERE role='member' AND created_at >= NOW() - INTERVAL '7 days')::int AS new_7d
          FROM users`),
        pool.query(`SELECT COUNT(*)::int AS in_range,
          COUNT(*) FILTER (WHERE visited_at >= timezone('Asia/Kolkata', DATE_TRUNC('day', timezone('Asia/Kolkata', NOW()))))::int AS today,
          COUNT(*)::int AS total FROM page_visits`),
        pool.query(`SELECT EXTRACT(HOUR FROM timezone('Asia/Kolkata', visited_at))::int AS hr, COUNT(*)::int AS cnt
          FROM page_visits WHERE ${rangeClause} GROUP BY hr ORDER BY hr`, rangeParams),
        pool.query(`SELECT timezone('Asia/Kolkata', visited_at)::date AS day, COUNT(*)::int AS cnt
          FROM page_visits WHERE visited_at >= NOW() - INTERVAL '30 days' GROUP BY day ORDER BY day`),
        pool.query(`SELECT path, COUNT(*)::int AS cnt FROM page_visits WHERE ${rangeClause} GROUP BY path ORDER BY cnt DESC LIMIT 10`, rangeParams),
        pool.query(`SELECT CASE WHEN user_agent ILIKE '%mobile%' OR user_agent ILIKE '%android%' OR user_agent ILIKE '%iphone%' THEN 'Mobile'
          WHEN user_agent ILIKE '%tablet%' OR user_agent ILIKE '%ipad%' THEN 'Tablet' ELSE 'Desktop' END AS device,
          COUNT(*)::int AS cnt FROM page_visits WHERE ${rangeClause} GROUP BY device ORDER BY cnt DESC`, rangeParams),
        pool.query(`SELECT COALESCE(NULLIF(SPLIT_PART(referrer,'/',3),''),'Direct') AS source,
          COUNT(*)::int AS cnt FROM page_visits WHERE ${rangeClause} GROUP BY source ORDER BY cnt DESC LIMIT 10`, rangeParams),
        pool.query(`SELECT COUNT(*) FILTER (WHERE status='APPROVED')::int AS approved_count,
          COALESCE(SUM(amount_usd) FILTER (WHERE status='APPROVED'),0) AS revenue_usdt,
          COUNT(*) FILTER (WHERE status='UNDER_MANUAL_REVIEW')::int AS pending_count,
          COUNT(*) FILTER (WHERE status='APPROVED' AND created_at >= NOW() - INTERVAL '30 days')::int AS approved_30d
          FROM payments`),
        pool.query(`SELECT symbol, market_type, COUNT(*)::int AS cnt FROM trades
          GROUP BY symbol, market_type ORDER BY cnt DESC LIMIT 15`),
        pool.query(`SELECT symbol, COUNT(*)::int AS buys, COUNT(*) FILTER (WHERE is_favourite)::int AS favourites
          FROM trades WHERE market_type='spot' GROUP BY symbol ORDER BY buys DESC LIMIT 15`),
        pool.query(`SELECT
          COUNT(*) FILTER (WHERE market_type='futures')::int AS futures,
          COUNT(*) FILTER (WHERE market_type='spot')::int AS spot,
          COUNT(*) FILTER (WHERE side='BUY')::int AS longs,
          COUNT(*) FILTER (WHERE side='SELL')::int AS shorts FROM trades`),
        pool.query(`SELECT COUNT(*)::int AS plans, COUNT(DISTINCT member_id)::int AS members,
          COUNT(*) FILTER (WHERE status='WATCHING')::int AS filled FROM dca_plans`),
      ]);
      const u = users.rows[0], pay = paymentsAgg.rows[0];
      const peak = hourly.rows.reduce((best, r) => (!best || r.cnt > best.cnt ? r : best), null);
      return sendJson(res, 200, {
        range,
        overview: { totalUsers: u.total_users, activeToday: u.active_today, active7d: u.active_7d,
          active30d: u.active_30d, proMembers: u.pro_members, new7d: u.new_7d,
          visitorsToday: visits.rows[0].today, visitorsInRange: visits.rows[0].in_range,
          visitsTotal: visits.rows[0].total, revenueUsdt: Number(pay.revenue_usdt),
          approvedPayments: pay.approved_count, pendingPayments: pay.pending_count,
          approved30d: pay.approved_30d,
          conversionPct: u.total_users ? Number(((u.pro_members / u.total_users) * 100).toFixed(1)) : 0 },
        traffic: { hourly: hourly.rows, daily: daily.rows, peakHour: peak ? peak.hr : null,
          topPages: topPages.rows, devices: devices.rows, sources: sources.rows },
        insights: { topPairs: pairs.rows, topCoins: coins.rows, splits: splits.rows[0], dca: dcaAgg.rows[0],
          privacy: "Aggregate insights only. Individual users' personal entries are never shown here." },
        config: await configPayload(),
      });
    }
    if (req.method === "GET" && p === "/api/admin/members") {
      const admin = await requireAdmin(req, res); if (!admin) return;
      const q = String(url.searchParams.get("q") || "").trim().toLowerCase();
      const plan = String(url.searchParams.get("plan") || "");
      const clauses = ["role='member'"], params = [];
      if (q) { params.push("%" + q + "%"); clauses.push(`(LOWER(handle) LIKE $${params.length} OR LOWER(email) LIKE $${params.length})`); }
      if (plan === "pro") clauses.push("plan IN ('QUARTER_PASS','ANNUAL_VISION')");
      if (plan === "free") clauses.push("plan NOT IN ('QUARTER_PASS','ANNUAL_VISION')");
      const [members, payments] = await Promise.all([
        pool.query(`SELECT email,member_id,handle,username,plan,plan_expires_at,base_currency,country,last_active_at,created_at
          FROM users WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC LIMIT 500`, params),
        pool.query("SELECT id,member_id,email,plan_code,amount_usd,tx_hash,status,verification_status,verification_note,created_at FROM payments ORDER BY created_at DESC LIMIT 200"),
      ]);
      return sendJson(res, 200, { members: members.rows, payments: payments.rows });
    }
    if (req.method === "POST" && p === "/api/admin/members/premium") {
      const admin = await requireAdmin(req, res); if (!admin) return;
      const b = await readBody(req);
      const email = String(b.email || "").trim().toLowerCase();
      const grant = b.action === "grant";
      const months = Math.min(60, Math.max(1, Math.round(num(b.months, 12))));
      if (!email) return sendJson(res, 400, { error: "Member email is required." });
      const upd = grant
        ? await pool.query(`UPDATE users SET plan='ANNUAL_VISION',
            plan_expires_at=NOW() + ($2 || ' months')::interval
            WHERE email=$1 AND role='member' RETURNING email,handle,plan,plan_expires_at`, [email, String(months)])
        : await pool.query(`UPDATE users SET plan='PENDING_PLAN', plan_expires_at=NULL
            WHERE email=$1 AND role='member' RETURNING email,handle,plan,plan_expires_at`, [email]);
      if (!upd.rowCount) return sendJson(res, 404, { error: "Member not found." });
      await pool.query("INSERT INTO audit_logs (id,actor,action,details) VALUES ($1,$2,$3,$4)",
        [crypto.randomUUID(), admin.email, grant ? "grant-premium" : "remove-premium",
         JSON.stringify({ email, months: grant ? months : null })]);
      return sendJson(res, 200, { member: upd.rows[0] });
    }
    if (req.method === "POST" && p === "/api/admin/customise") {
      const admin = await requireAdmin(req, res); if (!admin) return;
      const b = await readBody(req);
      const features = {};
      for (const k of ["journal","dca","calculators","learn","markets"]) {
        if (typeof (b.features || {})[k] === "boolean") features[k] = b.features[k];
      }
      const tickerDisabled = Array.isArray(b.tickerDisabled)
        ? b.tickerDisabled.map((x) => String(x).slice(0, 20)).slice(0, 60) : null;
      const current = (await pool.query("SELECT feature_toggles, ticker_disabled FROM app_config WHERE id=1")).rows[0] || {};
      const mergedFeatures = { ...(current.feature_toggles || {}), ...features };
      await pool.query(
        `UPDATE app_config SET
           announcement=COALESCE($1,announcement,''),
           maintenance_mode=COALESCE($2,maintenance_mode,FALSE),
           feature_toggles=$3,
           ticker_disabled=$4,
           annual_vision_name=COALESCE($5,annual_vision_name,'Annual Vision'),
           updated_at=NOW() WHERE id=1`,
        [b.announcement !== undefined ? String(b.announcement).slice(0, 300) : null,
         typeof b.maintenanceMode === "boolean" ? b.maintenanceMode : null,
         JSON.stringify(mergedFeatures),
         JSON.stringify(tickerDisabled || current.ticker_disabled || []),
         b.planName ? String(b.planName).slice(0, 60) : null]);
      await pool.query("INSERT INTO audit_logs (id,actor,action,details) VALUES ($1,$2,'customise',$3)",
        [crypto.randomUUID(), admin.email, JSON.stringify({ announcement: b.announcement ?? null,
          maintenanceMode: b.maintenanceMode ?? null, features, tickerDisabled })]);
      return sendJson(res, 200, { config: await configPayload() });
    }
    /* Admin password help (v5.16.0): see pending forgot-password requests,
       generate a 1-hour reset link/code for a member, or set a new
       password directly. The plain token is shown to the admin once;
       only its hash is stored. */
    if (req.method === "GET" && p === "/api/admin/password-resets") {
      const admin = await requireAdmin(req, res); if (!admin) return;
      const rows = (await pool.query(
        `SELECT t.id,t.email,t.source,t.created_at,t.expires_at,
                u.handle,u.username,u.member_id
         FROM password_reset_tokens t LEFT JOIN users u ON u.email=t.email
         WHERE t.used_at IS NULL AND t.expires_at > NOW()
         ORDER BY t.created_at DESC LIMIT 100`)).rows;
      return sendJson(res, 200, {
        emailConfigured: Boolean(String(process.env.RESEND_API_KEY || "").trim()),
        requests: rows.map((r) => ({ id: r.id, email: r.email, handle: r.handle || "",
          username: r.username || "", memberId: r.member_id || "", source: r.source,
          createdAt: r.created_at, expiresAt: r.expires_at })),
      });
    }
    if (req.method === "POST" && (p === "/api/admin/password-resets/generate"
        || p === "/api/admin/members/reset-password")) {
      const admin = await requireAdmin(req, res); if (!admin) return;
      if (rateLimited("admin-reset:" + admin.member_id, 30, 3600000)) return tooMany(res);
      const b = await readBody(req);
      const email = String(b.email || "").trim().toLowerCase();
      const memberId = String(b.memberId || "").trim();
      const target = (await pool.query(
        "SELECT email,handle,member_id,role FROM users WHERE ($1<>'' AND email=$1) OR ($2<>'' AND member_id=$2) LIMIT 1",
        [email, memberId])).rows[0];
      if (!target) return sendJson(res, 404, { error: "Member not found." });
      if (target.role === "admin")
        return sendJson(res, 400, { error: "The admin password is managed through server settings, not here." });
      const directPassword = String(b.newPassword || "");
      if (directPassword) {
        if (directPassword.length < 8 || directPassword.length > 128)
          return sendJson(res, 400, { error: "New password must be between 8 and 128 characters." });
        await pool.query("UPDATE users SET password_hash=$1 WHERE email=$2",
          [hashPassword(directPassword), target.email]);
        await pool.query("UPDATE password_reset_tokens SET used_at=NOW() WHERE email=$1 AND used_at IS NULL",
          [target.email]);
        await pool.query("DELETE FROM sessions WHERE email=$1", [target.email]);
        await pool.query("INSERT INTO audit_logs (id,actor,action,details) VALUES ($1,$2,'admin-set-password',$3)",
          [crypto.randomUUID(), admin.email,
           JSON.stringify({ email: target.email, handle: target.handle })]).catch(() => {});
        return sendJson(res, 200, { ok: true, mode: "direct",
          message: "Password updated for " + target.handle + ". Their old sessions are signed out." });
      }
      const { token, expiresAt } = await createResetToken(target.email, "admin");
      await pool.query("INSERT INTO audit_logs (id,actor,action,details) VALUES ($1,$2,'admin-reset-link',$3)",
        [crypto.randomUUID(), admin.email,
         JSON.stringify({ email: target.email, handle: target.handle })]).catch(() => {});
      return sendJson(res, 200, { ok: true, mode: "link", email: target.email,
        handle: target.handle, memberId: target.member_id,
        resetLink: resetLinkFor(token), resetCode: token, expiresAt,
        message: "Reset link created for " + target.handle + ". It works once, within 1 hour. Share it only with this member." });
    }
    if (req.method === "POST" && p === "/api/admin/members/remove") {
      const admin = await requireAdmin(req, res); if (!admin) return;
      const email = String((await readBody(req)).email || "").trim().toLowerCase();
      if (!email || email === admin.email) return sendJson(res, 400, { error: "Invalid member email." });
      await pool.query("DELETE FROM users WHERE email=$1 AND role='member'", [email]);
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    console.error(err);
    if (err && err.message === "Invalid JSON body")
      return sendJson(res, 400, { error: "Invalid request body." });
    if (err && err.message === "Payload too large")
      return sendJson(res, 413, { error: "Request is too large." });
    if (err && err.code === "23505") {
      return sendJson(res, 409, { error: "That record already exists. Please check and try again." });
    }
    return sendJson(res, 500, { error: "Something went wrong on the server. Please try again in a moment." });
  }
});

initDb()
  .then(() => { purgeChatHistory(true).catch(() => {});
    setInterval(() => purgeChatHistory().catch(() => {}), 3600000); })
  .then(() => server.listen(PORT, () => console.log(`Parth Vision server running on ${PORT} (database ${pool ? "connected" : "unavailable"})`)))
  .catch((err) => { console.error("Database init failed:", err.message); process.exit(1); });
