require("dotenv").config();
const http = require("http");
const crypto = require("crypto");
const { Pool } = require("pg");

const PORT = Number(process.env.PORT || 4000);
const DATABASE_URL = process.env.DATABASE_URL;
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
const ADMIN_HANDLE = (process.env.ADMIN_HANDLE || "").trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const ADMIN_RESET_PASSWORD = process.env.ADMIN_RESET_PASSWORD === "true";

if (!DATABASE_URL) {
  console.error("Missing DATABASE_URL");
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

function json(res, status, data) {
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
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(":")) return false;
  const [salt, key] = storedHash.split(":");
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(key, "hex");
  return derived.length === keyBuf.length && crypto.timingSafeEqual(derived, keyBuf);
}

function normalizeHandle(input) {
  const cleaned = String(input || "")
    .trim()
    .toLowerCase()
    .replace(/^@+/, "")
    .replace(/[^a-z0-9_]/g, "");
  return cleaned ? `@${cleaned}` : "";
}

function calcDiscountPct(listPrice, offerPrice) {
  const list = Number(listPrice || 0);
  const offer = Number(offerPrice || 0);
  return list > 0 && offer < list ? Math.round(((list - offer) / list) * 100) : 0;
}

async function safeQuery(sql, params = []) {
  try {
    return await pool.query(sql, params);
  } catch (err) {
    console.warn("Schema notice:", err.message);
    return null;
  }
}

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_config (
      id INT PRIMARY KEY DEFAULT 1,
      quarter_pass_name TEXT NOT NULL DEFAULT 'Quarter Pass',
      annual_vision_name TEXT NOT NULL DEFAULT 'Annual Vision',
      quarter_pass_price_usd NUMERIC(10, 2) NOT NULL DEFAULT 4,
      annual_list_price_usd NUMERIC(10, 2) NOT NULL DEFAULT 16,
      annual_offer_price_usd NUMERIC(10, 2) NOT NULL DEFAULT 12,
      network TEXT NOT NULL DEFAULT 'BNB Smart Chain (BEP20)',
      token TEXT NOT NULL DEFAULT 'USDT',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS quarter_pass_name TEXT NOT NULL DEFAULT 'Quarter Pass';
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS annual_vision_name TEXT NOT NULL DEFAULT 'Annual Vision';
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS quarter_pass_price_usd NUMERIC(10, 2) NOT NULL DEFAULT 4;
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS annual_list_price_usd NUMERIC(10, 2) NOT NULL DEFAULT 16;
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS annual_offer_price_usd NUMERIC(10, 2) NOT NULL DEFAULT 12;
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS network TEXT NOT NULL DEFAULT 'BNB Smart Chain (BEP20)';
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS token TEXT NOT NULL DEFAULT 'USDT';
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

    INSERT INTO app_config (
      id, quarter_pass_name, annual_vision_name, quarter_pass_price_usd, annual_list_price_usd, annual_offer_price_usd
    )
    VALUES (1, 'Quarter Pass', 'Annual Vision', 4, 16, 12)
    ON CONFLICT (id) DO NOTHING;

    CREATE TABLE IF NOT EXISTS users (
      email TEXT PRIMARY KEY,
      member_id TEXT UNIQUE NOT NULL,
      username TEXT,
      username_locked BOOLEAN NOT NULL DEFAULT FALSE,
      handle TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      plan TEXT NOT NULL DEFAULT 'PENDING_PLAN',
      starting_equity NUMERIC(14, 2) NOT NULL DEFAULT 1000,
      last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS username_locked BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS starting_equity NUMERIC(14, 2) NOT NULL DEFAULT 1000;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      email TEXT NOT NULL REFERENCES users(email) ON DELETE CASCADE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS page_visits (
      id UUID PRIMARY KEY,
      path TEXT NOT NULL DEFAULT '/',
      member_id TEXT,
      visited_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS trades (
      id UUID PRIMARY KEY,
      member_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      side TEXT NOT NULL,
      mindset TEXT NOT NULL DEFAULT 'Calm / Disciplined',
      entry_price NUMERIC(14, 4),
      exit_price NUMERIC(14, 4),
      sl_price NUMERIC(14, 4),
      trailing_sl NUMERIC(14, 4),
      tp_price NUMERIC(14, 4),
      lot_size NUMERIC(12, 4) NOT NULL DEFAULT 0.01,
      pips NUMERIC(12, 2) NOT NULL DEFAULT 0,
      pnl NUMERIC(14, 2) NOT NULL DEFAULT 0,
      result TEXT NOT NULL DEFAULT 'Win',
      risk_reward TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      traded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    ALTER TABLE trades ADD COLUMN IF NOT EXISTS sl_price NUMERIC(14, 4);
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS trailing_sl NUMERIC(14, 4);
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS tp_price NUMERIC(14, 4);
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS risk_reward TEXT DEFAULT '';
    ALTER TABLE trades ADD COLUMN IF NOT EXISTS traded_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

    CREATE TABLE IF NOT EXISTS dca_lots (
      id UUID PRIMARY KEY,
      member_id TEXT NOT NULL,
      asset TEXT NOT NULL,
      entry_price NUMERIC(14, 4) NOT NULL,
      amount_usd NUMERIC(14, 2) NOT NULL,
      exit_pct NUMERIC(6, 2) NOT NULL DEFAULT 5.0,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS watchlist (
      id UUID PRIMARY KEY,
      member_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      alert_above NUMERIC(14, 4),
      alert_below NUMERIC(14, 4),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS dca_plans (
      id UUID PRIMARY KEY,
      member_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      tranche_no INT NOT NULL DEFAULT 1,
      allocation_usd NUMERIC(14, 2) NOT NULL,
      planned_buy_price NUMERIC(14, 4) NOT NULL,
      planned_qty NUMERIC(18, 6) NOT NULL,
      dip_pct NUMERIC(6, 2) NOT NULL DEFAULT 5,
      exit_gain_pct NUMERIC(6, 2) NOT NULL DEFAULT 5,
      target_exit_price NUMERIC(14, 4) NOT NULL,
      status TEXT NOT NULL DEFAULT 'PLANNED',
      actual_buy_price NUMERIC(14, 4),
      actual_qty NUMERIC(18, 6),
      slippage_pct NUMERIC(6, 3) DEFAULT 0,
      actual_exit_target NUMERIC(14, 4),
      filled_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS payments (
      id UUID PRIMARY KEY,
      member_id TEXT NOT NULL,
      email TEXT NOT NULL,
      plan_code TEXT NOT NULL DEFAULT 'ANNUAL_VISION',
      network TEXT NOT NULL,
      amount_usd NUMERIC(10, 2) NOT NULL,
      tx_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'UNDER_MANUAL_REVIEW',
      reviewed_by TEXT,
      reviewed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    ALTER TABLE payments ADD COLUMN IF NOT EXISTS plan_code TEXT NOT NULL DEFAULT 'ANNUAL_VISION';
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS network TEXT NOT NULL DEFAULT 'BNB Smart Chain (BEP20)';
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS reviewed_by TEXT;
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;

    CREATE TABLE IF NOT EXISTS audit_logs (
      id UUID PRIMARY KEY,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      details JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await safeQuery("CREATE INDEX IF NOT EXISTS idx_users_handle_lower ON users (LOWER(handle))");
  await safeQuery("CREATE INDEX IF NOT EXISTS idx_trades_member_id ON trades (member_id)");
  await safeQuery("CREATE INDEX IF NOT EXISTS idx_dca_plans_member ON dca_plans (member_id, symbol)");
  await safeQuery("CREATE INDEX IF NOT EXISTS idx_watchlist_member ON watchlist (member_id, symbol)");

  if (ADMIN_EMAIL && ADMIN_PASSWORD) {
    const adminHandle = normalizeHandle(ADMIN_HANDLE || "@ashutoshadmin");
    const adminUsername = adminHandle.slice(1);
    const freshHash = hashPassword(ADMIN_PASSWORD);
    const existing = await pool.query("SELECT email, password_hash FROM users WHERE email = $1", [ADMIN_EMAIL]);
    if (existing.rowCount === 0) {
      await pool.query(
        `INSERT INTO users (email, member_id, username, username_locked, handle, password_hash, role, plan)
         VALUES ($1, 'PV-ADMIN', $2, TRUE, $3, $4, 'admin', 'ANNUAL_VISION')`,
        [ADMIN_EMAIL, adminUsername, adminHandle, freshHash]
      );
    } else {
      const shouldReset = ADMIN_RESET_PASSWORD || !existing.rows[0].password_hash || !existing.rows[0].password_hash.includes(":");
      await pool.query(
        `UPDATE users SET role='admin', handle=COALESCE(NULLIF(handle,''),$2), username=COALESCE(NULLIF(username,''),$3),
         password_hash=CASE WHEN $4 THEN $5 ELSE password_hash END WHERE email=$1`,
        [ADMIN_EMAIL, adminHandle, adminUsername, shouldReset, freshHash]
      );
    }
  }
  console.log("PostgreSQL schema verified.");
}

async function getSessionAuth(req) {
  const rawAuth = req.headers.authorization || req.headers["x-auth-token"] || "";
  const token = rawAuth.startsWith("Bearer ") ? rawAuth.slice(7).trim() : String(rawAuth).trim();
  if (!token) return { user: null, reason: "MISSING_TOKEN" };

  const res = await pool.query(
    `SELECT u.email, u.member_id, u.username, u.username_locked, u.handle, u.role, u.plan,
            u.starting_equity, u.last_active_at, u.created_at
     FROM sessions s JOIN users u ON u.email = s.email WHERE s.token = $1`,
    [token]
  );
  const user = res.rows[0] || null;
  if (!user) return { user: null, reason: "SESSION_NOT_FOUND" };
  await pool.query("UPDATE users SET last_active_at = NOW() WHERE email = $1", [user.email]);
  return { user, reason: "OK" };
}

async function nextMemberId() {
  const res = await pool.query("SELECT COUNT(*)::int AS cnt FROM users WHERE role = 'member'");
  return `PV-${10001 + (res.rows[0]?.cnt || 0)}`;
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") return json(res, 204, {});
  const path = new URL(req.url, `http://localhost:${PORT}`).pathname;

  try {
    if (req.method === "GET" && path === "/api/health") {
      return json(res, 200, { ok: true, service: "parth-vision", features: ["watchlist", "dca-plans", "admin-analytics"] });
    }

    if (req.method === "POST" && path === "/api/visit") {
      const b = await readBody(req);
      const { user } = await getSessionAuth(req).catch(() => ({ user: null }));
      await pool.query("INSERT INTO page_visits (id, path, member_id) VALUES ($1,$2,$3)", [
        crypto.randomUUID(), String(b.path || "/").slice(0, 60), user ? user.member_id : null,
      ]);
      return json(res, 200, { ok: true });
    }

    if (req.method === "GET" && path === "/api/config") {
      const cfg = (await pool.query("SELECT * FROM app_config WHERE id = 1")).rows[0] || {};
      const qPrice = Number(cfg.quarter_pass_price_usd ?? 4);
      const aList = Number(cfg.annual_list_price_usd ?? 16);
      const aOffer = Number(cfg.annual_offer_price_usd ?? 12);
      return json(res, 200, {
        config: {
          quarterPassName: cfg.quarter_pass_name || "Quarter Pass",
          annualVisionName: cfg.annual_vision_name || "Annual Vision",
          quarterPassPriceUsd: qPrice,
          annualListPriceUsd: aList,
          annualOfferPriceUsd: aOffer,
          annualDiscountPct: calcDiscountPct(aList, aOffer),
          network: cfg.network || "BNB Smart Chain (BEP20)",
          token: cfg.token || "USDT",
        },
      });
    }

    if (req.method === "POST" && path === "/api/auth/signup") {
      const body = await readBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");
      const handle = normalizeHandle(body.handle);
      if (!email || !email.includes("@")) return json(res, 400, { error: "Valid email is required." });
      if (password.length < 8) return json(res, 400, { error: "Password must be at least 8 characters." });
      if (!handle || handle.length < 4) return json(res, 400, { error: "Unique handle is required." });
      const conflict = await pool.query("SELECT 1 FROM users WHERE email=$1 OR LOWER(handle)=LOWER($2) LIMIT 1", [email, handle]);
      if (conflict.rowCount > 0) return json(res, 409, { error: "Email or handle already registered." });
      const memberId = await nextMemberId();
      const isAdmin = Boolean(ADMIN_EMAIL && email === ADMIN_EMAIL);
      const inserted = await pool.query(
        `INSERT INTO users (email, member_id, username, username_locked, handle, password_hash, role, plan)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING email, member_id, username, username_locked, handle, role, plan, starting_equity, last_active_at`,
        [email, memberId, handle.slice(1), false, handle, hashPassword(password), isAdmin ? "admin" : "member", isAdmin ? "ANNUAL_VISION" : "PENDING_PLAN"]
      );
      const token = crypto.randomBytes(32).toString("hex");
      await pool.query("INSERT INTO sessions (token, email) VALUES ($1,$2)", [token, email]);
      return json(res, 201, { token, user: inserted.rows[0] });
    }

    if (req.method === "POST" && path === "/api/auth/login") {
      const body = await readBody(req);
      const rawId = String(body.identifier || "").trim().toLowerCase();
      const handleId = normalizeHandle(rawId);
      const found = await pool.query(
        `SELECT * FROM users WHERE email=$1 OR LOWER(username)=LOWER($1) OR LOWER(handle)=LOWER($1) OR ($2<>'' AND LOWER(handle)=LOWER($2)) LIMIT 1`,
        [rawId, handleId]
      );
      if (found.rowCount === 0 || !verifyPassword(String(body.password || ""), found.rows[0].password_hash)) {
        return json(res, 401, { error: "Invalid credentials." });
      }
      const user = found.rows[0];
      delete user.password_hash;
      await pool.query("UPDATE users SET last_active_at=NOW() WHERE email=$1", [user.email]);
      const token = crypto.randomBytes(32).toString("hex");
      await pool.query("INSERT INTO sessions (token, email) VALUES ($1,$2)", [token, user.email]);
      return json(res, 200, { token, user });
    }

    if (req.method === "GET" && path === "/api/me") {
      const { user, reason } = await getSessionAuth(req);
      return user ? json(res, 200, { user }) : json(res, 401, { error: "Unauthorized", code: reason });
    }

    if (req.method === "POST" && path === "/api/account/lock-username") {
      const { user, reason } = await getSessionAuth(req);
      if (!user) return json(res, 401, { error: "Unauthorized", code: reason });
      if (user.username_locked) return json(res, 409, { error: "Username is permanently locked." });
      const uname = String((await readBody(req)).username || "").trim().toLowerCase().replace(/[^a-z0-9_]/g, "");
      if (uname.length < 3) return json(res, 400, { error: "Username must be at least 3 characters." });
      const dup = await pool.query("SELECT 1 FROM users WHERE LOWER(username)=LOWER($1) AND email<>$2", [uname, user.email]);
      if (dup.rowCount > 0) return json(res, 409, { error: "Username already taken." });
      const updated = await pool.query("UPDATE users SET username=$1, username_locked=TRUE WHERE email=$2 RETURNING username, username_locked", [uname, user.email]);
      return json(res, 200, updated.rows[0]);
    }

    if (req.method === "POST" && path === "/api/account/password") {
      const { user, reason } = await getSessionAuth(req);
      if (!user) return json(res, 401, { error: "Unauthorized", code: reason });
      const body = await readBody(req);
      const row = (await pool.query("SELECT password_hash FROM users WHERE email=$1", [user.email])).rows[0];
      if (!verifyPassword(String(body.oldPassword || ""), row.password_hash)) return json(res, 400, { error: "Old password is incorrect." });
      if (String(body.newPassword || "").length < 8) return json(res, 400, { error: "New password must be at least 8 characters." });
      await pool.query("UPDATE users SET password_hash=$1 WHERE email=$2", [hashPassword(body.newPassword), user.email]);
      return json(res, 200, { ok: true });
    }

    if (req.method === "GET" && path === "/api/trades") {
      const { user, reason } = await getSessionAuth(req);
      if (!user) return json(res, 401, { error: "Unauthorized", code: reason });
      return json(res, 200, { trades: (await pool.query("SELECT * FROM trades WHERE member_id=$1 ORDER BY traded_at DESC", [user.member_id])).rows });
    }

    if (req.method === "POST" && path === "/api/trades") {
      const { user, reason } = await getSessionAuth(req);
      if (!user) return json(res, 401, { error: "Unauthorized", code: reason });
      const cnt = (await pool.query("SELECT COUNT(*)::int AS c FROM trades WHERE member_id=$1 AND traded_at::date=(NOW() AT TIME ZONE 'UTC')::date", [user.member_id])).rows[0]?.c || 0;
      if (user.role !== "admin" && cnt >= 3) return json(res, 429, { error: "Daily trade cap reached (3/3)." });

      const b = await readBody(req);
      const dt = b.tradedAt ? new Date(b.tradedAt) : new Date();
      const pnl = Number(b.pnl || 0);
      const resultLabel = pnl > 0 ? "Win" : pnl < 0 ? "Loss" : "Breakeven";

      const inserted = await pool.query(
        `INSERT INTO trades (id,member_id,symbol,side,mindset,entry_price,exit_price,sl_price,trailing_sl,tp_price,lot_size,pips,pnl,result,risk_reward,notes,traded_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
        [
          crypto.randomUUID(),
          user.member_id,
          String(b.symbol || "XAUUSD").toUpperCase(),
          b.side === "SELL" ? "SELL" : "BUY",
          String(b.mindset || "Calm / Disciplined"),
          b.entryPrice !== "" && b.entryPrice != null ? Number(b.entryPrice) : null,
          b.exitPrice !== "" && b.exitPrice != null ? Number(b.exitPrice) : null,
          b.slPrice !== "" && b.slPrice != null ? Number(b.slPrice) : null,
          b.trailingSl !== "" && b.trailingSl != null ? Number(b.trailingSl) : null,
          b.tpPrice !== "" && b.tpPrice != null ? Number(b.tpPrice) : null,
          Number(b.lotSize || 0.01),
          Number(b.pips || 0),
          pnl,
          resultLabel,
          String(b.riskReward || ""),
          String(b.notes || "").slice(0, 400),
          Number.isNaN(dt.getTime()) ? new Date() : dt,
        ]
      );
      return json(res, 201, { trade: inserted.rows[0] });
    }

    if (req.method === "GET" && path === "/api/dca") {
      const { user, reason } = await getSessionAuth(req);
      if (!user) return json(res, 401, { error: "Unauthorized", code: reason });
      return json(res, 200, { lots: (await pool.query("SELECT * FROM dca_lots WHERE member_id=$1 ORDER BY created_at DESC", [user.member_id])).rows });
    }

    if (req.method === "POST" && path === "/api/dca") {
      const { user, reason } = await getSessionAuth(req);
      if (!user) return json(res, 401, { error: "Unauthorized", code: reason });
      const b = await readBody(req);
      const e = Number(b.entryPrice || 0), a = Number(b.amountUsd || 0), x = Number(b.exitPct ?? 5);
      if (e <= 0 || a <= 0 || x <= 0) return json(res, 400, { error: "Valid values required." });
      const ins = await pool.query("INSERT INTO dca_lots (id,member_id,asset,entry_price,amount_usd,exit_pct) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *", [crypto.randomUUID(), user.member_id, String(b.asset || "SOLUSDT").toUpperCase(), e, a, x]);
      return json(res, 201, { lot: ins.rows[0] });
    }

    if (req.method === "GET" && path === "/api/watchlist") {
      const { user, reason } = await getSessionAuth(req);
      if (!user) return json(res, 401, { error: "Unauthorized", code: reason });
      return json(res, 200, { items: (await pool.query("SELECT * FROM watchlist WHERE member_id=$1 ORDER BY created_at DESC", [user.member_id])).rows });
    }

    if (req.method === "POST" && path === "/api/watchlist") {
      const { user, reason } = await getSessionAuth(req);
      if (!user) return json(res, 401, { error: "Unauthorized", code: reason });
      const b = await readBody(req);
      const sym = String(b.symbol || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (!sym) return json(res, 400, { error: "Valid symbol required." });
      const exists = await pool.query("SELECT * FROM watchlist WHERE member_id=$1 AND symbol=$2 LIMIT 1", [user.member_id, sym]);
      if (exists.rowCount > 0) return json(res, 200, { item: exists.rows[0] });
      const ins = await pool.query("INSERT INTO watchlist (id,member_id,symbol,alert_above,alert_below) VALUES ($1,$2,$3,$4,$5) RETURNING *", [crypto.randomUUID(), user.member_id, sym, b.alertAbove ? Number(b.alertAbove) : null, b.alertBelow ? Number(b.alertBelow) : null]);
      return json(res, 201, { item: ins.rows[0] });
    }

    if (req.method === "GET" && path === "/api/dca-plans") {
      const { user, reason } = await getSessionAuth(req);
      if (!user) return json(res, 401, { error: "Unauthorized", code: reason });
      return json(res, 200, { plans: (await pool.query("SELECT * FROM dca_plans WHERE member_id=$1 ORDER BY created_at DESC, tranche_no ASC", [user.member_id])).rows });
    }

    if (req.method === "POST" && path === "/api/dca-plans") {
      const { user, reason } = await getSessionAuth(req);
      if (!user) return json(res, 401, { error: "Unauthorized", code: reason });
      const b = await readBody(req);
      const sym = String(b.symbol || "SOLUSDT").toUpperCase().replace(/[^A-Z0-9]/g, "");
      const total = Number(b.totalCapitalUsd || 0), entry = Number(b.entryPrice || 0);
      const dipPct = Number(b.dipPct ?? 10), exitPct = Number(b.exitGainPct ?? 5);
      const n = Math.min(5, Math.max(1, Number(b.tranches || 4)));
      if (!sym || total <= 0 || entry <= 0) return json(res, 400, { error: "Valid symbol, capital, and entry price required." });
      await pool.query("INSERT INTO watchlist (id,member_id,symbol) SELECT $1,$2,$3 WHERE NOT EXISTS (SELECT 1 FROM watchlist WHERE member_id=$2 AND symbol=$3)", [crypto.randomUUID(), user.member_id, sym]);
      const alloc = Number((total / n).toFixed(2)), created = [];
      for (let i = 0; i < n; i++) {
        const buyPx = Number((entry * Math.pow(1 - dipPct / 100, i)).toFixed(4));
        const qty = Number((alloc / buyPx).toFixed(6));
        const targetExit = Number((buyPx * (1 + exitPct / 100)).toFixed(4));
        const ins = await pool.query(
          `INSERT INTO dca_plans (id,member_id,symbol,tranche_no,allocation_usd,planned_buy_price,planned_qty,dip_pct,exit_gain_pct,target_exit_price,status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'PLANNED') RETURNING *`,
          [crypto.randomUUID(), user.member_id, sym, i + 1, alloc, buyPx, qty, dipPct, exitPct, targetExit]
        );
        created.push(ins.rows[0]);
      }
      return json(res, 201, { plans: created });
    }

    if (req.method === "POST" && path === "/api/dca-plans/fill") {
      const { user, reason } = await getSessionAuth(req);
      if (!user) return json(res, 401, { error: "Unauthorized", code: reason });
      const b = await readBody(req);
      const planId = String(b.planId || ""), actualBuy = Number(b.actualBuyPrice || 0), actualQty = Number(b.actualQty || 0), slippagePct = Number(b.slippagePct || 0);
      if (!planId || actualBuy <= 0 || actualQty <= 0) return json(res, 400, { error: "Actual buy price and quantity required." });
      const existing = await pool.query("SELECT * FROM dca_plans WHERE id=$1 AND member_id=$2", [planId, user.member_id]);
      if (existing.rowCount === 0) return json(res, 404, { error: "Plan not found." });
      const actualExitTarget = Number((actualBuy * (1 + Number(existing.rows[0].exit_gain_pct || 5) / 100)).toFixed(4));
      const updated = await pool.query(
        `UPDATE dca_plans SET status='WATCHING', actual_buy_price=$1, actual_qty=$2, slippage_pct=$3, actual_exit_target=$4, filled_at=NOW()
         WHERE id=$5 AND member_id=$6 RETURNING *`,
        [actualBuy, actualQty, slippagePct, actualExitTarget, planId, user.member_id]
      );
      return json(res, 200, { plan: updated.rows[0] });
    }

    if (req.method === "POST" && path === "/api/payments") {
      const { user, reason } = await getSessionAuth(req);
      if (!user) return json(res, 401, { error: "Unauthorized", code: reason });
      const b = await readBody(req);
      const txHash = String(b.txHash || "").trim();
      const planCode = b.planCode === "QUARTER_PASS" ? "QUARTER_PASS" : "ANNUAL_VISION";
      if (!txHash) return json(res, 400, { error: "Transaction hash required." });
      const dup = await pool.query("SELECT 1 FROM payments WHERE LOWER(tx_hash)=LOWER($1) LIMIT 1", [txHash]);
      if (dup.rowCount > 0) return json(res, 409, { error: "Transaction hash already submitted." });
      const cfg = (await pool.query("SELECT * FROM app_config WHERE id=1")).rows[0] || {};
      const amountUsd = planCode === "QUARTER_PASS" ? Number(cfg.quarter_pass_price_usd ?? 4) : Number(cfg.annual_offer_price_usd ?? 12);
      const ins = await pool.query(
        `INSERT INTO payments (id,member_id,email,plan_code,network,amount_usd,tx_hash,status)
         VALUES ($1,$2,$3,$4,'BNB Smart Chain (BEP20)',$5,$6,'UNDER_MANUAL_REVIEW') RETURNING *`,
        [crypto.randomUUID(), user.member_id, user.email, planCode, amountUsd, txHash]
      );
      return json(res, 201, { payment: ins.rows[0] });
    }

    if (req.method === "GET" && path === "/api/admin/overview") {
      const { user, reason } = await getSessionAuth(req);
      if (!user) return json(res, 401, { error: "Unauthorized", code: reason });
      if (user.role !== "admin") return json(res, 403, { error: "Admin access required." });

      const [usersRes, paymentsRes, cfgRes, visitsTotalRes, visitsTodayRes, hourlyRes, mindsetRes] = await Promise.all([
        pool.query(`SELECT email,member_id,username,handle,role,plan,last_active_at,created_at,
                    GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW()-COALESCE(last_active_at,created_at)))/86400))::int AS inactive_days
                    FROM users ORDER BY created_at DESC`),
        pool.query("SELECT * FROM payments ORDER BY created_at DESC"),
        pool.query("SELECT * FROM app_config WHERE id=1"),
        pool.query("SELECT COUNT(*)::int AS cnt FROM page_visits"),
        pool.query("SELECT COUNT(*)::int AS cnt FROM page_visits WHERE visited_at::date = (NOW() AT TIME ZONE 'UTC')::date"),
        pool.query(`SELECT EXTRACT(HOUR FROM (visited_at AT TIME ZONE 'Asia/Kolkata'))::int AS hr, COUNT(*)::int AS cnt
                    FROM page_visits WHERE visited_at >= NOW() - INTERVAL '7 days' GROUP BY hr ORDER BY hr ASC`),
        pool.query(`SELECT mindset, COUNT(*)::int AS cnt FROM trades GROUP BY mindset ORDER BY cnt DESC`),
      ]);
      const users = usersRes.rows, members = users.filter((u) => u.role === "member");
      return json(res, 200, {
        stats: {
          totalUsers: members.length,
          newLast7d: members.filter((u) => (Date.now() - new Date(u.created_at).getTime()) <= 7 * 86400000).length,
          activeLast30d: members.filter((u) => Number(u.inactive_days) <= 30).length,
          premiumCount: members.filter((u) => u.plan === "QUARTER_PASS" || u.plan === "ANNUAL_VISION").length,
          visitsTotal: visitsTotalRes.rows[0]?.cnt || 0,
          visitsToday: visitsTodayRes.rows[0]?.cnt || 0,
        },
        hourlyTraffic: hourlyRes.rows,
        mindsetStats: mindsetRes.rows,
        users,
        inactive120: members.filter((u) => Number(u.inactive_days) >= 120),
        payments: paymentsRes.rows,
        config: cfgRes.rows[0] || null,
      });
    }

    if (req.method === "POST" && path === "/api/admin/pricing") {
      const { user, reason } = await getSessionAuth(req);
      if (!user) return json(res, 401, { error: "Unauthorized", code: reason });
      if (user.role !== "admin") return json(res, 403, { error: "Admin access required." });
      const b = await readBody(req);
      const q = Number(b.quarterPassPriceUsd ?? 4), al = Number(b.annualListPriceUsd ?? 16), ao = Number(b.annualOfferPriceUsd ?? 12);
      const upd = await pool.query("UPDATE app_config SET quarter_pass_price_usd=$1, annual_list_price_usd=$2, annual_offer_price_usd=$3, updated_at=NOW() WHERE id=1 RETURNING *", [q, al, ao]);
      return json(res, 200, { config: upd.rows[0], annualDiscountPct: calcDiscountPct(al, ao) });
    }

    if (req.method === "POST" && path === "/api/admin/payments/review") {
      const { user, reason } = await getSessionAuth(req);
      if (!user) return json(res, 401, { error: "Unauthorized", code: reason });
      if (user.role !== "admin") return json(res, 403, { error: "Admin access required." });
      const b = await readBody(req);
      const status = b.decision === "APPROVE" ? "APPROVED" : "REJECTED";
      const upd = await pool.query("UPDATE payments SET status=$1, reviewed_by=$2, reviewed_at=NOW() WHERE id=$3 RETURNING *", [status, user.email, b.paymentId]);
      if (upd.rowCount === 0) return json(res, 404, { error: "Payment not found." });
      if (status === "APPROVED") await pool.query("UPDATE users SET plan=$1 WHERE email=$2", [upd.rows[0].plan_code, upd.rows[0].email]);
      return json(res, 200, { payment: upd.rows[0] });
    }

    if (req.method === "POST" && path === "/api/admin/members/remove") {
      const { user, reason } = await getSessionAuth(req);
      if (!user) return json(res, 401, { error: "Unauthorized", code: reason });
      if (user.role !== "admin") return json(res, 403, { error: "Admin access required." });
      const email = String((await readBody(req)).email || "").trim().toLowerCase();
      if (!email || email === user.email) return json(res, 400, { error: "Invalid member email." });
      await pool.query("DELETE FROM users WHERE email=$1 AND role='member'", [email]);
      return json(res, 200, { ok: true });
    }

    return json(res, 404, { error: "Not found" });
  } catch (err) {
    console.error(err);
    return json(res, 500, { error: err.message || "Internal server error" });
  }
});

initDb().then(() => server.listen(PORT, () => console.log(`PARTH VISION server running on ${PORT}`)));
