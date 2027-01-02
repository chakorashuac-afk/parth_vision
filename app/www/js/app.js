/* Parth Vision mobile app — native tab UI (Home / Markets / Chat / Learn /
   Profile) with push screens for Journal, SIP, EMI, Expenses, Schedule,
   chat threads and public profiles. Same backend + same account as the
   website. Text only: no photo upload, no recording (audio calling stays
   on the website for now). */
import { apiBase, setApiBase, DEFAULT_API_BASE, APP_VERSION } from "./config.js";
import { api, session, setUnauthorizedHandler, Auth, Profile, People, Markets, Learn, Home, Journal, SpotHoldings, Entries, Expenses, Schedule, Chat } from "./api.js";
import { esc, num, money, signedMoney, price, pct, fmtDate, fmtTime, timeAgo, todayStr, wordCount,
  colourFor, avatarHtml, icon, toast, openSheet, closeSheet,
  loadingHtml, emptyHtml, errorHtml, field, val, withBusy } from "./ui.js";

const appEl = document.getElementById("app");
const params = new URLSearchParams(location.search);

const state = {
  tab: ["home", "markets", "chat", "learn", "profile"].includes(params.get("tab")) ? params.get("tab") : "home",
  authMode: ["login", "signup", "forgot"].includes(params.get("auth")) ? params.get("auth") : "login",
  guest: params.get("guest") === "1",
  user: session.user,
  profile: null,       // server profile (GET /api/profile, backend v5.16.0)
  unread: 0,
  stack: [],           // {el, cleanup}
  tickerCache: null,
};

/* Profile (display name / bio / colour / handle) lives on the server since
   backend v5.16.0 (GET/PUT /api/profile) and syncs with the website. The
   on-device copy below is only a cache for instant paint/offline, and the
   fallback if the app is pointed at an older server without the route. */
/* The server only accepts these profile colours (PROFILE_COLOURS in
   server.js) — the swatches must come from this list, not the UI palette. */
const SERVER_PROFILE_COLOURS = ["#2563eb", "#0ea5e9", "#14b8a6", "#22c55e", "#eab308",
  "#f59e0b", "#ef4444", "#ec4899", "#a855f7", "#64748b"];
function localProfile() {
  const id = state.user?.member_id || "guest";
  try { return JSON.parse(localStorage.getItem(`pv_profile_${id}`) || "{}"); } catch { return {}; }
}
function saveLocalProfile(p) {
  const id = state.user?.member_id || "guest";
  try { localStorage.setItem(`pv_profile_${id}`, JSON.stringify(p)); } catch { /* ignore */ }
}
const displayName = () => state.profile?.displayName || state.user?.display_name ||
  localProfile().displayName || state.user?.username ||
  String(state.user?.handle || "Member").replace(/^@/, "");
const myBio = () => state.profile?.bio ?? state.user?.bio ?? localProfile().bio ?? "";
const myColour = () => state.profile?.profileColour || state.user?.profile_colour ||
  localProfile().colour || colourFor(state.user?.username || displayName());

/* Merge a server profile into state + the cached user, and refresh the
   on-device cache. Returns true when something visibly changed. */
function applyProfile(profile) {
  if (!profile) return false;
  const before = JSON.stringify(state.profile || {});
  state.profile = profile;
  if (state.user) {
    state.user = { ...state.user,
      username: profile.username || state.user.username,
      handle: profile.handle || state.user.handle,
      display_name: profile.displayName, bio: profile.bio,
      profile_colour: profile.profileColour,
      ...(profile.email ? { email: profile.email } : {}),
      ...(profile.usernameLocked !== undefined
        ? { username_locked: profile.usernameLocked } : {}),
      ...(profile.baseCurrency ? { base_currency: profile.baseCurrency } : {}),
      ...(profile.country ? { country: profile.country } : {}),
      ...(profile.plan ? { plan: profile.plan } : {}) };
    session.save(null, state.user);
  }
  saveLocalProfile({ displayName: profile.displayName || "", bio: profile.bio || "",
    colour: profile.profileColour || "" });
  return JSON.stringify(profile) !== before;
}
let profileBusy = false, profileFetchedAt = 0;
async function refreshProfile(rerender = false, force = false) {
  if (!session.loggedIn || profileBusy) return;
  if (!force && Date.now() - profileFetchedAt < 30000) return;
  profileBusy = true; profileFetchedAt = Date.now();
  try {
    const data = await Profile.get();
    if (applyProfile(data.profile) && rerender && !state.stack.length) render();
  } catch { /* older server / offline: cached profile stays */ }
  profileBusy = false;
}
const isPremium = (u = state.user) => Boolean(u) && (u.role === "admin" ||
  (["QUARTER_PASS", "ANNUAL_VISION"].includes(u.plan) &&
   (!u.plan_expires_at || new Date(u.plan_expires_at).getTime() > Date.now())));
const planLabel = (u = state.user) => !u ? "" : u.role === "admin" ? "Admin"
  : isPremium(u) ? "Premium" : "Free";
const baseCurrency = () => state.user?.base_currency || "INR";

setUnauthorizedHandler(() => {
  session.clear(); state.user = null; state.profile = null; state.guest = false;
  closeAllStack(); render();
  toast("Your session expired. Please log in again.", true);
});

/* ---------------- shell ---------------- */
const TABS = [
  ["home", "Home", "home"], ["markets", "Markets", "chart"], ["chat", "Chat", "chat"],
  ["learn", "Learn", "book"], ["profile", "Profile", "user"],
];
const TAB_TITLES = {
  home: ["Parth Vision", "Trade With Purpose. Build With Vision."],
  markets: ["Markets", "Live ticker — prices are never invented"],
  chat: ["Chat", "Personal messages and community groups"],
  learn: ["Learn", "Genuine topics. No hype, no signals."],
  profile: ["Profile", "Your account and tools"],
};

function render() {
  closeSheet();
  if (!session.loggedIn && !state.guest) return renderAuth();
  const [title, sub] = TAB_TITLES[state.tab];
  appEl.innerHTML = `
    <header class="appbar">
      <img class="logo" src="assets/logo.jpg" alt="Parth Vision logo">
      <div><h1>${esc(title)}</h1><div class="sub">${esc(sub)}</div></div>
      <div class="spacer"></div>
      ${session.loggedIn
        ? `<button class="iconbtn avatar-btn" id="bar-profile" aria-label="Profile">${avatarHtml(displayName(), myColour(), "sm")}</button>`
        : `<button class="btn sm" id="bar-login">Log in</button>`}
    </header>
    <main class="screen" id="screen"></main>
    <nav class="tabbar">${TABS.map(([key, label, ic]) => `
      <button class="tab${state.tab === key ? " active" : ""}" data-tab="${key}">
        ${icon(ic)}<span>${label}</span>
        ${key === "chat" && state.unread > 0 ? `<span class="badge">${state.unread > 99 ? "99+" : state.unread}</span>` : ""}
      </button>`).join("")}
    </nav>`;
  appEl.querySelectorAll("[data-tab]").forEach((b) =>
    b.addEventListener("click", () => { state.tab = b.dataset.tab; render(); }));
  const bp = appEl.querySelector("#bar-profile");
  if (bp) bp.addEventListener("click", () => { state.tab = "profile"; render(); });
  const bl = appEl.querySelector("#bar-login");
  if (bl) bl.addEventListener("click", () => { state.guest = false; state.authMode = "login"; render(); });

  const screen = appEl.querySelector("#screen");
  ({ home: renderHome, markets: renderMarkets, chat: renderChat,
     learn: renderLearn, profile: renderProfile })[state.tab](screen);
  if (session.loggedIn) refreshUnread();
}

let unreadBusy = false;
async function refreshUnread() {
  if (unreadBusy) return; unreadBusy = true;
  try {
    const data = await Chat.bootstrap();
    if (data.unreadTotal !== state.unread) {
      state.unread = data.unreadTotal || 0;
      const badgeHost = appEl.querySelector('[data-tab="chat"]');
      if (badgeHost && state.tab !== "chat") render();
    }
  } catch { /* chat may be off; badge is best-effort */ }
  unreadBusy = false;
}

/* ---------------- push screens ---------------- */
function pushScreen(title, renderFn, actionsHtml = "") {
  const el = document.createElement("section");
  el.className = "stack";
  el.innerHTML = `<div class="bar">
      <button class="iconbtn" data-back aria-label="Back">${icon("back")}</button>
      <h2>${esc(title)}</h2>${actionsHtml}
    </div><div class="body"></div>`;
  appEl.appendChild(el);
  const entry = { el, cleanup: null };
  state.stack.push(entry);
  el.querySelector("[data-back]").addEventListener("click", () => popScreen());
  const body = el.querySelector(".body");
  Promise.resolve(renderFn(body, el)).then((cleanup) => {
    if (typeof cleanup === "function") entry.cleanup = cleanup;
  }).catch((err) => { body.innerHTML = errorHtml(err); });
  return el;
}
function popScreen() {
  const entry = state.stack.pop();
  if (!entry) return false;
  if (entry.cleanup) try { entry.cleanup(); } catch { /* ignore */ }
  entry.el.remove();
  return true;
}
function closeAllStack() { while (state.stack.length) popScreen(); }

/* Android hardware back button + native status bar (Capacitor bridge is
   injected by the native shell; in a plain browser this is a no-op). */
function initNative() {
  const cap = window.Capacitor;
  if (!cap?.Plugins) return;
  try {
    cap.Plugins.StatusBar?.setStyle({ style: "DARK" });
    cap.Plugins.StatusBar?.setBackgroundColor({ color: "#04070f" });
    cap.Plugins.SplashScreen?.hide();
    cap.Plugins.App?.addListener("backButton", () => {
      if (document.getElementById("sheet-root").firstChild) return closeSheet();
      if (popScreen()) return;
      if (state.tab !== "home") { state.tab = "home"; return render(); }
      cap.Plugins.App.exitApp();
    });
  } catch { /* native bridge optional */ }
}

/* Live handle check (GET /api/auth/handle-available). Best-effort: on an
   older server without the route the hint simply stays empty and signup /
   profile save still validate on the server. */
function wireHandleHint(input, hintEl) {
  if (!input || !hintEl) return;
  let timer = null;
  input.addEventListener("input", () => {
    clearTimeout(timer);
    const name = input.value.trim().replace(/^@/, "");
    if (name.length < 3) { hintEl.textContent = ""; return; }
    timer = setTimeout(async () => {
      try {
        const d = await Auth.handleAvailable(`@${name}`);
        hintEl.textContent = d.reason || "";
        hintEl.style.color = d.available ? "var(--green, #2fd68a)" : "var(--red)";
      } catch { hintEl.textContent = ""; }
    }, 400);
  });
}

/* ---------------- auth ---------------- */
function renderAuth() {
  const mode = state.authMode;
  const forms = {
    login: `
      <div id="auth-err"></div>
      ${field("Email, username or @handle", '<input id="f-id" autocomplete="username" placeholder="you@example.com">')}
      ${field("Password", '<input id="f-pass" type="password" autocomplete="current-password" placeholder="Your password">')}
      <button class="btn" id="auth-go">Log in</button>
      <div class="switch"><button id="go-forgot">Forgot password?</button></div>
      <div class="switch">New to Parth Vision? <button id="go-signup">Create account</button></div>`,
    signup: `
      <div id="auth-err"></div>
      ${field("Email", '<input id="f-email" type="email" autocomplete="email" placeholder="you@example.com">')}
      ${field("Handle", '<input id="f-handle" autocomplete="username" placeholder="@yourname">',
        "Your unique public handle. Start with a letter; letters, numbers and underscore.")}
      <div id="handle-hint" class="tiny" style="margin:-6px 0 12px"></div>
      ${field("Password", '<input id="f-pass" type="password" autocomplete="new-password" placeholder="At least 8 characters">')}
      <button class="btn" id="auth-go">Create account</button>
      <div class="switch">Already have an account? <button id="go-login">Log in</button></div>`,
    forgot: `
      <div id="auth-err"></div>
      <p class="muted small" style="margin-top:0">Enter your email, username or @handle and we
        will prepare a password reset link. It works for 1 hour.</p>
      ${field("Email, username or @handle", '<input id="f-id" autocomplete="username" placeholder="you@example.com">')}
      <button class="btn" id="auth-go">Send reset link</button>
      <h2 class="sec">Have a reset link or code?</h2>
      <div id="reset-err"></div>
      ${field("Reset link or code", '<input id="f-token" autocomplete="one-time-code" placeholder="Paste the link or code you received">')}
      ${field("New password", '<input id="f-newpass" type="password" autocomplete="new-password" placeholder="At least 8 characters">')}
      <button class="btn ghost" id="reset-go">Set new password</button>
      <div class="switch"><button id="go-login">Back to log in</button></div>`,
  };
  appEl.innerHTML = `<main class="screen no-tab"><div class="auth">
    <div class="brand">
      <img src="assets/logo.jpg" alt="Parth Vision logo">
      <h1>PARTH <span>VISION</span></h1>
      <p>Trade With Purpose. Build With Vision.</p>
    </div>
    ${forms[mode]}
    <div class="explore"><button id="go-guest">Explore Markets &amp; Learn without an account</button></div>
    <p class="tiny" style="text-align:center;margin-top:22px">
      Education and risk awareness only. No signals, no profit promises.<br>
      Same account as parth-vision.onrender.com · App v${APP_VERSION}</p>
  </div></main>`;

  const go = (m) => () => { state.authMode = m; render(); };
  appEl.querySelector("#go-signup")?.addEventListener("click", go("signup"));
  appEl.querySelector("#go-login")?.addEventListener("click", go("login"));
  appEl.querySelector("#go-forgot")?.addEventListener("click", go("forgot"));
  appEl.querySelector("#go-guest").addEventListener("click", () => {
    state.guest = true; state.tab = "markets"; render();
  });
  wireHandleHint(appEl.querySelector("#f-handle"), appEl.querySelector("#handle-hint"));
  const errBox = appEl.querySelector("#auth-err");
  const showErr = (msg) => { errBox.innerHTML = `<div class="err">${esc(msg)}</div>`; };
  const btn = appEl.querySelector("#auth-go");
  const submit = async () => {
    errBox.innerHTML = "";
    try {
      await withBusy(btn, async () => {
        if (mode === "login") {
          const id = val(appEl, "#f-id"), pass = val(appEl, "#f-pass");
          if (!id || !pass) throw new Error("Enter your email/username and password.");
          const data = await Auth.login(id, pass);
          session.save(data.token, data.user); state.user = data.user; state.profile = null;
          state.guest = false; state.tab = "home"; render(); refreshProfile(true, true);
          toast(`Welcome back, ${displayName()}.`);
        } else if (mode === "signup") {
          const email = val(appEl, "#f-email"), handle = val(appEl, "#f-handle"), pass = val(appEl, "#f-pass");
          if (!email.includes("@")) throw new Error("Enter a valid email.");
          if (handle.replace(/^@/, "").length < 3) throw new Error("Choose a handle of at least 3 characters.");
          if (pass.length < 8) throw new Error("Password must be at least 8 characters.");
          const data = await Auth.signup(email, handle.startsWith("@") ? handle : `@${handle}`, pass);
          session.save(data.token, data.user); state.user = data.user; state.profile = null;
          state.guest = false; state.tab = "home"; render(); refreshProfile(true, true);
          toast("Account created. Welcome to Parth Vision.");
        } else {
          const identifier = val(appEl, "#f-id");
          if (!identifier) throw new Error("Enter your email, username or @handle.");
          try {
            /* The server always returns the same generic message (it never
               reveals whether an account exists) — show it as-is. */
            const data = await Auth.forgot(identifier);
            errBox.innerHTML = `<div class="okbox">${esc(data.message ||
              "If an account matches, a password reset link has been prepared. The link works for 1 hour.")}</div>`;
            appEl.querySelector("#f-token")?.focus();
          } catch (err) {
            if (err.status === 404) {
              showErr("Password reset is not active on this server yet. Please log in with your current password, or contact the Parth Vision admin to reset it.");
            } else throw err;
          }
        }
      });
    } catch (err) { showErr(err.message); }
  };
  btn.addEventListener("click", submit);
  const resetBtn = appEl.querySelector("#reset-go");
  resetBtn?.addEventListener("click", async () => {
    const box = appEl.querySelector("#reset-err");
    box.innerHTML = "";
    const token = val(appEl, "#f-token"), newPass = val(appEl, "#f-newpass");
    try {
      if (!token) throw new Error("Paste the reset link or code you received.");
      if (newPass.length < 8) throw new Error("New password must be at least 8 characters.");
      const data = await withBusy(resetBtn, () => Auth.reset(token, newPass));
      box.innerHTML = `<div class="okbox">${esc(data.message ||
        "Password changed. Please log in with your new password.")}</div>`;
      setTimeout(() => { state.authMode = "login"; render(); }, 1200);
    } catch (err) {
      box.innerHTML = `<div class="err">${esc(err.status === 404
        ? "Password reset is not active on this server yet. Contact the Parth Vision admin."
        : err.message)}</div>`;
    }
  });
  appEl.querySelectorAll("input").forEach((i) =>
    i.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      if (i.id === "f-token" || i.id === "f-newpass") resetBtn?.click();
      else submit();
    }));
}

