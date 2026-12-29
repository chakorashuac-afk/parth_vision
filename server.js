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
            u.starting_equity,u.last_active_at,u.created_at,u.base_currency,u.country,u.plan_expires_at,u.referral_code,u.referred_by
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
          if (price === null && Number.isFinite(close) && close > 0) {
            price = close; source = "Stooq";
            changePct = open > 0 ? ((close - open) / open) * 100 : null;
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
  return cachedFetch("calendar", 60 * 1000, async () => {
    const rows = await fetchJson("https://nfs.faireconomy.media/ff_calendar_thisweek.json", 10000);
    const events = (Array.isArray(rows) ? rows : []).map((e) => ({
      title: e.title || "", currency: e.country || "", date: e.date || null,
      impact: e.impact || "Low", forecast: e.forecast || "", previous: e.previous || "",
      actual: e.actual || e.actualValue || e.result || "",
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
  const quantity = num(b.quantity, num(b.lotSize, marketType === "spot" ? 0 : 0.01));
  const spec = instrumentSpec(b.symbol, marketType);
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
    marketType, side, entry, exit, sl, tp, trailing, quantity, spec, currency,
    pips: diff === null ? 0 : diff / spec.pip,
    points: diff === null ? 0 : diff / spec.point,
    pctMove: diff === null || !entry ? null : (diff / entry) * 100,
    autoPnl, pnl, pnlManual: manualPnl !== null,
    riskAmount: risk, rewardAmount: reward,
    riskReward: risk && reward ? "1:" + (reward / risk).toFixed(2) : String(b.riskReward || ""),
    result,
  };
}


const STARTER_LESSONS = [
  ["Crypto Basics — Coin, Wallet aur Risk Samjho","Crypto","Crypto kya hai, wallet kaise safe rakhein, aur bina risk plan ke trade kyun nahi karna chahiye. Hindi, zero hype.","https://www.youtube.com/@PARTHVISION-PC",1],
  ["Spot, DCA aur Average Price","Crypto","Spot buy, DCA plan aur weighted average price ko simple example se samjho. Profit ki koi guarantee nahi.","https://www.youtube.com/@PARTHVISION-PC",2],
  ["Forex aur Gold — Pip, Lot, Spread","Forex & Gold","Pip, lot size, spread aur Gold (XAUUSD) ki basic maths, taaki quantity galti se bada na ho jaye.","https://www.youtube.com/@PARTHVISION-PC",1],
  ["News ke Time Trading Risk","Forex & Gold","CPI, NFP aur FOMC jaisi news par volatility kyun badhti hai aur plan ke bina entry kyun risky hai.","https://www.youtube.com/@PARTHVISION-PC",2],
  ["Business Model ya MLM? Sach Kaise Pehchanein","Business Models","Return ke daave, joining fees aur income proof ko maths se check karna seekho. Koi fake screenshot nahi.","https://www.youtube.com/@PARTHVISION-PC",1],
  ["Invoice, GST aur Cashflow Basics","Business Models","Chhote business ke liye invoice, GST aur cashflow tracking ki simple shuruaat.","https://www.instagram.com/parthvision.pv",2],
  ["SIP, Step-Up aur Compounding","Financial Knowledge","SIP aur step-up SIP ka assumed-return maths, inflation ke saath. Return assumption hai, promise nahi.","https://www.youtube.com/@PARTHVISION-PC",1],
  ["EMI Smart Plan — Extra EMI ka Fayda","Financial Knowledge","Saal me ek extra EMI se interest aur tenure par kya asar padta hai, table ke saath samjho.","https://www.youtube.com/@PARTHVISION-PC",2],
];
async function seedStarterLessons() {
  if (!pool) return STARTER_LESSONS.map((l,i)=>({id:"starter-"+i,title:l[0],category:l[1],description:l[2],url:l[3],sort_order:l[4]}));
  const c = await pool.query("SELECT COUNT(*)::int AS c FROM lessons");
  if (c.rows[0].c === 0) {
    for (const l of STARTER_LESSONS) {
      await pool.query("INSERT INTO lessons (id,title,category,description,url,sort_order) VALUES ($1,$2,$3,$4,$5,$6)",
        [crypto.randomUUID(),l[0],l[1],l[2],l[3],l[4]]);
    }
  }
  const r = await pool.query("SELECT id,title,category,description,url,sort_order,created_at FROM lessons ORDER BY category,sort_order,created_at");
  return r.rows;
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
        ok: true, service: "parth-vision", version: "5.7.0",
        database: pool ? "connected" : "unavailable",
        features: ["public-overview","member-app","multi-currency","futures-journal","spot-dca-journal","markets-ticker","economic-calendar","currency-strength","entries","trades","dca","watchlist","dca-plans","payments","wallet-payments","admin-panel","price-alerts","watchlist-live","fear-greed","reminders","budget-planner","invoice-gst","goal-tracker","loan-vs-invest","currency-converter","learn-lessons","referral","help-assistant","schedule-planning"],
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
      return sendJson(res, 200, { lessons: await seedStarterLessons() });
    }

    if (!pool && p.startsWith("/api/")) {
      return sendJson(res, 503, { error: "Accounts are not active on this server yet. The database connection is pending — please try again after setup is complete.", code: "SERVICE_UNAVAILABLE" });
    }

    if (req.method === "POST" && p === "/api/visit") {
      const b = await readBody(req);
      const { user } = await authUser(req).catch(() => ({ user: null }));
      await pool.query("INSERT INTO page_visits (id,path,member_id,user_agent,referrer) VALUES ($1,$2,$3,$4,$5)",
        [crypto.randomUUID(), String(b.path || "/").slice(0, 120), user ? user.member_id : null,
         String(req.headers["user-agent"] || "").slice(0, 300),
         String(b.referrer || req.headers.referer || "").slice(0, 300)]);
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
             RETURNING email,member_id,username,username_locked,handle,role,plan,starting_equity,last_active_at,referral_code,referred_by`,
            [email, isAdmin ? "PV-ADMIN" : await nextMemberId(), handle.slice(1), handle, hashPassword(password),
             isAdmin ? "admin" : "member", isAdmin ? "ANNUAL_VISION" : "PENDING_PLAN",
             attempt === 0 ? myRefBase : myRefBase + (attempt + 1), referrer ? referrer.referral_code : null]);
        } catch (err) {
          if (!err || err.code !== "23505") throw err;
          const again = await pool.query("SELECT 1 FROM users WHERE email=$1 OR LOWER(handle)=LOWER($2) LIMIT 1", [email, handle]);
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
      const id = String(b.identifier || "").trim().toLowerCase();
      const handleId = normalizeHandle(id);
      const found = await pool.query(
        `SELECT * FROM users WHERE email=$1 OR LOWER(username)=LOWER($1) OR LOWER(handle)=LOWER($1)
         OR ($2<>'' AND LOWER(handle)=LOWER($2)) LIMIT 1`, [id, handleId]);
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
        pool.query("SELECT COUNT(*)::int AS count,COALESCE(SUM(pnl),0) AS pnl FROM trades WHERE member_id=$1", [user.member_id]),
      ]);
      return sendJson(res, 200, { entries: entries.rows, trades: trades.rows[0], plan: user.plan });
    }

    if (req.method === "GET" && p === "/api/trades") {
      const user = await requireUser(req, res); if (!user) return;
      const mt = url.searchParams.get("marketType");
      const r = mt === "spot" || mt === "futures"
        ? await pool.query("SELECT * FROM trades WHERE member_id=$1 AND market_type=$2 ORDER BY traded_at DESC", [user.member_id, mt])
        : await pool.query("SELECT * FROM trades WHERE member_id=$1 ORDER BY traded_at DESC", [user.member_id]);
      return sendJson(res, 200, { trades: r.rows });
    }
    const tradeMatch = p.match(/^\/api\/trades\/([0-9a-f-]{36})$/i);
    if (tradeMatch && req.method === "DELETE") {
      const user = await requireUser(req, res); if (!user) return;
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
      return upd.rowCount ? sendJson(res, 200, { trade: upd.rows[0] }) : sendJson(res, 404, { error: "Trade not found." });
    }
    if (req.method === "POST" && p === "/api/trades") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const marketType = b.marketType === "spot" ? "spot" : "futures";
      const symbol = String(b.symbol || "").trim().toUpperCase().replace(/\s+/g, "");
      if (!symbol) return sendJson(res, 400, { error: "Symbol or pair is required." });
      if (marketType === "futures" && user.role !== "admin") {
        const today = (await pool.query(
          "SELECT COUNT(*)::int AS c FROM trades WHERE member_id=$1 AND market_type='futures' AND traded_at::date=$2::date",
          [user.member_id, new Date().toISOString().slice(0,10)])).rows[0].c;
        if (today >= 3) return sendJson(res, 429, { error: "Daily trade cap reached (3/3)." });
      }
      const calc = await calculateTrade({ ...b, symbol, marketType });
      const lotKind = ["forex","gold","silver"].includes(calc.spec.kind);
      if (lotKind && calc.quantity > 100 && !b.confirmLargeLot) {
        return sendJson(res, 400, { code: "CONFIRM_LARGE_LOT",
          error: `Quantity ${calc.quantity} is treated as ${calc.quantity} lots (= ${(calc.quantity*calc.spec.unitsPerLot).toLocaleString()} units), not units. Confirm if you really mean lots.` });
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
      return sendJson(res, 201, { trade: ins.rows[0],
        calculation: { pips: calc.pips, points: calc.points, autoPnl: calc.autoPnl,
          riskAmount: calc.riskAmount, rewardAmount: calc.rewardAmount,
          riskReward: calc.riskReward, pctMove: calc.pctMove, result: calc.result,
          assumption: calc.spec.label } });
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
    if (req.method === "POST" && p === "/api/bulk-delete") {
      const user = await requireUser(req, res); if (!user) return;
      const b = await readBody(req);
      const scope = String(b.scope || "");
      let del;
      if (scope === "futures" || scope === "spot") {
        del = await pool.query("DELETE FROM trades WHERE member_id=$1 AND market_type=$2",[user.member_id,scope]);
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
    const normTask = (t) => t ? { ...t, start_date: schedDateStr(t.start_date) } : t;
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
      return { title, category: SCHED_CATS.includes(b.category)?b.category:"Personal",
        startDate, startTime, endTime, repeat, weekdays, monthDay, reminder,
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
      add("First 14 reels performance report — kaun si chali, kyun, best time aage","Work","2027-01-15","21:30");
      return t;
    })();
    async function seedLaunchPlan(user) {
      const existing = (await pool.query(
        "SELECT title, start_date, start_time FROM schedule_tasks WHERE member_id=$1 AND active=TRUE",
        [user.member_id])).rows;
      const have = new Set(existing.map(r => r.title + "|" + schedDateStr(r.start_date) + "|" + String(r.start_time).slice(0,5)));
      let added = 0;
      for (const item of LAUNCH_PLAN) {
        const key = item.title + "|" + item.startDate + "|" + item.startTime;
        if (have.has(key)) continue;
        await pool.query(
          `INSERT INTO schedule_tasks (id,member_id,title,category,start_date,start_time,end_time,repeat_rule,weekdays,month_day,reminder_minutes,notes)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [crypto.randomUUID(),user.member_id,item.title,item.category,item.startDate,item.startTime,null,
           "once","[]",null,15,item.notes]);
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
      const created = [];
      for (const item of list) {
        const c = cleanScheduleTask(item);
        if (!c) return sendJson(res, 400, { error: "Task title, valid date and start time (HH:MM) are required." });
        const ins = await pool.query(
          `INSERT INTO schedule_tasks (id,member_id,title,category,start_date,start_time,end_time,repeat_rule,weekdays,month_day,reminder_minutes,notes)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
          [crypto.randomUUID(),user.member_id,c.title,c.category,c.startDate,c.startTime,c.endTime,
           c.repeat,JSON.stringify(c.weekdays),c.monthDay,c.reminder,c.notes]);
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
        reminderMinutes:b.reminderMinutes??cur.reminder_minutes, notes:b.notes??cur.notes });
      if (!c) return sendJson(res, 400, { error: "Task title, valid date and start time (HH:MM) are required." });
      const upd = await pool.query(
        `UPDATE schedule_tasks SET title=$3,category=$4,start_date=$5,start_time=$6,end_time=$7,
         repeat_rule=$8,weekdays=$9,month_day=$10,reminder_minutes=$11,notes=$12,updated_at=NOW()
         WHERE id=$1 AND member_id=$2 RETURNING *`,
        [schedMatch[1],user.member_id,c.title,c.category,c.startDate,c.startTime,c.endTime,
         c.repeat,JSON.stringify(c.weekdays),c.monthDay,c.reminder,c.notes]);
      return sendJson(res, 200, { task: normTask(upd.rows[0]) });
    }
    if (schedMatch && req.method === "DELETE") {
      const user = await requireUser(req, res); if (!user) return;
      await pool.query("DELETE FROM schedule_done WHERE task_id=$1 AND member_id=$2",[schedMatch[1],user.member_id]);
      const del = await pool.query("DELETE FROM schedule_tasks WHERE id=$1 AND member_id=$2",[schedMatch[1],user.member_id]);
      return del.rowCount ? sendJson(res, 200, { ok:true }) : sendJson(res, 404, { error: "Schedule task not found." });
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
    if (req.method === "POST" && p === "/api/admin/lessons") {
      const admin = await requireAdmin(req, res); if (!admin) return;
      const b = await readBody(req);
      const title = String(b.title||"").trim().slice(0,160);
      const category = ["Crypto","Forex & Gold","Business Models","Financial Knowledge"].includes(b.category) ? b.category : "Financial Knowledge";
      if (!title) return sendJson(res, 400, { error: "Lesson title is required." });
      const ins = await pool.query(
        "INSERT INTO lessons (id,title,category,description,url,sort_order) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *",
        [crypto.randomUUID(),title,category,String(b.description||"").slice(0,600),
         String(b.url||"").trim().slice(0,500),Math.round(num(b.sortOrder,0))]);
      return sendJson(res, 201, { lesson: ins.rows[0] });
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
    if (err && err.code === "23505") {
      return sendJson(res, 409, { error: "That record already exists. Please check and try again." });
    }
    return sendJson(res, 500, { error: "Something went wrong on the server. Please try again in a moment." });
  }
});

initDb()
  .then(() => server.listen(PORT, () => console.log(`Parth Vision server running on ${PORT} (database ${pool ? "connected" : "unavailable"})`)))
  .catch((err) => { console.error("Database init failed:", err.message); process.exit(1); });
