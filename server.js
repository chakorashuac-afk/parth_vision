require("dotenv").config();
const http = require("http");
const crypto = require("crypto");
const { Pool } = require("pg");

const PORT = process.env.PORT || 4000;
const TRIAL_DAYS = 34;
const DAILY_TRADE_CAP = 3;

if (!process.env.DATABASE_URL) {
  console.error("ERROR: DATABASE_URL is missing in .env");
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }, // Required for Neon serverless Postgres
});

function json(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  });
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1e6) reject(new Error("Payload too large"));
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
  });
}

// Create tables automatically on startup
async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_config (
      id INT PRIMARY KEY DEFAULT 1,
      pro_price_usd NUMERIC(10, 2) NOT NULL DEFAULT 15,
      network TEXT NOT NULL DEFAULT 'BNB Smart Chain (BEP20)',
      token TEXT NOT NULL DEFAULT 'USDT',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    INSERT INTO app_config (id, pro_price_usd)
    VALUES (1, 15)
    ON CONFLICT (id) DO NOTHING;

    CREATE TABLE IF NOT EXISTS users (
      email TEXT PRIMARY KEY,
      member_id TEXT UNIQUE NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      plan TEXT NOT NULL DEFAULT 'PRO_TRIAL',
      trial_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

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
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS payments (
      id UUID PRIMARY KEY,
      member_id TEXT NOT NULL,
      email TEXT NOT NULL,
      network TEXT NOT NULL,
      amount_usd NUMERIC(10, 2) NOT NULL,
      tx_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'UNDER_MANUAL_REVIEW',
      reviewed_by TEXT,
      reviewed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id UUID PRIMARY KEY,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      details JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  console.log("PostgreSQL schema verified.");
}

async function getConfig() {
  const { rows } = await pool.query("SELECT pro_price_usd, network, token FROM app_config WHERE id = 1");
  const row = rows[0];
  return {
    proPriceUsd: Number(row.pro_price_usd),
    network: row.network,
    token: row.token,
  };
}

async function logAudit(actor, action, details) {
  await pool.query(
    "INSERT INTO audit_logs (id, actor, action, details) VALUES ($1, $2, $3, $4)",
    [crypto.randomUUID(), actor, action, JSON.stringify(details || {})]
  );
}

function formatUser(row) {
  if (!row) return null;
  const elapsedMs = Date.now() - new Date(row.trial_started_at).getTime();
  const elapsedDays = Math.floor(elapsedMs / (1000 * 60 * 60 * 24));
  const trialDaysLeft = Math.max(0, TRIAL_DAYS - elapsedDays);

  let plan = row.plan;
  if (row.role !== "admin" && plan !== "PRO_ACTIVE") {
    plan = trialDaysLeft > 0 ? "PRO_TRIAL" : "STANDARD";
  }

  return {
    email: row.email,
    memberId: row.member_id,
    role: row.role,
    plan,
    trialDaysLeft,
    trialStartedAt: row.trial_started_at,
  };
}

async function getSessionUser(req) {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : null;
  if (!token) return null;

  const { rows } = await pool.query(
    `SELECT u.* FROM sessions s
     JOIN users u ON u.email = s.email
     WHERE s.token = $1`,
    [token]
  );
  return rows[0] ? formatUser(rows[0]) : null;
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") return json(res, 204, {});

  const url = new URL(req.url, `http://localhost:${PORT}`);
  const path = url.pathname;

  try {
    // Public config
    if (req.method === "GET" && path === "/api/config") {
      const config = await getConfig();
      return json(res, 200, { config });
    }

    // Login / Signup
    if (req.method === "POST" && path === "/api/auth/login") {
      const { email, handle } = await readBody(req);
      if (!email || !email.includes("@")) {
        return json(res, 400, { error: "Valid email required" });
      }

      const normalized = email.trim().toLowerCase();
      const isAdmin = handle === "@ashutoshadmin";

      let { rows } = await pool.query("SELECT * FROM users WHERE email = $1", [normalized]);
      let userRow = rows[0];

      if (!userRow) {
        const countRes = await pool.query("SELECT COUNT(*)::int AS cnt FROM users");
        const memberId = isAdmin ? "PV-ADMIN" : `PV-${10001 + countRes.rows[0].cnt}`;
        const role = isAdmin ? "admin" : "member";
        const plan = isAdmin ? "ADMIN" : "PRO_TRIAL";

        const insertRes = await pool.query(
          `INSERT INTO users (email, member_id, role, plan)
           VALUES ($1, $2, $3, $4)
           RETURNING *`,
          [normalized, memberId, role, plan]
        );
        userRow = insertRes.rows[0];
        await logAudit(normalized, "USER_REGISTERED", { memberId, role });
      } else if (isAdmin && userRow.role !== "admin") {
        const updateRes = await pool.query(
          "UPDATE users SET role = 'admin', plan = 'ADMIN' WHERE email = $1 RETURNING *",
          [normalized]
        );
        userRow = updateRes.rows[0];
      }

      const token = crypto.randomBytes(24).toString("hex");
      await pool.query("INSERT INTO sessions (token, email) VALUES ($1, $2)", [token, normalized]);

      const config = await getConfig();
      return json(res, 200, { token, user: formatUser(userRow), config });
    }

    const user = await getSessionUser(req);
    if (!user) return json(res, 401, { error: "Unauthorized" });

    // Simulate Day 35 trial expiration (for testing)
    if (req.method === "POST" && path === "/api/membership/simulate-day35") {
      if (user.role === "admin") return json(res, 400, { error: "Admin does not use trial" });
      const { rows } = await pool.query(
        `UPDATE users
         SET trial_started_at = NOW() - INTERVAL '35 days', plan = 'STANDARD'
         WHERE email = $1
         RETURNING *`,
        [user.email]
      );
      return json(res, 200, { user: formatUser(rows[0]) });
    }

    // Member trades (GET)
    if (req.method === "GET" && path === "/api/trades") {
      const { rows } = await pool.query(
        `SELECT id, member_id AS "memberId", symbol, side,
                lot_size::float AS "lotSize", pnl::float AS pnl,
                created_at AS "createdAt"
         FROM trades
         WHERE member_id = $1
         ORDER BY created_at DESC`,
        [user.memberId]
      );
      return json(res, 200, { trades: rows });
    }

    // Member trades (POST with 3 trades/day guardrail)
    if (req.method === "POST" && path === "/api/trades") {
      const { symbol, side, lotSize, pnl } = await readBody(req);
      const countRes = await pool.query(
        `SELECT COUNT(*)::int AS cnt
         FROM trades
         WHERE member_id = $1 AND created_at::date = CURRENT_DATE`,
        [user.memberId]
      );

      if (countRes.rows[0].cnt >= DAILY_TRADE_CAP) {
        return json(res, 429, { error: `Daily discipline cap reached (${DAILY_TRADE_CAP} trades/day)` });
      }

      const { rows } = await pool.query(
        `INSERT INTO trades (id, member_id, symbol, side, lot_size, pnl)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, member_id AS "memberId", symbol, side,
                   lot_size::float AS "lotSize", pnl::float AS pnl,
                   created_at AS "createdAt"`,
        [
          crypto.randomUUID(),
          user.memberId,
          String(symbol || "").toUpperCase(),
          side === "SELL" ? "SELL" : "BUY",
          Number(lotSize) || 0,
          Number(pnl) || 0,
        ]
      );
      return json(res, 201, { trade: rows[0] });
    }

    // USDT BEP20 payment submission (manual review only)
    if (req.method === "POST" && path === "/api/payments/bep20") {
      const { txHash } = await readBody(req);
      if (!txHash || txHash.length < 10) {
        return json(res, 400, { error: "Valid BEP20 transaction hash required" });
      }
      const config = await getConfig();
      const paymentId = crypto.randomUUID();
      const { rows } = await pool.query(
        `INSERT INTO payments (id, member_id, email, network, amount_usd, tx_hash, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'UNDER_MANUAL_REVIEW')
         RETURNING id, member_id AS "memberId", email, network,
                   amount_usd::float AS "amountUsd", tx_hash AS "txHash",
                   status, created_at AS "createdAt"`,
        [paymentId, user.memberId, user.email, config.network, config.proPriceUsd, txHash]
      );
      await logAudit(user.email, "PAYMENT_SUBMITTED", { paymentId, txHash });
      return json(res, 201, {
        payment: rows[0],
        message: "Payment recorded as Under Manual Review. Pro activates only after Admin verification.",
      });
    }

    // Admin-only routes
    if (path.startsWith("/api/admin/")) {
      if (user.role !== "admin") return json(res, 403, { error: "Admin access required" });

      if (req.method === "POST" && path === "/api/admin/config") {
        const { proPriceUsd } = await readBody(req);
        const price = Number(proPriceUsd);
        if (!Number.isFinite(price) || price <= 0) {
          return json(res, 400, { error: "Invalid Pro price" });
        }
        const prev = await getConfig();
        await pool.query(
          "UPDATE app_config SET pro_price_usd = $1, updated_at = NOW() WHERE id = 1",
          [price]
        );
        await logAudit(user.email, "PRO_PRICE_UPDATED", { previous: prev.proPriceUsd, next: price });
        const config = await getConfig();
        return json(res, 200, { config });
      }

      if (req.method === "GET" && path === "/api/admin/payments") {
        const { rows } = await pool.query(
          `SELECT id, member_id AS "memberId", email, network,
                  amount_usd::float AS "amountUsd", tx_hash AS "txHash",
                  status, created_at AS "createdAt"
           FROM payments
           ORDER BY created_at DESC`
        );
        return json(res, 200, { payments: rows });
      }

      const match = path.match(/^\/api\/admin\/payments\/([^/]+)\/review$/);
      if (req.method === "POST" && match) {
        const paymentId = match[1];
        const { decision } = await readBody(req);
        const status = decision === "APPROVED" ? "SUCCESSFUL" : "FAILED";

        const { rows } = await pool.query(
          `UPDATE payments
           SET status = $1, reviewed_by = $2, reviewed_at = NOW()
           WHERE id = $3
           RETURNING *`,
          [status, user.email, paymentId]
        );
        if (!rows[0]) return json(res, 404, { error: "Payment not found" });

        if (status === "SUCCESSFUL") {
          await pool.query("UPDATE users SET plan = 'PRO_ACTIVE' WHERE email = $1", [rows[0].email]);
        }
        await logAudit(user.email, "PAYMENT_REVIEWED", { paymentId, status });
        return json(res, 200, { payment: rows[0] });
      }
    }

    return json(res, 404, { error: "Not found" });
  } catch (err) {
    console.error(err);
    return json(res, 500, { error: err.message || "Server error" });
  }
});

initDB()
  .then(() => {
    server.listen(PORT, () => {
      console.log(`PARTH VISION server running on http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error("Failed to initialize database:", err);
    process.exit(1);
  });