function requireLogin(screen, what) {
  screen.innerHTML = `<div class="empty" style="margin-top:26px">
    <div class="big">◎</div><strong>Log in to use ${esc(what)}</strong>
    <p class="small">Your journal, chat and tools stay private to your account —
      the same account as the Parth Vision website.</p>
    <button class="btn" id="need-login" style="margin-top:8px">Log in</button>
    <button class="btn ghost" id="need-signup" style="margin-top:10px">Create account</button></div>`;
  screen.querySelector("#need-login").addEventListener("click", () => {
    state.guest = false; state.authMode = "login"; render();
  });
  screen.querySelector("#need-signup").addEventListener("click", () => {
    state.guest = false; state.authMode = "signup"; render();
  });
}

/* ---------------- home ---------------- */
async function getTicker(force = false) {
  if (!force && state.tickerCache && Date.now() - state.tickerCache.at < 30000) {
    return state.tickerCache.data;
  }
  const data = await Markets.ticker();
  state.tickerCache = { at: Date.now(), data };
  return data;
}
function tickerStripHtml(items) {
  const picks = ["BTC", "ETH", "XAU/USD", "EUR/USD", "USD/INR", "SOL"];
  const shown = picks.map((s) => items.find((i) => i.symbol === s)).filter(Boolean);
  const list = shown.length ? shown : items.slice(0, 6);
  return `<div class="strip">${list.map((i) => `
    <div class="tick"><div class="sym">${esc(i.symbol)}</div>
      <div class="price">${price(i.price)}</div>
      <span class="pill ${num(i.changePct) >= 0 ? "posp" : "negp"}">${pct(i.changePct)}</span>
    </div>`).join("")}</div>`;
}
function quickActionsHtml() {
  const acts = [["journal", "Journal", "journal"], ["spot", "Spot DCA", "coins"],
    ["sip", "SIP", "sip"], ["emi", "EMI", "emi"],
    ["expenses", "Expenses", "wallet"], ["schedule", "Schedule", "cal"],
    ["calculators", "Calculators", "calc"], ["learn", "Learn", "book"]];
  return `<div class="actions">${acts.map(([key, label, ic]) => `
    <button class="action" data-act="${key}"><span class="ic">${icon(ic)}</span>${label}</button>`).join("")}</div>`;
}
function wireQuickActions(root) {
  root.querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", () => {
    const key = b.dataset.act;
    if (["markets", "chat", "learn"].includes(key)) { state.tab = key; return render(); }
    if (!session.loggedIn) { state.tab = "profile"; return render(); }
    openTool(key);
  }));
}
function openTool(key) {
  ({ journal: openJournal, spot: openSpotDca, sip: openSip, emi: openEmi,
     expenses: openExpenses, schedule: openSchedule,
     calculators: openCalculators })[key]?.();
}

async function renderHome(screen) {
  if (!session.loggedIn) {
    screen.innerHTML = `
      <div class="hero"><div class="tag">Discipline over emotion</div>
        <h2>One app for your trading, money and learning.</h2>
        <p class="muted" style="margin:0">Journal with automatic P&amp;L, live markets,
          community chat, SIP, EMI, daily expenses and schedule — with a system, not hype.</p>
        <button class="btn" id="home-login" style="margin-top:16px">Log in / Create account</button></div>
      <h2 class="sec">Markets now <button class="more" data-act="markets">See all</button></h2>
      <div id="home-ticker">${loadingHtml(1)}</div>
      <h2 class="sec">Tools</h2>${quickActionsHtml()}
      <h2 class="sec">Learn <button class="more" data-act="learn">All topics</button></h2>
      <div id="home-learn">${loadingHtml(2)}</div>`;
    screen.querySelector("#home-login").addEventListener("click", () => {
      state.guest = false; state.authMode = "login"; render();
    });
    wireQuickActions(screen);
    getTicker().then((d) => {
      const el = screen.querySelector("#home-ticker");
      if (el) el.innerHTML = tickerStripHtml(d.items || []);
    }).catch((e) => { const el = screen.querySelector("#home-ticker"); if (el) el.innerHTML = errorHtml(e); });
    Learn.list().then((d) => {
      const el = screen.querySelector("#home-learn");
      if (el) el.innerHTML = `<div class="list">${(d.lessons || []).slice(0, 3).map(learnRowHtml).join("")}</div>`;
      wireLearnRows(screen, d.lessons || []);
    }).catch(() => {});
    return;
  }

  const hour = new Date().getHours();
  const greet = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  screen.innerHTML = `
    <div class="hero"><div class="tag">${esc(greet)}</div>
      <h2>${esc(displayName())}</h2>
      <p class="muted" style="margin:0">${esc(state.user?.handle || "")} ·
        <span class="pill ${isPremium() ? "goldp" : "grey"}">${esc(planLabel())}</span>
        ${state.user?.member_id ? ` · ${esc(state.user.member_id)}` : ""}</p></div>
    <div id="home-summary" style="margin-top:14px">${loadingHtml(2)}</div>
    <h2 class="sec">Quick tools</h2>${quickActionsHtml()}
    <h2 class="sec">Markets now <button class="more" data-act="markets">See all</button></h2>
    <div id="home-ticker">${loadingHtml(1)}</div>
    <h2 class="sec">Today's schedule <button class="more" id="home-sched-more">Open</button></h2>
    <div id="home-sched">${loadingHtml(1)}</div>`;
  wireQuickActions(screen);
  screen.querySelector("#home-sched-more").addEventListener("click", () => openTool("schedule"));

  getTicker().then((d) => {
    const el = screen.querySelector("#home-ticker");
    if (el) el.innerHTML = tickerStripHtml(d.items || []);
  }).catch((e) => { const el = screen.querySelector("#home-ticker"); if (el) el.innerHTML = errorHtml(e); });

  const today = todayStr();
  Promise.allSettled([Home.summary(), Expenses.get(), Schedule.get(today, today)])
    .then(([sum, exp, sched]) => {
      const el = screen.querySelector("#home-summary");
      if (el) {
        if (sum.status !== "fulfilled") el.innerHTML = errorHtml(sum.reason);
        else {
          const s = sum.value;
          const sipTotal = (s.entries || []).filter((e) => e.persona === "sip")
            .reduce((a, e) => a + num(e.total), 0);
          const emiTotal = (s.entries || []).filter((e) => e.persona === "emi" && e.kind === "loan")
            .reduce((a, e) => a + num(e.total), 0);
          let monthSpend = null, budget = null;
          if (exp.status === "fulfilled") {
            const ym = today.slice(0, 7);
            monthSpend = (exp.value.items || [])
              .filter((i) => i.kind === "expense" && String(i.date).startsWith(ym))
              .reduce((a, i) => a + num(i.amount), 0);
            budget = num(exp.value.budget?.monthlyAmount);
          }
          const pnl = num(s.trades?.pnl);
          el.innerHTML = `<div class="grid2">
            <div class="card stat"><div class="label">Journal P&amp;L</div>
              <div class="value ${pnl >= 0 ? "pos" : "neg"}">${signedMoney(pnl, "USD")}</div>
              <div class="hint">${num(s.trades?.count)} trades recorded</div></div>
            <div class="card stat"><div class="label">Spent this month</div>
              <div class="value">${monthSpend === null ? "—" : money(monthSpend, baseCurrency(), 0)}</div>
              <div class="hint">${budget ? `Budget ${money(budget, baseCurrency(), 0)}` : "Set a budget in Expenses"}</div></div>
            <div class="card stat"><div class="label">SIP &amp; investments</div>
              <div class="value">${money(sipTotal, baseCurrency(), 0)}</div>
              <div class="hint">Recorded in your SIP section</div></div>
            <div class="card stat"><div class="label">EMI commitments</div>
              <div class="value">${money(emiTotal, baseCurrency(), 0)}</div>
              <div class="hint">Recorded loans total</div></div>
          </div>`;
        }
      }
      const sel = screen.querySelector("#home-sched");
      if (sel) {
        if (sched.status !== "fulfilled") sel.innerHTML = errorHtml(sched.reason);
        else {
          const occ = sched.value.occurrences || [];
          sel.innerHTML = occ.length
            ? `<div class="list">${occ.slice(0, 4).map((o) => `
                <div class="row"><span class="pill ${o.done ? "posp" : "goldp"}">${esc(String(o.startTime).slice(0, 5))}</span>
                  <div class="grow"><div class="title ${o.done ? "done-title" : ""}">${esc(o.title)}</div>
                  <div class="sub">${esc(o.category)}${o.done ? " · Done" : ""}</div></div></div>`).join("")}</div>`
            : emptyHtml("Nothing scheduled today", "Add your plan in Schedule — process first.");
        }
      }
    });
}

/* ---------------- markets ---------------- */
function renderMarkets(screen) {
  let group = "all", query = "", items = [];
  screen.innerHTML = `
    <div class="search">${icon("search")}<input id="m-q" placeholder="Search BTC, gold, EUR/USD…"></div>
    <div class="chips" id="m-chips">
      ${[["all", "All"], ["crypto", "Crypto"], ["forex", "Forex"], ["markets", "Gold & Indices"]]
        .map(([k, l]) => `<button class="chip${k === "all" ? " active" : ""}" data-g="${k}">${l}</button>`).join("")}
    </div>
    <div class="small muted" id="m-meta" style="margin:0 2px 10px">Loading live prices…</div>
    <div id="m-list">${loadingHtml(5)}</div>
    <p class="tiny" id="m-note" style="margin-top:14px"></p>`;
  const listEl = screen.querySelector("#m-list");
  const draw = () => {
    const q = query.trim().toLowerCase();
    const shown = items.filter((i) =>
      (group === "all" || i.group === group) &&
      (!q || `${i.symbol} ${i.name}`.toLowerCase().includes(q)));
    listEl.innerHTML = shown.length ? `<div class="list">${shown.map((i) => `
      <div class="row"><div class="grow">
          <div class="title">${esc(i.symbol)}</div>
          <div class="sub">${esc(i.name || "")}${i.source ? ` · ${esc(i.source)}` : ""}</div></div>
        <div class="right"><div class="title">${price(i.price)}</div>
          <span class="pill ${num(i.changePct) >= 0 ? "posp" : "negp"}">${pct(i.changePct)}</span></div>
      </div>`).join("")}</div>`
      : emptyHtml("No matching market", "Try another symbol or group.");
  };
  const load = async (force) => {
    try {
      const data = await getTicker(force);
      items = data.items || [];
      screen.querySelector("#m-meta").textContent =
        `Updated ${data.updatedAt ? fmtTime(data.updatedAt) : ""} · ${items.length} instruments · tap Refresh for latest`;
      screen.querySelector("#m-note").textContent = data.note || "";
      draw();
    } catch (err) { listEl.innerHTML = errorHtml(err); }
  };
  screen.querySelector("#m-q").addEventListener("input", (e) => { query = e.target.value; draw(); });
  screen.querySelectorAll("#m-chips .chip").forEach((c) => c.addEventListener("click", () => {
    group = c.dataset.g;
    screen.querySelectorAll("#m-chips .chip").forEach((x) => x.classList.toggle("active", x === c));
    draw();
  }));
  const fab = document.createElement("button");
  fab.className = "fab"; fab.innerHTML = `${icon("refresh")} Refresh`;
  fab.addEventListener("click", async () => {
    fab.disabled = true;
    await load(true); toast("Markets refreshed.");
    fab.disabled = false;
  });
  screen.appendChild(fab);
  load(false);
}

/* ---------------- learn ---------------- */
const learnRowHtml = (l) => `
  <button class="row" data-learn="${esc(l.slug)}"><div class="grow">
      <div class="title" style="white-space:normal">${esc(l.title)}</div>
      <div class="sub" style="white-space:normal">${esc(l.description || "")}</div>
      <div style="margin-top:7px;display:flex;gap:6px;flex-wrap:wrap">
        <span class="pill">${esc(l.category || "Learn")}</span>
        ${l.difficulty ? `<span class="pill grey">${esc(l.difficulty)}</span>` : ""}
        ${l.reading_minutes ? `<span class="pill grey">${num(l.reading_minutes)} min read</span>` : ""}
      </div></div><span class="muted">${icon("chev")}</span></button>`;
function wireLearnRows(root, lessons) {
  root.querySelectorAll("[data-learn]").forEach((b) => b.addEventListener("click", () => {
    const lesson = lessons.find((l) => l.slug === b.dataset.learn);
    if (lesson) openLesson(lesson);
  }));
}
function articleHtml(text) {
  const lines = String(text || "").split("\n");
  let html = "", inList = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) { if (inList) { html += "</ul>"; inList = false; } continue; }
    if (line.startsWith("- ")) {
      if (!inList) { html += "<ul>"; inList = true; }
      html += `<li>${esc(line.slice(2))}</li>`;
      continue;
    }
    if (inList) { html += "</ul>"; inList = false; }
    const isHead = line.length <= 42 && !/[.!?]$/.test(line) && /^[A-Z]/.test(line);
    html += isHead ? `<h3>${esc(line)}</h3>` : `<p>${esc(line)}</p>`;
  }
  if (inList) html += "</ul>";
  return html;
}
function openLesson(lesson) {
  pushScreen(lesson.title, (body) => {
    body.innerHTML = `
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px">
        <span class="pill">${esc(lesson.category || "Learn")}</span>
        ${lesson.difficulty ? `<span class="pill grey">${esc(lesson.difficulty)}</span>` : ""}
        ${lesson.reading_minutes ? `<span class="pill grey">${num(lesson.reading_minutes)} min read</span>` : ""}
      </div>
      <p class="muted" style="margin-top:0">${esc(lesson.description || "")}</p>
      <div class="article">${articleHtml(lesson.article)}</div>
      <div class="card" style="margin-top:18px"><strong class="gold">Parth Vision rule</strong>
        <p class="small muted" style="margin:6px 0 0">Education and risk awareness only.
        No signals and no guaranteed returns — decide with your own research and risk plan.</p></div>`;
  });
}
function renderLearn(screen) {
  let lessons = [], category = "All", query = "";
  screen.innerHTML = `
    <div class="search">${icon("search")}<input id="l-q" placeholder="Search topics — risk, SIP, gold…"></div>
    <div class="chips" id="l-chips"></div>
    <div id="l-list">${loadingHtml(4)}</div>`;
  const listEl = screen.querySelector("#l-list");
  const draw = () => {
    const q = query.trim().toLowerCase();
    const shown = lessons.filter((l) =>
      (category === "All" || l.category === category) &&
      (!q || `${l.title} ${l.description} ${l.category}`.toLowerCase().includes(q)));
    listEl.innerHTML = shown.length
      ? `<div class="list">${shown.map(learnRowHtml).join("")}</div>`
      : emptyHtml("No topics found", "Try a different search or category.");
    wireLearnRows(listEl, lessons);
  };
  Learn.list().then((data) => {
    lessons = data.lessons || [];
    const cats = ["All", ...new Set(lessons.map((l) => l.category).filter(Boolean))];
    screen.querySelector("#l-chips").innerHTML = cats.map((c) =>
      `<button class="chip${c === "All" ? " active" : ""}" data-c="${esc(c)}">${esc(c)}</button>`).join("");
    screen.querySelectorAll("#l-chips .chip").forEach((chip) =>
      chip.addEventListener("click", () => {
        category = chip.dataset.c;
        screen.querySelectorAll("#l-chips .chip").forEach((x) => x.classList.toggle("active", x === chip));
        draw();
      }));
    draw();
  }).catch((err) => { listEl.innerHTML = errorHtml(err); });
  screen.querySelector("#l-q").addEventListener("input", (e) => { query = e.target.value; draw(); });
}

