# Parth Vision — Mobile App (Phase 1)

Native-tab mobile app for Android + iOS, built with **Capacitor**.
Dark navy `#04070f`, gold `#e8b64c`, blue `#67c7ff`, English UI, text only
(no photo upload, no recording). It talks to the **same backend and the same
accounts as the website** (`https://parth-vision.onrender.com`), so a member
logs in with the exact same email/username and password on web and app.

**Bottom tabs:** Home · Markets · Chat · Learn · Profile
**Screens:** Login / Sign up / Forgot password · Home summary · Markets ticker ·
Chat (Personal DMs + 7 Community groups, people search, public profile,
message thread) · Learn list + article reader · Profile + Edit profile
(name / username / bio / colour) · Trading Journal (Futures + Spot, automatic
P&L) · Spot & DCA holdings (one merged holding per coin, average buy price,
live market value, unrealised + realised P&L, tap for full buy/sell history,
Sell with automatic realised P/L) · Calculators (DCA + SIP + EMI) ·
SIP & Investment (+ calculator) · EMI & Loans (+ calculator) ·
Daily Expenses (accounts, budget, history) · Schedule Planning.

## Why Capacitor (and not Expo / React Native)

| | Capacitor (chosen) | Expo / React Native |
|---|---|---|
| Cost | Free, open source | Free core, but EAS cloud builds are paid/limited |
| Codebase | One web codebase → Android + iOS | One JS codebase → Android + iOS |
| Reuse | Reuses plain JS/CSS skills and logic from the website; no rewrite | Needs React Native components; website code does not carry over |
| Build | Local Android Studio / Xcode builds, no cloud account needed | Local builds possible but heavier toolchain |
| Feel | Native shell + real tab UI built for touch (this app is **not** the website in a frame) | Fully native widgets |
| Risk | WebView performance — fine for text, lists and chat | More moving parts, version churn |

For Parth Vision (text-only, list/chat/forms, one developer, zero budget)
Capacitor is the fastest honest route to both stores. If the app later needs
heavy native features (background audio calls, complex gestures), individual
screens can be replaced with native plugins without rewriting the app.

## Project layout

```
parth-vision-app/
  capacitor.config.json   app id com.parthvision.app, splash/status-bar config
  package.json            Capacitor deps + scripts
  www/                    the app itself (this is what ships inside the native shell)
    index.html
    css/app.css           native tab UI, brand theme, safe areas
    js/config.js          API base URL (configurable, see below)
    js/api.js             API client — Bearer token auth, typed wrappers
    js/ui.js              formatting, icons, toast, bottom sheets
    js/app.js             router, tabs, all screens
    assets/logo.jpg       supplied Parth Vision logo
    manifest.webmanifest  also installable as a PWA from the browser
  assets/                 icon + splash sources generated from the logo
    icon.png (1024)  icon-foreground/background (adaptive)  splash.png (2732)
  scripts/
    serve.mjs             zero-dependency local preview server
    mock-api.mjs          LOCAL DEV ONLY mock of the backend (never shipped)
  android/  ios/          generated native projects (already added + synced)
  screenshots/            verification screenshots (mobile viewport)
```

## Auth: how login works (checked in server.js)

The backend is **not cookie-only**. `POST /api/auth/login` and
`POST /api/auth/signup` return `{ token, user }`, and `authUser()` accepts
`Authorization: Bearer <token>` (or `x-auth-token`). CORS already allows the
`Authorization` header from any origin. So the app stores the token on-device
and sends it as a Bearer header — **no backend change needed for auth.**

### Backend v5.16.0: profile, people search, forgot password (reconciled)

The app now uses the v5.16.0 routes in `parth-vision-upgrade/server.js`:

