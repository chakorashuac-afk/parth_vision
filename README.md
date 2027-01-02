# Parth Vision

**Trade With Purpose. Build With Vision.**

Parth Vision is a trading education, technology and financial intelligence
ecosystem. Visitors see a public overview homepage with free market tools.
After login, members enter a separate app with its own Dashboard, Trading
Journal (Futures and Spot & DCA kept separately), Job & Salary, Business,
SIP & Investment, EMI & Loans, calculators, goals and reminders — in INR,
USD or another major currency. The website UI is English only.

This is a real-use platform: dashboards show each logged-in user's own saved
entries, with add-entry forms for every section and clean empty states for
new accounts. There is no sample or placeholder data anywhere in the product.

Zero-hype standard: no signals, no guaranteed returns, no fake income claims.
Education and risk awareness only. Trading capital is always kept separate
from life money.

## Structure

- **Public (no login):** overview homepage, price ticker under the header
  (top-10 crypto, major forex pairs, Gold, Silver, Oil, Nasdaq, S&P 500,
  Dollar Index), Markets page with economic calendar and currency strength
  meter, calculators, Learn, pricing, FAQ. No dashboard or admin UI.
- **Member app (after login):** separate app shell with sidebar sections —
  Dashboard (Money Command Center + Money Health Score), Trading Journal
  with Futures and Spot & DCA tabs (data maintained separately), Job &
  Salary, Business, SIP & Investment, EMI & Loans, Calculators, Goals &
  Reminders, Markets, Learn, Membership, Settings, Log Out.
- **Admin Panel:** visible only when the admin account is logged in.
  Members never see it, and every admin API enforces admin role server-side.

## Trading journal auto-calculation

Futures and Spot forms calculate live while typing and again on the server
when saving: pips, points, % move, profit/loss in the selected currency
(converted with ECB rates when the instrument currency differs), risk to
SL, reward to TP, risk:reward, and result classification (TP Hit, SL Hit,
Trailing SL, Win, Loss, Breakeven). Conventions: forex pip 0.0001 (JPY
pairs 0.01), standard lot 100,000 units; Gold pip 0.10, 1 lot = 100 oz;
Silver pip 0.01, 1 lot = 5,000 oz; crypto/indices/oil P&L = price
difference x quantity. The assumption
is shown in the form. A manual broker P&L can override the auto value;
both are stored. Summary cards show net P&L, win rate, profit factor,
TP/SL/trailing counts and average pips. Database migrations are additive
(`ADD COLUMN IF NOT EXISTS` for every referenced column) and run on
startup, so older databases upgrade in place without losing data.

## Multi-currency

Display currency selector (INR, USD, EUR, GBP, AED, SGD, AUD, JPY and other
major currencies). Each entry stores its own currency; totals convert to the
display currency using Frankfurter (ECB) exchange rates cached server-side.
INR uses Indian digit grouping. Calculators follow the display currency.
Base currency and country are saved per user in Settings.

## Market data sources (honest limits)

- Crypto (BTC, ETH, XRP, BNB, SOL, DOGE, ADA, TRX, LINK, AVAX): live via
  Kraken public API, refreshed every second (server cache ~1 second). Touch/hold the ticker to pause and read prices, drag to scrub; it resumes automatically.
- Forex majors: Frankfurter ECB **daily reference rates** (not tick-live),
  change vs the previous business day.
- Gold and Silver: Gold-API spot price. Dollar Index: calculated from ECB
  rates with the standard ICE basket formula.
- Crude Oil, Nasdaq 100, S&P 500: Stooq quote CSV when reachable; if the
  source is unavailable the ticker shows "—" for that item. Prices are
  never invented.
- Economic calendar: Forex Factory weekly feed, cached ~20 minutes, with
  impact/currency filters and a countdown that activates 5 minutes before
  high-impact news, showing the affected pair's live price.
- Currency strength: basket method from ECB daily reference rates
  (latest vs previous business day), refreshed every minute.
- Endpoints: `GET /api/market/ticker`, `GET /api/market/calendar`,
  `GET /api/market/strength`, `GET /api/fx`. All public, no login needed,
  stale-on-error caching.

## Admin Panel

- **Overview:** total/active users (today, 7d, 30d), visitors, Pro members,
  USDT revenue, pending payments, conversion.
- **Traffic & Visitors:** visitors by hour (IST) and by day graphs, peak
  hour, top pages, devices, sources, Today/7/30-day ranges.
- **Trading Insights (aggregate only):** most-traded pairs, favourite and
  most-bought coins, Futures vs Spot, Long vs Short, DCA activity.
  Individual users' personal entries are never exposed in admin APIs.
- **Members & Payments:** search/filter members, manual Grant Premium /
  Remove Premium, payment approvals (approve grants Premium) and rejects.