/* ---------------- chat ---------------- */
const ROOM_ICONS = { trading: "chart", crypto: "sip", forex: "refresh", student: "book",
  salary: "wallet", business: "users", general: "chat" };

function userRowHtml(u, extra = "") {
  const name = u.displayName || u.username || String(u.handle || "").replace(/^@/, "");
  return `<button class="row" data-user="${esc(u.memberId)}">
    ${avatarHtml(name, u.profileColour || colourFor(u.username || u.handle))}
    <div class="grow"><div class="title">${esc(name)}
      ${u.admin ? '<span class="pill goldp">Admin</span>' : u.premium ? '<span class="pill goldp">Premium</span>' : ""}
      ${u.isSelf ? '<span class="pill grey">You</span>' : ""}</div>
      <div class="sub">${esc(u.handle || "")}${extra}</div></div>
    <span class="muted">${icon("chev")}</span></button>`;
}

function renderChat(screen) {
  if (!session.loggedIn) return requireLogin(screen, "Chat");
  let seg = params.get("chatseg") === "community" ? "community" : "personal";
  let boot = null;
  screen.innerHTML = `
    <div class="seg" id="chat-seg">
      <button data-seg="personal">Personal</button>
      <button data-seg="community">Community</button>
    </div>
    <div id="chat-body" style="margin-top:14px">${loadingHtml(3)}</div>`;
  const bodyEl = screen.querySelector("#chat-body");
  const segBtns = screen.querySelectorAll("#chat-seg button");

  const drawPersonal = () => {
    const convs = boot?.conversations || [];
    bodyEl.innerHTML = `
      <div class="search">${icon("search")}<input id="people-q" placeholder="Search people by name or @handle…"></div>
      <div id="people-results"></div>
      <h2 class="sec" style="margin-top:6px">Conversations</h2>
      ${convs.length ? `<div class="list">${convs.map((c) => `
        <button class="row" data-conv="${esc(c.id)}" data-name="${esc(c.other?.username || "")}">
          ${avatarHtml(c.other?.displayName || c.other?.username || c.other?.handle,
            c.other?.profileColour || colourFor(c.other?.username))}
          <div class="grow"><div class="title">${esc(c.other?.displayName || c.other?.username || "Member")}
            ${c.other?.premium ? '<span class="pill goldp">Premium</span>' : ""}</div>
            <div class="sub">${c.lastFromMe ? "You: " : ""}${esc(c.lastMessage || "Say hello")}</div></div>
          <div class="right"><div class="tiny">${timeAgo(c.lastMessageAt)}</div>
            ${c.unread ? `<span class="pill negp" style="margin-top:4px">${c.unread} new</span>` : ""}</div>
        </button>`).join("")}</div>`
        : emptyHtml("No conversations yet", "Search a username above to start a personal chat.")}
      <p class="tiny" style="margin-top:14px">${esc(boot?.retentionNote || "")}
        Word limit per message: ${num(boot?.wordLimit, 33)} words${boot?.premium ? " (Premium)" : " (Free)"}.</p>`;
    bodyEl.querySelectorAll("[data-conv]").forEach((b) => b.addEventListener("click", () => {
      const conv = convs.find((c) => c.id === b.dataset.conv);
      openThread({ kind: "dm", convId: b.dataset.conv, title: b.dataset.name || "Chat", other: conv?.other });
    }));
    const input = bodyEl.querySelector("#people-q");
    const results = bodyEl.querySelector("#people-results");
    let timer = null;
    input.addEventListener("input", () => {
      clearTimeout(timer);
      const q = input.value.trim();
      if (q.length < 2) { results.innerHTML = ""; return; }
      timer = setTimeout(async () => {
        results.innerHTML = loadingHtml(1);
        try {
          /* People search (v5.16.0) matches display name, username and
             handle. Fall back to the older chat user search on a server
             that does not have the route yet. */
          let users;
          try { users = (await People.search(q)).people || []; }
          catch (err) {
            if (err.status !== 404) throw err;
            users = (await Chat.searchUsers(q)).users || [];
          }
          results.innerHTML = users.length
            ? `<div class="list" style="margin-bottom:14px">${users.map((u) =>
                userRowHtml(u, u.blocked ? " · Blocked" : "")).join("")}</div>`
            : `<div class="empty" style="margin-bottom:14px">No member found for “${esc(q)}”.</div>`;
          results.querySelectorAll("[data-user]").forEach((b) => b.addEventListener("click", () => {
            const u = users.find((x) => x.memberId === b.dataset.user);
            if (u) openPublicProfile(u);
          }));
        } catch (err) { results.innerHTML = errorHtml(err); }
      }, 350);
    });
  };

  const drawCommunity = () => {
    const rooms = boot?.rooms || [];
    bodyEl.innerHTML = `
      <div class="list">${rooms.map((r) => `
        <button class="row" data-room="${esc(r.key)}" data-label="${esc(r.label)}">
          <span class="avatar" style="background:rgba(103,199,255,.16);color:var(--blue)">${icon(ROOM_ICONS[r.key] || "chat")}</span>
          <div class="grow"><div class="title">${esc(r.label)}</div>
            <div class="sub">${num(r.messages)} messages this month</div></div>
          <span class="muted">${icon("chev")}</span></button>`).join("")}</div>
      <p class="tiny" style="margin-top:14px">Text only. Username shows on every message.
        ${esc(boot?.retentionNote || "")} Word limit: ${num(boot?.wordLimit, 33)} words per message.</p>`;
    bodyEl.querySelectorAll("[data-room]").forEach((b) => b.addEventListener("click", () =>
      openThread({ kind: "group", room: b.dataset.room, title: `${b.dataset.label} group` })));
  };

  const draw = () => {
    segBtns.forEach((b) => b.classList.toggle("active", b.dataset.seg === seg));
    if (!boot) return;
    if (boot.settings && boot.settings.enabled === false) {
      bodyEl.innerHTML = emptyHtml("Chat is switched off", "The admin has temporarily disabled chat.");
      return;
    }
    if (boot.blocked) {
      bodyEl.innerHTML = emptyHtml("Chat access blocked", "Contact the admin if you think this is a mistake.");
      return;
    }
    seg === "personal" ? drawPersonal() : drawCommunity();
  };
  segBtns.forEach((b) => b.addEventListener("click", () => { seg = b.dataset.seg; draw(); }));
  draw();
  Chat.bootstrap().then((data) => {
    boot = data;
    state.unread = data.unreadTotal || 0;
    draw();
  }).catch((err) => { bodyEl.innerHTML = errorHtml(err); });
}

/* Public profile: what other members see (GET /api/people/:handle,
   v5.16.0 — public fields only). Draws instantly from the row that was
   tapped, then refreshes from the server; on an older server without the
   route the tapped row's data stays as the fallback. */
function openPublicProfile(u0) {
  let u = { ...u0 };
  pushScreen(u.displayName || u.username || "Profile", (body) => {
    let blockedState = Boolean(u.blocked);
    const draw = (blocked) => {
      blockedState = blocked;
      const name = u.displayName || u.username || "Member";
      body.innerHTML = `
        <div style="text-align:center;padding:16px 0 6px">
          <div style="display:flex;justify-content:center">${avatarHtml(name, u.profileColour || colourFor(u.username), "lg")}</div>
          <h2 style="margin:14px 0 2px">${esc(name)}</h2>
          <div class="muted">${esc(u.handle || (u.username ? `@${u.username}` : ""))}</div>
          ${u.bio ? `<p class="small" style="margin:10px 0 0">${esc(u.bio)}</p>` : ""}
          <div style="margin-top:10px;display:flex;gap:6px;justify-content:center;flex-wrap:wrap">
            ${u.admin ? '<span class="pill goldp">Admin</span>' : ""}
            <span class="pill ${u.premium ? "goldp" : "grey"}">${u.premium ? "Premium member" : "Free member"}</span>
            ${u.memberSince ? `<span class="pill grey">Member since ${esc(fmtDate(u.memberSince))}</span>` : ""}
            ${u.lastActiveAt ? `<span class="pill grey">Active ${timeAgo(u.lastActiveAt)} ago</span>` : ""}
          </div>
        </div>
        ${u.isSelf
          ? `<button class="btn" id="pp-edit" style="margin-top:18px">${icon("edit")} Edit my profile</button>`
          : `<button class="btn" id="pp-msg" style="margin-top:18px">${icon("chat")} Message</button>
        <div class="grid2" style="margin-top:12px">
          <button class="btn ghost" id="pp-block">${blocked ? "Unblock" : "Block"}</button>
          <button class="btn ghost" id="pp-report">Report</button>
        </div>`}
        <p class="tiny" style="text-align:center;margin-top:16px">Member ID ${esc(u.memberId || "")} ·
          Chat is text only. Never share passwords, OTPs or payment details.</p>`;
      body.querySelector("#pp-edit")?.addEventListener("click", openEditProfile);
      body.querySelector("#pp-msg")?.addEventListener("click", async (e) => {
        try {
          const data = await withBusy(e.currentTarget, () => Chat.openConversation(u.memberId));
          openThread({ kind: "dm", convId: data.conversation.id,
            title: u.displayName || u.username || "Chat", other: data.conversation.other || u });
        } catch { /* toast shown */ }
      });
      body.querySelector("#pp-block")?.addEventListener("click", async (e) => {
        try {
          const data = await withBusy(e.currentTarget, () => Chat.blockUser(u.memberId, !blocked));
          toast(data.blocked ? "Member blocked." : "Member unblocked.");
          draw(data.blocked);
        } catch { /* toast shown */ }
      });
      body.querySelector("#pp-report")?.addEventListener("click", () => {
        openSheet("Report member", `
          ${field("Reason", '<textarea id="rep-reason" placeholder="What happened?"></textarea>')}
          <button class="btn danger" id="rep-go">Send report</button>`, (sheet, close) => {
          sheet.querySelector("#rep-go").addEventListener("click", async (e) => {
            try {
              await withBusy(e.currentTarget, () =>
                Chat.reportUser(u.memberId, val(sheet, "#rep-reason") || "Reported from app"));
              close(); toast("Reported. The admin will review this member.");
            } catch { /* toast shown */ }
          });
        });
      });
    };
    draw(blockedState);
    const handle = u.handle || u.username;
    if (handle) {
      People.get(handle).then((data) => {
        if (data.profile && body.isConnected) {
          u = { ...u, ...data.profile };
          draw(blockedState);
        }
      }).catch(() => { /* older server: keep the tapped row's data */ });
    }
  });
}

/* One thread screen for DMs and community groups. Polls for new messages
   every 8 seconds while open (the API has no push channel yet). */
function openThread({ kind, convId, room, title, other }) {
  let messages = [], wordLimit = isPremium() ? 51 : 33, pollTimer = null, lastAt = null;
  const myId = state.user?.member_id;
  pushScreen(title, (body, stackEl) => {
    body.style.paddingBottom = "10px";
    body.innerHTML = `<div class="msgs" id="msgs">${loadingHtml(3)}</div>`;
    const composer = document.createElement("div");
    composer.className = "composer";
    composer.innerHTML = `
      <div class="box"><textarea id="msg-input" rows="1" placeholder="Write a message…"></textarea>
        <div class="count" id="msg-count">0 / ${wordLimit} words</div></div>
      <button class="sendbtn" id="msg-send" aria-label="Send">${icon("send")}</button>`;
    stackEl.appendChild(composer);
    const msgsEl = body.querySelector("#msgs");
    const input = composer.querySelector("#msg-input");
    const countEl = composer.querySelector("#msg-count");
    const sendBtn = composer.querySelector("#msg-send");

    const draw = (scroll = true) => {
      if (!messages.length) {
        msgsEl.innerHTML = emptyHtml(kind === "dm" ? "No messages yet" : "No messages yet",
          kind === "dm" ? "Say hello — keep it respectful and useful." : "Start the discussion with a good question.");
        return;
      }
      let lastDay = "";
      msgsEl.innerHTML = messages.map((m) => {
        const day = fmtDate(m.createdAt);
        const sep = day !== lastDay ? `<div class="daysep">${esc(day)}</div>` : "";
        lastDay = day;
        const mine = m.memberId === myId;
        return `${sep}<div class="msg${mine ? " mine" : ""}">
          ${mine ? "" : `<button data-profile="${esc(m.memberId)}" aria-label="View profile">${avatarHtml(m.displayName || m.username, m.profileColour || colourFor(m.username), "sm")}</button>`}
          <div class="bubble">
            ${kind === "group" && !mine ? `<div class="who">${esc(m.displayName || m.username)}${m.admin ? ' <span class="pill goldp">Admin</span>' : m.premium ? ' <span class="pill goldp">Premium</span>' : ""}</div>` : ""}
            ${m.deleted ? '<span class="deleted">Message deleted</span>' : esc(m.body)}
            <div class="when">${fmtTime(m.createdAt)}${mine && !m.deleted ? ` · <button data-del="${esc(m.id)}" style="color:inherit;text-decoration:underline">Delete</button>` : ""}</div>
          </div></div>`;
      }).join("");
      msgsEl.querySelectorAll("[data-profile]").forEach((b) => b.addEventListener("click", () => {
        const m = messages.find((x) => x.memberId === b.dataset.profile);
        if (m && m.memberId !== "PV-GUIDE") {
          openPublicProfile({ memberId: m.memberId, username: m.username, handle: m.handle,
            displayName: m.displayName, profileColour: m.profileColour,
            premium: m.premium, admin: m.admin });
        }
      }));
      msgsEl.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
        try {
          if (kind === "dm") await Chat.deleteDm(b.dataset.del);
          else await Chat.deleteGroup(b.dataset.del);
          const m = messages.find((x) => x.id === b.dataset.del);
          if (m) { m.deleted = true; m.body = ""; }
          draw(false);
        } catch (err) { toast(err.message, true); }
      }));
      if (scroll) body.scrollTop = body.scrollHeight;
    };

    const fetchMessages = async (initial = false) => {
      try {
        const data = kind === "dm"
          ? await Chat.dmMessages(convId, initial ? null : lastAt)
          : await Chat.groupMessages(room, initial ? null : lastAt);
        if (data.wordLimit) { wordLimit = data.wordLimit; updateCount(); }
        const fresh = data.messages || [];
        if (initial) messages = fresh;
        else {
          const known = new Set(messages.map((m) => m.id));
          messages = messages.concat(fresh.filter((m) => !known.has(m.id)));
        }
        if (messages.length) lastAt = messages[messages.length - 1].createdAt;
        draw(initial || fresh.length > 0);
        if (kind === "dm" && initial) { state.unread = Math.max(0, state.unread); }
      } catch (err) {
        if (initial) msgsEl.innerHTML = errorHtml(err);
      }
    };

    const updateCount = () => {
      const words = wordCount(input.value);
      countEl.textContent = `${words} / ${wordLimit} words`;
      countEl.classList.toggle("over", words > wordLimit);
      sendBtn.disabled = words === 0 || words > wordLimit;
    };
    input.addEventListener("input", () => {
      input.style.height = "auto";
      input.style.height = `${Math.min(110, input.scrollHeight)}px`;
      updateCount();
    });
    const send = async () => {
      const text = input.value.replace(/\s+/g, " ").trim();
      if (!text) return;
      sendBtn.disabled = true;
      try {
        const data = kind === "dm" ? await Chat.sendDm(convId, text) : await Chat.sendGroup(room, text);
        if (data.message) { messages.push(data.message); lastAt = data.message.createdAt; }
        input.value = ""; input.style.height = "auto"; updateCount(); draw();
      } catch (err) { toast(err.message, true); }
      updateCount();
    };
    sendBtn.addEventListener("click", send);
    updateCount();
    fetchMessages(true);
    pollTimer = setInterval(() => fetchMessages(false), 8000);
    return () => clearInterval(pollTimer);
  }, other ? `<button class="iconbtn" id="thread-profile" aria-label="View profile">${icon("user")}</button>` : "")
    .querySelector("#thread-profile")?.addEventListener("click", () => openPublicProfile(other));
}

