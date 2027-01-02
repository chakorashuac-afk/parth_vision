/* LOCAL DEVELOPMENT MOCK of the Parth Vision API.
   This file is dev tooling only — it is NOT part of the shipped app
   (www/ contains no sample data) and must never be deployed.
   It mirrors the real API shapes from parth-vision-upgrade/server.js so
   the app can be developed and screenshot-tested offline.
   Usage:  npm run mock            (http://127.0.0.1:8799)
   Then open the app with ?api=http://127.0.0.1:8799
   Mock login: demo@parthvision.local / demo1234 (any password works). */
import { createServer } from "node:http";

const port = Number(process.env.MOCK_PORT || 8799);
const now = new Date();
const today = now.toISOString().slice(0, 10);
const ym = today.slice(0, 7);
const ago = (mins) => new Date(Date.now() - mins * 60000).toISOString();
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const me = { email: "demo@parthvision.local", member_id: "PV-101", username: "ashutosh",
  username_locked: false, handle: "@ashutosh", role: "member", plan: "ANNUAL_VISION",
  plan_expires_at: "2027-12-31T00:00:00Z", base_currency: "INR", country: "India",
  referral_code: "ASHUTOSH", created_at: "2026-12-29T00:00:00Z",
  display_name: "Ashutosh", bio: "Discipline over emotion.", profile_colour: "#2563eb" };

/* v5.16.0 profile/people shapes (publicProfileRow in server.js). */
const publicProfile = (u, isSelf = false) => ({
  memberId: u.memberId || u.member_id,
  displayName: u.displayName || u.display_name || u.username,
  username: u.username, handle: u.handle, bio: u.bio || "",
  profileColour: u.profileColour || u.profile_colour || "#2563eb",
  premium: u.premium ?? u.plan === "ANNUAL_VISION", admin: Boolean(u.admin),
  memberSince: u.memberSince || u.created_at || "2026-12-29T00:00:00Z", isSelf });
const peoplePool = [
  { memberId: "PV-102", username: "priya_trades", handle: "@priya_trades", premium: true,
    admin: false, displayName: "Priya", bio: "Risk first, journal always.",
    profileColour: "#ec4899", lastActiveAt: null },
  { memberId: "PV-103", username: "rohit_fx", handle: "@rohit_fx", premium: false,
    admin: false, displayName: "Rohit", bio: "Gold and EUR/USD, 1% risk.",
    profileColour: "#14b8a6", lastActiveAt: null },
  { memberId: "PV-104", username: "priya_sip", handle: "@priya_sip", premium: false,
    admin: false, displayName: "Priya S", bio: "SIP every month, no timing.",
    profileColour: "#f59e0b", lastActiveAt: null },
];

const tickerItems = [
  ["BTC", "Bitcoin", "crypto", 46552.2, -1.62, "Kraken"], ["ETH", "Ethereum", "crypto", 1494.75, -3.48, "Kraken"],
  ["SOL", "Solana", "crypto", 56.75, -3.12, "Kraken"], ["XRP", "XRP", "crypto", 0.7121, -2.34, "Kraken"],
  ["BNB", "BNB", "crypto", 444.29, -0.99, "Kraken"],
  ["EUR/USD", "EUR/USD", "forex", 1.0842, 0.08, "ECB daily reference"],
  ["GBP/USD", "GBP/USD", "forex", 1.2718, -0.12, "ECB daily reference"],
  ["USD/JPY", "USD/JPY", "forex", 155.31, 0.21, "ECB daily reference"],
  ["USD/INR", "USD/INR", "forex", 88.42, 0.05, "ECB daily reference"],
  ["XAU/USD", "Gold", "markets", 2912.4, 0.84, "Gold-API"],
  ["XAG/USD", "Silver", "markets", 33.18, 1.22, "Gold-API"],
  ["DXY", "US Dollar Index", "markets", 104.62, -0.18, "Calculated from ECB rates"],
].map(([symbol, name, group, price, changePct, source]) =>
  ({ symbol, name, group, price, changePct, source }));

