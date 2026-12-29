# Parth Vision

**Trade With Purpose. Build With Vision.**

Parth Vision is a trading education, technology and financial intelligence
ecosystem. One account gives five dashboards — Trader, Job/Salary, Business,
SIP/Investor and EMI/Loan — plus a Money Command Center, working calculators,
structured learning and a yearly membership. The website UI is English only.

Zero-hype standard: no signals, no guaranteed returns, no fake income claims.
Education and risk awareness only. The 33-Level model is a target map, never
a guarantee. Trading capital is always kept separate from life money.

## What is in this repository

- `index.html` — the complete frontend: 3D-style hero, persona dashboards,
  Money Command Center, Learn section, pricing, demo login, and four working
  calculators (position size, SIP/step-up, EMI flat vs reducing with
  prepayment, break-even/ROI). Sample figures are labelled **DEMO DATA**.
- `server.js` — Node backend. Serves the frontend and the API:
  - Auth: `POST /api/auth/signup`, `POST /api/auth/login`, `GET /api/me`,
    account username lock and password change (scrypt-hashed passwords,
    session tokens).
  - Trader: trades journal (with a 3-per-day cap for members), DCA lots,
    watchlist, DCA plans with fill tracking.
  - Persona entries: `GET/POST /api/entries`, `PATCH/DELETE /api/entries/:id`
    — one generic per-user API powering Job, Business, SIP, EMI, Money goals
    and reminders, and trader notes/withdrawals/levels.
    `GET /api/summary` returns per-persona totals.
  - Payments: USDT on BNB Smart Chain (BEP20). Users connect any EVM
    wallet (MetaMask, Trust Wallet, ...) on the pricing page and pay the
    Pro Yearly price (default 12 USDT) directly; a manual address + tx-hash
    option is kept as fallback. `POST /api/payments` verifies the transfer
    on-chain via BSC RPC (receipt success, USDT Transfer event, recipient,
    amount, replay protection) and activates the plan automatically.
    Anything that cannot be verified is queued for admin manual review
    instead of activating.
  - Admin: overview analytics, pricing config, payment review, member removal.
  - `GET /api/health`, `GET /api/config`, `POST /api/visit`.
- `sw.js` — service worker (offline shell cache + push notification display).
- `.env.example` — every environment variable, with placeholder values only.

## Run locally

```bash
npm install
npm start
```

- Without `DATABASE_URL`, the server runs in **demo mode**: the website,
  calculators and labelled demo dashboard work, and account APIs return a
  clear `DEMO_MODE` response.
- With `DATABASE_URL` set to a PostgreSQL connection string, tables are
  created automatically on first start and real accounts, journals and
  persona entries are saved per user.

Copy `.env.example` to `.env` for local development. Never commit `.env` or
any real secret — production values belong in the hosting provider's
environment settings only.

## Deploy

GitHub stores the code. GitHub Pages alone cannot run the backend, database,
login or payments, so deploy from this repository to a Node host
(for example Render, Railway or a VPS) and attach a managed PostgreSQL
database (for example Supabase or Neon):

1. Create the PostgreSQL database and copy its connection string.
2. Create a web service from this repository: build `npm install`,
   start `npm start`.
3. Set environment variables from `.env.example` on the host
   (`DATABASE_URL`, `ADMIN_EMAIL`, `ADMIN_HANDLE`, `ADMIN_PASSWORD`).
4. Point your domain at the service and enable HTTPS.

## Membership

- **Free Starter** — basic dashboard, free calculators, limited entries.
- **Pro Yearly** — **12 USDT/year**, paid in USDT on BNB Smart Chain
  (BEP20) from any EVM wallet. Unlimited entries, full analytics,
  33-Level tracker, reminders, reports and community.

## Payments setup (admin)

1. Log in with the admin account and open the pricing section — an
   **Admin Only → Payment Settings** panel appears.
2. Paste the BEP20 wallet address that should receive payments and set the
   price in USDT (default 12), then save. The address is stored in the
   database (`app_config.payment_address`); `PAYMENT_RECEIVING_ADDRESS`
   in the environment is only a fallback.
3. Until an address is set, the website tells users payments are not
   configured yet and shows no address.
4. Users log in, connect their wallet, switch to BNB Smart Chain and pay.
   The server verifies the transaction on-chain (USDT contract
   `0x55d398326f99059fF775485246999027B3197955`, 18 decimals) using
   `BSC_RPC_URL` and activates Pro automatically. Unverifiable or pending
   payments wait in the admin review queue — they never activate on an
   unverified hash alone.
5. Test with a small real payment first after deploying, and confirm the
   plan activates before announcing payments publicly.

## Safety rules

- No passwords, API keys or payment secrets in this repository.
- No broker or exchange passwords/API keys are collected from users.
- User financial data is private by default.
- Calculator results use editable assumptions and are education examples,
  not financial advice.
