"use strict";
/*
 * Parth Vision platform server (v4.2)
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
  business: ["sale", "expense", "receivable", "payable", "note"],
  sip: ["sip", "investment", "goal", "note"],
  emi: ["loan", "payment", "note"],
  money: ["goal", "reminder", "note"],
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization,x-auth-token",
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) reject(new Error("Payload too large"));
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
  await pool.query(`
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
      entry_price NUMERIC(14,4), exit_price NUMERIC(14,4), sl_price NUMERIC(14,4),
      trailing_sl NUMERIC(14,4), tp_price NUMERIC(14,4),
      lot_size NUMERIC(12,4) NOT NULL DEFAULT 0.01, pips NUMERIC(12,2) NOT NULL DEFAULT 0,
      pnl NUMERIC(14,2) NOT NULL DEFAULT 0, result TEXT NOT NULL DEFAULT 'Win',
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
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS payment_address TEXT;
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS from_address TEXT;
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS verified_amount_usdt NUMERIC(18,6);
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS verification_status TEXT;
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS verification_note TEXT;
    CREATE INDEX IF NOT EXISTS idx_entries_member ON platform_entries (member_id, persona, kind);
    CREATE INDEX IF NOT EXISTS idx_trades_member ON trades (member_id);
    CREATE INDEX IF NOT EXISTS idx_watchlist_member ON watchlist (member_id, symbol);
  `);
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
  console.log("PostgreSQL schema verified.");
}

async function authUser(req) {
  if (!pool) return { user: null, reason: "SERVICE_UNAVAILABLE" };
  const raw = req.headers.authorization || req.headers["x-auth-token"] || "";
  const token = raw.startsWith("Bearer ") ? raw.slice(7).trim() : String(raw).trim();
  if (!token) return { user: null, reason: "MISSING_TOKEN" };
  const r = await pool.query(
    `SELECT u.email,u.member_id,u.username,u.username_locked,u.handle,u.role,u.plan,
            u.starting_equity,u.last_active_at,u.created_at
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

function serveStatic(res, file, type) {
  fs.readFile(path.join(ROOT, file), (err, buf) => {
    if (err) return sendJson(res, 404, { error: "Not found" });
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" });
    res.end(buf);
  });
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

async function configPayload() {
  if (!pool) return { ...DEFAULT_CONFIG, payment: paymentConfig(ENV_PAYMENT_AMOUNT, null) };
  const cfg = (await pool.query("SELECT * FROM app_config WHERE id=1")).rows[0] || {};
  const q = num(cfg.quarter_pass_price_usd, 4), al = num(cfg.annual_list_price_usd, 16), ao = num(cfg.annual_offer_price_usd, 12);
  return {
    quarterPassName: cfg.quarter_pass_name || "Quarter Pass",
    annualVisionName: cfg.annual_vision_name || "Annual Vision",
    quarterPassPriceUsd: q, annualListPriceUsd: al, annualOfferPriceUsd: ao,
    annualDiscountPct: discountPct(al, ao),
    network: cfg.network || DEFAULT_CONFIG.network, token: cfg.token || "USDT",
    payment: paymentConfig(ao, cfg.payment_address),
  };
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") return sendJson(res, 204, {});
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const p = url.pathname;
  try {
    if (req.method === "GET" && (p === "/" || p === "/index.html")) return serveStatic(res, "index.html", "text/html; charset=utf-8");
    if (req.method === "GET" && p === "/sw.js") return serveStatic(res, "sw.js", "application/javascript; charset=utf-8");

    if (req.method === "GET" && p === "/api/health") {
      return sendJson(res, 200, {
        ok: true, service: "parth-vision", version: "4.3.0",
        database: pool ? "connected" : "unavailable",
        features: ["personas", "money-command-center", "entries", "trades", "dca", "watchlist", "dca-plans", "payments", "wallet-payments", "admin"],
      });
    }
    if (req.method === "GET" && p === "/api/config") return sendJson(res, 200, { config: await configPayload() });

    if (!pool && p.startsWith("/api/")) {
      return sendJson(res, 503, { error: "Accounts are not active on this server yet. The database connection is pending — please try again after setup is complete.", code: "SERVICE_UNAVAILABLE" });
    }

    if (req.method === "POST" && p === "/api/visit") {
      const b = await readBody(req);
      const { user } = await authUser(req).catch(() => ({ user: null }));
      await pool.query("INSERT INTO page_visits (id,path,member_id) VALUES ($1,$2,$3)",
        [crypto.randomUUID(), String(b.path || "/").slice(0, 60), user ? user.member_id : null]);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && p === "/api/auth/signup") {
      const b = await readBody(req);
      const email = String(b.email || "").trim().toLowerCase();
      const password = String(b.password || "");
      const handle = normalizeHandle(b.handle);
      if (!email.includes("@")) return sendJson(res, 400, { error: "Valid email is required." });
      if (password.length < 8) return sendJson(res, 400, { error: "Password must be at least 8 characters." });
      if (!handle || handle.length < 4) return sendJson(res, 400, { error: "Unique handle is required." });
      const conflict = await pool.query("SELECT 1 FROM users WHERE email=$1 OR LOWER(handle)=LOWER($2) LIMIT 1", [email, handle]);
      if (conflict.rowCount) return sendJson(res, 409, { error: "Email or handle already registered." });
      const cnt = (await pool.query("SELECT COUNT(*)::int AS c FROM users WHERE role='member'")).rows[0].c;
      const isAdmin = Boolean(ADMIN_EMAIL && email === ADMIN_EMAIL);
      const ins = await pool.query(
        `INSERT INTO users (email,member_id,username,username_locked,handle,password_hash,role,plan)
         VALUES ($1,$2,$3,FALSE,$4,$5,$6,$7)
         RETURNING email,member_id,username,username_locked,handle,role,plan,starting_equity,last_active_at`,
        [email, `PV-${10001 + cnt}`, handle.slice(1), handle, hashPassword(password),
         isAdmin ? "admin" : "member", isAdmin ? "ANNUAL_VISION" : "PENDING_PLAN"]);
      const token = crypto.randomBytes(32).toString("hex");
      await pool.query("INSERT INTO sessions (token,email) VALUES ($1,$2)", [token, email]);
      return sendJson(res, 201, { token, user: ins.rows[0] });
    }

    if (req.method === "POST" && p === "/api/auth/login") {
      const b = await readBody(req);
      const id = String(b.identifier || "").trim().toLowerCase();
      const handleId = normalizeHandle(id);
      const found = await pool.query(
        `SELECT * FROM users WHERE email=$1 OR LOWER(username)=LOWER($1) OR LOWER(handle)=LOWER($1)
         OR ($2<>'' AND LOWER(handle)=LOWER($2)) LIMIT 1`, [id, handleId]);
      if (!found.rowCount || !verifyPassword(b.password, found.rows[0].password_hash)) {
        return sendJson(res, 401, { error: "Invalid credentials." });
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

    if (req.method === "POST" && p === "/api/account/lock-username") {
      const user = await requireUser(req, res); if (!user) return;
      if (user.username_locked) return sendJson(res, 409, { error: "Username is permanently locked." });
      const uname = String((await readBody(req)).username || "").trim().toLowerCase().replace(/[^a-z0-9_]/g, "");
      if (uname.length < 3) return sendJson(res, 400, { error: "Username must be at least 3 characters." });
      const dup = await pool.query("SELECT 1 FROM users WHERE LOWER(username)=LOWER($1) AND email<>$2", [uname, user.email]);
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
      const ins = await pool.query(
        `INSERT INTO platform_entries (id,member_id,persona,kind,title,amount,currency,due_date,data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [crypto.randomUUID(), user.member_id, persona, kind,
         String(b.title || "").slice(0, 160), num(b.amount),
         String(b.currency || "USD").slice(0, 8).toUpperCase(),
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
         due_date=COALESCE($5,due_date), data=COALESCE($6,data), updated_at=NOW()
         WHERE id=$1 AND member_id=$2 RETURNING *`,
        [entryMatch[1], user.member_id,
         b.title !== undefined ? String(b.title).slice(0, 160) : null,
         num(b.amount), b.dueDate || null,
         b.data && typeof b.data === "object" ? JSON.stringify(b.data) : null]);
      return upd.rowCount ? sendJson(res, 200, { entry: upd.rows[0] }) : sendJson(res, 404, { error: "Entry not found." });
    }

    if (req.method === "GET" && p === "/api/summary") {
      const user = await requireUser(req, res); if (!user) return;
      const [entries, trades] = await Promise.all([
        pool.query("SELECT persona,kind,COUNT(*)::int AS count,COALESCE(SUM(amount),0) AS total FROM platform_entries WHERE member_id=$1 GROUP BY persona,kind", [user.member_id]),
        pool.query("SELECT COUNT(*)::int AS count,COALESCE(SUM(pnl),0) AS pnl FROM trades WHERE member_id=$1", [user.member_id]),
      ]);
      return sendJson(res, 200, { entries: entries.rows, trades: trades.rows[0], plan: user.plan });
    }

    if (req.method === "GET" && p === "/api/trades") {
      const user = await requireUser(req, res); if (!user) return;
      const r = await pool.query("SELECT * FROM trades WHERE member_id=$1 ORDER BY traded_at DESC", [user.member_id]);
      return sendJson(res, 200, { trades: r.rows });
    }
    if (req.method === "POST" && p === "/api/trades") {
      const user = await requireUser(req, res); if (!user) return;
      const today = (await pool.query(
        "SELECT COUNT(*)::int AS c FROM trades WHERE member_id=$1 AND traded_at::date=(NOW() AT TIME ZONE 'UTC')::date",
        [user.member_id])).rows[0].c;
      if (user.role !== "admin" && today >= 3) return sendJson(res, 429, { error: "Daily trade cap reached (3/3)." });
      const b = await readBody(req);
      const when = b.tradedAt ? new Date(b.tradedAt) : new Date();
      const pnl = num(b.pnl, 0);
      const ins = await pool.query(
        `INSERT INTO trades (id,member_id,symbol,side,mindset,entry_price,exit_price,sl_price,trailing_sl,tp_price,lot_size,pips,pnl,result,risk_reward,notes,traded_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
        [crypto.randomUUID(), user.member_id, String(b.symbol || "XAUUSD").toUpperCase(),
         b.side === "SELL" ? "SELL" : "BUY", String(b.mindset || "Calm / Disciplined"),
         num(b.entryPrice), num(b.exitPrice), num(b.slPrice), num(b.trailingSl), num(b.tpPrice),
         num(b.lotSize, 0.01), num(b.pips, 0), pnl,
         pnl > 0 ? "Win" : pnl < 0 ? "Loss" : "Breakeven",
         String(b.riskReward || ""), String(b.notes || "").slice(0, 400),
         Number.isNaN(when.getTime()) ? new Date() : when]);
      return sendJson(res, 201, { trade: ins.rows[0] });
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
          await client.query("UPDATE users SET plan=$1 WHERE email=$2", [payment.plan_code, payment.email]);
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

    if (req.method === "GET" && p === "/api/admin/overview") {
      const admin = await requireAdmin(req, res); if (!admin) return;
      const [users, payments, visits, visitsToday, hourly, mindset] = await Promise.all([
        pool.query(`SELECT email,member_id,username,handle,role,plan,last_active_at,created_at,
          GREATEST(0,FLOOR(EXTRACT(EPOCH FROM (NOW()-COALESCE(last_active_at,created_at)))/86400))::int AS inactive_days
          FROM users ORDER BY created_at DESC`),
        pool.query("SELECT * FROM payments ORDER BY created_at DESC"),
        pool.query("SELECT COUNT(*)::int AS cnt FROM page_visits"),
        pool.query("SELECT COUNT(*)::int AS cnt FROM page_visits WHERE visited_at::date=(NOW() AT TIME ZONE 'UTC')::date"),
        pool.query(`SELECT EXTRACT(HOUR FROM (visited_at AT TIME ZONE 'Asia/Kolkata'))::int AS hr,COUNT(*)::int AS cnt
          FROM page_visits WHERE visited_at>=NOW()-INTERVAL '7 days' GROUP BY hr ORDER BY hr`),
        pool.query("SELECT mindset,COUNT(*)::int AS cnt FROM trades GROUP BY mindset ORDER BY cnt DESC"),
      ]);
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
      if (status === "APPROVED") await pool.query("UPDATE users SET plan=$1 WHERE email=$2", [upd.rows[0].plan_code, upd.rows[0].email]);
      return sendJson(res, 200, { payment: upd.rows[0] });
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
    return sendJson(res, 500, { error: err.message || "Internal server error" });
  }
});

initDb()
  .then(() => server.listen(PORT, () => console.log(`Parth Vision server running on ${PORT} (database ${pool ? "connected" : "unavailable"})`)))
  .catch((err) => { console.error("Database init failed:", err.message); process.exit(1); });