/* ---------------- profile ---------------- */
function renderProfile(screen) {
  if (!session.loggedIn) return requireLogin(screen, "your Profile");
  refreshProfile(true); /* pick up website-side edits; re-renders on change */
  const bio = myBio();
  const menu = [
    ["journal", "Trading Journal", "Futures & Spot, automatic P&L", "journal"],
    ["spot", "Spot & DCA", "Coin holdings, average price, live value", "coins"],
    ["calculators", "Calculators", "DCA, SIP and EMI calculators", "calc"],
    ["sip", "SIP & Investment", "Monthly plans and goals", "sip"],
    ["emi", "EMI & Loans", "Loans, EMI dates and payments", "emi"],
    ["expenses", "Daily Expenses", "Accounts, budget and spending", "wallet"],
    ["schedule", "Schedule Planning", "Your daily process", "cal"],
  ];
  screen.innerHTML = `
    <div class="card" style="text-align:center;padding:24px 16px">
      <div style="display:flex;justify-content:center">${avatarHtml(displayName(), myColour(), "lg")}</div>
      <h2 style="margin:14px 0 2px">${esc(displayName())}</h2>
      <div class="muted">${esc(state.user?.handle || "")}${state.user?.username && `@${state.user.username}` !== state.user?.handle ? ` · @${esc(state.user.username)}` : ""}</div>
      ${bio ? `<p class="small" style="margin:10px 0 0">${esc(bio)}</p>` : ""}
      <div style="margin-top:12px;display:flex;gap:6px;justify-content:center;flex-wrap:wrap">
        <span class="pill ${isPremium() ? "goldp" : "grey"}">${esc(planLabel())} plan</span>
        ${state.user?.member_id ? `<span class="pill grey">${esc(state.user.member_id)}</span>` : ""}
        <span class="pill grey">Base currency ${esc(baseCurrency())}</span>
      </div>
      <button class="btn ghost" id="edit-profile" style="margin-top:16px">${icon("edit")} Edit profile</button>
    </div>
    <h2 class="sec">Your tools</h2>
    <div class="list">${menu.map(([key, title, sub, ic]) => `
      <button class="row" data-tool="${key}">
        <span class="avatar" style="background:rgba(232,182,76,.13);color:var(--gold)">${icon(ic)}</span>
        <div class="grow"><div class="title">${title}</div><div class="sub">${sub}</div></div>
        <span class="muted">${icon("chev")}</span></button>`).join("")}
    </div>
    <h2 class="sec">Account</h2>
    <div class="list">
      <button class="row" id="change-pass"><span class="avatar" style="background:rgba(103,199,255,.13);color:var(--blue)">${icon("lock")}</span>
        <div class="grow"><div class="title">Change password</div><div class="sub">Same password as the website</div></div>
        <span class="muted">${icon("chev")}</span></button>
      <button class="row" id="server-set"><span class="avatar" style="background:rgba(103,199,255,.13);color:var(--blue)">${icon("server")}</span>
        <div class="grow"><div class="title">Server</div><div class="sub">${esc(apiBase())}</div></div>
        <span class="muted">${icon("chev")}</span></button>
      <button class="row" id="logout"><span class="avatar" style="background:rgba(255,107,122,.13);color:var(--red)">${icon("logout")}</span>
        <div class="grow"><div class="title">Log out</div><div class="sub">${esc(state.user?.email || "")}</div></div></button>
    </div>
    <p class="tiny" style="text-align:center;margin-top:20px">Parth Vision app v${APP_VERSION} ·
      Education only, not financial advice.</p>`;
  screen.querySelectorAll("[data-tool]").forEach((b) =>
    b.addEventListener("click", () => openTool(b.dataset.tool)));
  screen.querySelector("#edit-profile").addEventListener("click", openEditProfile);
  screen.querySelector("#change-pass").addEventListener("click", openChangePassword);
  screen.querySelector("#server-set").addEventListener("click", openServerSettings);
  screen.querySelector("#logout").addEventListener("click", () => {
    session.clear(); state.user = null; state.profile = null; state.unread = 0; state.guest = false;
    state.authMode = "login"; render(); toast("Logged out.");
  });
}

function openEditProfile() {
  const p = localProfile();
  /* Only server-allowlisted colours can be saved; map any old on-device
     colour to the server default. */
  let colour = SERVER_PROFILE_COLOURS.includes(myColour()) ? myColour() : SERVER_PROFILE_COLOURS[0];
  const locked = Boolean(state.profile?.usernameLocked ?? state.user?.username_locked);
  pushScreen("Edit profile", (body) => {
    body.innerHTML = `
      <div style="text-align:center;padding:8px 0 18px">
        <div style="display:flex;justify-content:center" id="ep-avatar">${avatarHtml(displayName(), colour, "lg")}</div>
      </div>
      ${field("Display name", `<input id="ep-name" maxlength="60" value="${esc(state.profile?.displayName || p.displayName || "")}" placeholder="${esc(state.user?.username || "Your name")}">`)}
      ${field("Bio", `<textarea id="ep-bio" maxlength="280" placeholder="Discipline over emotion.">${esc(myBio())}</textarea>`,
        "Up to 280 characters. Shown on your public profile.")}
      <div class="field"><label>Profile colour</label>
        <div class="swatches">${SERVER_PROFILE_COLOURS.map((c) =>
          `<button class="swatch${c === colour ? " sel" : ""}" data-colour="${c}" style="background:${c}" aria-label="Colour ${c}"></button>`).join("")}
        </div></div>
      ${locked
        ? field("Handle (locked)", `<input value="${esc(state.user?.handle || `@${state.user?.username || ""}`)}" disabled>`,
            "Your username is permanently locked, so the handle cannot change. Display name, bio and colour can still change.")
        : field("Handle", `<input id="ep-handle" value="${esc(state.user?.username || "")}" placeholder="yourname">`,
            "Your unique public @handle. Start with a letter; letters, numbers and underscore.")}
      ${locked ? "" : '<div id="handle-hint" class="tiny" style="margin:-6px 0 12px"></div>'}
      ${field("Base currency", `<select id="ep-currency">
          ${["INR", "USD", "EUR", "GBP", "AED", "JPY"].map((c) =>
            `<option ${c === baseCurrency() ? "selected" : ""}>${c}</option>`).join("")}</select>`)}
      <div id="ep-err"></div>
      <button class="btn" id="ep-save">Save profile</button>
      <p class="tiny" style="margin-top:14px">Your profile is saved to your Parth Vision
        account and shows the same on the website and in chat. Text only — no photo upload.</p>`;
    wireHandleHint(body.querySelector("#ep-handle"), body.querySelector("#handle-hint"));
    body.querySelectorAll("[data-colour]").forEach((b) => b.addEventListener("click", () => {
      colour = b.dataset.colour;
      body.querySelectorAll("[data-colour]").forEach((x) => x.classList.toggle("sel", x === b));
      body.querySelector("#ep-avatar").innerHTML =
        avatarHtml(val(body, "#ep-name") || displayName(), colour, "lg");
    }));
    body.querySelector("#ep-save").addEventListener("click", async (e) => {
      const errBox = body.querySelector("#ep-err");
      errBox.innerHTML = "";
      let savedOnDeviceOnly = false;
      try {
        await withBusy(e.currentTarget, async () => {
          const name = val(body, "#ep-name").slice(0, 60);
          const bio = val(body, "#ep-bio").slice(0, 280);
          const handleName = locked ? "" :
            val(body, "#ep-handle").replace(/^@/, "").toLowerCase();
          if (!locked && handleName && handleName !== state.user?.username
              && !/^[a-z][a-z0-9_]{2,29}$/.test(handleName)) {
            throw new Error("Handle must be 3-30 characters: start with a letter, then letters, numbers or underscore.");
          }
          try {
            /* One server save for name/bio/colour/handle (v5.16.0). The
               server rejects a taken/reserved handle and a locked one. */
            const data = await Profile.update({
              display_name: name, bio, profile_colour: colour,
              ...(handleName && handleName !== state.user?.username
                ? { handle: `@${handleName}` } : {}),
            });
            applyProfile(data.profile);
            if (data.user) { state.user = { ...state.user, ...data.user }; session.save(null, state.user); }
          } catch (err) {
            if (err.status !== 404) throw err;
            /* Older server without /api/profile: keep the previous
               behaviour (lock-username + on-device name/bio/colour). */
            savedOnDeviceOnly = true;
            if (!locked && handleName && handleName !== state.user?.username) {
              const data = await Auth.lockUsername(handleName);
              state.user = { ...state.user, username: data.username, username_locked: true };
            }
            saveLocalProfile({ displayName: name, bio, colour });
          }
          const currency = val(body, "#ep-currency");
          if (currency && currency !== baseCurrency()) {
            await Auth.settings(currency, state.user?.country || "");
            state.user = { ...state.user, base_currency: currency };
          }
          session.save(null, state.user);
        });
        toast(savedOnDeviceOnly
          ? "Saved on this device — profile sync is not active on this server yet."
          : "Profile saved to your account.");
        popScreen(); render();
      } catch (err) { errBox.innerHTML = errorHtml(err); }
    });
  });
}

function openChangePassword() {
  openSheet("Change password", `
    ${field("Current password", '<input id="cp-old" type="password" autocomplete="current-password">')}
    ${field("New password", '<input id="cp-new" type="password" autocomplete="new-password" placeholder="At least 8 characters">')}
    <button class="btn" id="cp-go">Update password</button>`, (sheet, close) => {
    sheet.querySelector("#cp-go").addEventListener("click", async (e) => {
      const oldP = val(sheet, "#cp-old"), newP = val(sheet, "#cp-new");
      if (newP.length < 8) return toast("New password must be at least 8 characters.", true);
      try {
        await withBusy(e.currentTarget, () => Auth.changePassword(oldP, newP));
        close(); toast("Password updated.");
      } catch { /* toast shown */ }
    });
  });
}

function openServerSettings() {
  openSheet("Server", `
    <p class="small muted" style="margin-top:0">The app uses the same backend as the website.
      Change this only for local development or staging.</p>
    ${field("API base URL", `<input id="sv-url" value="${esc(apiBase())}" placeholder="${DEFAULT_API_BASE}">`,
      `Default: ${DEFAULT_API_BASE}`)}
    <button class="btn" id="sv-save">Save server</button>
    <button class="btn ghost" id="sv-reset" style="margin-top:10px">Reset to default</button>`,
    (sheet, close) => {
      sheet.querySelector("#sv-save").addEventListener("click", () => {
        setApiBase(val(sheet, "#sv-url"));
        close(); toast(`Server set to ${apiBase()}`); render();
      });
      sheet.querySelector("#sv-reset").addEventListener("click", () => {
        setApiBase(""); close(); toast("Server reset to default."); render();
      });
    });
}

/* ---------------- journal ---------------- */
function openJournal() {
  let marketType = "futures", trades = [];
  pushScreen("Trading Journal", (body, stackEl) => {
    body.innerHTML = `
      <div class="seg" id="j-seg">
        <button data-mt="futures">Futures</button><button data-mt="spot">Spot &amp; DCA</button>
      </div>
      <div id="j-spot-link"></div>
      <div id="j-summary" style="margin:14px 0"></div>
      <div id="j-list">${loadingHtml(3)}</div>
      <p class="tiny" style="margin-top:14px">P&amp;L is calculated automatically by the server
        from entry, exit and quantity — you never type it by hand.</p>`;
    const fab = document.createElement("button");
    fab.className = "fab"; fab.innerHTML = `${icon("plus")} Add trade`;
    stackEl.appendChild(fab);
    const listEl = body.querySelector("#j-list");
    const segBtns = body.querySelectorAll("#j-seg button");

    const draw = () => {
      segBtns.forEach((b) => b.classList.toggle("active", b.dataset.mt === marketType));
      const spotLink = body.querySelector("#j-spot-link");
      spotLink.innerHTML = marketType === "spot" ? `
        <button class="row" id="j-open-spot" style="margin-top:14px">
          <span class="avatar" style="background:rgba(232,182,76,.13);color:var(--gold)">${icon("coins")}</span>
          <div class="grow"><div class="title">Spot DCA holdings</div>
            <div class="sub" style="white-space:normal">Same coin merges into one holding — average price, live value, sell and history</div></div>
          <span class="muted">${icon("chev")}</span></button>` : "";
      spotLink.querySelector("#j-open-spot")?.addEventListener("click", openSpotDca);
      const total = trades.reduce((a, t) => a + num(t.pnl), 0);
      const wins = trades.filter((t) => num(t.pnl) > 0).length;
      body.querySelector("#j-summary").innerHTML = `<div class="grid2">
        <div class="card stat"><div class="label">${marketType === "futures" ? "Futures" : "Spot"} P&amp;L</div>
          <div class="value ${total >= 0 ? "pos" : "neg"}">${signedMoney(total, "USD")}</div>
          <div class="hint">${trades.length} trades</div></div>
        <div class="card stat"><div class="label">Win rate</div>
          <div class="value">${trades.length ? Math.round((wins / trades.length) * 100) : 0}%</div>
          <div class="hint">${wins} winning trades</div></div></div>`;
      listEl.innerHTML = trades.length ? `<div class="list">${trades.map((t) => `
        <div class="row"><div class="grow">
            <div class="title">${esc(t.symbol)} <span class="pill ${t.side === "SELL" ? "negp" : "posp"}">${esc(t.side)}</span>
              ${t.is_favourite ? '<span class="pill goldp">★</span>' : ""}</div>
            <div class="sub">${price(t.entry_price)} → ${t.exit_price ? price(t.exit_price) : "open"} ·
              Qty ${num(t.quantity ?? t.lot_size)} · ${fmtDate(t.traded_at)}</div>
            ${t.notes ? `<div class="sub">${esc(t.notes)}</div>` : ""}</div>
          <div class="right"><div class="title ${num(t.pnl) >= 0 ? "pos" : "neg"}">${signedMoney(t.pnl, t.currency || "USD")}</div>
            <div class="tiny">${esc(t.result || "")}${t.risk_reward ? ` · RR ${esc(t.risk_reward)}` : ""}</div>
            <button class="tiny" data-del-trade="${esc(t.id)}" style="color:var(--red);margin-top:4px">Delete</button></div>
        </div>`).join("")}</div>`
        : emptyHtml("No trades recorded yet",
            marketType === "futures" ? "Free plan: 3 futures entries per day. Premium: unlimited."
                                     : "Record spot buys and DCA lots here.");
      listEl.querySelectorAll("[data-del-trade]").forEach((b) =>
        b.addEventListener("click", async () => {
          if (!confirm("Delete this journal entry?")) return;
          try {
            await Journal.remove(b.dataset.delTrade);
            trades = trades.filter((t) => t.id !== b.dataset.delTrade);
            draw(); toast("Trade deleted.");
          } catch (err) { toast(err.message, true); }
        }));
    };
    const load = async () => {
      listEl.innerHTML = loadingHtml(3);
      try {
        const data = await Journal.list(marketType);
        trades = data.trades || [];
        draw();
      } catch (err) { listEl.innerHTML = errorHtml(err); }
    };
    segBtns.forEach((b) => b.addEventListener("click", () => { marketType = b.dataset.mt; load(); }));
    fab.addEventListener("click", () => openAddTrade(marketType, load));
    load();
  });
}