- **Payment Settings:** BEP20 receiving address and Pro price in USDT.
- **Customise:** announcement banner, plan name, feature toggles, ticker
  symbols on/off, maintenance mode — persisted and applied to the site.

Premium has two paths: wallet-connect payment verified on-chain activates
Premium automatically; the admin can also grant or remove Premium manually.

## What is in this repository

- `index.html` — the complete frontend (public site + member app + admin
  panel) in the approved design: dark navy `#04070f`, gold `#e8b64c`, blue
  `#67c7ff`, Sora/Manrope/IBM Plex Mono, compact connected sections,
  official logo in header, sidebar, hero and footer.
- `server.js` — Node backend. Serves the frontend and the API:
  - Auth: sign up / log in (email or handle), `GET /api/me`, settings,
    username lock, password change (scrypt hashes, session tokens).
  - Entries: generic per-user API for Job, Business, SIP, EMI, goals and
    reminders, each entry with its own currency.
  - Trading: futures and spot trades (`market_type`), DCA lots, watchlist,
    DCA plans with fill tracking.
  - Payments: USDT on BNB Smart Chain (BEP20) from any EVM wallet, manual
    address + tx-hash fallback, "Open in MetaMask" deep link, on-chain
    verification with replay protection, automatic Premium activation.
  - Admin: dashboard, members, manual premium, customise, pricing,
    payment settings and review — all admin-role enforced.
  - Market data endpoints listed above; `GET /api/health`,
    `GET /api/config`, `POST /api/visit`.
  - Schema migrations are additive (`IF NOT EXISTS`) and never drop data.
- `sw.js` — service worker (offline shell cache + push notification display).
- `.env.example` — environment variables with placeholder values only.

## Run locally

```bash
npm install
npm start
```

Accounts, saved data and payments require PostgreSQL via `DATABASE_URL`
(copy `.env.example` to `.env` locally); tables are created automatically.
Without `DATABASE_URL`, the public site, calculators and market tools still
load, and account APIs return a clear service-unavailable response.

Never commit `.env` or any real secret — production values belong in the
hosting provider's environment settings only.

## Deploy

GitHub stores the code. GitHub Pages alone cannot run the backend, database,
login or payments, so deploy from this repository to a Node host
(for example Render, Railway or a VPS) with a managed PostgreSQL database
(for example Neon or Supabase):

1. Create the PostgreSQL database and copy its connection string.
2. Create a web service from this repository: build `npm install`,
   start `npm start`.
3. Set the environment variables below on the host.
4. Redeploy/restart so new code and variables take effect.
5. Point your domain at the service and enable HTTPS.

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string. Required for accounts, entries and payments. |
| `ADMIN_EMAIL` | Admin account email, created/promoted to admin on start. |
| `ADMIN_HANDLE` | Admin handle, for example `@youradminhandle`. |
| `ADMIN_PASSWORD` | Admin password, used when the admin account is first created. |
| `ADMIN_RESET_PASSWORD` | Optional. Set to `1` for one restart to reset the admin password, then remove it. |
| `PAYMENT_RECEIVING_ADDRESS` | Optional fallback BEP20 receiving address. Normally set in the Admin Panel. |
| `PAYMENT_AMOUNT_USDT` | Optional fallback price. Default `12`. |
| `BSC_RPC_URL` | Optional BNB Smart Chain RPC endpoint for payment verification. |

## Admin login — exact steps

1. Set `DATABASE_URL`, `ADMIN_EMAIL`, `ADMIN_HANDLE`, `ADMIN_PASSWORD` on
   the host and redeploy/restart. The server creates the admin account
   (or promotes the existing account with that email).
2. Open the website, tap **Log In**, and log in with that exact email and
   password (the handle also works).
3. You land in the member app; the sidebar shows **Admin Panel** only for
   the admin account. Open it to set the BEP20 receiving address under
   Payment Settings.
4. "Accounts are not active on this server yet" means the database is not
   connected — check `DATABASE_URL`. Wrong password after changing
   `ADMIN_PASSWORD`: set `ADMIN_RESET_PASSWORD=1`, restart once, log in,
   then remove that variable.

There are no default or hardcoded admin credentials in this repository.

## Membership and payments

- **Free Starter** — all dashboards, journal, calculators, market tools.
- **Pro Yearly** — **12 USDT/year** in USDT on BNB Smart Chain (BEP20)
  from any EVM wallet. Users need BEP20 USDT (not Ethereum ERC20) plus a
  little BNB for fees. The server verifies the transfer on-chain (USDT
  contract `0x55d398326f99059fF775485246999027B3197955`, 18 decimals) and
  activates Premium automatically for one year. Unverifiable payments wait
  for admin review and never activate on an unverified hash alone.
- Until the admin sets a receiving address, the site says payments are not
  configured and shows no address. Test with a small real payment first.

## Safety rules

