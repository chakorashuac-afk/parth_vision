/* Dev tool: mobile-viewport screenshots via headless Chromium (CDP).
   Prereqs: app server on :8080 and mock API on :8799 (npm start / npm run mock),
   Chromium binary in CHROME_BIN (default: chromium / google-chrome on PATH).
   Usage: node scripts/screenshot.mjs            (all screens)
          SHOTS=spot node scripts/screenshot.mjs (Spot DCA screens only)
   Logged-in shots use the LOCAL MOCK api (sample-shaped dev data);
   the final guest Markets shot uses the LIVE production API. */
import { spawn } from "node:child_process";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const APP = process.env.APP_URL || "http://127.0.0.1:8080";
const MOCK = process.env.MOCK_URL || "http://127.0.0.1:8799";
const CHROME = process.env.CHROME_BIN || "chromium";
const OUT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "screenshots");
const PORT = 9333;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const profileDir = `/tmp/pv-app-shots-${process.pid}`;
const chrome = spawn(CHROME, [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars",
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${profileDir}`,
  "--window-size=390,844",
  ...(process.env.https_proxy ? [`--proxy-server=${process.env.https_proxy}`] : []),
  "about:blank",
], { stdio: "ignore" });

async function cdp() {
  for (let i = 0; i < 40; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = list.find((t) => t.type === "page");
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* not up yet */ }
    await sleep(250);
  }
  throw new Error("Chromium CDP did not start");
}

const ws = new WebSocket(await cdp());
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let seq = 0;
const pending = new Map();
ws.addEventListener("message", (e) => {
  const msg = JSON.parse(e.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
});
const send = (method, params = {}) => new Promise((resolve) => {
  const id = ++seq; pending.set(id, resolve);
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression) => {
  const res = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (res.result?.exceptionDetails) throw new Error(JSON.stringify(res.result.exceptionDetails));
  return res.result?.result?.value;
};
const onlySpot = process.env.SHOTS === "spot";
async function shot(name, url, { click = null, steps = null, wait = 1700 } = {}) {
  await send("Page.navigate", { url });
  await sleep(wait);
  if (click) { await evaluate(click); await sleep(1100); }
  for (const step of steps || []) { await evaluate(step); await sleep(1100); }
  const res = await send("Page.captureScreenshot", { format: "png" });
  await writeFile(join(OUT, name), Buffer.from(res.result.data, "base64"));
  console.log("saved", name);
}

await mkdir(OUT, { recursive: true });
await send("Page.enable");
await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride",
  { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

if (!onlySpot) {
  /* 1) Live production API, guest Markets (proves the real connection). */
  const liveApi = process.env.LIVE_API_URL;
  await shot("12-live-markets-guest.png",
    `${APP}/?guest=1&tab=markets${liveApi ? `&api=${liveApi}` : ""}`, { wait: 25000 });

  /* 2) Login screen. */
  await evaluate("localStorage.clear()");
  await shot("01-login.png", `${APP}/?api=${MOCK}`);
} else {
  /* Land on the app origin first so localStorage can be seeded below. */
  await send("Page.navigate", { url: `${APP}/?api=${MOCK}` });
  await sleep(1200);
  await evaluate("localStorage.clear()");
}

/* 3) Logged-in screens against the local mock API. */
const login = await (await fetch(`${MOCK}/api/auth/login`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ identifier: "demo@parthvision.local", password: "demo1234" }),
})).json();
await evaluate(`localStorage.setItem("pv_token", ${JSON.stringify(login.token)});
  localStorage.setItem("pv_user", ${JSON.stringify(JSON.stringify(login.user))});
  localStorage.setItem("pv_profile_PV-101", JSON.stringify(
    { displayName: "Ashutosh", bio: "Discipline over emotion. Process over prediction.", colour: "#e8b64c" }));`);

const A = (q) => `${APP}/?api=${MOCK}&${q}`;
if (!onlySpot) {
await shot("02-home.png", A("tab=home"));
await shot("03-markets.png", A("tab=markets"));
await shot("04-chat-personal.png", A("tab=chat"));
await shot("05-chat-thread.png", A("tab=chat"),
  { click: "document.querySelector('[data-conv]')?.click()" });
await shot("06-chat-community.png", A("tab=chat&chatseg=community"));
await shot("07-group-thread.png", A("tab=chat&chatseg=community"),
  { click: "document.querySelector('[data-room=\"trading\"]')?.click()" });
await shot("08-public-profile.png", A("tab=chat&chatseg=community"),
  { click: `document.querySelector('[data-room="trading"]')?.click();
            setTimeout(() => document.querySelector('[data-profile="PV-102"]')?.click(), 700)`,
    wait: 1700 });
await shot("09-learn.png", A("tab=learn"));
await shot("10-profile.png", A("tab=profile"));
await shot("11-journal.png", A("tab=profile&screen=journal"));
await shot("13-expenses.png", A("tab=profile&screen=expenses"));
await shot("14-schedule.png", A("tab=profile&screen=schedule"));
await shot("15-edit-profile.png", A("tab=profile&screen=edit-profile"));
await shot("16-sip.png", A("tab=profile&screen=sip"));
await shot("17-emi.png", A("tab=profile&screen=emi"));
}

/* Spot DCA: holdings list, holding history, sell sheet with the automatic
   realised P/L preview, DCA calculator, and the history after the sell
   (remaining quantity + realised P/L booked). The sell runs against the
   local mock only; restart the mock to reset its holdings. */
const fillSell = `(() => {
  const set = (sel, v) => { const el = document.querySelector(sel);
    el.value = v; el.dispatchEvent(new Event("input", { bubbles: true })); };
  set("#sell-qty", "0.01"); set("#sell-price", "47000");
})()`;
await shot("18-spot-dca.png", A("tab=profile&screen=spot"));
await shot("19-spot-history.png", A("tab=profile&screen=spot"),
  { click: "document.querySelector('[data-holding=\"BTC\"]')?.click()" });
await shot("20-spot-sell.png", A("tab=profile&screen=spot"),
  { steps: ["document.querySelector('[data-holding=\"BTC\"]')?.click()",
            "document.querySelector('#spot-sell')?.click()", fillSell] });
await shot("21-dca-calculator.png", A("tab=profile&screen=calculators"));
await shot("22-spot-after-sell.png", A("tab=profile&screen=spot"),
  { steps: ["document.querySelector('[data-holding=\"BTC\"]')?.click()",
            "document.querySelector('#spot-sell')?.click()", fillSell,
            "document.querySelector('#sell-submit')?.click()"] });
const afterSell = await evaluate("document.body.innerText");
console.log("after-sell check:",
  afterSell.includes("0.025") ? "remaining 0.025 OK" : "REMAINING QTY NOT FOUND",
  afterSell.includes("Realised profit") ? "realised in history OK" : "REALISED NOT FOUND");

ws.close();
chrome.kill();
await sleep(600);
await rm(profileDir, { recursive: true, force: true }).catch(() => {});
console.log("done ->", OUT);
