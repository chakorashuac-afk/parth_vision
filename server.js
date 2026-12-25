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
      yearly_list_price_usd NUMERIC(10, 2) NOT NULL DEFAULT 16,
      yearly_offer_price_usd NUMERIC(10, 2) NOT NULL DEFAULT 12,
      quarterly_monthly_rate NUMERIC(10, 2) NOT NULL DEFAULT 4,
      quarterly_price_usd NUMERIC(10, 2) NOT NULL DEFAULT 12,
      network TEXT NOT NULL DEFAULT 'BNB Smart Chain (BEP20)',
      token TEXT NOT NULL DEFAULT 'USDT',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    INSERT INTO app_config (id, yearly_list_price_usd, yearly_offer_price_usd, quarterly_monthly_rate, quarterly_price_usd)
    VALUES (1, 16, 12, 4, 12)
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
      target_equity NUMERIC(14, 2) NOT NULL DEFAULT 5000,
      last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    ALTER TABLE users ADD COLUMN IF NOT EXISTS username_locked BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS starting_equity NUMERIC(14, 2) NOT NULL DEFAULT 1000;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS target_equity NUMERIC(14, 2) NOT NULL DEFAULT 5000;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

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
      mindset TEXT NOT NULL DEFAULT 'Calm / Disciplined',
      entry_price NUMERIC(14, 4),
      exit_price NUMERIC(14, 4),
      lot_size NUMERIC(12, 4) NOT NULL DEFAULT 0.01,
      pips NUMERIC(12, 2) NOT NULL DEFAULT 0,
      pnl NUMERIC(14, 2) NOT NULL DEFAULT 0,
      result TEXT NOT NULL DEFAULT 'Win',
      notes TEXT DEFAULT '',
      traded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS dca_lots (
      id UUID PRIMARY KEY,
      member_id TEXT NOT NULL,
      asset TEXT NOT NULL,
      entry_price NUMERIC(14, 4) NOT NULL,
      amount_usd NUMERIC(14, 2) NOT NULL,
      exit_pct NUMERIC(6, 2) NOT NULL DEFAULT 5.2,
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

    CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_tx_hash_lower ON payments (LOWER(tx_hash));

    CREATE TABLE IF NOT EXISTS audit_logs (
      id UUID PRIMARY KEY,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      details JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  if (ADMIN_EMAIL && ADMIN_PASSWORD) {
    const adminHandle = normalizeHandle(ADMIN_HANDLE || "@ashutoshadmin");
    const adminUsername = adminHandle.slice(1);
    const freshHash = hashPassword(ADMIN_PASSWORD);
    const existing = await pool.query("SELECT email, password_hash FROM users WHERE email = $1", [ADMIN_EMAIL]);
    if (existing.rowCount === 0) {
      await pool.query(
        `INSERT INTO users (email, member_id, username, username_locked, handle, password_hash, role, plan)
         VALUES ($1, 'PV-ADMIN', $2, TRUE, $3, $4, 'admin', 'YEARLY_PRO')`,
        [ADMIN_EMAIL, adminUsername, adminHandle, freshHash]
      );
    } else {
      const shouldReset = ADMIN_RESET_PASSWORD || !existing.rows[0].password_hash || !existing.rows[0].password_hash.includes(":");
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
    `SELECT u.email, u.member_id, u.username, u.username_locked, u.handle, u.role, u.plan,
            u.starting_equity, u.target_equity, u.last_active_at, u.created_at
     FROM sessions s
     JOIN users u ON u.email = s.email
     WHERE s.token = $1`,
    [token]
  );
  const user = res.rows[0] || null;
  if (user) {
    await pool.query("UPDATE users SET last_active_at = NOW() WHERE email = $1", [user.email]);
  }
  return user;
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
      return json(res, 200, { ok: true, service: "parth-vision" });
    }

    if (req.method === "GET" && path === "/api/config") {
      const cfg = await pool.query("SELECT * FROM app_config WHERE id = 1");
      const r = cfg.rows[0] || {};
      const yearlyList = Number(r.yearly_list_price_usd ?? 16);
      const yearlyOffer = Number(r.yearly_offer_price_usd ?? 12);
      const quarterlyRate = Number(r.quarterly_monthly_rate ?? 4);
      const quarterlyPrice = Number(r.quarterly_price_usd ?? quarterlyRate * 3);
      return json(res, 200, {
        config: {
          yearlyListPriceUsd: yearlyList,
          yearlyOfferPriceUsd: yearlyOffer,
          yearlyDiscountPct: calcDiscountPct(yearlyList, yearlyOffer),
          quarterlyMonthlyRate: quarterlyRate,
          quarterlyPriceUsd: quarterlyPrice,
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
      const username = String(body.username || (handle ? handle.slice(1) : "")).trim().toLowerCase().replace(/[^a-z0-9_]/g, "");

      if (!email || !email.includes("@")) return json(res, 400, { error: "Valid email is required." });
      if (password.length < 8) return json(res, 400, { error: "Password must be at least 8 characters." });
      if (!handle || handle.length < 4) return json(res, 400, { error: "Unique handle is required (e.g. @trader_01)." });

      const conflict = await pool.query(
        `SELECT email, handle FROM users WHERE email = $1 OR LOWER(handle) = LOWER($2) LIMIT 1`,
        [email, handle]
      );
      if (conflict.rowCount > 0) {
        return json(res, 409, { error: "Email or handle is already registered." });
      }

      const memberId = await nextMemberId();
      const isAdmin = Boolean(ADMIN_EMAIL && email === ADMIN_EMAIL);
      const inserted = await pool.query(
        `INSERT INTO users (email, member_id, username, username_locked, handle, password_hash, role, plan)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING email, member_id, username, username_locked, handle, role, plan, starting_equity, target_equity, last_active_at`,
        [
          email,
          memberId,
          username || null,
          Boolean(username),
          handle,
          hashPassword(password),
          isAdmin ? "admin" : "member",
          isAdmin ? "YEARLY_PRO" : "PENDING_PLAN",
        ]
      );
      const token = crypto.randomBytes(32).toString("hex");
      await pool.query("INSERT INTO sessions (token, email) VALUES ($1, $2)", [token, email]);
      return json(res, 201, { token, user: inserted.rows[0] });
    }

    if (req.method === "POST" && path === "/api/auth/login") {
      const body = await readBody(req);
      const rawId = String(body.identifier || "").trim().toLowerCase();
      const handleId = normalizeHandle(rawId);
      const password = String(body.password || "");
      if (!rawId || !password) return json(res, 400, { error: "Email or handle and password are required." });

      const found = await pool.query(
        `SELECT * FROM users
         WHERE email = $1 OR LOWER(username) = LOWER($1) OR LOWER(handle) = LOWER($1) OR ($2 <> '' AND LOWER(handle) = LOWER($2))
         LIMIT 1`,
        [rawId, handleId]
      );
      if (found.rowCount === 0 || !verifyPassword(password, found.rows[0].password_hash)) {
        return json(res, 401, { error: "Invalid credentials." });
      }
      const user = found.rows[0];
      delete user.password_hash;
      await pool.query("UPDATE users SET last_active_at = NOW() WHERE email = $1", [user.email]);
      const token = crypto.randomBytes(32).toString("hex");
      await pool.query("INSERT INTO sessions (token, email) VALUES ($1, $2)", [token, user.email]);
      return json(res, 200, { token, user });
    }

    if (req.method === "GET" && path === "/api/me") {
      const user = await getSessionUser(req);
      if (!user) return json(res, 401, { error: "Unauthorized" });
      return json(res, 200, { user });
    }

    if (req.method === "POST" && path === "/api/account/lock-username") {
      const user = await getSessionUser(req);
      if (!user) return json(res, 401, { error: "Unauthorized" });
      if (user.username_locked) return json(res, 409, { error: "Username is permanently locked." });
      const body = await readBody(req);
      const uname = String(body.username || "").trim().toLowerCase().replace(/[^a-z0-9_]/g, "");
      if (uname.length < 3) return json(res, 400, { error: "Username must be at least 3 characters." });
      const exists = await pool.query("SELECT 1 FROM users WHERE LOWER(username) = LOWER($1) AND email <> $2", [uname, user.email]);
      if (exists.rowCount > 0) return json(res, 409, { error: "Username already taken." });
      const updated = await pool.query(
        "UPDATE users SET username = $1, username_locked = TRUE WHERE email = $2 RETURNING username, username_locked",
        [uname, user.email]
      );
      return json(res, 200, updated.rows[0]);
    }

    if (req.method === "POST" && path === "/api/account/password") {
      const user = await getSessionUser(req);
      if (!user) return json(res, 401, { error: "Unauthorized" });
      const body = await readBody(req);
      const row = (await pool.query("SELECT password_hash FROM users WHERE email = $1", [user.email])).rows[0];
      if (!verifyPassword(String(body.oldPassword || ""), row.password_hash)) {
        return json(res, 400, { error: "Old password is incorrect." });
      }
      const nextPass = String(body.newPassword || "");
      if (nextPass.length < 8) return json(res, 400, { error: "New password must be at least 8 characters." });
      await pool.query("UPDATE users SET password_hash = $1 WHERE email = $2", [hashPassword(nextPass), user.email]);
      return json(res, 200, { ok: true });
    }

    if (req.method === "GET" && path === "/api/trades") {
      const user = await getSessionUser(req);
      if (!user) return json(res, 401, { error: "Unauthorized" });
      const rows = await pool.query("SELECT * FROM trades WHERE member_id = $1 ORDER BY traded_at DESC", [user.member_id]);
      return json(res, 200, { trades: rows.rows });
    }

    if (req.method === "POST" && path === "/api/trades") {
      const user = await getSessionUser(req);
      if (!user) return json(res, 401, { error: "Unauthorized" });
      const countRes = await pool.query(
        `SELECT COUNT(*)::int AS cnt FROM trades WHERE member_id = $1 AND traded_at::date = (NOW() AT TIME ZONE 'UTC')::date`,
        [user.member_id]
      );
      if (user.role !== "admin" && (countRes.rows[0]?.cnt || 0) >= 3) {
        return json(res, 429, { error: "Daily trade cap reached (3/3)." });
      }
      const body = await readBody(req);
      const tradedAt = body.tradedAt ? new Date(body.tradedAt) : new Date();
      const inserted = await pool.query(
        `INSERT INTO trades (id, member_id, symbol, side, mindset, entry_price, exit_price, lot_size, pips, pnl, result, notes, traded_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
        [
          crypto.randomUUID(),
          user.member_id,
          String(body.symbol || "XAUUSD").toUpperCase(),
          body.side === "SELL" ? "SELL" : "BUY",
          String(body.mindset || "Calm / Disciplined"),
          body.entryPrice ? Number(body.entryPrice) : null,
          body.exitPrice ? Number(body.exitPrice) : null,
          Number(body.lotSize || 0.01),
          Number(body.pips || 0),
          Number(body.pnl || 0),
          body.result || (Number(body.pnl || 0) >= 0 ? "Win" : "Loss"),
          String(body.notes || "").slice(0, 400),
          Number.isNaN(tradedAt.getTime()) ? new Date() : tradedAt,
        ]
      );
      return json(res, 201, { trade: inserted.rows[0] });
    }

    if (req.method === "GET" && path === "/api/dca") {
      const user = await getSessionUser(req);
      if (!user) return json(res, 401, { error: "Unauthorized" });
      const rows = await pool.query("SELECT * FROM dca_lots WHERE member_id = $1 ORDER BY created_at DESC", [user.member_id]);
      return json(res, 200, { lots: rows.rows });
    }

    if (req.method === "POST" && path === "/api/dca") {
      const user = await getSessionUser(req);
      if (!user) return json(res, 401, { error: "Unauthorized" });
      const body = await readBody(req);
      const entry = Number(body.entryPrice || 0);
      const amount = Number(body.amountUsd || 0);
      const exitPct = Number(body.exitPct ?? 5.2);
      if (entry <= 0 || amount <= 0 || exitPct <= 0) {
        return json(res, 400, { error: "Valid asset, entry, amount, and exit % required." });
      }
      const inserted = await pool.query(
        `INSERT INTO dca_lots (id, member_id, asset, entry_price, amount_usd, exit_pct)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [crypto.randomUUID(), user.member_id, String(body.asset || "ETH").toUpperCase(), entry, amount, exitPct]
      );
      return json(res, 201, { lot: inserted.rows[0] });
    }

    if (req.method === "POST" && path === "/api/payments") {
      const user = await getSessionUser(req);
      if (!user) return json(res, 401, { error: "Unauthorized" });
      const body = await readBody(req);
      const txHash = String(body.txHash || "").trim();
      const planCode = body.planCode === "QUARTERLY" ? "QUARTERLY" : "YEARLY";
      if (!txHash) return json(res, 400, { error: "Transaction hash required." });

      const dup = await pool.query("SELECT 1 FROM payments WHERE LOWER(tx_hash) = LOWER($1) LIMIT 1", [txHash]);
      if (dup.rowCount > 0) return json(res, 409, { error: "Transaction hash already submitted." });

      const cfg = (await pool.query("SELECT * FROM app_config WHERE id = 1")).rows[0] || {};
      const amountUsd =
        planCode === "QUARTERLY"
          ? Number(cfg.quarterly_price_usd ?? 12)
          : Number(cfg.yearly_offer_price_usd ?? 12);

      const inserted = await pool.query(
        `INSERT INTO payments (id, member_id, email, plan_code, network, amount_usd, tx_hash, status)
         VALUES ($1,$2,$3,$4,'BNB Smart Chain (BEP20)',$5,$6,'UNDER_MANUAL_REVIEW') RETURNING *`,
        [crypto.randomUUID(), user.member_id, user.email, planCode, amountUsd, txHash]
      );
      return json(res, 201, { payment: inserted.rows[0] });
    }

    if (req.method === "GET" && path === "/api/admin/overview") {
      const user = await getSessionUser(req);
      if (!user || user.role !== "admin") return json(res, 403, { error: "Admin access required." });
      const [usersRes, paymentsRes, cfgRes] = await Promise.all([
        pool.query(`
          SELECT email, member_id, username, handle, role, plan, last_active_at, created_at,
                 GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - COALESCE(last_active_at, created_at))) / 86400))::int AS inactive_days
          FROM users ORDER BY created_at DESC
        `),
        pool.query("SELECT * FROM payments ORDER BY created_at DESC"),
        pool.query("SELECT * FROM app_config WHERE id = 1"),
      ]);
      const inactive120 = usersRes.rows.filter((u) => u.role === "member" && Number(u.inactive_days) >= 120);
      return json(res, 200, { users: usersRes.rows, inactive120, payments: paymentsRes.rows, config: cfgRes.rows[0] || null });
    }

    if (req.method === "POST" && path === "/api/admin/pricing") {
      const user = await getSessionUser(req);
      if (!user || user.role !== "admin") return json(res, 403, { error: "Admin access required." });
      const body = await readBody(req);
      const yearlyList = Number(body.yearlyListPriceUsd);
      const yearlyOffer = Number(body.yearlyOfferPriceUsd);
      const quarterlyRate = Number(body.quarterlyMonthlyRate ?? 4);
      if (yearlyList <= 0 || yearlyOffer <= 0 || quarterlyRate <= 0) return json(res, 400, { error: "Invalid pricing." });
      const updated = await pool.query(
        `UPDATE app_config
         SET yearly_list_price_usd = $1, yearly_offer_price_usd = $2,
             quarterly_monthly_rate = $3, quarterly_price_usd = $4, updated_at = NOW()
         WHERE id = 1 RETURNING *`,
        [yearlyList, yearlyOffer, quarterlyRate, Number((quarterlyRate * 3).toFixed(2))]
      );
      return json(res, 200, { config: updated.rows[0], yearlyDiscountPct: calcDiscountPct(yearlyList, yearlyOffer) });
    }

    if (req.method === "POST" && path === "/api/admin/payments/review") {
      const user = await getSessionUser(req);
      if (!user || user.role !== "admin") return json(res, 403, { error: "Admin access required." });
      const body = await readBody(req);
      const status = body.decision === "APPROVE" ? "APPROVED" : "REJECTED";
      const updated = await pool.query(
        `UPDATE payments SET status = $1, reviewed_by = $2, reviewed_at = NOW() WHERE id = $3 RETURNING *`,
        [status, user.email, body.paymentId]
      );
      if (updated.rowCount === 0) return json(res, 404, { error: "Payment not found." });
      if (status === "APPROVED") {
        await pool.query("UPDATE users SET plan = $1 WHERE email = $2", [
          updated.rows[0].plan_code === "QUARTERLY" ? "QUARTERLY_PRO" : "YEARLY_PRO",
          updated.rows[0].email,
        ]);
      }
      return json(res, 200, { payment: updated.rows[0] });
    }

    if (req.method === "POST" && path === "/api/admin/members/remove") {
      const user = await getSessionUser(req);
      if (!user || user.role !== "admin") return json(res, 403, { error: "Admin access required." });
      const body = await readBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      if (!email || email === user.email) return json(res, 400, { error: "Invalid member email." });
      await pool.query("DELETE FROM users WHERE email = $1 AND role = 'member'", [email]);
      await pool.query(
        "INSERT INTO audit_logs (id, actor, action, details) VALUES ($1, $2, 'REMOVED_INACTIVE_MEMBER', $3::jsonb)",
        [crypto.randomUUID(), user.email, JSON.stringify({ email })]
      );
      return json(res, 200, { ok: true });
    }

    return json(res, 404, { error: "Not found" });
  } catch (err) {
    console.error(err);
    return json(res, 500, { error: err.message || "Internal server error" });
  }
});

initDb().then(() => server.listen(PORT, () => console.log(`PARTH VISION server running on ${PORT}`)));