- No passwords, API keys or payment secrets in this repository.
- No broker or exchange passwords/API keys are collected from users.
- User financial data is private; admin insights are aggregate only.
- Calculator and market data are education tools, not financial advice.


## v5.3.0 journal UX
- Add Trade / Add Spot Buy button opens a popup; entry, SL, TP, trailing SL, exit and lot auto-fill P&L in the P&L field with pips/points directly below it. No leverage field. Currency is set once at the top of each section and remembered.
- Saving shows a 10-second overview report (entry, SL, TP, trailing, exit, pips/points, total P&L, Win/Loss) with a Done button, then the trade is in the journal and summaries/dashboard update automatically.

## Free features (v5.3.0)
Price alerts with in-app notification bell, Risk Calculator Pro, Weekly Report Card,
Fear & Greed (Alternative.me free API), Top Gainers/Losers, live Watchlist, Budget
Planner (50/30/20), Reminders, Invoice Generator (browser print/PDF), GST Calculator,
Goal Tracker, Loan vs Invest compare, Currency Converter (ECB/Frankfurter), admin-managed
Learn lessons (text/link only), and referral codes rewarding free Pro days. All free,
text-only, no uploads.

## Help Assistant (v5.4.0)

Floating **Help · सहायता** button (bottom-right) opens a text-only assistant in
English, Hindi (Devanagari) and Roman Hinglish — it detects the language of
the question and replies in the same language, with an Auto/EN/हिंदी toggle.
It is a free built-in knowledge assistant (no paid AI API, works with no key):
step-by-step guides for every platform section with deep-link buttons, trading
education (candlestick patterns, trend, reversal, support/resistance, risk),
and live context from the platform's own ticker, economic calendar and
currency strength data. Education only: it refuses buy/sell signals and price
predictions and never invents live values. Architecture allows an admin to
connect their own free API key later; nothing is required.

## Schedule Planning (v5.5.0)

Member-app **Schedule Planning** section for everyone: Today view and
Monday–Sunday Week view, tasks with start/end time, category colours
(Work, Trading, Family, Health, Content, Personal), notes, repeat rules
(once / daily / weekly on chosen days / monthly), reminder minutes before
(sound + toast + browser notification via the existing Settings toggles),
done tick per occurrence, day progress and streak, and one-tap editable
templates (Content Creator Day, Trader Day, Office Day). Dashboard shows
today's schedule and the next upcoming task. Data is per-user text only
(`schedule_tasks`, `schedule_done`); Help Assistant knows how to use it in
English, Hindi and Hinglish.

## v5.6.0 glitch-fix release

Fixes from the 30 Dec 2026 live testing report: lot-vs-units labels with a
large-lot confirmation guard; DCA plan create fixed, idempotent and
deletable; spot P&L converted once; SIP invested total excludes goals;
starter Learn lessons for the four pillars; calendar countdown and
event-pair mapping; gainers/losers sign filter; invoice auto number and
today's date; monthly reminders advance on Done; delete confirmations and
per-section bulk delete (type DELETE); truly per-section currency;
formatting and mobile layout fixes.

## v5.6.1 chart header

Stacked 1H/4H candle-close countdowns and a live OHLC strip in the chart
header (current price ticking from the ticker, O/H/L/C for 15m/1H/4H/1D
from Kraken for crypto; forex/gold show price only on the free feed).

## v5.6.2 launch schedule

Schedule Planning gains a one-click "Parth Vision Launch Plan (till
15 Jan)" template (36 entries: launch checks, daily reel uploads in the
approved order, 9 PM performance checks, Sunday long videos, 15 Jan
report). Idempotent — re-clicking adds nothing. The @parthvisionpv
account is seeded automatically on schedule load.

## v5.6.3 chart header compact

Removed the OHLC timeframe chips (1H candle only, small label), Trade
Timer buttons are now icons (play/pause/reset with tooltips), OHLC is
stacked in two mini-columns (Open over Close, High over Low), and the
current price sits clear of the source badge, coloured green/red with
an up/down arrow by tick direction (vs candle open when unchanged).
Header verified with zero overlap at 1280/1024/768/390 widths.

## v5.7.0 About Parth Vision