function openAddTrade(marketType, onDone) {
  openSheet(`Add ${marketType === "futures" ? "futures" : "spot"} trade`, `
    <div class="frow">
      ${field("Symbol / pair", '<input id="t-symbol" placeholder="BTCUSDT / XAUUSD / EURUSD">')}
      ${field("Side", '<select id="t-side"><option>BUY</option><option>SELL</option></select>')}
    </div>
    <div class="frow">
      ${field("Entry price", '<input id="t-entry" type="number" step="any" inputmode="decimal" placeholder="0.00">')}
      ${field("Exit price", '<input id="t-exit" type="number" step="any" inputmode="decimal" placeholder="Leave blank if open">')}
    </div>
    <div class="frow">
      ${field(marketType === "futures" ? "Quantity / lot" : "Quantity", '<input id="t-qty" type="number" step="any" inputmode="decimal" placeholder="0.01">')}
      ${field("Currency", `<select id="t-cur"><option>USD</option><option ${baseCurrency() === "INR" ? "selected" : ""}>INR</option><option>EUR</option><option>GBP</option></select>`)}
    </div>
    <div class="frow">
      ${field("Stop loss", '<input id="t-sl" type="number" step="any" inputmode="decimal" placeholder="Optional">')}
      ${field("Take profit", '<input id="t-tp" type="number" step="any" inputmode="decimal" placeholder="Optional">')}
    </div>
    ${field("Date", `<input id="t-date" type="date" value="${todayStr()}">`)}
    ${field("Notes", '<textarea id="t-notes" placeholder="Plan, setup, mistake, lesson…"></textarea>')}
    <div class="card" id="t-preview" style="margin-bottom:14px">
      <span class="muted small">Automatic P&amp;L preview</span>
      <div class="title" id="t-preview-val" style="font-size:20px;font-weight:800">—</div>
      <div class="tiny">Final P&amp;L is calculated by the server with the instrument's lot size and FX.</div>
    </div>
    <button class="btn" id="t-save">Save trade</button>`, (sheet, close) => {
    const preview = () => {
      const entry = num(val(sheet, "#t-entry"), NaN), exit = num(val(sheet, "#t-exit"), NaN);
      const qty = num(val(sheet, "#t-qty"), NaN), side = val(sheet, "#t-side");
      const el = sheet.querySelector("#t-preview-val");
      if ([entry, exit, qty].some((n) => !Number.isFinite(n))) { el.textContent = "—"; el.className = "title"; return; }
      const pnl = (exit - entry) * (side === "SELL" ? -1 : 1) * qty;
      el.textContent = signedMoney(pnl, val(sheet, "#t-cur") || "USD");
      el.className = `title ${pnl >= 0 ? "pos" : "neg"}`;
    };
    sheet.querySelectorAll("input,select").forEach((i) => i.addEventListener("input", preview));
    sheet.querySelector("#t-save").addEventListener("click", async (e) => {
      const symbol = val(sheet, "#t-symbol").toUpperCase();
      if (!symbol) return toast("Symbol or pair is required.", true);
      const body = {
        marketType, symbol, side: val(sheet, "#t-side"),
        entryPrice: val(sheet, "#t-entry") || null,
        exitPrice: val(sheet, "#t-exit") || null,
        quantity: val(sheet, "#t-qty") || null,
        slPrice: val(sheet, "#t-sl") || null,
        tpPrice: val(sheet, "#t-tp") || null,
        currency: val(sheet, "#t-cur") || "USD",
        tradedAt: val(sheet, "#t-date") ? `${val(sheet, "#t-date")}T12:00:00` : null,
        notes: val(sheet, "#t-notes"),
      };
      try {
        const data = await withBusy(e.currentTarget, () => Journal.add(body));
        close();
        const pnl = data.calculation?.autoPnl;
        toast(pnl === null || pnl === undefined ? "Trade saved."
          : `Trade saved. Automatic P&L ${signedMoney(pnl, data.trade?.currency || body.currency)}.`);
        onDone();
      } catch (err) {
        if (err.code === "CONFIRM_LARGE_LOT" && confirm(`${err.message}\n\nSave anyway?`)) {
          try {
            await Journal.add({ ...body, confirmLargeLot: true });
            close(); toast("Trade saved."); onDone();
          } catch (err2) { toast(err2.message, true); }
        }
      }
    });
  });
}

/* ---------------- Spot DCA holdings + calculators ----------------
   One holding per coin (backend v5.17.0): buying the same coin again
   merges into the same holding with an updated average buy price.
   Tapping a holding opens its full buy/sell history. Current value and
   unrealised P/L use the live Markets ticker price; a sell records the
   realised profit/loss against the average buy price in history and
   the remaining quantity updates. Prices are never invented — when no
   live price is available the value shows as unavailable and a price
   can be entered by hand on the holding screen. */
const coinKey = (symbol) => {
  let s = String(symbol || "").toUpperCase().replace(/[\s/_-]/g, "");
  if (s === "GOLD") s = "XAU";
  if (s === "SILVER") s = "XAG";
  for (const suffix of ["USDT", "USDC", "USD"]) {
    if (s.length > suffix.length && s.endsWith(suffix)) { s = s.slice(0, -suffix.length); break; }
  }
  return s;
};
const fmtQty = (v, maxDigits = 8) => {
  const n = num(v);
  return n.toLocaleString("en-US", { maximumFractionDigits: maxDigits });
};
const usdPrice = (v) => (Number.isFinite(Number(v)) && v !== null && v !== ""
  ? `$${price(v)}` : "—");

/* Defensive merge: the server already merges repeat buys of the same
   coin, but if a response ever contains the same coin twice the app
   still shows one holding with a weighted average price. */
function mergeHoldings(list) {
  const byCoin = new Map();
  for (const h of list || []) {
    const key = coinKey(h.symbol);
    if (!key) continue;
    const qty = num(h.quantity), avg = num(h.averagePrice);
    const prev = byCoin.get(key);
    if (!prev) {
      byCoin.set(key, { symbol: String(h.symbol).toUpperCase(), key, quantity: qty,
        averagePrice: avg, realisedPnl: num(h.realisedPnl),
        currency: h.currency || "USD",
        currentPrice: h.currentPrice ?? h.marketPrice ?? null,
        history: [...(h.history || [])] });
    } else {
      const totalQty = prev.quantity + qty;
      prev.averagePrice = totalQty > 0
        ? (prev.quantity * prev.averagePrice + qty * avg) / totalQty : avg;
      prev.quantity = totalQty;
      prev.realisedPnl += num(h.realisedPnl);
      if (prev.currentPrice === null) prev.currentPrice = h.currentPrice ?? h.marketPrice ?? null;
      prev.history.push(...(h.history || []));
    }
  }
  return [...byCoin.values()].sort((a, b) =>
    (b.quantity * b.averagePrice) - (a.quantity * a.averagePrice));
}
function marketPriceMap(items) {
  const map = new Map();
  for (const item of items || []) {
    const key = coinKey(item.symbol);
    if (key && Number.isFinite(Number(item.price))) map.set(key, num(item.price));
  }
  return map;
}
function holdingCalc(h, market) {
  const qty = num(h.quantity), avg = num(h.averagePrice);
  const live = market.get(h.key);
  const marketPrice = live !== undefined ? live
    : (h.currentPrice !== null && h.currentPrice !== undefined ? num(h.currentPrice) : null);
  const cost = qty * avg;
  const value = marketPrice === null ? null : qty * marketPrice;
  const unrealised = value === null ? null : value - cost;
  return { qty, avg, cost, marketPrice, value, unrealised,
    unrealisedPct: unrealised === null || cost <= 0 ? null : (unrealised / cost) * 100,
    realised: num(h.realisedPnl), currency: h.currency || "USD" };
}
const sortedHistory = (h) => [...(h.history || [])].sort((a, b) =>
  String(b.date || "").localeCompare(String(a.date || "")));

/* DCA calculator (shared by the Calculators screen and the Spot DCA
   screen). Equal buys at a price that moves by a fixed percentage each
   buy, optionally combined with an existing holding. */
function dcaCalculatorHtml(p) {
  return `<div class="card">
    <div class="frow">
      ${field("Amount per buy ($)", `<input id="${p}-amount" type="number" step="any" inputmode="decimal" value="100">`)}
      ${field("Number of buys", `<input id="${p}-buys" type="number" step="1" inputmode="numeric" value="10">`)}
    </div>
    <div class="frow">
      ${field("First buy price ($)", `<input id="${p}-price" type="number" step="any" inputmode="decimal" value="100">`)}
      ${field("Price change each buy (%)", `<input id="${p}-change" type="number" step="any" inputmode="decimal" value="-2">`,
        "Use a negative number for a falling price, positive for a rising price.")}
    </div>
    <div class="frow">
      ${field("Already holding (quantity)", `<input id="${p}-held-qty" type="number" step="any" inputmode="decimal" value="0">`)}
      ${field("Your average buy price ($)", `<input id="${p}-held-avg" type="number" step="any" inputmode="decimal" value="0">`)}
    </div>
    <div id="${p}-out"></div>
    <div id="${p}-schedule" style="margin-top:12px"></div>
    <p class="tiny" style="margin:12px 0 0">Planning tool only. Real prices do not move in a
      straight line, and averaging down does not remove risk. This does not promise any return.</p>
  </div>`;
}
function wireDcaCalculator(root, p) {
  const out = root.querySelector(`#${p}-out`);
  const scheduleEl = root.querySelector(`#${p}-schedule`);
  if (!out) return;
  const calc = () => {
    const amount = num(val(root, `#${p}-amount`));
    const buys = Math.max(0, Math.min(120, Math.round(num(val(root, `#${p}-buys`)))));
    const firstPrice = num(val(root, `#${p}-price`));
    const change = num(val(root, `#${p}-change`)) / 100;
    const heldQty = num(val(root, `#${p}-held-qty`));
    const heldAvg = num(val(root, `#${p}-held-avg`));
    if (amount <= 0 || buys <= 0 || firstPrice <= 0) {
      out.innerHTML = `<p class="small muted" style="margin:0">Enter an amount, number of buys
        and a first buy price to see the average price.</p>`;
      scheduleEl.innerHTML = "";
      return;
    }
    let qtyBought = 0, lastPrice = firstPrice;
    const rows = [];
    for (let i = 0; i < buys; i++) {
      const buyPrice = firstPrice * Math.pow(1 + change, i);
      const qty = amount / buyPrice;
      qtyBought += qty; lastPrice = buyPrice;
      rows.push({ n: i + 1, buyPrice, qty });
    }
    const invested = amount * buys;
    const avgOfBuys = invested / qtyBought;
    const totalQty = heldQty + qtyBought;
    const totalCost = heldQty * heldAvg + invested;
    const combinedAvg = totalQty > 0 ? totalCost / totalQty : 0;
    const valueAtLast = totalQty * lastPrice;
    const pnlAtLast = valueAtLast - totalCost;
    out.innerHTML = `<div class="grid2">
      <div class="card stat"><div class="label">Total invested</div>
        <div class="value sm">${money(invested, "USD")}</div>
        <div class="hint">${buys} buys of ${money(amount, "USD", 0)}</div></div>
      <div class="card stat"><div class="label">Quantity bought</div>
        <div class="value sm">${fmtQty(qtyBought, 6)}</div>
        <div class="hint">Average buy price ${usdPrice(avgOfBuys)}</div></div>
      <div class="card stat"><div class="label">${heldQty > 0 ? "New average price" : "Break-even price"}</div>
        <div class="value sm gold">${usdPrice(combinedAvg)}</div>
        <div class="hint">Total quantity ${fmtQty(totalQty, 6)}</div></div>
      <div class="card stat"><div class="label">Value at last buy price</div>
        <div class="value sm">${money(valueAtLast, "USD")}</div>
        <div class="hint ${pnlAtLast >= 0 ? "pos" : "neg"}">${signedMoney(pnlAtLast, "USD")} at ${usdPrice(lastPrice)}</div></div>
    </div>`;
    const shown = rows.slice(0, 12);
    scheduleEl.innerHTML = `<div class="small muted" style="margin-bottom:6px">Buy schedule</div>
      ${shown.map((r) => `<div class="dca-row"><span>Buy ${r.n} at ${usdPrice(r.buyPrice)}</span>
        <span>${fmtQty(r.qty, 6)} for ${money(amount, "USD", 0)}</span></div>`).join("")}
      ${rows.length > shown.length ? `<div class="dca-row"><span>… and ${rows.length - shown.length} more buys</span><span></span></div>` : ""}`;
  };
  root.querySelectorAll(`#${p}-amount,#${p}-buys,#${p}-price,#${p}-change,#${p}-held-qty,#${p}-held-avg`)
    .forEach((i) => i.addEventListener("input", calc));
  calc();
}

function openCalculators() {
  pushScreen("Calculators", (body) => {
    body.innerHTML = `
      <h2 class="sec" style="margin-top:2px">DCA calculator</h2>
      <p class="small muted" style="margin:0 2px 12px">Work out the average price when you buy
        the same coin again and again — including what a new buy does to a holding you already have.</p>
      ${dcaCalculatorHtml("calc-dca")}
      <h2 class="sec">SIP calculator</h2>
      <div class="card">
        <div class="frow">
          ${field("Monthly SIP (₹)", '<input id="calc-sip-amt" type="number" inputmode="decimal" value="5000">')}
          ${field("Years", '<input id="calc-sip-yrs" type="number" inputmode="decimal" value="10">')}
        </div>
        ${field("Expected return % / year", '<input id="calc-sip-ret" type="number" inputmode="decimal" value="12">',
          "Example only — market returns are never guaranteed.")}
        <div id="calc-sip-out" class="small"></div>
        <button class="btn ghost" id="calc-open-sip" style="margin-top:14px">Open SIP &amp; Investment</button>
      </div>
      <h2 class="sec">EMI calculator</h2>
      <div class="card">
        <div class="frow">
          ${field("Loan amount (₹)", '<input id="calc-emi-amt" type="number" inputmode="decimal" value="500000">')}
          ${field("Interest % / year", '<input id="calc-emi-rate" type="number" inputmode="decimal" value="10">')}
        </div>
        ${field("Tenure (months)", '<input id="calc-emi-months" type="number" inputmode="decimal" value="60">')}
        <div id="calc-emi-out" class="small"></div>
        <button class="btn ghost" id="calc-open-emi" style="margin-top:14px">Open EMI &amp; Loans</button>
      </div>
      <p class="tiny" style="margin-top:16px">Calculators are for planning and education.
        They do not promise any return.</p>`;
    wireDcaCalculator(body, "calc-dca");
    const sipCalc = () => {
      const amt = num(val(body, "#calc-sip-amt")), yrs = num(val(body, "#calc-sip-yrs"));
      const r = num(val(body, "#calc-sip-ret")) / 1200, n = Math.round(yrs * 12);
      const fv = r > 0 ? amt * ((Math.pow(1 + r, n) - 1) / r) * (1 + r) : amt * n;
      body.querySelector("#calc-sip-out").innerHTML =
        `You invest <strong>${money(amt * n, "INR", 0)}</strong> · Estimated value
         <strong class="gold">${money(fv, "INR", 0)}</strong> · Estimated gain
         <strong class="pos">${money(fv - amt * n, "INR", 0)}</strong>`;
    };
    body.querySelectorAll("#calc-sip-amt,#calc-sip-yrs,#calc-sip-ret")
      .forEach((i) => i.addEventListener("input", sipCalc));
    sipCalc();
    const emiCalc = () => {
      const amt = num(val(body, "#calc-emi-amt")), months = num(val(body, "#calc-emi-months"));
      const r = num(val(body, "#calc-emi-rate")) / 1200;
      const emi = !amt || !months ? 0
        : r > 0 ? amt * r * Math.pow(1 + r, months) / (Math.pow(1 + r, months) - 1) : amt / months;
      body.querySelector("#calc-emi-out").innerHTML =
        `Monthly EMI <strong class="gold">${money(emi, "INR", 0)}</strong> · Total payable
         <strong>${money(emi * months, "INR", 0)}</strong> · Interest
         <strong class="neg">${money(emi * months - amt, "INR", 0)}</strong>`;
    };
    body.querySelectorAll("#calc-emi-amt,#calc-emi-rate,#calc-emi-months")
      .forEach((i) => i.addEventListener("input", emiCalc));
    emiCalc();
    body.querySelector("#calc-open-sip").addEventListener("click", openSip);
    body.querySelector("#calc-open-emi").addEventListener("click", openEmi);
  });
}

