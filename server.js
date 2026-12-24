const http = require("http");
const crypto = require("crypto");

const PORT = process.env.PORT || 4000;
const TRIAL_DAYS = 34;
const DAILY_TRADE_CAP = 3;

const db = {
  config: {
    proPriceUsd: 15,
    network: "BNB Smart Chain (BEP20)",
    token: "USDT",
  },
  users: new Map(), // email -> user
  sessions: new Map(), // token -> email
  trades: [],
  payments: [],
  auditLogs: [],
  nextMemberSeq: 10001,
};

function json(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  });
  res.end(JSON.stringify(payload));
}

function logAudit(actor, action, details) {
  db.auditLogs.push({
    id: crypto.randomUUID(),
    actor,
    action,
    details,
    at: new Date().toISOString(),
  });
}

function getSessionUser(req) {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : null;
  if (!token) return null;
  const email = db.sessions.get(token);
  return email ? db.users.get(email) || null : null;
}

function computeTrialDaysLeft(user) {
  const elapsedMs = Date.now() - user.trialStartedAt;
  const elapsedDays = Math.floor(elapsedMs / (1000 * 60 * 60 * 24));
  return Math.max(0, TRIAL_DAYS - elapsedDays);
}

function syncPlanState(user) {
  if (user.role === "admin") return user;
  if (user.plan === "PRO_ACTIVE") return user;
  const daysLeft = computeTrialDaysLeft(user);
  user.trialDaysLeft = daysLeft;
  user.plan = daysLeft > 0 ? "PRO_TRIAL" : "STANDARD";
  return user;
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

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") return json(res, 204, {});

  const url = new URL(req.url, `http://localhost:${PORT}`);
  const path = url.pathname;

  try {
    // Public config
    if (req.method === "GET" && path === "/api/config") {
      return json(res, 200, { config: db.config });
    }

    // Auth / Login / Signup
    if (req.method === "POST" && path === "/api/auth/login") {
      const { email, handle } = await readBody(req);
      if (!email || !email.includes("@")) return json(res, 400, { error: "Valid email required" });

      const normalized = email.toLowerCase();
      const isAdmin = handle === "@ashutoshadmin" || normalized === "ashuchakor.ca@gmail.com" && handle === "@ashutoshadmin";

      let user = db.users.get(normalized);
      if (!user) {
        user = {
          email: normalized,
          memberId: isAdmin ? "PV-ADMIN" : `PV-${db.nextMemberSeq++}`,
          role: isAdmin ? "admin" : "member",
          trialStartedAt: Date.now(),
          trialDaysLeft: TRIAL_DAYS,
          plan: isAdmin ? "ADMIN" : "PRO_TRIAL",
        };
        db.users.set(normalized, user);
        logAudit(normalized, "USER_REGISTERED", { memberId: user.memberId, role: user.role });
      } else if (isAdmin) {
        user.role = "admin";
        user.plan = "ADMIN";
      }

      syncPlanState(user);
      const token = crypto.randomBytes(24).toString("hex");
      db.sessions.set(token, normalized);

      return json(res, 200, { token, user, config: db.config });
    }

    const user = getSessionUser(req);
    if (!user) return json(res, 401, { error: "Unauthorized" });
    syncPlanState(user);

    // Simulate Day 35 trial expiration for prototype testing
    if (req.method === "POST" && path === "/api/membership/simulate-day35") {
      if (user.role === "admin") return json(res, 400, { error: "Admin does not use trial" });
      user.trialStartedAt = Date.now() - (TRIAL_DAYS + 1) * 24 * 60 * 60 * 1000;
      user.plan = "STANDARD";
      user.trialDaysLeft = 0;
      return json(res, 200, { user });
    }

    // Member trades (owner-isolated)
    if (req.method === "GET" && path === "/api/trades") {
      const userTrades = db.trades.filter((t) => t.memberId === user.memberId);
      return json(res, 200, { trades: userTrades });
    }

    if (req.method === "POST" && path === "/api/trades") {
      const { symbol, side, lotSize, pnl } = await readBody(req);
      const todayKey = new Date().toISOString().slice(0, 10);
      const todayCount = db.trades.filter(
        (t) => t.memberId === user.memberId && t.createdAt.slice(0, 10) === todayKey
      ).length;

      if (todayCount >= DAILY_TRADE_CAP) {
        return json(res, 429, { error: `Daily discipline cap reached (${DAILY_TRADE_CAP} trades/day)` });
      }

      const trade = {
        id: crypto.randomUUID(),
        memberId: user.memberId,
        symbol: String(symbol || "").toUpperCase(),
        side: side === "SELL" ? "SELL" : "BUY",
        lotSize: Number(lotSize) || 0,
        pnl: Number(pnl) || 0,
        createdAt: new Date().toISOString(),
      };
      db.trades.push(trade);
      return json(res, 201, { trade });
    }

    // USDT BEP20 payment submission (never auto-activates Pro)
    if (req.method === "POST" && path === "/api/payments/bep20") {
      const { txHash } = await readBody(req);
      if (!txHash || txHash.length < 10) {
        return json(res, 400, { error: "Valid BEP20 transaction hash required" });
      }
      const payment = {
        id: crypto.randomUUID(),
        memberId: user.memberId,
        email: user.email,
        network: db.config.network,
        amountUsd: db.config.proPriceUsd,
        txHash,
        status: "UNDER_MANUAL_REVIEW",
        createdAt: new Date().toISOString(),
      };
      db.payments.push(payment);
      logAudit(user.email, "PAYMENT_SUBMITTED", { paymentId: payment.id, txHash });
      return json(res, 201, {
        payment,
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
        const previous = db.config.proPriceUsd;
        db.config.proPriceUsd = price;
        logAudit(user.email, "PRO_PRICE_UPDATED", { previous, next: price });
        return json(res, 200, { config: db.config });
      }

      if (req.method === "GET" && path === "/api/admin/payments") {
        return json(res, 200, { payments: db.payments });
      }

      const match = path.match(/^\/api\/admin\/payments\/([^/]+)\/review$/);
      if (req.method === "POST" && match) {
        const payment = db.payments.find((p) => p.id === match[1]);
        if (!payment) return json(res, 404, { error: "Payment not found" });
        const { decision } = await readBody(req);
        payment.status = decision === "APPROVED" ? "SUCCESSFUL" : "FAILED";
        payment.reviewedBy = user.email;
        payment.reviewedAt = new Date().toISOString();

        if (decision === "APPROVED") {
          const targetUser = db.users.get(payment.email);
          if (targetUser) targetUser.plan = "PRO_ACTIVE";
        }
        logAudit(user.email, "PAYMENT_REVIEWED", { paymentId: payment.id, status: payment.status });
        return json(res, 200, { payment });
      }
    }

    return json(res, 404, { error: "Not found" });
  } catch (err) {
    return json(res, 500, { error: err.message || "Server error" });
  }
});

server.listen(PORT, () => {
  console.log(`PARTH VISION server running on http://localhost:${PORT}`);
});