const lessons = [
  { slug: "risk-management-and-position-size", title: "Risk Management and Position Size",
    category: "Trading Basics", difficulty: "Beginner", reading_minutes: 3,
    description: "How to decide how much to risk on one trade before you enter, so one loss cannot damage your whole account.",
    article: "What it is\nRisk management means deciding, before any trade, the maximum money you are willing to lose if the idea is wrong.\n\nHow it works\nFirst choose a risk percentage. Multiply account size by that percentage to get money risk. Then measure the distance from entry to stop loss.\n\nWorked example\nExample only: Account is $1,000 and risk is 1%, so money risk is $10.\n\nCommon mistakes\n- Risking a fixed lot size on every trade\n- Increasing size after a loss to recover quickly\n\nEducation only, not financial advice." },
  { slug: "sip-discipline", title: "SIP: Discipline Beats Timing", category: "Financial Knowledge",
    difficulty: "Beginner", reading_minutes: 4,
    description: "Why a fixed monthly SIP works for salary earners, and what returns you should honestly expect.",
    article: "What it is\nA Systematic Investment Plan invests a fixed amount every month.\n\nThe truth\nReturns are never guaranteed. Time in the market and consistency do the heavy lifting.\n\nEducation only, not financial advice." },
  { slug: "gold-and-dollar", title: "Gold and the Dollar: The Real Relationship", category: "Forex & Gold",
    difficulty: "Intermediate", reading_minutes: 5,
    description: "Why gold usually moves opposite the US dollar, and when that relationship breaks.",
    article: "How it works\nGold is priced in dollars, so a weaker dollar often supports gold.\n\nRisks and the truth\nCorrelations change during crises. Never trade one signal alone.\n\nEducation only, not financial advice." },
];

let trades = [
  { id: uuid(1), symbol: "BTCUSDT", side: "BUY", entry_price: 45200, exit_price: 46550, quantity: 0.02,
    lot_size: 0.02, pnl: 27, currency: "USD", result: "Win", risk_reward: "1:2.10",
    notes: "Pullback to support, plan followed.", traded_at: ago(60 * 26), market_type: "futures", is_favourite: true },
  { id: uuid(2), symbol: "XAUUSD", side: "SELL", entry_price: 2918, exit_price: 2931, quantity: 0.01,
    lot_size: 0.01, pnl: -13, currency: "USD", result: "Loss", risk_reward: "1:1.80",
    notes: "News spike hit stop loss. Risk was fixed.", traded_at: ago(60 * 50), market_type: "futures" },
  { id: uuid(3), symbol: "SOLUSDT", side: "BUY", entry_price: 48.2, exit_price: 56.75, quantity: 12,
    lot_size: 12, pnl: 102.6, currency: "USD", result: "Win", risk_reward: "",
    notes: "DCA lot 1 of 4.", traded_at: ago(60 * 24 * 6), market_type: "spot" },
];


/* Spot DCA holdings (v5.17.0 shape): one holding per coin, repeat buys
   merge with a weighted average price, sells book realised P/L against
   the average price and reduce the remaining quantity. */