function openSpotDca() {
  let holdings = [], market = new Map(), notActive = false;
  pushScreen("Spot & DCA", (body, stackEl) => {
    body.innerHTML = `
      <div id="spot-summary">${loadingHtml(1)}</div>
      <h2 class="sec">Your holdings
        <button class="more" id="spot-refresh">Refresh prices</button></h2>
      <div id="spot-list">${loadingHtml(3)}</div>
      <p class="tiny" style="margin-top:12px">Buying the same coin again adds to the same
        holding and updates its average buy price. Tap a holding to see every buy and sell.
        Current value uses the live market price.</p>
      <h2 class="sec">DCA calculator</h2>
      ${dcaCalculatorHtml("spot-dca")}`;
    wireDcaCalculator(body, "spot-dca");
    const fab = document.createElement("button");
    fab.className = "fab"; fab.id = "spot-add-buy";
    fab.innerHTML = `${icon("plus")} Add buy`;
    stackEl.appendChild(fab);
    fab.addEventListener("click", () => openBuySheet("", () => load()));
    body.querySelector("#spot-refresh").addEventListener("click", async () => {
      await load(true); toast("Prices refreshed.");
    });

    const findHolding = (key) => holdings.find((h) => h.key === key);

    const holdingRowHtml = (h) => {
      const c = holdingCalc(h, market);
      const closed = c.qty <= 0;
      return `<button class="row holding" data-holding="${esc(h.key)}">
        <span class="avatar" style="background:rgba(232,182,76,.13);color:var(--gold);font-size:13px">${esc(h.key.slice(0, 4))}</span>
        <div class="grow">
          <div class="title">${esc(h.symbol)}${closed ? ' <span class="pill grey">Closed</span>' : ""}</div>
          <div class="sub">Qty ${fmtQty(c.qty)} · Avg buy ${usdPrice(c.avg)}</div>
          <div class="sub">${closed ? "No quantity remaining"
            : c.marketPrice === null ? "Live price unavailable"
            : `Market ${usdPrice(c.marketPrice)} · Value ${money(c.value, c.currency)}`}</div>
          ${c.realised ? `<div class="sub">Realised P&amp;L <span class="${c.realised >= 0 ? "pos" : "neg"}">${signedMoney(c.realised, c.currency)}</span></div>` : ""}
        </div>
        <div class="right">
          ${closed || c.unrealised === null
            ? `<div class="title ${c.realised >= 0 ? "pos" : "neg"}">${signedMoney(c.realised, c.currency)}</div>
               <div class="tiny">Realised</div>`
            : `<div class="title ${c.unrealised >= 0 ? "pos" : "neg"}">${signedMoney(c.unrealised, c.currency)}</div>
               <div class="tiny ${c.unrealised >= 0 ? "pos" : "neg"}">${pct(c.unrealisedPct)}</div>`}
        </div>
        <span class="muted">${icon("chev")}</span></button>`;
    };

    const draw = () => {
      const summaryEl = body.querySelector("#spot-summary");
      const listEl = body.querySelector("#spot-list");
      if (notActive) {
        summaryEl.innerHTML = "";
        listEl.innerHTML = emptyHtml("Spot DCA is not active on this server yet",
          "Your coin holdings will appear here once the server update is live. The DCA calculator below works now.");
        fab.style.display = "none";
        return;
      }
      fab.style.display = "";
      const active = holdings.filter((h) => num(h.quantity) > 0);
      const closed = holdings.filter((h) => num(h.quantity) <= 0);
      const calcs = active.map((h) => holdingCalc(h, market));
      const priced = calcs.filter((c) => c.value !== null);
      const totalValue = priced.reduce((a, c) => a + c.value, 0);
      const totalCost = priced.reduce((a, c) => a + c.cost, 0);
      const unrealised = totalValue - totalCost;
      const realised = holdings.reduce((a, h) => a + num(h.realisedPnl), 0);
      summaryEl.innerHTML = `<div class="grid2">
        <div class="card stat"><div class="label">Current value</div>
          <div class="value">${priced.length ? money(totalValue, "USD") : "—"}</div>
          <div class="hint">${active.length} holding${active.length === 1 ? "" : "s"}${priced.length < active.length ? ` · ${priced.length} priced live` : " · live prices"}</div></div>
        <div class="card stat"><div class="label">Unrealised P&amp;L</div>
          <div class="value ${unrealised >= 0 ? "pos" : "neg"}">${priced.length ? signedMoney(unrealised, "USD") : "—"}</div>
          <div class="hint">${totalCost > 0 ? pct((unrealised / totalCost) * 100) + " on cost" : "Add a buy to begin"}</div></div>
        <div class="card stat"><div class="label">Invested (at avg price)</div>
          <div class="value">${money(calcs.reduce((a, c) => a + c.cost, 0), "USD")}</div>
          <div class="hint">Quantity × average buy price</div></div>
        <div class="card stat"><div class="label">Realised P&amp;L</div>
          <div class="value ${realised >= 0 ? "pos" : "neg"}">${signedMoney(realised, "USD")}</div>
          <div class="hint">Booked from your sells</div></div>
      </div>`;
      listEl.innerHTML = holdings.length
        ? `<div class="list">${active.map(holdingRowHtml).join("")}</div>
           ${closed.length ? `<h2 class="sec">Closed holdings</h2>
             <div class="list">${closed.map(holdingRowHtml).join("")}</div>` : ""}`
        : emptyHtml("No spot holdings yet",
            "Tap Add buy and record your first coin. Buying the same coin again merges into one holding.");
      listEl.querySelectorAll("[data-holding]").forEach((b) =>
        b.addEventListener("click", () => openHoldingDetail(b.dataset.holding)));
    };

    const load = async (forceTicker = false) => {
      const [holdingsRes, tickerRes] = await Promise.allSettled([
        SpotHoldings.list(), getTicker(forceTicker)]);
      if (tickerRes.status === "fulfilled") market = marketPriceMap(tickerRes.value.items);
      if (holdingsRes.status === "fulfilled") {
        const data = holdingsRes.value;
        holdings = mergeHoldings(data.holdings || data.items || (Array.isArray(data) ? data : []));
        notActive = false;
        draw();
      } else if (holdingsRes.reason && holdingsRes.reason.status === 404) {
        notActive = true; holdings = []; draw();
      } else {
        body.querySelector("#spot-list").innerHTML = errorHtml(holdingsRes.reason);
        body.querySelector("#spot-summary").innerHTML = "";
      }
    };

    function openBuySheet(prefillSymbol, onDone) {
      const existingSymbols = holdings.map((h) => h.symbol);
      const marketSymbols = [...market.keys()];
      const options = [...new Set([...existingSymbols, ...marketSymbols])];
      openSheet("Add buy", `
        ${field("Coin symbol", `<input id="buy-symbol" list="buy-symbols" autocomplete="off"
            placeholder="BTC / ETH / SOL" value="${esc(prefillSymbol || "")}">
          <datalist id="buy-symbols">${options.map((s) => `<option value="${esc(s)}">`).join("")}</datalist>`,
          "Buying a coin you already hold adds to the same holding.")}
        <div class="frow">
          ${field("Quantity", '<input id="buy-qty" type="number" step="any" inputmode="decimal" placeholder="0.01">')}
          ${field("Buy price ($)", '<input id="buy-price" type="number" step="any" inputmode="decimal" placeholder="0.00">')}
        </div>
        ${field("Date", `<input id="buy-date" type="date" value="${todayStr()}">`)}
        <div class="card" id="buy-preview" style="margin-bottom:14px">
          <span class="muted small">Automatic calculation</span>
          <div id="buy-preview-val" class="small" style="margin-top:4px">Enter quantity and price.</div>
        </div>
        <button class="btn" id="buy-submit">Add buy</button>`, (sheet, close) => {
        let autoPrice = "";
        const symbolInput = sheet.querySelector("#buy-symbol");
        const priceInput = sheet.querySelector("#buy-price");
        const maybeFillPrice = () => {
          const live = market.get(coinKey(symbolInput.value));
          if (live !== undefined && (!priceInput.value || priceInput.value === autoPrice)) {
            autoPrice = String(live); priceInput.value = autoPrice;
          }
        };
        const preview = () => {
          maybeFillPrice();
          const symbol = symbolInput.value.trim().toUpperCase();
          const qty = num(val(sheet, "#buy-qty")), buyPrice = num(val(sheet, "#buy-price"));
          const el = sheet.querySelector("#buy-preview-val");
          if (!symbol || qty <= 0 || buyPrice <= 0) {
            el.textContent = "Enter quantity and price."; return;
          }
          const held = findHolding(coinKey(symbol));
          if (held && num(held.quantity) > 0) {
            const newQty = num(held.quantity) + qty;
            const newAvg = (num(held.quantity) * num(held.averagePrice) + qty * buyPrice) / newQty;
            el.innerHTML = `Total <strong>${money(qty * buyPrice, "USD")}</strong> ·
              merges into your ${esc(held.symbol)} holding · new quantity
              <strong>${fmtQty(newQty)}</strong> · new average buy price
              <strong class="gold">${usdPrice(newAvg)}</strong>`;
          } else {
            el.innerHTML = `Total <strong>${money(qty * buyPrice, "USD")}</strong> ·
              new ${esc(symbol)} holding of <strong>${fmtQty(qty)}</strong> at
              average buy price <strong class="gold">${usdPrice(buyPrice)}</strong>`;
          }
        };
        sheet.querySelectorAll("input").forEach((i) => i.addEventListener("input", preview));
        preview();
        sheet.querySelector("#buy-submit").addEventListener("click", async (e) => {
          const symbol = symbolInput.value.trim().toUpperCase();
          const qty = num(val(sheet, "#buy-qty")), buyPrice = num(val(sheet, "#buy-price"));
          const date = val(sheet, "#buy-date");
          if (!symbol) return toast("Coin symbol is required.", true);
          if (qty <= 0) return toast("Enter a quantity above 0.", true);
          if (buyPrice <= 0) return toast("Enter a buy price above 0.", true);
          if (!date) return toast("Date is required.", true);
          try {
            const data = await withBusy(e.currentTarget, () =>
              SpotHoldings.buy({ symbol, quantity: qty, price: buyPrice, date }));
            close();
            const avg = data.holding?.averagePrice;
            toast(avg !== undefined && avg !== null
              ? `Buy added. ${symbol} average buy price is now ${usdPrice(avg)}.`
              : `Buy added to your ${symbol} holding.`);
            await load();
            if (onDone) onDone(data);
          } catch { /* toast shown */ }
        });
      });
    }

    function openSellSheet(holding, onDone) {
      const c = holdingCalc(holding, market);
      openSheet(`Sell ${holding.symbol}`, `
        <p class="small muted" style="margin-top:0">You hold <strong>${fmtQty(c.qty)} ${esc(holding.symbol)}</strong>
          at an average buy price of <strong>${usdPrice(c.avg)}</strong>.
          Realised profit/loss is calculated automatically against this average price.</p>
        <div class="frow">
          ${field("Quantity to sell", `<input id="sell-qty" type="number" step="any" inputmode="decimal" placeholder="0.00">`)}
          ${field("Sell price ($)", `<input id="sell-price" type="number" step="any" inputmode="decimal"
              value="${c.marketPrice === null ? "" : c.marketPrice}" placeholder="0.00">`)}
        </div>
        <button class="btn ghost" id="sell-all" style="margin-bottom:14px">Sell all ${fmtQty(c.qty)} ${esc(holding.symbol)}</button>
        ${field("Date", `<input id="sell-date" type="date" value="${todayStr()}">`)}
        <div class="card" style="margin-bottom:14px">
          <span class="muted small">Automatic calculation</span>
          <div id="sell-preview-val" class="small" style="margin-top:4px">Enter quantity and sell price.</div>
        </div>
        <button class="btn danger" id="sell-submit">Sell</button>`, (sheet, close) => {
        const preview = () => {
          const qty = num(val(sheet, "#sell-qty")), sellPrice = num(val(sheet, "#sell-price"));
          const el = sheet.querySelector("#sell-preview-val");
          if (qty <= 0 || sellPrice <= 0) { el.textContent = "Enter quantity and sell price."; return; }
          if (qty > c.qty + 1e-9) {
            el.innerHTML = `<span class="neg">You hold only ${fmtQty(c.qty)} ${esc(holding.symbol)}.</span>`;
            return;
          }
          const realised = (sellPrice - c.avg) * qty;
          el.innerHTML = `You receive <strong>${money(qty * sellPrice, c.currency)}</strong> ·
            realised ${realised >= 0 ? "profit" : "loss"}
            <strong class="${realised >= 0 ? "pos" : "neg"}">${signedMoney(realised, c.currency)}</strong> ·
            remaining quantity <strong>${fmtQty(Math.max(0, c.qty - qty))} ${esc(holding.symbol)}</strong>`;
        };
        sheet.querySelectorAll("input").forEach((i) => i.addEventListener("input", preview));
        sheet.querySelector("#sell-all").addEventListener("click", () => {
          sheet.querySelector("#sell-qty").value = c.qty; preview();
        });
        preview();
        sheet.querySelector("#sell-submit").addEventListener("click", async (e) => {
          const qty = num(val(sheet, "#sell-qty")), sellPrice = num(val(sheet, "#sell-price"));
          const date = val(sheet, "#sell-date");
          if (qty <= 0) return toast("Enter a quantity above 0.", true);
          if (qty > c.qty + 1e-9) {
            return toast(`You hold only ${fmtQty(c.qty)} ${holding.symbol}.`, true);
          }
          if (sellPrice <= 0) return toast("Enter a sell price above 0.", true);
          if (!date) return toast("Date is required.", true);
          const previewRealised = (sellPrice - c.avg) * qty;
          try {
            const data = await withBusy(e.currentTarget, () =>
              SpotHoldings.sell({ symbol: holding.symbol, quantity: qty, price: sellPrice, date }));
            close();
            const realised = data.realisedPnl
              ?? (data.holding?.realisedPnl !== undefined && data.holding?.realisedPnl !== null
                ? num(data.holding.realisedPnl) - c.realised : previewRealised);
            toast(`Sold ${fmtQty(qty)} ${holding.symbol}. Realised ${num(realised) >= 0 ? "profit" : "loss"} ${signedMoney(realised, c.currency)}.`);
            await load();
            if (onDone) onDone(data, { qty, sellPrice, date, realised: num(realised) });
          } catch { /* toast shown */ }
        });
      });
    }

    function openHoldingDetail(key) {
      let override = null;      /* closed holding kept for its history */
      let manualPrice = null;   /* only when no live price is available */
      const current = () => findHolding(key) || override;
      pushScreen(`${current()?.symbol || key} holding`, (body) => {
        const drawDetail = () => {
          const h = current();
          if (!h) { body.innerHTML = emptyHtml("Holding not found", "Go back and refresh your holdings."); return; }
          const c = holdingCalc(h, market);
          const shownPrice = c.marketPrice !== null ? c.marketPrice : manualPrice;
          const value = shownPrice === null ? null : c.qty * shownPrice;
          const unrealised = value === null ? null : value - c.cost;
          const history = sortedHistory(h);
          body.innerHTML = `
            <div class="grid2">
              <div class="card stat"><div class="label">Quantity</div>
                <div class="value">${fmtQty(c.qty)}</div>
                <div class="hint">${esc(h.symbol)} remaining</div></div>
              <div class="card stat"><div class="label">Average buy price</div>
                <div class="value">${usdPrice(c.avg)}</div>
                <div class="hint">Invested ${money(c.cost, c.currency)}</div></div>
              <div class="card stat"><div class="label">Current market price</div>
                <div class="value">${usdPrice(shownPrice)}</div>
                <div class="hint">${c.marketPrice !== null ? "Live market price"
                  : manualPrice !== null ? "Price entered by you" : "Live price unavailable"}</div></div>
              <div class="card stat"><div class="label">Current value</div>
                <div class="value">${value === null ? "—" : money(value, c.currency)}</div>
                <div class="hint">Quantity × market price</div></div>
              <div class="card stat"><div class="label">Unrealised P&amp;L</div>
                <div class="value ${unrealised === null ? "" : unrealised >= 0 ? "pos" : "neg"}">${unrealised === null ? "—" : signedMoney(unrealised, c.currency)}</div>
                <div class="hint">${unrealised === null || c.cost <= 0 ? "Needs a market price" : pct((unrealised / c.cost) * 100) + " on invested amount"}</div></div>
              <div class="card stat"><div class="label">Realised P&amp;L</div>
                <div class="value ${c.realised >= 0 ? "pos" : "neg"}">${signedMoney(c.realised, c.currency)}</div>
                <div class="hint">Booked from sells in history</div></div>
            </div>
            ${c.marketPrice === null && c.qty > 0 ? `
              <div class="card" style="margin-top:12px">
                ${field("Current price ($) — enter to calculate value",
                  `<input id="spot-manual-price" type="number" step="any" inputmode="decimal"
                     value="${manualPrice === null ? "" : manualPrice}" placeholder="0.00">`,
                  "No live price is available for this coin right now, so no price is invented.")}
              </div>` : ""}
            <div class="btnrow" style="margin-top:14px">
              <button class="btn" id="spot-buy-more">${icon("plus")} Buy more</button>
              <button class="btn danger" id="spot-sell" ${c.qty <= 0 ? "disabled" : ""}>Sell</button>
            </div>
            <h2 class="sec">History</h2>
            ${history.length ? `<div class="list">${history.map((x) => {
              const isSell = x.type === "sell";
              const realised = x.realisedPnl === null || x.realisedPnl === undefined
                ? null : num(x.realisedPnl);
              return `<div class="row holding">
                <span class="pill ${isSell ? "negp" : "posp"}">${isSell ? "SELL" : "BUY"}</span>
                <div class="grow">
                  <div class="title">${fmtQty(x.quantity)} ${esc(h.symbol)} at ${usdPrice(x.price)}</div>
                  <div class="sub">${fmtDate(x.date)} · Total ${money(num(x.quantity) * num(x.price), c.currency)}</div>
                  ${isSell && realised !== null ? `<div class="sub">Realised ${realised >= 0 ? "profit" : "loss"}
                    <span class="${realised >= 0 ? "pos" : "neg"}">${signedMoney(realised, c.currency)}</span></div>` : ""}
                </div></div>`;
            }).join("")}</div>`
              : emptyHtml("No history yet", "Every buy and sell of this coin will appear here.")}
            <p class="tiny" style="margin-top:14px">Average buy price is quantity-weighted across
              all buys. A sell books realised profit/loss against that average price and reduces
              the remaining quantity automatically.</p>`;
          body.querySelector("#spot-manual-price")?.addEventListener("input", (e) => {
            const v = num(e.target.value, NaN);
            manualPrice = Number.isFinite(v) && v > 0 ? v : null;
            const pos = e.target.selectionStart;
            drawDetail();
            const input = body.querySelector("#spot-manual-price");
            if (input) { input.focus(); try { input.setSelectionRange(pos, pos); } catch { /* ignore */ } }
          });
          body.querySelector("#spot-buy-more").addEventListener("click", () =>
            openBuySheet(h.symbol, () => { override = null; drawDetail(); }));
          body.querySelector("#spot-sell")?.addEventListener("click", () => {
            if (c.qty <= 0) return;
            openSellSheet(h, (data, sold) => {
              if (!findHolding(key)) {
                /* Server removed the closed holding: keep its history,
                   including this sell, on screen. */
                override = { ...h, quantity: Math.max(0, c.qty - sold.qty),
                  realisedPnl: c.realised + sold.realised,
                  history: [...(h.history || []), { id: `sell-${Date.now()}`, type: "sell",
                    quantity: sold.qty, price: sold.sellPrice, date: sold.date,
                    realisedPnl: sold.realised }] };
              } else override = null;
              drawDetail();
            });
          });
        };
        drawDetail();
      });
    }

    load();
  });
}