Public homepage gains a full "About Parth Vision" section: vision and
taglines, purpose, Learn-to-Grow journey, core values, four pillars,
YouTube PARTH VISION (@PARTHVISION-PC, daily Shorts + Sunday long
videos, Subscribe), Instagram @parthvision.pv (daily reel 7:30 PM IST,
weekends 8 PM, Follow), what the website offers with free tools and
12 USDT/year Pro, and the zero-hype education-only disclaimer.
YouTube/Instagram icon links in header and footer. Help Assistant
knowledge entries for vision/YouTube/Instagram in English, Hindi and
Roman Hinglish. No invented subscriber counts or stats.
Cinematic public homepage: aurora gradient, star particles, perspective
grid floor, floating candlesticks, headline reveal, scroll-reveal
sections, and a premium logo treatment — large crisp real logo, slow
mouse-tilt 3D parallax, gentle float, glowing ring pulse and light
sweep. No wobble/shake. Member app unchanged. Brand-colour YouTube
(red play button) and Instagram (gradient camera) icons in header,
About section and footer. CSS/GPU only, prefers-reduced-motion respected.
Avatar guides on the homepage: Smart Questioner (female) and Premium
Mentor (male), optimised embedded images (~19 KB each), gentle float,
glow rings, rotating doubt/answer speech bubbles, links to Instagram
and YouTube. Layered 3D background across the public homepage
(aurora orbs, particles, perspective grid, mouse/scroll parallax).
Help button label is now only "💬 Help".

## v5.7.1 homepage overlap fix

Cinematic background layers now sit strictly behind content with
reduced opacity, so headings/text are never sliced or washed out.
Ticker "Updated" pill reserves its own space outside the scrolling
track (fade mask at track edges) — prices never pass under it.
Logo-card shine is a soft narrow sweep and the glow ring sits inside
the card, so the PARTH VISION wording is never covered. Header logo
has safe padding and header social icons hide on small phones so the
logo is never clipped.

## v5.8.0 Learn research library

Learn is now a research library: 25 researched topics (5 each — Trading
Basics, Crypto, Forex & Gold, Business Models, Financial Knowledge), each
with a structured article (what it is, how it works, worked example, risks
and the truth, common mistakes, checklist, sources to verify), difficulty,
tags and reading time. Search and category filters included.

Every topic has three video-link fields: long video (YouTube), short video
(Instagram Reel) and short video (YouTube Shorts). Watch buttons with icons
appear only when a link is present; before upload the topic honestly shows
"Video coming soon on our channel" with channel links — never a fake link.
Admin Panel → Customise → Learn Research Topics: add/edit topics, paste
video links after upload, publish/hide toggle. Links are validated to
YouTube/Instagram https URLs. Seeding is idempotent by slug and never
overwrites admin edits or links; legacy starter cards are unpublished, not
deleted. Production mapping: learn-research-video-plan.md in the goal files.

## v5.9.0 Learn research expansion — 61 topics

Learn expanded from 25 to 61 researched topics. New categories: Crypto
Coins Fundamental (Bitcoin, Ethereum, Solana, BNB, XRP, Dogecoin,
Cardano, Chainlink, Avalanche, Polygon — project, use case,
supply/tokenomics, adoption signals, risks; education only, no price
prediction or buy/sell advice), Blockchain Basics (blockchain, wallets
and seed phrase, gas fees, Layer 1 vs Layer 2, DeFi and staking,
exchange vs self-custody and scams), Forex News Analysis (CPI, NFP,
FOMC and interest rates, DXY, gold-news relation, reading an economic
calendar), Salary Person (CTC vs in-hand, PF/EPF, income tax basics,
salary budget system, increment negotiation and side-income truth),
Student (pocket money and first bank account, UPI safety, skill vs
degree, student loan and the F&O/crypto trap) and Business (cashflow
vs profit, revenue vs margin, GST and invoices, business loans,
inventory and marketing budget).

Audience filter chips: All, Trader, Crypto, Forex, Salary, Student,
Business, Financial Knowledge (mapped to categories). Every article is
date-stamped "Research updated Dec 2026 — verify latest"; coin research
is education, not advice, and project data changes. Video link fields
remain empty with "Video coming soon" until upload; planned-video notes
map each topic to an existing reel/long or a new video needed.

Ticker time label now shows only HH:MM:SS, placed above the ticker strip
at the top-right so it never sits over moving prices. Chart header:
Full Screen (⛶) and Close (✕) are icon-only at the far right with the
empty space before them intentionally kept. Chart header current price
syncs on every 1-second ticker poll with a live dot; note the
TradingView widget's internal feed and our free ticker source can differ
by a few seconds/source — the header uses the fastest free source.

Daily Update work log: Schedule Planning has an admin-only "Daily
Update" tab (normal members never see it; API enforces admin role).
Each day's short update records what was done, research, new topics,
video growth plan and next steps. Admin can add/edit/delete entries
(one per date, additive daily_work_log table). Seeded with the
30 Dec 2026 entry. Launch Plan now also adds a daily 9:00-9:30 PM
"Daily Update likho" repeat task.

## v5.9.1 critical fixes (30 Dec 2026)

- Forex/Gold/Silver quantity above 1000 is interpreted as units, not lots
  (EUR/USD 10000 units = 0.10 lot); legacy stored trades recalculate on
  read so journal/dashboard totals stay sane.