const daysAgoDate = (d) => new Date(Date.now() - d * 86400000).toISOString().slice(0, 10);
let spotSeq = 700;
const spotHoldings = new Map();
const spotSymbol = (v) => {
  let sym = String(v || "").toUpperCase().replace(/[\s/_-]/g, "");
  for (const suffix of ["USDT", "USDC", "USD"]) {
    if (sym.length > suffix.length && sym.endsWith(suffix)) { sym = sym.slice(0, -suffix.length); break; }
  }
  return sym;
};
function spotBuy(symbol, quantity, price, date) {
  const sym = spotSymbol(symbol);
  let h = spotHoldings.get(sym);
  if (!h) {
    h = { symbol: sym, quantity: 0, averagePrice: 0, realisedPnl: 0, currency: "USD", history: [] };
    spotHoldings.set(sym, h);
  }
  const newQty = h.quantity + quantity;
  h.averagePrice = newQty > 0
    ? (h.quantity * h.averagePrice + quantity * price) / newQty : price;
  h.quantity = Math.round(newQty * 1e12) / 1e12;
  h.history.push({ id: uuid(spotSeq++), type: "buy", quantity, price, date, realisedPnl: null });
  return h;
}
function spotSell(symbol, quantity, price, date) {
  const h = spotHoldings.get(spotSymbol(symbol));
  const realisedPnl = (price - h.averagePrice) * quantity;
  h.quantity = Math.round(Math.max(0, h.quantity - quantity) * 1e12) / 1e12;
  h.realisedPnl += realisedPnl;
  h.history.push({ id: uuid(spotSeq++), type: "sell", quantity, price, date, realisedPnl });
  return { holding: h, realisedPnl };
}
spotBuy("BTC", 0.02, 42000, daysAgoDate(20));
spotBuy("BTC", 0.015, 44500, daysAgoDate(9));
spotBuy("ETH", 0.8, 1650, daysAgoDate(15));
spotBuy("ETH", 0.5, 1520, daysAgoDate(6));
spotBuy("SOL", 12, 48.2, daysAgoDate(18));
spotBuy("SOL", 8, 52.5, daysAgoDate(11));
spotSell("SOL", 5, 58, daysAgoDate(4));
const spotList = () => [...spotHoldings.values()];

let entries = [
  { id: uuid(11), persona: "sip", kind: "sip", title: "Index fund SIP", amount: 10000, currency: "INR",
    due_date: `${ym}-05`, data: {}, created_at: ago(60 * 24 * 20) },
  { id: uuid(12), persona: "sip", kind: "goal", title: "Emergency fund goal", amount: 200000, currency: "INR",
    due_date: null, data: {}, created_at: ago(60 * 24 * 18) },
  { id: uuid(13), persona: "emi", kind: "loan", title: "Home loan", amount: 2500000, currency: "INR",
    due_date: `${ym}-10`, data: { rate: 8.5, tenureMonths: 240, emi: 21696 }, created_at: ago(60 * 24 * 30) },
];

let expenses = {
  accounts: [{ id: uuid(21), bankName: "HDFC", purpose: "Salary", accountType: "Savings",
    last4: "4321", archived: false, currency: "INR", balance: 86420 }],
  items: [
    { id: uuid(22), accountId: uuid(21), kind: "income", category: "Income", amount: 75000,
      currency: "INR", date: `${ym}-01`, note: "Salary" },
    { id: uuid(23), accountId: uuid(21), kind: "expense", category: "Food", amount: 1450,
      currency: "INR", date: today, note: "Groceries" },
    { id: uuid(24), accountId: uuid(21), kind: "expense", category: "Travel", amount: 620,
      currency: "INR", date: today, note: "Metro + cab" },
    { id: uuid(25), accountId: uuid(21), kind: "expense", category: "Bills", amount: 2100,
      currency: "INR", date: `${ym}-03`, note: "Electricity" },
  ],
  budget: { currency: "INR", monthlyAmount: 30000 }, premium: true, limits: {}, expenseDays: {},
};

const rooms = [["trading", "Trading"], ["crypto", "Crypto"], ["forex", "Forex"], ["student", "Student"],
  ["salary", "Salary"], ["business", "Business"], ["general", "General"]]
  .map(([key, label], i) => ({ key, label, messages: 42 - i * 4 }));

const otherUser = { memberId: "PV-102", username: "priya_trades", handle: "@priya_trades",
  premium: true, admin: false, lastActiveAt: ago(12),
  displayName: "Priya", profileColour: "#ec4899" };
let conversations = [{ id: uuid(31), other: otherUser, lastMessage: "Journal mein risk fix kar liya, thank you!",
  lastMessageAt: ago(18), lastFromMe: false, unread: 2, blockedByMe: false, blocked: false }];

