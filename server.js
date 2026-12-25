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
    "Access-Control-Allow-Headers": "Content-Type,Authorization",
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
        reject(new Error("Invalid JSON"));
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
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

function normalizeHandle(input) {
  const cleaned = String(input || "")
    .trim()
    .toLowerCase()
    .replace(/^@+/, "")
    .replace(/[^a-z0-9_]/g, "");
  return cleaned ? `@${cleaned}` : "";
}

function normalizeUsername(input) {
  return String(input || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "");
}

function calcDiscountPct(listPrice, offerPrice) {
  const list = Number(listPrice || 0);
  const offer = Number(offerPrice || 0);
  if (list <= 0 || offer >= list) return 0;
  return Math.round(((list - offer) / list) * 100);
}

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_config (
      id INT PRIMARY KEY DEFAULT 1,
      pro_price_usd NUMERIC(10, 2) NOT NULL DEFAULT 12,
      yearly_list_price_usd NUMERIC(10, 2) NOT NULL DEFAULT 16,
      yearly_offer_price_usd NUMERIC(10, 2) NOT NULL DEFAULT 12,
      quarterly_price_usd NUMERIC(10, 2) NOT NULL DEFAULT 12,
      quarterly_monthly_rate NUMERIC(10, 2) NOT NULL DEFAULT 4,
      network TEXT NOT NULL DEFAULT 'BNB Smart Chain (BEP20)',
      token TEXT NOT NULL DEFAULT 'USDT',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS yearly_list_price_usd NUMERIC(10, 2) NOT NULL DEFAULT 16;
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS yearly_offer_price_usd NUMERIC(10, 2) NOT NULL DEFAULT 12;
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS quarterly_price_usd NUMERIC(10, 2) NOT NULL DEFAULT 12;
    ALTER TABLE app_config ADD COLUMN IF NOT EXISTS quarterly_monthly_rate NUMERIC(10, 2) NOT NULL DEFAULT 4;

    INSERT INTO app_config (
      id, pro_price_usd, yearly_list_price_usd, yearly_offer_price_usd, quarterly_price_usd, quarterly_monthly_rate
    )
    VALUES (1, 12, 16, 12, 12, 4)
    ON CONFLICT (id) DO NOTHING;

    CREATE TABLE IF NOT EXISTS users (
      email TEXT PRIMARY KEY,
      member_id TEXT UNIQUE NOT NULL,
      username TEXT UNIQUE NOT NULL,
      handle TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      plan TEXT NOT NULL DEFAULT 'QUARTERLY_ACTIVE',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS handle TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;

    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_lower ON users (LOWER(username));
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_handle_lower ON users (LOWER(handle));

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      email TEXT NOT NULL REFERENCES users(email) ON DELETE CASCADE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS trades (
      id UUID PRIMARY KEY,
      member_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      side TEXT NOT NULL,
      lot_size NUMERIC(12, 4) NOT NULL,
      pnl NUMERIC(14, 2) NOT NULL,
      notes TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    ALTER TABLE trades ADD COLUMN IF NOT EXISTS notes TEXT DEFAULT '';

    CREATE TABLE IF NOT EXISTS dca_lots (
      id UUID PRIMARY KEY,
      member_id TEXT NOT NULL,
      asset TEXT NOT NULL,
      entry_price NUMERIC(14, 4) NOT NULL,
      amount_usd NUMERIC(14, 2) NOT NULL,
      target_pct NUMERIC(6, 2) NOT NULL DEFAULT 5.2,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS payments (
      id UUID PRIMARY KEY,
      member_id TEXT NOT NULL,
      email TEXT NOT NULL,
      plan_code TEXT NOT NULL DEFAULT 'YEARLY',
      network TEXT NOT NULL,
      amount_usd NUMERIC(10, 2) NOT NULL,
      tx_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'UNDER_MANUAL_REVIEW',
      reviewed_by TEXT,
      reviewed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    ALTER TABLE payments ADD COLUMN IF NOT EXISTS plan_code TEXT NOT NULL DEFAULT 'YEARLY';

    CREATE TABLE IF NOT EXISTS audit_logs (
      id UUID PRIMARY KEY,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      details JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  if (ADMIN_EMAIL && ADMIN_PASSWORD) {
    const adminHandle = normalizeHandle(ADMIN_HANDLE || "@pv_admin");
    const adminUsername = adminHandle.slice(1);
    const existing = await pool.query("SELECT email, password_hash FROM users WHERE email = $1", [ADMIN_EMAIL]);
    const freshHash = hashPassword(ADMIN_PASSWORD);

    if (existing.rowCount === 0) {
      await pool.query(
        `INSERT INTO users (email, member_id, username, handle, password_hash, role, plan)
         VALUES ($1, 'PV-ADMIN', $2, $3, $4, 'admin', 'YEARLY_PRO')`,
        [ADMIN_EMAIL, adminUsername, adminHandle, freshHash]
      );
    } else {
      const row = existing.rows[0];
      const shouldReset = ADMIN_RESET_PASSWORD || !row.password_hash || !row.password_hash.includes(":");
      await pool.query(
        `UPDATE users
         SET role = 'admin',
             handle = COALESCE(NULLIF(handle, ''), $2),
             username = COALESCE(NULLIF(username, ''), $3),
             password_hash = CASE WHEN $4 THEN $5 ELSE password_hash END
         WHERE email = $1`,
        [ADMIN_EMAIL, adminHandle, adminUsername, shouldReset, freshHash]
      );
    }
  }

  console.log("PostgreSQL schema verified.");
}

async function getSessionUser(req) {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token) return null;
  const res = await pool.query(
    `SELECT u.email, u.member_id, u.username, u.handle, u.role, u.plan, u.created_at
     FROM sessions s
     JOIN users u ON u.email = s.email
     WHERE s.token = $1`,
    [token]
  );
  return res.rows[0] || null;
}

async function nextMemberId() {
  const res = await pool.query("SELECT COUNT(*)::int AS cnt FROM users WHERE role = 'member'");
  const num = 10001 + (res.rows[0]?.cnt || 0);
  return `PV-${num}`;
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") return json(res, 204, {});

  const url = new URL(req.url, `http://localhost:${PORT}`);
  const path = url.pathname;

  try {
    if (req.method === "GET" && path === "/api/config") {
      const cfg = await pool.query("SELECT * FROM app_config WHERE id = 1");
      const r = cfg.rows[0] || {};
      const yearlyList = Number(r.yearly_list_price_usd ?? 16);
      const yearlyOffer = Number(r.yearly_offer_price_usd ?? 12);
      const quarterlyPrice = Number(r.quarterly_price_usd ?? 12);
      const quarterlyMonthly = Number(r.quarterly_monthly_rate ?? 4);
      return json(res, 200, {
        config: {
          proPriceUsd: yearlyOffer,
          yearlyListPriceUsd: yearlyList,
          yearlyOfferPriceUsd: yearlyOffer,
          yearlyDiscountPct: calcDiscountPct(yearlyList, yearlyOffer),
          quarterlyPriceUsd: quarterlyPrice,
          quarterlyMonthlyRate: quarterlyMonthly,
          network: r.network || "BNB Smart Chain (BEP20)",
          token: r.token || "USDT",
        },
      });
    }

    if (req.method === "POST" && path === "/api/auth/signup") {
      const body = await readBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");
      const handle = normalizeHandle(body.handle);
      const username = normalizeUsername(body.username || (handle ? handle.slice(1) : ""));

      if (!email || !email.includes("@")) return json(res, 400, { error: "Valid email is required." });
      if (password.length < 8) return json(res, 400, { error: "Password must be at least 8 characters." });
      if (username.length < 3) return json(res, 400, { error: "Username must be at least 3 characters." });
      if (!handle || handle.length < 4) return json(res, 400, { error: "Handle is required (e.g. @trader_01)." });

      const conflict = await pool.query(
        `SELECT email, username, handle FROM users
         WHERE email = $1 OR LOWER(username) = LOWER($2) OR LOWER(handle) = LOWER($3)
         LIMIT 1`,
        [email, username, handle]
      );
      if (conflict.rowCount > 0) {
        const row = conflict.rows[0];
        if (row.email === email) return json(res, 409, { error: "An account with this email already exists." });
        if (String(row.username).toLowerCase() === username) return json(res, 409, { error: "Username is already taken." });
        return json(res, 409, { error: "Handle is already taken." });
      }

      const memberId = await nextMemberId();
      const isAdmin = Boolean(ADMIN_EMAIL && email === ADMIN_EMAIL);
      const role = isAdmin ? "admin" : "member";
      const plan = isAdmin ? "YEARLY_PRO" : "PENDING_PLAN";

      const inserted = await pool.query(
        `INSERT INTO users (email, member_id, username, handle, password_hash, role, plan)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING email, member_id, username, handle, role, plan, created_at`,
        [email, memberId, username, handle, hashPassword(password), role, plan]
      );

      const token = crypto.randomBytes(32).toString("hex");
      await pool.query("INSERT INTO sessions (token, email) VALUES ($1, $2)", [token, email]);
      return json(res, 201, { token, user: inserted.rows[0] });
    }

    if (req.method === "POST" && path === "/api/auth/login") {
      const body = await readBody(req);
      const rawId = String(body.identifier || body.email || "").trim().toLowerCase();
      const handleId = normalizeHandle(rawId);
      const password = String(body.password || "");

      if (!rawId || !password) return json(res, 400, { error: "Email, username, or handle and password are required." });

      const found = await pool.query(
        `SELECT email, member_id, username, handle, password_hash, role, plan, created_at
         FROM users
         WHERE email = $1
            OR LOWER(username) = LOWER($1)
            OR LOWER(handle) = LOWER($1)
            OR ($2 <> '' AND LOWER(handle) = LOWER($2))
         LIMIT 1`,
        [rawId, handleId]
      );
      if (found.rowCount === 0) return json(res, 401, { error: "Invalid credentials." });

      const user = found.rows[0];
      if (!verifyPassword(password, user.password_hash)) return json(res, 401, { error: "Invalid credentials." });

      const token = crypto.randomBytes(32).toString("hex");
      await pool.query("INSERT INTO sessions (token, email) VALUES ($1, $2)", [token, user.email]);
      delete user.password_hash;
      return json(res, 200, { token, user });
    }

    if (req.method === "GET" && path === "/api/me") {
      const user = await getSessionUser(req);
      if (!user) return json(res, 401, { error: "Unauthorized" });
      return json(res, 200, { user });
    }

    if (req.method === "GET" && path === "/api/trades") {
      const user = await getSessionUser(req);
      if (!user) return json(res, 401, { error: "Unauthorized" });
      const rows = await pool.query(
        "SELECT * FROM trades WHERE member_id = $1 ORDER BY created_at DESC",
        [user.member_id]
      );
      return json(res, 200, { trades: rows.rows });
    }

    if (req.method === "POST" && path === "/api/trades") {
      const user = await getSessionUser(req);
      if (!user) return json(res, 401, { error: "Unauthorized" });

      const countRes = await pool.query(
        `SELECT COUNT(*)::int AS cnt FROM trades
         WHERE member_id = $1 AND created_at::date = (NOW() AT TIME ZONE 'UTC')::date`,
        [user.member_id]
      );
      if (user.role !== "admin" && (countRes.rows[0]?.cnt || 0) >= 3) {
        return json(res, 429, { error: "Daily trade limit reached (3 trades/day)." });
      }

      const body = await readBody(req);
      const inserted = await pool.query(
        `INSERT INTO trades (id, member_id, symbol, side, lot_size, pnl, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [
          crypto.randomUUID(),
          user.member_id,
          String(body.symbol || "BTCUSDT").toUpperCase(),
          body.side === "SELL" ? "SELL" : "BUY",
          Number(body.lotSize || 0.01),
          Number(body.pnl || 0),
          String(body.notes || "").slice(0, 240),
        ]
      );
      return json(res, 201, { trade: inserted.rows[0] });
    }

    if (req.method === "GET" && path === "/api/dca") {
      const user = await getSessionUser(req);
      if (!user) return json(res, 401, { error: "Unauthorized" });
      const rows = await pool.query(
        "SELECT * FROM dca_lots WHERE member_id = $1 ORDER BY created_at DESC",
        [user.member_id]
      );
      return json(res, 200, { lots: rows.rows });
    }

    if (req.method === "POST" && path === "/api/dca") {
      const user = await getSessionUser(req);
      if (!user) return json(res, 401, { error: "Unauthorized" });
      const body = await readBody(req);
      const entry = Number(body.entryPrice || 0);
      const amount = Number(body.amountUsd || 0);
      const targetPct = Number(body.targetPct || 5.2);
      if (entry <= 0 || amount <= 0) return json(res, 400, { error: "Valid entry price and USD amount are required." });

      const inserted = await pool.query(
        `INSERT INTO dca_lots (id, member_id, asset, entry_price, amount_usd, target_pct)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [crypto.randomUUID(), user.member_id, String(body.asset || "ETH").toUpperCase(), entry, amount, targetPct]
      );
      return json(res, 201, { lot: inserted.rows[0] });
    }

    if (req.method === "POST" && path === "/api/payments") {
      const user = await getSessionUser(req);
      if (!user) return json(res, 401, { error: "Unauthorized" });
      const body = await readBody(req);
      const txHash = String(body.txHash || "").trim();
      const planCode = body.planCode === "QUARTERLY" ? "QUARTERLY" : "YEARLY";
      if (!txHash) return json(res, 400, { error: "Transaction hash is required." });

      const cfgRes = await pool.query("SELECT * FROM app_config WHERE id = 1");
      const cfg = cfgRes.rows[0] || {};
      const amountUsd =
        planCode === "QUARTERLY"
          ? Number(cfg.quarterly_price_usd ?? 12)
          : Number(cfg.yearly_offer_price_usd ?? 12);

      const inserted = await pool.query(
        `INSERT INTO payments (id, member_id, email, plan_code, network, amount_usd, tx_hash, status)
         VALUES ($1, $2, $3, $4, 'BNB Smart Chain (BEP20)', $5, $6, 'UNDER_MANUAL_REVIEW')
         RETURNING *`,
        [crypto.randomUUID(), user.member_id, user.email, planCode, amountUsd, txHash]
      );
      return json(res, 201, { payment: inserted.rows[0] });
    }

    if (req.method === "GET" && path === "/api/admin/overview") {
      const user = await getSessionUser(req);
      if (!user || user.role !== "admin") return json(res, 403, { error: "Admin access required." });

      const [usersRes, paymentsRes, cfgRes] = await Promise.all([
        pool.query("SELECT email, member_id, username, handle, role, plan, created_at FROM users ORDER BY created_at DESC"),
        pool.query("SELECT * FROM payments ORDER BY created_at DESC"),
        pool.query("SELECT * FROM app_config WHERE id = 1"),
      ]);
      return json(res, 200, {
        users: usersRes.rows,
        payments: paymentsRes.rows,
        config: cfgRes.rows[0] || null,
      });
    }

    if (req.method === "POST" && path === "/api/admin/pricing") {
      const user = await getSessionUser(req);
      if (!user || user.role !== "admin") return json(res, 403, { error: "Admin access required." });

      const body = await readBody(req);
      const yearlyList = Number(body.yearlyListPriceUsd);
      const yearlyOffer = Number(body.yearlyOfferPriceUsd);
      const quarterlyMonthly = Number(body.quarterlyMonthlyRate ?? 4);
      const quarterlyTotal = Number((quarterlyMonthly * 3).toFixed(2));

      if (yearlyList <= 0 || yearlyOffer <= 0 || quarterlyMonthly <= 0) {
        return json(res, 400, { error: "Prices must be greater than zero." });
      }

      const updated = await pool.query(
        `UPDATE app_config
         SET yearly_list_price_usd = $1,
             yearly_offer_price_usd = $2,
             pro_price_usd = $2,
             quarterly_monthly_rate = $3,
             quarterly_price_usd = $4,
             updated_at = NOW()
         WHERE id = 1
         RETURNING *`,
        [yearlyList, yearlyOffer, quarterlyMonthly, quarterlyTotal]
      );

      await pool.query(
        "INSERT INTO audit_logs (id, actor, action, details) VALUES ($1, $2, 'PRICING_UPDATED', $3::jsonb)",
        [crypto.randomUUID(), user.email, JSON.stringify({ yearlyList, yearlyOffer, quarterlyTotal })]
      );

      return json(res, 200, {
        config: updated.rows[0],
        yearlyDiscountPct: calcDiscountPct(yearlyList, yearlyOffer),
      });
    }

    if (req.method === "POST" && path === "/api/admin/payments/review") {
      const user = await getSessionUser(req);
      if (!user || user.role !== "admin") return json(res, 403, { error: "Admin access required." });

      const body = await readBody(req);
      const status = body.decision === "APPROVE" ? "APPROVED" : "REJECTED";
      const updated = await pool.query(
        `UPDATE payments
         SET status = $1, reviewed_by = $2, reviewed_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [status, user.email, body.paymentId]
      );
      if (updated.rowCount === 0) return json(res, 404, { error: "Payment not found." });

      if (status === "APPROVED") {
        const nextPlan = updated.rows[0].plan_code === "QUARTERLY" ? "QUARTERLY_PRO" : "YEARLY_PRO";
        await pool.query("UPDATE users SET plan = $1 WHERE email = $2", [nextPlan, updated.rows[0].email]);
      }
      await pool.query(
        "INSERT INTO audit_logs (id, actor, action, details) VALUES ($1, $2, $3, $4::jsonb)",
        [crypto.randomUUID(), user.email, `PAYMENT_${status}`, JSON.stringify({ paymentId: body.paymentId })]
      );
      return json(res, 200, { payment: updated.rows[0] });
    }

    return json(res, 404, { error: "Not found" });
  } catch (err) {
    console.error(err);
    return json(res, 500, { error: "Internal server error" });
  }
});

initDb()
  .then(() => {
    server.listen(PORT, () => {
      console.log(`PARTH VISION server running on http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error("Failed to initialize database:", err);
    process.exit(1);
  });