- Schedule range always includes today, so Dashboard widget and counts
  match Schedule Planning in any week view. Launch-plan seeding skips
  similar same-date/time entries; "Clean duplicate tasks" removes
  duplicates keeping the earliest. Daily Update repeat ends 15 Jan 2027
  and the tab is visible to admin and the @parthvisionpv owner account.
- Gainers/Losers share the live ticker feed/timestamp with correct signs;
  Gold/Silver 24h change computed when Stooq data is available; markets
  heading is honest about unavailable instruments.
- Chart header labels chart feed vs header-price source; Help button
  hides while the chart is open. Help Assistant fuzzy Hindi/Hinglish
  matching with synonyms.
- EMI zero-prepayment copy, 12 USDT/year everywhere, number formatting,
  Risk Pro live entry price, mobile nav/table/toast/notification fixes,
  login double-submit guard, version shown in footer and Settings.

## v5.10.0 Daily Expenses (30 Dec 2026)

- New member section **Daily Expenses**: today/week/month spend strip,
  monthly budget remaining with progress meter, over-budget red warning +
  sound/toast when a new expense crosses the budget.
- **＋ Add Expense / ＋ Add Income** popup: amount, category colours
  (Food, Travel, Bills, Shopping, Health, Family, Business, Other),
  from-account, date, note. Edit/delete, history grouped by date with
  day totals, category filter + search.
- **Bank account records** (4+ supported, up to 20): bank name, purpose
  (Salary/Business/Savings/Trading/Other), currency, user-entered fund
  balance. Record only — account numbers/passwords are never asked for
  or stored; the safety line is shown on screen. Expenses deduct and
  income adds to the linked account balance automatically (same-currency
  only, no silent FX conversion). Total fund + per-account % distribution.
- Category donut + bars graph for the month (code-drawn), per-section
  currency (INR/USD/others, set once, remembered), Dashboard widget
  (month spend, budget remaining, top category), `expenseDays` per-day
  totals in the API ready for the future dashboard heatmap.
- Help Assistant knowledge for expenses/accounts in English, Hindi and
  Roman Hinglish. Additive DB only: `expense_accounts`, `expenses`,
  `expense_budget`; per-user isolation on every endpoint.

## v5.10.1 Daily Expenses deep fix (30 Dec 2026)

- Bank accounts now carry **account type** (Savings/Current/Salary/
  Business/Trading/Wallet/Other) and optional **last 4 digits only**
  (validated exactly 4 digits; a full account number is rejected with a
  clear message), shown as `HDFC ••••1234`, so one bank's savings and
  current accounts are distinguishable. Duplicate bank+type+last4 is
  blocked with guidance to use Add Fund instead.
- **Add Fund** on every account: every add accumulates on top of the
  current balance (remove mode too), recorded in history as a Fund
  Added/Removed adjustment, excluded from income/expense totals.
  Previously editing the balance only *set* it, so adding again did not
  increase it. Entry currency must now match the account currency —
  a mismatch gives a clear error instead of silently not updating the
  balance; the entry form syncs currency from the chosen account.
- **Transfer between accounts** (same currency, insufficient-balance
  guard), account **archive/restore**, negative-balance warning,
  double-submit guards. Additive columns only: `account_type`, `last4`,
  `archived`.

## v5.11.0 Expenses balances, statement download, premium limits (30 Dec 2026)

- **Account Balances at the top** of Daily Expenses: which account holds
  how much fund, total fund, and every expense auto-deducts (income adds)
  from its account. Saving an expense/income now reports the remaining
  balance in the confirmation ("HDFC ••••1234 me ab ₹48,500 bacha hai").
- **Account Statement (Premium only):** bank-statement-style report per
  account or all accounts, any date range, opening/closing balance,
  running balance per transaction, totals — Print/Save PDF and CSV
  download (`GET /api/expenses/statement`, `format=csv`). Free users see
  a locked card with upgrade prompt and the API returns 403
  `PREMIUM_REQUIRED` — no data leaks.
- **Free vs Premium limits** (server-enforced, admin exempt, expired
  premium falls back to free; existing records are grandfathered, only
  adding new is blocked): bank accounts 1 vs 20, statement download
  no vs yes, futures journal 3/day vs unlimited, active price alerts
  3 vs 50, watchlist 5 vs 50, schedule tasks 20 vs 500, goals 3 vs 50,
  active reminders 5 vs 100, community words 33 vs 51 (when community
  ships). Membership page shows the full Free vs Premium table.
- Pricing research: `~/workspace/goals/parth-vision/files/pricing-research-premium-limits.md`
  — comparable journals/trackers charge far more than 12 USDT/year;
  recommendation is to keep the launch price for now.

## v5.11.1 Ticker blank-strip fix (30 Dec 2026)