/* ---------------- SIP & EMI (generic entries API) ---------------- */
function entryRowHtml(e, sub) {
  return `<div class="row"><div class="grow">
      <div class="title">${esc(e.title || "Entry")} <span class="pill grey">${esc(e.kind)}</span></div>
      <div class="sub">${esc(sub)}</div></div>
    <div class="right"><div class="title">${money(e.amount, e.currency || baseCurrency(), 0)}</div>
      <button class="tiny" data-del-entry="${esc(e.id)}" style="color:var(--red);margin-top:4px">Delete</button></div>
  </div>`;
}
function wireEntryDeletes(root, reload) {
  root.querySelectorAll("[data-del-entry]").forEach((b) => b.addEventListener("click", async () => {
    if (!confirm("Delete this entry?")) return;
    try { await Entries.remove(b.dataset.delEntry); toast("Entry deleted."); reload(); }
    catch (err) { toast(err.message, true); }
  }));
}

function openSip() {
  pushScreen("SIP & Investment", (body, stackEl) => {
    body.innerHTML = `<div id="sip-summary"></div>
      <h2 class="sec">Your plans</h2><div id="sip-list">${loadingHtml(2)}</div>
      <h2 class="sec">SIP calculator</h2>
      <div class="card">
        <div class="frow">
          ${field("Monthly SIP (₹)", '<input id="calc-amt" type="number" inputmode="decimal" value="5000">')}
          ${field("Years", '<input id="calc-yrs" type="number" inputmode="decimal" value="10">')}
        </div>
        ${field("Expected return % / year", '<input id="calc-ret" type="number" inputmode="decimal" value="12">',
          "Example only — market returns are never guaranteed.")}
        <div id="calc-out" class="small"></div>
      </div>`;
    const fab = document.createElement("button");
    fab.className = "fab"; fab.innerHTML = `${icon("plus")} Add SIP`;
    stackEl.appendChild(fab);
    const calc = () => {
      const amt = num(val(body, "#calc-amt")), yrs = num(val(body, "#calc-yrs"));
      const ret = num(val(body, "#calc-ret")) / 100;
      const n = Math.round(yrs * 12), r = ret / 12;
      const fv = r > 0 ? amt * ((Math.pow(1 + r, n) - 1) / r) * (1 + r) : amt * n;
      body.querySelector("#calc-out").innerHTML =
        `You invest <strong>${money(amt * n, "INR", 0)}</strong> · Estimated value
         <strong class="gold">${money(fv, "INR", 0)}</strong> · Estimated gain
         <strong class="pos">${money(fv - amt * n, "INR", 0)}</strong>`;
    };
    body.querySelectorAll("#calc-amt,#calc-yrs,#calc-ret")
      .forEach((i) => i.addEventListener("input", calc));
    calc();

    const load = async () => {
      try {
        const data = await Entries.list("sip");
        const entries = data.entries || [];
        const monthly = entries.filter((e) => e.kind === "sip")
          .reduce((a, e) => a + num(e.amount), 0);
        body.querySelector("#sip-summary").innerHTML = `<div class="grid2">
          <div class="card stat"><div class="label">Monthly SIP</div>
            <div class="value">${money(monthly, baseCurrency(), 0)}</div>
            <div class="hint">${entries.length} records</div></div>
          <div class="card stat"><div class="label">Yearly investing</div>
            <div class="value">${money(monthly * 12, baseCurrency(), 0)}</div>
            <div class="hint">Consistency over timing</div></div></div>`;
        const listEl = body.querySelector("#sip-list");
        listEl.innerHTML = entries.length ? `<div class="list">${entries.map((e) =>
          entryRowHtml(e, `${e.due_date ? `Due ${fmtDate(e.due_date)} · ` : ""}Added ${fmtDate(e.created_at)}`)).join("")}</div>`
          : emptyHtml("No SIP recorded yet", "Add your monthly SIP, investment or goal.");
        wireEntryDeletes(listEl, load);
      } catch (err) { body.querySelector("#sip-list").innerHTML = errorHtml(err); }
    };
    fab.addEventListener("click", () => {
      openSheet("Add SIP / investment", `
        ${field("Title", '<input id="s-title" placeholder="Index fund SIP">')}
        <div class="frow">
          ${field("Amount", '<input id="s-amount" type="number" step="any" inputmode="decimal" placeholder="5000">')}
          ${field("Type", '<select id="s-kind"><option value="sip">Monthly SIP</option><option value="investment">Investment</option><option value="goal">Goal</option></select>')}
        </div>
        <div class="frow">
          ${field("Currency", `<select id="s-cur"><option ${baseCurrency() === "INR" ? "selected" : ""}>INR</option><option>USD</option><option>EUR</option><option>GBP</option></select>`)}
          ${field("Next due date", `<input id="s-due" type="date" value="${todayStr()}">`)}
        </div>
        <button class="btn" id="s-save">Save</button>`, (sheet, close) => {
        sheet.querySelector("#s-save").addEventListener("click", async (e) => {
          if (!val(sheet, "#s-title") || num(val(sheet, "#s-amount")) <= 0) {
            return toast("Title and a valid amount are required.", true);
          }
          try {
            await withBusy(e.currentTarget, () => Entries.add({
              persona: "sip", kind: val(sheet, "#s-kind"), title: val(sheet, "#s-title"),
              amount: num(val(sheet, "#s-amount")), currency: val(sheet, "#s-cur"),
              dueDate: val(sheet, "#s-due") || null, data: {},
            }));
            close(); toast("SIP saved."); load();
          } catch { /* toast shown */ }
        });
      });
    });
    load();
  });
}

function openEmi() {
  pushScreen("EMI & Loans", (body, stackEl) => {
    body.innerHTML = `<div id="emi-summary"></div>
      <h2 class="sec">Loans &amp; payments</h2><div id="emi-list">${loadingHtml(2)}</div>
      <h2 class="sec">EMI calculator</h2>
      <div class="card">
        <div class="frow">
          ${field("Loan amount (₹)", '<input id="ec-amt" type="number" inputmode="decimal" value="500000">')}
          ${field("Interest % / year", '<input id="ec-rate" type="number" inputmode="decimal" value="10">')}
        </div>
        ${field("Tenure (months)", '<input id="ec-months" type="number" inputmode="decimal" value="60">')}
        <div id="ec-out" class="small"></div>
      </div>`;
    const fab = document.createElement("button");
    fab.className = "fab"; fab.innerHTML = `${icon("plus")} Add loan`;
    stackEl.appendChild(fab);
    const emiOf = (principal, annualRate, months) => {
      const r = annualRate / 1200;
      if (!principal || !months) return 0;
      return r > 0 ? principal * r * Math.pow(1 + r, months) / (Math.pow(1 + r, months) - 1)
                   : principal / months;
    };
    const calc = () => {
      const amt = num(val(body, "#ec-amt")), rate = num(val(body, "#ec-rate"));
      const months = num(val(body, "#ec-months"));
      const emi = emiOf(amt, rate, months);
      body.querySelector("#ec-out").innerHTML =
        `Monthly EMI <strong class="gold">${money(emi, "INR", 0)}</strong> · Total payable
         <strong>${money(emi * months, "INR", 0)}</strong> · Interest
         <strong class="neg">${money(emi * months - amt, "INR", 0)}</strong>`;
    };
    body.querySelectorAll("#ec-amt,#ec-rate,#ec-months")
      .forEach((i) => i.addEventListener("input", calc));
    calc();

    const load = async () => {
      try {
        const data = await Entries.list("emi");
        const entries = data.entries || [];
        const loans = entries.filter((e) => e.kind === "loan");
        const monthlyEmi = loans.reduce((a, e) => a + num(e.data?.emi), 0);
        body.querySelector("#emi-summary").innerHTML = `<div class="grid2">
          <div class="card stat"><div class="label">Monthly EMI</div>
            <div class="value">${money(monthlyEmi, baseCurrency(), 0)}</div>
            <div class="hint">${loans.length} loans recorded</div></div>
          <div class="card stat"><div class="label">Loan amount</div>
            <div class="value">${money(loans.reduce((a, e) => a + num(e.amount), 0), baseCurrency(), 0)}</div>
            <div class="hint">As recorded by you</div></div></div>`;
        const listEl = body.querySelector("#emi-list");
        listEl.innerHTML = entries.length ? `<div class="list">${entries.map((e) => {
          const d = e.data || {};
          const sub = e.kind === "loan"
            ? `EMI ${money(d.emi, e.currency || baseCurrency(), 0)}/month · ${num(d.rate)}% · ${num(d.tenureMonths)} months${e.due_date ? ` · Next ${fmtDate(e.due_date)}` : ""}`
            : `Paid ${fmtDate(e.created_at)}`;
          return entryRowHtml(e, sub);
        }).join("")}</div>`
          : emptyHtml("No loans recorded yet", "Add a loan and its EMI is calculated automatically.");
        wireEntryDeletes(listEl, load);
      } catch (err) { body.querySelector("#emi-list").innerHTML = errorHtml(err); }
    };
    fab.addEventListener("click", () => {
      openSheet("Add loan", `
        ${field("Title", '<input id="e-title" placeholder="Home loan / Bike loan">')}
        <div class="frow">
          ${field("Loan amount", '<input id="e-amount" type="number" step="any" inputmode="decimal" placeholder="500000">')}
          ${field("Interest % / year", '<input id="e-rate" type="number" step="any" inputmode="decimal" placeholder="10">')}
        </div>
        <div class="frow">
          ${field("Tenure (months)", '<input id="e-months" type="number" inputmode="decimal" placeholder="60">')}
          ${field("Next EMI date", `<input id="e-due" type="date" value="${todayStr()}">`)}
        </div>
        <div class="card" style="margin-bottom:14px"><span class="muted small">Automatic EMI</span>
          <div id="e-emi-out" style="font-size:20px;font-weight:800">—</div></div>
        <button class="btn" id="e-save">Save loan</button>`, (sheet, close) => {
        const update = () => {
          const emi = emiOf(num(val(sheet, "#e-amount")), num(val(sheet, "#e-rate")), num(val(sheet, "#e-months")));
          sheet.querySelector("#e-emi-out").textContent =
            emi ? `${money(emi, baseCurrency(), 0)} / month` : "—";
        };
        sheet.querySelectorAll("input").forEach((i) => i.addEventListener("input", update));
        sheet.querySelector("#e-save").addEventListener("click", async (e) => {
          const amount = num(val(sheet, "#e-amount")), rate = num(val(sheet, "#e-rate"));
          const months = num(val(sheet, "#e-months"));
          if (!val(sheet, "#e-title") || amount <= 0 || months <= 0) {
            return toast("Title, loan amount and tenure are required.", true);
          }
          try {
            await withBusy(e.currentTarget, () => Entries.add({
              persona: "emi", kind: "loan", title: val(sheet, "#e-title"),
              amount, currency: baseCurrency(), dueDate: val(sheet, "#e-due") || null,
              data: { rate, tenureMonths: months, emi: Math.round(emiOf(amount, rate, months) * 100) / 100 },
            }));
            close(); toast("Loan saved with automatic EMI."); load();
          } catch { /* toast shown */ }
        });
      });
    });
    load();
  });
}