let dmMessages = [
  { id: uuid(32), memberId: "PV-102", username: "priya_trades", handle: "@priya_trades", premium: true,
    admin: false, body: "Hi! Your journal format is very clean. How do you decide position size?", deleted: false, createdAt: ago(95) },
  { id: uuid(33), memberId: "PV-101", username: "ashutosh", handle: "@ashutosh", premium: true,
    admin: false, body: "Risk first: 1% of account, then size from stop distance. System, not emotion.", deleted: false, createdAt: ago(80) },
  { id: uuid(34), memberId: "PV-102", username: "priya_trades", handle: "@priya_trades", premium: true,
    admin: false, body: "Journal mein risk fix kar liya, thank you!", deleted: false, createdAt: ago(18) },
];
let groupMessages = [
  { id: uuid(41), room: "trading", memberId: "PV-GUIDE", username: "Premium Mentor", handle: "@parthvision.pv",
    premium: false, admin: false, guide: true,
    body: "Today's question: what is your maximum risk on one trade, and how do you decide it before entry?",
    deleted: false, createdAt: ago(180) },
  { id: uuid(42), room: "trading", memberId: "PV-103", username: "rohit_fx", handle: "@rohit_fx",
    premium: false, admin: false, body: "1% fixed. Stop distance decides my lot size, never the other way.", deleted: false, createdAt: ago(140) },
  { id: uuid(43), room: "trading", memberId: "PV-102", username: "priya_trades", handle: "@priya_trades",
    premium: true, admin: false, body: "Same here. Journal proof: losses stayed small for 30 days.", deleted: false, createdAt: ago(90) },
];

const scheduleTasks = [
  { taskId: uuid(51), title: "Market analysis + journal review", category: "Trading", date: today,
    startTime: "08:30", endTime: "09:00", repeatRule: "daily", reminderMinutes: 15, notes: "", done: true },
  { taskId: uuid(52), title: "Upload today's reel + Short", category: "Content", date: today,
    startTime: "19:30", endTime: null, repeatRule: "daily", reminderMinutes: 15, notes: "", done: false },
  { taskId: uuid(53), title: "SIP + expenses weekly check", category: "Personal", date: today,
    startTime: "21:00", endTime: "21:30", repeatRule: "weekly", reminderMinutes: 15, notes: "", done: false },
];

const send = (res, status, data) => {
  res.writeHead(status, { "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization,x-auth-token" });
  res.end(JSON.stringify(data));
};