- **Profile** — `GET/PUT /api/profile` (`display_name` ≤60, `bio` ≤280,
  `profile_colour` from the server's 10-colour allowlist, `handle`).
  Edit Profile saves to the account and syncs with the website/chat;
  the on-device copy is only a cache. A locked username cannot change
  handle (server returns 409, shown in the app). Live handle check via
  `GET /api/auth/handle-available` (also `/api/profile/handle-available`)
  on sign-up and Edit Profile.
- **People** — `GET /api/people/search?q=` (login required, min 2 chars,
  matches display name/username/handle, returns `{people}`) and
  `GET /api/people/:handle` (public fields only: display name, bio,
  colour, premium/admin, member-since). Public profile shows bio and
  member-since; your own profile offers Edit instead of Message/Block.
- **Forgot/reset** — `POST /api/auth/forgot` with `{identifier}` (email,
  username or @handle; server also accepts `{email}`) always returns the
  same generic message, and `POST /api/auth/reset` with
  `{token, newPassword}` (a pasted reset link works too; token is
  single-use, 1-hour expiry, and ends all old sessions). The app's
  Forgot screen takes the identifier, then the link/code + new password.
  Note: the reset link is **emailed only if the server has
  `RESEND_API_KEY` configured**; otherwise the request waits in the
  Admin Panel and the admin issues the link/code — the app says so via
  the server's message instead of faking an email.

Until v5.16.0 is deployed to the live server, the app falls back
honestly on 404: people search uses the older `/api/chat/users`,
public profile keeps the tapped row's data, Edit Profile saves
name/bio/colour on-device (with a toast saying sync is not active yet),
and Forgot shows "not active on this server yet".

### Backend v5.17.0: Spot DCA holdings

The Spot & DCA screen (Home quick action, Profile → Your tools, and a link
from the Journal's Spot segment — the journal itself is unchanged) uses:

- `GET /api/spot-holdings` → `{ holdings: [{ symbol, quantity,
  averagePrice, realisedPnl, history: [{ id, type: "buy"|"sell", quantity,
  price, date, realisedPnl }] }] }` — one holding per coin; buying the same
  coin again merges into it with a quantity-weighted average buy price.
- `POST /api/spot-holdings/buy` `{ symbol, quantity, price, date }`
- `POST /api/spot-holdings/sell` `{ symbol, quantity, price, date }` — books
  realised profit/loss against the average buy price into history and
  reduces the remaining quantity.

Current market price comes from the existing Markets ticker
(`GET /api/market/ticker`, matched by coin symbol, `BTCUSDT` → `BTC`), so
current value (quantity × price) and unrealised P/L are calculated in the
app from live prices. If a coin has no live price, no price is invented:
the value shows as unavailable and a price can be entered by hand on the
holding screen. Closed (zero-quantity) holdings, if the server returns
them, list separately with their realised P/L and history. Until v5.17.0
is deployed, a 404 shows "Spot DCA is not active on this server yet" and
the DCA calculator (Calculators screen, also on the Spot screen) still
works. The local mock implements all three routes with the same merge /
average / realised rules for offline testing.

### Remaining backend gaps (app handles them honestly)

1. **Push notifications / realtime chat** — no push channel exists; the app
   polls an open thread every 8s and refreshes the unread badge on tab
   changes. FCM/APNs via `@capacitor/push-notifications` is Phase 2.
2. **Audio calling** — stays on the website for Phase 1 (text-only app).

## Run it in the browser (no install of native tools)

```bash
cd parth-vision-app
npm start                 # http://127.0.0.1:8080  (talks to the live API)
```

Offline development with sample-shaped data (dev tooling only):

```bash
npm run mock              # mock API on http://127.0.0.1:8799
npm start                 # then open http://127.0.0.1:8080/?api=http://127.0.0.1:8799
# mock login: demo@parthvision.local / demo1234
```

Syntax check: `npm run check`

Spot DCA screenshots only (holdings, history, sell, DCA calculator,
after-sell — against the mock; restart the mock first to reset holdings):
`SHOTS=spot CHROME_BIN=<chromium> node scripts/screenshot.mjs`
(saves `screenshots/18-spot-dca.png` … `22-spot-after-sell.png`).

### Point the app at another server

Priority: `?api=<url>` once (saved on device) → Profile → Server in the app →
`DEFAULT_API_BASE` in `www/js/config.js` (default
`https://parth-vision.onrender.com`).

## Build the native apps

Prerequisites (free): Node.js 20+, Android Studio (Android), a Mac with Xcode
(iOS — Apple requires macOS to build/sign iOS apps).

The `android/` and `ios/` native projects are already generated and synced
in this repo (Capacitor 7, plugins: App, Splash Screen, Status Bar), with
icons/splash generated from the logo. On a fresh machine:

```bash
cd parth-vision-app
npm install
npx cap sync             # copy www/ into the native projects (run after every www change)
# Only if android/ or ios/ were deleted:
# npx cap add android && npx cap add ios && npm run assets && npx cap sync
```

### Android — test APK and Play Store AAB

```bash
npx cap open android     # opens Android Studio
# In Android Studio: Run ▶ on a device/emulator for a debug build.
# Release: Build > Generate Signed App Bundle / APK
#   - create a keystore once (keep it + passwords backed up safely; losing
#     it means you can never update the Play listing again)
#   - choose Android App Bundle (.aab) for Play Store, APK for direct sharing
```

Command line equivalent (after signing config is set in
`android/app/build.gradle`):

```bash
cd android && ./gradlew bundleRelease   # AAB: app/build/outputs/bundle/release/
cd android && ./gradlew assembleRelease # APK: app/build/outputs/apk/release/
```

### iOS — TestFlight / App Store

```bash
npx cap open ios         # opens Xcode (Mac only)
# Select your Apple Developer team under Signing & Capabilities,
# then Product > Archive > Distribute App (TestFlight or App Store).
```

### Icons & splash

Already generated from the supplied logo in `assets/` (1024 icon, adaptive
foreground/background, 2732 splash on navy `#04070f`). After
`npx cap add …`, run `npm run assets` to produce every platform size.
To change artwork later, replace `assets/icon.png` / `assets/splash.png`
(same sizes) and re-run `npm run assets && npx cap sync`.

## Store costs (only when you decide to publish — nothing spent yet)

| Store | Cost | Notes |
|---|---|---|
| Google Play | **$25 one-time** | Developer account; upload the signed `.aab` |
| Apple App Store | **$99 / year** | Apple Developer Program; needs a Mac + Xcode |
| Capacitor / tooling | Free | Android Studio, Xcode, Node are free |

Before submitting: privacy policy URL (the website can host it), store
screenshots (use `screenshots/` as a starting point, retake on device),
app description, data-safety / privacy questionnaire (account email +
user-entered finance records; no ads, no tracking SDKs in Phase 1),
and a demo account for reviewers.

## Phase 2 candidates

Push notifications (chat + price alerts), audio calling via native
WebRTC, premium purchase
in-app (note: Play/App Store require their own billing for digital goods —
the 12 USDT website flow cannot be the in-app purchase path), offline cache.