- Live mobile check found the ticker strip rendering as an empty black
  bar even though ticker data loaded (Live Markets updated, clock
  ticked). Removed the fade mask from the ticker viewport and gave the
  viewport/track explicit heights (42px desktop, 40px mobile) instead
  of flex sizing, so the strip cannot collapse or be masked out in
  mobile browsers. Ticker content is now two identical `.tickerSet`
  halves for an exact -50% loop; hold/hover pause and time-only
  top-right label unchanged.

## v5.12.0 Seven designer methods (1 Jan 2027)

- 1 Design System: colour/font/spacing tokens in `:root` are the single
  source (navy/blue/gold, Sora/Manrope/IBM Plex Mono).
- 2 Eight Point Grid: public spacing snapped to 8/16/24/32/40/48/56/64/
  72/96px (sections 96 desktop / 64 mobile, cards 24, grid gap 24).
- 3 Type Scale: 12/14/16/18/20/24/32/40/64px scale applied to public
  headings, lede, stats, buttons and captions.
- 4 60-30-10 colour: 60% deep navy, 30% blue structure, 10% gold accent
  (primary CTA, eyebrow, key numbers, focus ring only).
- 5 Three.js hero (free CDN): real 3D floating glass cards behind the
  logo, cursor-follow parallax, pauses off-screen/hidden tab, fewer
  cards on mobile; CSS 3D logo tilt fallback if CDN/WebGL unavailable.
  Logo stays clear, no wobble.
- 6 GSAP ScrollTrigger (free CDN): section/card reveal on scroll and a
  night-to-dawn warm tint scrubbed toward Pricing; IntersectionObserver
  fallback reveals content if GSAP fails to load.
- 7 Micro-interactions: button hover lift + press scale, card hover
  lift, nav underline sweep, gold focus-visible ring.
- Ticker hold-to-pause hardened: paused class with `!important` plus
  Web Animations API pause on pointer-down, resume 2s after release.
- `prefers-reduced-motion` disables 3D/scroll/hover motion.
- Micro-interactions x10 (second reel): skeleton cards exact shape with
  200ms crossfade; tab pill glide spring 300ms; liquid favourite fill +
  bounce; shared-element card-to-modal morph; velocity tilt with spring
  back; haptic detents (light vibrate where supported); number roll on
  changed digits only (ticker/balance); stack recede (page scale .92 +
  dim behind modal); hold-to-confirm 1s on Pay/Clear-all/Remove-Premium
  (release cancels, keyboard hold supported); submit button morphs to
  progress loader then checkmark on success toast.

## v5.16.0 Profile system, forgot password, security hardening (2 Jan 2027)

- **Profile (text only, no uploads):** additive `display_name`, `bio`,
  `profile_colour` columns on `users`. Settings > My Profile edits display
  name, bio (280 chars), profile colour (10-colour palette, initial-letter
  avatar) and handle. Handle/username uniqueness is enforced in the API
  and by case-insensitive unique indexes; reserved handles (admin,
  parthvision, support, ...) are rejected. A permanently locked username
  cannot change handle. Live handle availability:
  `GET /api/auth/handle-available?handle=@x` (also used on signup).
- **People:** Settings > Find People searches members by display name or
  handle (`GET /api/people/search?q=`, login required, rate-limited).
  Public profile `GET /api/people/:handle` shows only display name,
  handle, bio, colour, Premium/Admin badge and member-since — never
  email or personal/financial data. Message button opens the existing
  Personal chat DM with that member. Profile colour also tints chat
  avatars. Own profile: `GET/PUT /api/profile`.
- **Forgot password:** "Forgot password?" on the login form.
  `POST /api/auth/forgot` always returns the same generic message whether
  or not the account exists (rate-limited per IP + identifier). Reset
  tokens are stored only as SHA-256 hashes in `password_reset_tokens`
  (1-hour expiry, single use, new token invalidates older ones; reset
  signs out all old sessions). If `RESEND_API_KEY` is set in the server
  environment, the reset link is emailed via Resend's HTTP API using
  built-in fetch (no new dependency); `RESEND_FROM` optionally sets the
  sender. Without it, requests wait in Admin Panel > Members & Payments >
  **Password help**, where the admin generates a 1-hour reset link/code
  to share with the member, or sets a new password directly
  (`GET /api/admin/password-resets`,
  `POST /api/admin/password-resets/generate`,
  `POST /api/admin/members/reset-password`). Reset links open
  `/?reset=<token>`; the code can also be pasted manually.
- **Security:** CSP (allows the existing free CDNs: cdnjs Three/GSAP,
  TradingView widget + websocket, Google Fonts, BSC public RPC;
  `object-src 'none'`, `frame-ancestors 'self'`), `X-Content-Type-Options:
  nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`,
  `X-Frame-Options: SAMEORIGIN`, `Permissions-Policy` (microphone
  self-only for audio calls), HSTS on HTTPS. CORS is now an allowlist
  instead of `*`: the site origin, Capacitor app origins
  (`https://localhost`, `capacitor://localhost`, `ionic://localhost`),
  localhost dev origins, plus optional `CORS_ORIGINS` env list.
  Rate limits: login (10/15 min per IP+identifier), signup, forgot,
  reset, handle checks, people search/profile, chat user search, visits
  (chat posting and payments were already limited). Input validation
  tightened on auth/profile; API responses are `Cache-Control: no-store`;
  invalid JSON / oversized bodies return 400/413.