createServer(async (req, res) => {
  if (req.method === "OPTIONS") return send(res, 204, {});
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  let body = {};
  if (req.method !== "GET") {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    try { body = JSON.parse(Buffer.concat(chunks).toString() || "{}"); } catch { body = {}; }
  }
  const route = `${req.method} ${p}`;

  if (route === "GET /api/health") return send(res, 200, { ok: true, service: "parth-vision-mock", version: "mock" });
  if (route === "POST /api/auth/login" || route === "POST /api/auth/signup")
    return send(res, 200, { token: "mock-token", user: me });
  if (route === "GET /api/me") return send(res, 200, { user: me });
  /* v5.16.0: forgot (generic reply) + reset + handle check + profile/people */
  if (route === "POST /api/auth/forgot") return send(res, 200, { ok: true,
    message: "If an account matches, a password reset link has been prepared. "
      + "Check your email if email reset is enabled, or contact Parth Vision support "
      + "with your handle to get your reset link. The link works for 1 hour.",
    emailConfigured: false });
  if (route === "POST /api/auth/reset") {
    const token = String(body.token || body.code || "");
    const m = token.match(/[?&]reset=([0-9a-f]{64})/i);
    if (!/^[0-9a-f]{64}$/i.test(m ? m[1] : token.trim()))
      return send(res, 400, { error: "This reset link is invalid or has expired. Please request a new one." });
    if (String(body.newPassword || body.password || "").length < 8)
      return send(res, 400, { error: "New password must be between 8 and 128 characters." });
    return send(res, 200, { ok: true, message: "Password changed. Please log in with your new password." });
  }
  if (req.method === "GET" && (p === "/api/auth/handle-available" || p === "/api/profile/handle-available")) {
    const name = String(url.searchParams.get("handle") || "").replace(/^@/, "").toLowerCase();
    const handle = `@${name}`;
    if (!/^[a-z][a-z0-9_]{2,29}$/.test(name))
      return send(res, 200, { handle, valid: false, available: false,
        reason: "Use 3-30 characters: start with a letter, then letters, numbers or underscore." });
    if (name === me.username)
      return send(res, 200, { handle, valid: true, available: true, reason: "This is your current handle." });
    const taken = peoplePool.some((u) => u.username === name);
    return send(res, 200, { handle, valid: true, available: !taken,
      reason: taken ? "That handle is already taken." : "Handle is available." });
  }
  if (route === "GET /api/profile") return send(res, 200, { profile: {
    ...publicProfile(me, true), email: me.email,
    usernameLocked: me.username_locked, plan: me.plan,
    baseCurrency: me.base_currency, country: me.country } });
  if (route === "PUT /api/profile" || route === "POST /api/profile") {
    if (body.display_name !== undefined || body.displayName !== undefined)
      me.display_name = String(body.display_name ?? body.displayName).slice(0, 60);
    if (body.bio !== undefined) me.bio = String(body.bio).slice(0, 280);
    const colour = body.profile_colour ?? body.profileColour;
    if (colour !== undefined) {
      if (!["#2563eb","#0ea5e9","#14b8a6","#22c55e","#eab308","#f59e0b","#ef4444","#ec4899","#a855f7","#64748b"].includes(colour))
        return send(res, 400, { error: "Please choose a profile colour from the list." });
      me.profile_colour = colour;
    }
    if (body.handle) {
      const name = String(body.handle).replace(/^@/, "").toLowerCase();
      if (me.username_locked && name !== me.username)
        return send(res, 409, { error: "Your username is permanently locked, so the handle cannot change." });
      if (peoplePool.some((u) => u.username === name))
        return send(res, 409, { error: "That handle is already taken." });
      me.username = name; me.handle = `@${name}`;
    }
    return send(res, 200, { profile: { ...publicProfile(me, true), email: me.email,
      usernameLocked: me.username_locked, plan: me.plan }, user: me });
  }
  if (route === "GET /api/people/search") {
    const q = (url.searchParams.get("q") || "").trim().toLowerCase().replace(/^@/, "");
    if (q.length < 2) return send(res, 200, { people: [] });
    const all = [publicProfile(me, true), ...peoplePool.map((u) => publicProfile(u))];
    return send(res, 200, { people: all.filter((u) =>
      u.displayName.toLowerCase().includes(q) || u.username.includes(q)
      || u.handle.toLowerCase().includes(q)) });
  }
  if (req.method === "GET" && /^\/api\/people\/[^/]+$/.test(p)) {
    const name = decodeURIComponent(p.split("/").pop()).replace(/^@/, "").toLowerCase();
    if (name === me.username) return send(res, 200, { profile: publicProfile(me, true) });
    const found = peoplePool.find((u) => u.username === name);
    return found ? send(res, 200, { profile: publicProfile(found) })
      : send(res, 404, { error: "Member not found." });
  }
  if (route === "POST /api/account/password") return send(res, 200, { ok: true });
  if (route === "POST /api/account/settings") return send(res, 200, { settings: { base_currency: body.baseCurrency, country: body.country } });
  if (route === "POST /api/account/lock-username") {
    me.username = body.username; me.username_locked = true;
    return send(res, 200, { username: me.username, username_locked: true });
  }
  if (route === "GET /api/market/ticker")
    return send(res, 200, { updatedAt: new Date().toISOString(), items: tickerItems,
      note: "Crypto updates via Kraken. Forex uses ECB daily reference rates. Gold and silver via Gold-API. Prices are never invented. (mock data)" });
  if (route === "GET /api/learn") return send(res, 200, { lessons });
  if (route === "GET /api/summary") return send(res, 200, {
    entries: [
      { persona: "sip", kind: "sip", currency: "INR", count: 1, total: 10000 },
      { persona: "emi", kind: "loan", currency: "INR", count: 1, total: 2500000 },
    ],
    trades: { count: trades.length, pnl: trades.reduce((a, t) => a + t.pnl, 0) }, plan: me.plan });
  if (route === "GET /api/trades") {
    const mt = url.searchParams.get("marketType");
    return send(res, 200, { trades: mt ? trades.filter((t) => t.market_type === mt) : trades });
  }
  if (route === "POST /api/trades") {
    const sign = body.side === "SELL" ? -1 : 1;
    const pnl = body.entryPrice && body.exitPrice && body.quantity
      ? (Number(body.exitPrice) - Number(body.entryPrice)) * sign * Number(body.quantity) : 0;
    const trade = { id: uuid(100 + trades.length), symbol: body.symbol, side: body.side,
      entry_price: body.entryPrice, exit_price: body.exitPrice, quantity: body.quantity,
      lot_size: body.quantity, pnl, currency: body.currency || "USD",
      result: pnl > 0 ? "Win" : pnl < 0 ? "Loss" : "Breakeven", risk_reward: "",
      notes: body.notes || "", traded_at: body.tradedAt || new Date().toISOString(),
      market_type: body.marketType || "futures" };
    trades = [trade, ...trades];
    return send(res, 201, { trade, calculation: { autoPnl: pnl } });
  }
  if (req.method === "DELETE" && p.startsWith("/api/trades/")) {
    trades = trades.filter((t) => t.id !== p.split("/").pop());
    return send(res, 200, { ok: true });
  }

  if (route === "GET /api/spot-holdings")
    return send(res, 200, { holdings: spotList() });
  if (route === "POST /api/spot-holdings/buy") {
    const symbol = spotSymbol(body.symbol);
    const quantity = Number(body.quantity), price = Number(body.price);
    if (!symbol) return send(res, 400, { error: "Coin symbol is required." });
    if (!(quantity > 0)) return send(res, 400, { error: "Quantity must be above 0." });
    if (!(price > 0)) return send(res, 400, { error: "Buy price must be above 0." });
    const holding = spotBuy(symbol, quantity, price, body.date || today);
    return send(res, 201, { ok: true, holding, holdings: spotList() });
  }
  if (route === "POST /api/spot-holdings/sell") {
    const symbol = spotSymbol(body.symbol);
    const quantity = Number(body.quantity), price = Number(body.price);
    const held = spotHoldings.get(symbol);
    if (!held || held.quantity <= 0)
      return send(res, 400, { error: `You do not hold any ${symbol || "coin"} to sell.` });
    if (!(quantity > 0)) return send(res, 400, { error: "Quantity must be above 0." });
    if (quantity > held.quantity + 1e-9)
      return send(res, 400, { error: `You hold only ${held.quantity} ${symbol}. Enter a quantity up to ${held.quantity}.` });
    if (!(price > 0)) return send(res, 400, { error: "Sell price must be above 0." });
    const { holding, realisedPnl } = spotSell(symbol, quantity, price, body.date || today);
    return send(res, 200, { ok: true, holding, realisedPnl, holdings: spotList() });
  }
  if (route === "GET /api/entries") {
    const persona = url.searchParams.get("persona");
    return send(res, 200, { entries: entries.filter((e) => e.persona === persona) });
  }
  if (route === "POST /api/entries") {
    const entry = { id: uuid(200 + entries.length), ...body, due_date: body.dueDate,
      created_at: new Date().toISOString() };
    entries = [entry, ...entries];
    return send(res, 201, { entry });
  }
  if (req.method === "DELETE" && p.startsWith("/api/entries/")) {
    entries = entries.filter((e) => e.id !== p.split("/").pop());
    return send(res, 200, { ok: true });
  }
  if (route === "GET /api/expenses") return send(res, 200, expenses);
  if (route === "POST /api/expenses") {
    const item = { id: uuid(300 + expenses.items.length), accountId: body.accountId,
      kind: body.kind, category: body.kind === "income" ? "Income" : body.category,
      amount: body.amount, currency: body.currency, date: body.date, note: body.note || "" };
    expenses.items = [item, ...expenses.items];
    const acc = expenses.accounts.find((a) => a.id === body.accountId);
    if (acc) acc.balance += body.kind === "income" ? body.amount : -body.amount;
    return send(res, 201, { item, warning: null,
      accountBalance: acc ? { accountId: acc.id, label: acc.bankName, balance: acc.balance, currency: acc.currency } : null,
      ...expenses });
  }
  if (req.method === "DELETE" && p.startsWith("/api/expenses/")) {
    expenses.items = expenses.items.filter((i) => i.id !== p.split("/").pop());
    return send(res, 200, { ok: true, ...expenses });
  }
  if (route === "POST /api/expenses/accounts") {
    const account = { id: uuid(400 + expenses.accounts.length), ...body, archived: false };
    expenses.accounts.push(account);
    return send(res, 201, { account, ...expenses });
  }
  if (route === "POST /api/expenses/budget") {
    expenses.budget = { currency: body.currency, monthlyAmount: body.monthlyAmount };
    return send(res, 200, { ok: true, ...expenses });
  }
  if (route === "GET /api/schedule") {
    const from = url.searchParams.get("from");
    return send(res, 200, { tasks: [], occurrences: from === today ? scheduleTasks : [] });
  }
  if (route === "POST /api/schedule/tasks") return send(res, 201, { tasks: [], task: body });
  if (route === "POST /api/schedule/done") {
    const t = scheduleTasks.find((x) => x.taskId === body.taskId);
    if (t) t.done = body.done !== false;
    return send(res, 200, { ok: true, done: body.done !== false });
  }
  if (req.method === "DELETE" && p.startsWith("/api/schedule/tasks/")) return send(res, 200, { ok: true });

  if (route === "GET /api/chat/bootstrap") return send(res, 200, {
    settings: { enabled: true }, rooms, conversations,
    unreadTotal: conversations.reduce((a, c) => a + c.unread, 0),
    wordLimit: 51, premium: true, admin: false, mutedUntil: null, blocked: false,
    retentionNote: "Messages reset every month. Only the last day of the previous month carries over." });
  if (route === "GET /api/chat/users") {
    const q = (url.searchParams.get("q") || "").toLowerCase();
    const pool = [{ ...otherUser },
      ...peoplePool.slice(1).map((u) => ({ ...u, lastActiveAt: ago(50) }))];
    return send(res, 200, { users: pool.filter((u) => u.username.includes(q)).map((u) => ({ ...u, blocked: false })) });
  }
  if (route === "POST /api/chat/conversations")
    return send(res, 200, { conversation: conversations[0] });
  if (req.method === "GET" && /^\/api\/chat\/conversations\/[^/]+\/messages$/.test(p)) {
    const after = url.searchParams.get("after");
    return send(res, 200, { messages: after ? dmMessages.filter((m) => m.createdAt > after) : dmMessages,
      hasMore: false, wordLimit: 51, premium: true });
  }
  if (req.method === "POST" && /^\/api\/chat\/conversations\/[^/]+\/messages$/.test(p)) {
    const message = { id: uuid(500 + dmMessages.length), memberId: me.member_id, username: me.username,
      handle: me.handle, premium: true, admin: false, body: body.body, deleted: false,
      createdAt: new Date().toISOString() };
    dmMessages.push(message);
    return send(res, 201, { message });
  }
  if (route === "GET /api/chat/group/messages") {
    const after = url.searchParams.get("after");
    return send(res, 200, { room: url.searchParams.get("room") || "general",
      messages: after ? groupMessages.filter((m) => m.createdAt > after) : groupMessages,
      hasMore: false, wordLimit: 51, premium: true });
  }
  if (route === "POST /api/chat/group/messages") {
    const message = { id: uuid(600 + groupMessages.length), room: body.room, memberId: me.member_id,
      username: me.username, handle: me.handle, premium: true, admin: false, body: body.body,
      deleted: false, createdAt: new Date().toISOString() };
    groupMessages.push(message);
    return send(res, 201, { message });
  }
  if (req.method === "DELETE" && p.startsWith("/api/chat/")) return send(res, 200, { ok: true });
  if (req.method === "POST" && /\/api\/chat\/users\/[^/]+\/(block|report)$/.test(p))
    return send(res, 200, { ok: true, blocked: body.blocked !== false });

  return send(res, 404, { error: "Not found (mock)." });
}).listen(port, "127.0.0.1", () =>
  console.log(`Parth Vision MOCK api (dev only): http://127.0.0.1:${port}`));