/* ---------------- expenses ---------------- */
function openExpenses() {
  pushScreen("Daily Expenses", (body, stackEl) => {
    body.innerHTML = `<div id="x-top">${loadingHtml(2)}</div>
      <h2 class="sec">Accounts <button class="more" id="x-add-acc">Add account</button></h2>
      <div id="x-accounts"></div>
      <h2 class="sec">History</h2><div id="x-list">${loadingHtml(3)}</div>
      <p class="tiny" style="margin-top:14px">Only bank name, type and last 4 digits are recorded —
        never your full account number or password. Statement download is a Premium feature on the website.</p>`;
    const fab = document.createElement("button");
    fab.className = "fab"; fab.innerHTML = `${icon("plus")} Add entry`;
    stackEl.appendChild(fab);
    let data = null;

    const draw = () => {
      const ym = todayStr().slice(0, 7);
      const items = data.items || [];
      const spend = items.filter((i) => i.kind === "expense" && String(i.date).startsWith(ym))
        .reduce((a, i) => a + num(i.amount), 0);
      const income = items.filter((i) => i.kind === "income" && String(i.date).startsWith(ym))
        .reduce((a, i) => a + num(i.amount), 0);
      const budget = num(data.budget?.monthlyAmount);
      const budgetCur = data.budget?.currency || baseCurrency();
      const pctUsed = budget > 0 ? Math.min(100, (spend / budget) * 100) : 0;
      body.querySelector("#x-top").innerHTML = `
        <div class="grid2">
          <div class="card stat"><div class="label">Spent this month</div>
            <div class="value neg">${money(spend, budgetCur, 0)}</div>
            <div class="hint">Income ${money(income, budgetCur, 0)}</div></div>
          <div class="card stat"><div class="label">Monthly budget</div>
            <div class="value">${budget ? money(budget, budgetCur, 0) : "Not set"}</div>
            <div class="hint"><button id="x-budget" class="blue" style="font-weight:700">${budget ? "Change" : "Set budget"}</button></div></div>
        </div>
        ${budget ? `<div class="card" style="margin-top:12px">
          <div class="small muted" style="margin-bottom:8px">${Math.round(pctUsed)}% of budget used ·
            ${money(Math.max(0, budget - spend), budgetCur, 0)} left</div>
          <div class="progress"><i style="width:${pctUsed}%"></i></div></div>` : ""}`;
      body.querySelector("#x-budget").addEventListener("click", () => {
        openSheet("Monthly budget", `
          ${field("Budget amount", `<input id="b-amt" type="number" step="any" inputmode="decimal" value="${budget || ""}" placeholder="30000">`)}
          <button class="btn" id="b-save">Save budget</button>`, (sheet, close) => {
          sheet.querySelector("#b-save").addEventListener("click", async (e) => {
            try {
              await withBusy(e.currentTarget, () =>
                Expenses.setBudget(num(val(sheet, "#b-amt")), budgetCur));
              close(); toast("Budget saved."); load();
            } catch { /* toast shown */ }
          });
        });
      });
      const accounts = (data.accounts || []).filter((a) => !a.archived);
      body.querySelector("#x-accounts").innerHTML = accounts.length
        ? `<div class="list">${accounts.map((a) => `
            <div class="row"><span class="avatar" style="background:rgba(103,199,255,.13);color:var(--blue)">${icon("wallet")}</span>
              <div class="grow"><div class="title">${esc(a.bankName)}${a.last4 ? ` ••••${esc(a.last4)}` : ""}</div>
                <div class="sub">${esc(a.accountType)} · ${esc(a.purpose)}</div></div>
              <div class="right"><div class="title">${money(a.balance, a.currency, 0)}</div>
                <div class="tiny">Balance</div></div></div>`).join("")}</div>`
        : emptyHtml("No account records", "Add one to track balances automatically.");
      const listEl = body.querySelector("#x-list");
      listEl.innerHTML = items.length ? `<div class="list">${items.slice(0, 60).map((i) => {
        const sign = i.kind === "income" || (i.kind !== "expense" && num(i.amount) > 0) ? "+" : "-";
        const cls = sign === "+" ? "pos" : "neg";
        return `<div class="row"><div class="grow">
            <div class="title">${esc(i.category)}</div>
            <div class="sub">${fmtDate(i.date)}${i.note ? ` · ${esc(i.note)}` : ""}</div></div>
          <div class="right"><div class="title ${cls}">${sign}${money(Math.abs(num(i.amount)), i.currency, 0)}</div>
            ${i.kind === "expense" || i.kind === "income"
              ? `<button class="tiny" data-del-exp="${esc(i.id)}" style="color:var(--red);margin-top:4px">Delete</button>` : ""}
          </div></div>`;
      }).join("")}</div>`
        : emptyHtml("No entries yet", "Add your first expense or income.");
      listEl.querySelectorAll("[data-del-exp]").forEach((b) => b.addEventListener("click", async () => {
        if (!confirm("Delete this entry? Account balance will adjust automatically.")) return;
        try { await Expenses.remove(b.dataset.delExp); toast("Entry deleted."); load(); }
        catch (err) { toast(err.message, true); }
      }));
    };
    const load = async () => {
      try { data = await Expenses.get(); draw(); }
      catch (err) { body.querySelector("#x-top").innerHTML = errorHtml(err); }
    };
    body.querySelector("#x-add-acc").addEventListener("click", () => {
      openSheet("Add account record", `
        ${field("Bank name", '<input id="a-bank" placeholder="HDFC / SBI / ICICI">')}
        <div class="frow">
          ${field("Account type", '<select id="a-type"><option>Savings</option><option>Current</option><option>Salary</option><option>Other</option></select>')}
          ${field("Last 4 digits only", '<input id="a-last4" inputmode="numeric" maxlength="4" placeholder="1234">',
            "Never enter the full account number.")}
        </div>
        <div class="frow">
          ${field("Purpose", '<select id="a-purpose"><option>Salary</option><option>Business</option><option>Savings</option><option>Trading</option><option>Other</option></select>')}
          ${field("Current balance", '<input id="a-balance" type="number" step="any" inputmode="decimal" placeholder="0">')}
        </div>
        <button class="btn" id="a-save">Save account</button>`, (sheet, close) => {
        sheet.querySelector("#a-save").addEventListener("click", async (e) => {
          if (!val(sheet, "#a-bank")) return toast("Bank name is required.", true);
          try {
            await withBusy(e.currentTarget, () => Expenses.addAccount({
              bankName: val(sheet, "#a-bank"), accountType: val(sheet, "#a-type"),
              last4: val(sheet, "#a-last4"), purpose: val(sheet, "#a-purpose"),
              balance: num(val(sheet, "#a-balance")), currency: baseCurrency(),
            }));
            close(); toast("Account saved."); load();
          } catch { /* toast shown (includes free-plan limit message) */ }
        });
      });
    });
    fab.addEventListener("click", () => {
      const accounts = (data?.accounts || []).filter((a) => !a.archived);
      openSheet("Add expense / income", `
        <div class="seg" id="x-kind" style="margin-bottom:14px">
          <button data-k="expense" class="active">Expense</button><button data-k="income">Income</button>
        </div>
        <div class="frow">
          ${field("Amount", '<input id="x-amount" type="number" step="any" inputmode="decimal" placeholder="500">')}
          ${field("Category", `<select id="x-cat">${["Food", "Travel", "Bills", "Shopping", "Health", "Family", "Business", "Other"]
            .map((c) => `<option>${c}</option>`).join("")}</select>`)}
        </div>
        <div class="frow">
          ${field("Date", `<input id="x-date" type="date" value="${todayStr()}">`)}
          ${field("Account", `<select id="x-acc"><option value="">No account</option>
            ${accounts.map((a) => `<option value="${esc(a.id)}">${esc(a.bankName)}${a.last4 ? ` ••••${esc(a.last4)}` : ""} (${esc(a.currency)})</option>`).join("")}
          </select>`)}
        </div>
        ${field("Note", '<input id="x-note" placeholder="Optional">')}
        <button class="btn" id="x-save">Save entry</button>`, (sheet, close) => {
        let kind = "expense";
        sheet.querySelectorAll("#x-kind button").forEach((b) => b.addEventListener("click", () => {
          kind = b.dataset.k;
          sheet.querySelectorAll("#x-kind button").forEach((x) => x.classList.toggle("active", x === b));
        }));
        sheet.querySelector("#x-save").addEventListener("click", async (e) => {
          const amount = num(val(sheet, "#x-amount"));
          if (amount <= 0) return toast("Enter an amount above 0.", true);
          const accountId = val(sheet, "#x-acc") || null;
          const account = accounts.find((a) => a.id === accountId);
          try {
            const res = await withBusy(e.currentTarget, () => Expenses.add({
              kind, amount, category: val(sheet, "#x-cat"), date: val(sheet, "#x-date"),
              accountId, currency: account ? account.currency : baseCurrency(),
              note: val(sheet, "#x-note"),
            }));
            close();
            toast(res.accountBalance
              ? `Saved. ${res.accountBalance.label} balance is now ${money(res.accountBalance.balance, res.accountBalance.currency, 0)}.`
              : "Entry saved.");
            if (res.warning) setTimeout(() => toast(res.warning, true), 600);
            load();
          } catch { /* toast shown */ }
        });
      });
    });
    load();
  });
}

/* ---------------- schedule ---------------- */
function openSchedule() {
  let selected = todayStr();
  pushScreen("Schedule Planning", (body, stackEl) => {
    const days = Array.from({ length: 7 }, (_, i) => {
      const d = new Date(); d.setDate(d.getDate() + i);
      return { str: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`,
        dow: d.toLocaleDateString("en-IN", { weekday: "short" }), day: d.getDate() };
    });
    body.innerHTML = `
      <div class="datechips">${days.map((d) => `
        <button class="datechip${d.str === selected ? " active" : ""}" data-date="${d.str}">
          ${esc(d.dow)}<b>${d.day}</b></button>`).join("")}</div>
      <div id="sc-list">${loadingHtml(3)}</div>
      <p class="tiny" style="margin-top:14px">Plan the day, tick it done. Process over prediction.</p>`;
    const fab = document.createElement("button");
    fab.className = "fab"; fab.innerHTML = `${icon("plus")} Add task`;
    stackEl.appendChild(fab);
    const listEl = body.querySelector("#sc-list");

    const load = async () => {
      listEl.innerHTML = loadingHtml(2);
      try {
        const data = await Schedule.get(selected, selected);
        const occ = data.occurrences || [];
        listEl.innerHTML = occ.length ? `<div class="list">${occ.map((o) => `
          <div class="row">
            <button class="check${o.done ? " done" : ""}" data-done="${esc(o.taskId)}" data-state="${o.done ? "1" : "0"}"
              aria-label="Mark ${o.done ? "not done" : "done"}">${o.done ? icon("check") : ""}</button>
            <div class="grow"><div class="title ${o.done ? "done-title" : ""}" style="white-space:normal">${esc(o.title)}</div>
              <div class="sub">${esc(String(o.startTime).slice(0, 5))}${o.endTime ? `–${esc(String(o.endTime).slice(0, 5))}` : ""}
                · ${esc(o.category)}${o.repeatRule !== "once" ? ` · ${esc(o.repeatRule)}` : ""}</div></div>
            <button class="iconbtn" data-del-task="${esc(o.taskId)}" aria-label="Delete task">${icon("trash")}</button>
          </div>`).join("")}</div>`
          : emptyHtml("Nothing planned", "Add a task for this day.");
        listEl.querySelectorAll("[data-done]").forEach((b) => b.addEventListener("click", async () => {
          try {
            await Schedule.setDone(b.dataset.done, selected, b.dataset.state !== "1");
            load();
          } catch (err) { toast(err.message, true); }
        }));
        listEl.querySelectorAll("[data-del-task]").forEach((b) => b.addEventListener("click", async () => {
          if (!confirm("Delete this task (all its repeats)?")) return;
          try { await Schedule.remove(b.dataset.delTask); toast("Task deleted."); load(); }
          catch (err) { toast(err.message, true); }
        }));
      } catch (err) { listEl.innerHTML = errorHtml(err); }
    };
    body.querySelectorAll("[data-date]").forEach((b) => b.addEventListener("click", () => {
      selected = b.dataset.date;
      body.querySelectorAll("[data-date]").forEach((x) => x.classList.toggle("active", x === b));
      load();
    }));
    fab.addEventListener("click", () => {
      openSheet("Add task", `
        ${field("Title", '<input id="sc-title" placeholder="Market analysis / Reel upload / SIP check">')}
        <div class="frow">
          ${field("Date", `<input id="sc-date" type="date" value="${selected}">`)}
          ${field("Start time", '<input id="sc-time" type="time" value="09:00">')}
        </div>
        <div class="frow">
          ${field("Category", `<select id="sc-cat">${["Work", "Trading", "Family", "Health", "Content", "Personal"]
            .map((c) => `<option>${c}</option>`).join("")}</select>`)}
          ${field("Repeat", '<select id="sc-repeat"><option value="once">Once</option><option value="daily">Daily</option><option value="weekly">Weekly</option><option value="monthly">Monthly</option></select>')}
        </div>
        ${field("Notes", '<input id="sc-notes" placeholder="Optional">')}
        <button class="btn" id="sc-save">Save task</button>`, (sheet, close) => {
        sheet.querySelector("#sc-save").addEventListener("click", async (e) => {
          if (!val(sheet, "#sc-title")) return toast("Task title is required.", true);
          try {
            await withBusy(e.currentTarget, () => Schedule.add({
              title: val(sheet, "#sc-title"), category: val(sheet, "#sc-cat"),
              startDate: val(sheet, "#sc-date"), startTime: val(sheet, "#sc-time"),
              repeatRule: val(sheet, "#sc-repeat"), notes: val(sheet, "#sc-notes"),
              reminderMinutes: 15,
            }));
            close(); toast("Task saved."); load();
          } catch { /* toast shown */ }
        });
      });
    });
    load();
  });
}

/* ---------------- boot ---------------- */
async function boot() {
  initNative();
  render();
  if (session.loggedIn) {
    try {
      const data = await Auth.me();
      if (data.user) { state.user = { ...state.user, ...data.user }; session.save(null, state.user); }
      await refreshProfile(true, true);
    } catch { /* offline: keep cached user; 401 handler covers expiry */ }
  }
  const screenParam = params.get("screen");
  if (screenParam && session.loggedIn) {
    const toolParam = { "spot-dca": "spot", dca: "spot" }[screenParam] || screenParam;
    if (["journal", "spot", "sip", "emi", "expenses", "schedule", "calculators"].includes(toolParam)) openTool(toolParam);
    else if (screenParam === "edit-profile") openEditProfile();
  }
}
boot();