- Verified locally: `node audit-v516-local.js` (full v5.13 regression +
  40 new profile/forgot/security checks against in-memory PostgreSQL)
  and headless-Chromium screenshots in `screenshots-v516/`.

## v5.15.1 Full-check fixes (2 Jan 2027)

- Learn API speed: topics seed once per server start and are cached for
  5 minutes (was re-seeding 61 topics on every request, ~14s on live).
- HEAD requests now return the same status/headers as GET (crawlers and
  uptime tools no longer see 404 for every page).
- Dashboard/journal P&L totals never show a misleading 0 when currency
  rates are unavailable; they show the original-currency total instead.

## v5.15.0 Chat v2 + audio calling (1 Jan 2027)

- The named chat section is gone. Members tap the message icon at the top
  of the app and an Instagram-DM-style popup opens with two tabs:
  **Personal** (one-to-one text chat, username search, block/report) and
  **Community** (category groups: Trading, Crypto, Forex, Student, Salary,
  Business, General). Text only — no photo, video or file sharing.
- Username and Premium/Admin badge show on every message. Word limits are
  enforced on the server: Free 33 words, Premium 51 words. The word filter
  blocks abuse, links and signal-selling. Scroll up to load older messages
  from the retained month.
- **Monthly reset** at Asia/Kolkata month change: only the previous
  month's last-day messages carry into the new month. Older personal and
  group messages are physically deleted with no backup, except a reported
  message keeps its snapshot in the admin report record.
- **Audio calling** inside personal chats: WhatsApp-style internet calling
  over WebRTC, peer-to-peer. No audio, recording or call content is stored
  on the server; only light signaling passes through and is deleted when
  the call ends. Free 2 minutes, Premium 30 minutes (the shorter limit of
  the two members applies), auto-cut at the limit, then a 1-minute gap
  before the next call. Free STUN only — some strict networks need a TURN
  relay, which is not configured, so those calls may not connect; the app
  says so honestly instead of pretending.
- Admin Panel > **Chat & Calls**: enable/disable chat, free/premium call
  limits and gap settings, open reports with reported-message snapshots,
  mute/block controls, member chat activity counts and recent call timing.
  Personal message text is shown to admin only when a member reports it.

## v5.14.0 SEO + traffic readiness (1 Jan 2027)
- robots.txt + sitemap.xml (71 URLs: home, Learn library, 8 free-tool pages, 61 Learn topics).
- Server-rendered public pages: /learn, /learn/<slug> (Article structured data), /tools/<slug>
  (position size, EMI, SIP, GST, trading journal, risk, currency converter, expense tracker).
- Canonical, Open Graph and Twitter tags, /og-image.jpg (brand logo), Organization/WebSite/FAQ
  structured data matching the visible FAQ. English only, education only, no traffic guarantee.
- Admin: Traffic tab weekly report CSV download (visitors, signups, premium purchases/revenue,
  top pages, sources; last 7 days vs previous 7) via GET /api/admin/weekly-report.
- Google Search Console: verify the site (URL-prefix property, HTML tag or DNS), then submit
  https://parth-vision.onrender.com/sitemap.xml. One-time step by the site owner.

## v5.13.0 Community Chat (1 Jan 2027)

- Community Chat is live in the member app: message icon at the top (icon only)
  plus a Community section. Category rooms: Trading, Crypto, Forex, Student,
  Salary, Business, General. Text only, no links or uploads.
- Username shows on every message; Premium members carry a Premium badge.
- Word limits enforced on the server: Free 33 words, Premium 51 words, with a
  live word counter in the composer.
- Word filter blocks abuse, signal-selling and guaranteed-profit claims.
  Rate limit 6 messages/minute, duplicate guard, login required to read/post.
- Members can delete their own messages and report others. Admin can delete
  any message, mute (1h/24h), unmute, block, unblock, and resolve reports —
  from the chat itself and Admin Panel > Community.
- A daily seed question from the avatar guides (Smart Questioner / Premium
  Mentor) is posted once per room per day so rooms never look empty.
- Additive tables only: community_messages, community_moderation,
  community_reports, community_seed_log.

## v5.12.1 Audit fixes (1 Jan 2027)

Fixes for the v5.12.0 local audit (157 pass / 8 fail). The dashboard
heatmap + per-section charts redesign is **not** in this release: it
remains pending the owner's approval of the proposed professional
dashboard redesign, and will only be built after that approval.

