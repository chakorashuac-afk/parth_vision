# Parth Vision

**Trade With Purpose. Build With Vision.**

Parth Vision is a trading education, technology and financial intelligence
ecosystem. One account gives five dashboards — Trader, Job/Salary, Business,
SIP/Investor and EMI/Loan — plus a Money Command Center, working calculators,
structured learning and a yearly membership. The website UI is English only.

This is a real-use platform: dashboards show each logged-in user's own saved
entries, with add-entry forms for every dashboard and clean empty states for
new accounts. There is no sample or placeholder data anywhere in the product.

Zero-hype standard: no signals, no guaranteed returns, no fake income claims.
Education and risk awareness only. Trading capital is always kept separate
from life money.

## What is in this repository

- `index.html` — the complete frontend: the official Parth Vision logo in
  the header and a drag-to-rotate hero, five persona dashboards driven by
  real saved entries, Money Command Center with a Money Health Score
  calculated from the user's own data, sign up / log in, Learn section,
  pricing, FAQ, and four working calculators (position size, SIP/step-up,
  EMI flat vs reducing with prepayment, break-even/ROI). Design: dark navy,
  gold and electric blue, Sora/Manrope/IBM Plex Mono type, compact connected
  sections, mobile hamburger menu.
- `server.js` — Node backend. Serves the frontend and the API:
  - Auth: `POST /api/auth/signup`, `POST /api/auth/login` (email or handle),
    `GET /api/me`, account username lock and password change
    (scrypt-hashed passwords, session tokens).
  - Trader: trades journal (with a 3-per-day cap for members), DCA lots,
    watchlist, DCA plans with fill tracking.
  - Persona entries: `GET/POST /api/entries`, `PATCH/DELETE /api/entries/:id`
    — one generic per-user API powering Job, Business, SIP, EMI, Money goals
    and reminders, and trader notes/withdrawals.
    `GET /api/summary` returns per-persona totals.
  - Payments: USDT on BNB Smart Chain (BEP20). Users connect any EVM
    wallet (MetaMask, Trust Wallet, ...) on the pricing page and pay the
    Pro Yearly price (default 12 USDT) directly; a manual address + tx-hash
    option is kept as fallback, with an "Open in MetaMask" deep link for
    mobile browsers without an injected wallet. `POST /api/payments`
    verifies the transfer on-chain via BSC RPC (receipt success, USDT
    Transfer event, recipient, amount, replay protection) and activates
    the plan automatically. Anything that cannot be verified is queued for
    admin manual review instead of activating.
  - Admin: overview analytics, pricing config, payment settings, payment
    review, member removal.
  - `GET /api/health`, `GET /api/config`, `POST /api/visit`.
- `sw.js` — service worker (offline shell cache + push notification display).
- `.env.example` — every environment variable, with placeholder values only.

## Run locally

```bash
npm install
npm start
```

Accounts, saved data and payments require PostgreSQL. Set `DATABASE_URL`
to a PostgreSQL connection string (copy `.env.example` to `.env` for local
development); tables are created automatically on first start. Without
`DATABASE_URL`, the website and calculators still load, and account APIs
return a clear "Service temporarily unavailable" response.

Never commit `.env` or any real secret — production values belong in the
hosting provider's environment settings only.

## Deploy

GitHub stores the code. GitHub Pages alone cannot run the backend, database,
login or payments, so deploy from this repository to a Node host
(for example Render, Railway or a VPS) and attach a managed PostgreSQL
database (for example Supabase or Neon):

1. Create the PostgreSQL database and copy its connection string.
2. Create a web service from this repository: build `npm install`,
   start `npm start`.
3. Set the environment variables below on the host.
4. Redeploy/restart the service so the new code and variables take effect.
5. Point your domain at the service and enable HTTPS.

### Environment variables the host must have

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string. Required for sign up, log in, saved entries and payments. |
| `ADMIN_EMAIL` | The admin account email. Created/promoted to admin on server start. |
| `ADMIN_HANDLE` | The admin handle, for example `@youradminhandle`. |
| `ADMIN_PASSWORD` | The admin password. Used when the admin account is first created. |
| `ADMIN_RESET_PASSWORD` | Optional. Set to `1` for one restart to reset the admin password to `ADMIN_PASSWORD`, then remove it. |
| `PAYMENT_RECEIVING_ADDRESS` | Optional fallback BEP20 receiving address. Normally set in the admin panel instead. |
| `PAYMENT_AMOUNT_USDT` | Optional fallback price. Default `12`. |
| `BSC_RPC_URL` | Optional BNB Smart Chain RPC endpoint for payment verification. |

## Admin login — exact steps

1. On the host, set `DATABASE_URL`, `ADMIN_EMAIL`, `ADMIN_HANDLE` and
   `ADMIN_PASSWORD`, then redeploy/restart the service. On start, the server
   creates the admin account with those details (or promotes the existing
   account with that email to admin).
2. Open the website and tap **Log in**.
3. Log in with the exact `ADMIN_EMAIL` and `ADMIN_PASSWORD` values set on
   the host. (The admin handle also works as the login identifier.)
4. After login, scroll to the pricing section: the **Admin Only → Payment
   Settings** panel appears there. That panel is how you know admin login
   worked.
5. If log in says "Service temporarily unavailable", the database is not
   connected: check `DATABASE_URL` on the host and restart. If it says the
   password is incorrect and you have changed `ADMIN_PASSWORD`, set
   `ADMIN_RESET_PASSWORD=1`, restart once, log in, then remove that variable.

There are no default or hardcoded admin credentials in this repository.

## Membership

- **Free Starter** — basic dashboard, free calculators, limited entries.
- **Pro Yearly** — **12 USDT/year**, paid in USDT on BNB Smart Chain
  (BEP20) from any EVM wallet. Unlimited entries, full analytics,
  goals, reminders, reports and community.

## Payments setup (admin)

1. Log in with the admin account (steps above) and open the pricing
   section — the **Admin Only → Payment Settings** panel appears.
2. Paste the BEP20 wallet address that should receive payments and set the
   price in USDT (default 12), then save. The address is stored in the
   database (`app_config.payment_address`); `PAYMENT_RECEIVING_ADDRESS`
   in the environment is only a fallback.
3. Until an address is set, the website tells users payments are not
   configured yet and shows no address. Wallet connection still works.
4. Users log in, connect their wallet, switch to BNB Smart Chain and pay.
   They need USDT on BEP20 (not Ethereum ERC20) plus a small amount of BNB
   for network fees. The server verifies the transaction on-chain (USDT
   contract `0x55d398326f99059fF775485246999027B3197955`, 18 decimals)
   using `BSC_RPC_URL` and activates Pro automatically. Unverifiable or
   pending payments wait in the admin review queue — they never activate
   on an unverified hash alone.
5. Test with a small real payment first after deploying, and confirm the
   plan activates before announcing payments publicly.

## Safety rules

- No passwords, API keys or payment secrets in this repository.
- No broker or exchange passwords/API keys are collected from users.
- User financial data is private by default.
- Calculator results use editable assumptions and are education examples,
  not financial advice.