- Transfer delete no longer creates money: both sides of a transfer
  share a `transfer_group` and are written in one transaction; deleting
  either side unwinds both balances together in one transaction
  (legacy transfers without a group are matched by opposite
  amount/date/currency, and an orphan transfer entry with no pair is
  blocked from deletion instead of changing the total).
- Premium goals cap enforced on the server: free 3, premium 50
  (admin exempt), matching the Membership table.
- Username/handle namespace collision closed both ways: signup rejects
  a handle that collides with an existing username, and locking a
  username rejects one that collides with an existing handle, so a
  login identifier can never point at two accounts. Login also prefers
  the handle owner deterministically if a legacy collision exists.
- Archived bank accounts no longer count toward the plan account
  limit (free 1 active / premium 20 active), so a free member can
  archive their account and add a replacement; restoring an archived
  account while the active limit is full is blocked with a clear
  message. The Expenses UI follows the same active-only rule.
- Member-app copy is proper English throughout (Daily Expenses,
  Membership Free vs Premium, trade quantity hint, Daily Update,
  toasts and notifications), per the English-only website rule. The
  Help Assistant still answers in Hindi/Hinglish when asked in Hindi;
  its English answers are now proper English too.
- M2 tab pill glide now applies to every `.ptab` tab group
  (`.authTabs` and `.tabsRow`: calculators, journal, admin), not only
  the login/signup tabs.
- M7 number roll now applies to balances: account balance cards, total
  fund and account fund amounts carry `data-pv-roll` keys, and changed
  digits roll after a re-render (keyed by account), not only ticker
  prices.
- Free futures journal limit documented and closed against backdating:
  3 entries per trading day (the date the trade was taken) **and** at
  most 3 futures entries created per calendar day (UTC date). Spreading
  backdated entries over many past dates in one sitting therefore
  stops at 3 created today; historical backfill on the free plan takes
  one day per 3 entries. Premium stays unlimited. The Membership page
  note states this rule.

## v5.17.0 Spot DCA holdings (2 Jan 2027)

- **One holding per coin:** repeat buys of the same coin merge into a
  single holding (SOL and SOLUSDT are the same coin). Quantity, weighted
  average buy price, invested amount, live market price (same ticker feed
  as Markets, updated every second), current value (quantity x market
  price) and unrealised P/L all calculate automatically. The old
  separate "Spot trades" list is replaced by the holdings table;
  DCA plans are unchanged and Futures data is untouched.
- **History popup:** every buy and sell with date, quantity, price,
  amount, average buy price and realised P/L. Entries can be deleted;
  the holding then recalculates by replaying the remaining history.
  Deleting a buy that a later sell depends on is blocked with a clear
  message (delete the sell first).
- **Sell:** Sell button on each holding takes quantity + sell price
  (live market price prefilled, Sell All shortcut). Realised profit or
  loss is calculated against the average buy price, saved in history,
  and the remaining quantity keeps the same average. Selling more than
  the holding is rejected on the server.
- **DCA Calculator:** new tab in Calculators (member app and public):
  add each buy's quantity and price for total quantity, total invested
  and weighted average buy price, plus current value and unrealised
  P/L at an entered market price.
- **API (website + future mobile app, same contract):**
  `GET /api/spot-holdings` (holdings + history + average + quantity +
  realised/unrealised + live market price + totals by currency),
  `POST /api/spot-holdings/buy`, `POST /api/spot-holdings/sell`,
  `DELETE /api/spot-holdings/history/:id`,
  `PATCH /api/spot-holdings/:symbol` (favourite). Legacy
  `POST /api/trades` with `marketType:"spot"` also records holding
  history and returns the merged `holding`.
- **Migration, no data loss:** additive `spot_transactions` table.
  Existing spot rows in `trades` are backfilled as buy/sell history
  (idempotent via `source_trade_id`, runs at startup and lazily per
  member); original rows are preserved, and new buys/sells dual-write
  a legacy spot trade row so admin counts and `/api/trades` stay true.
  Quantity/average/realised are always derived by replaying history in
  date order, so backdated entries and deletions never leave stale
  totals. Free/Premium limits are unchanged (spot was and remains
  unlimited; the free Futures limit is untouched).
- Verified locally: `node audit-v517-local.js` (31 checks, including
  SOL buys 2@150 + 3@140 + 1.5@160 = 6.5 @ 147.6923, sell 2@180 =
  +64.6154 realised with 4.5 remaining at the same average, oversell
  rejection, legacy backfill idempotence, Futures limit regression),
  the full v5.16 audit suite re-run at 209/209, and headless-Chromium
  screenshots in `screenshots-v517/` (desktop + mobile holdings,
  history popup, sell popup, DCA calculator; ticker stubbed at the
  network layer in the harness because external fetches are blocked
  locally — live prices come from the existing server ticker feed).
