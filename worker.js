// Cloudflare Worker (free tier): returns the same JSON shape as data.json, computed live from Yahoo.
// Also handles push notifications: POST /subscribe, POST /unsubscribe, and a cron (see wrangler.toml)
// that runs after each trading day's close: pings subscribers if there's a new leader, and sends the final 2026 recap.
// Needs: KV binding SUBS, var VAPID_PUBLIC, secret VAPID_PRIVATE_JWK (see README).
const START = 1767744000; // 2026-01-07 00:00 UTC
const TICKERS = ["IEF","GLD","DBMF","SMH","DRIV","AGG","VTEB","SHLD","NLR","AIQ","XBI","XAR","ARGT","ARKK","BETE","TQQQ","VOO"]; // VOO = S&P 500 benchmark
const CORS = {"Access-Control-Allow-Origin":"*","Access-Control-Allow-Methods":"GET, POST, OPTIONS","Access-Control-Allow-Headers":"Content-Type","Content-Type":"application/json"};

// Same players/weights as index.html (source of truth: the league spreadsheet).
const PLAYERS = [
  { name: "Jalfery",       etfs: { IEF: 0.45, GLD: 0.30, DBMF: 0.25 } },
  { name: "Gray Guy",      etfs: { SMH: 0.40, DRIV: 0.35, AGG: 0.25 } },
  { name: "JPenis",        etfs: { VTEB: 0.40, SHLD: 0.35, NLR: 0.25 } },
  { name: "Stew",          etfs: { AIQ: 1/3, XBI: 1/3, XAR: 1/3 } },
  { name: "Chino Bot 4.0", etfs: { ARGT: 0.10, ARKK: 0.40, BETE: 0.50 } },
  { name: "GarrBear",      etfs: { TQQQ: 1.00 } },
];
const SEASON_END = "2026-12-31";                         // last trading day of the season
const RECAP_AFTER = Date.parse("2026-12-31T21:30:00Z");   // 4:30pm ET on Dec 31
const SITE = "https://smgaither.github.io/Market-Wolves-2026/";
// Only real browser push services may be subscribed (stops the Worker being used to POST anywhere).
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;

async function one(t) {
  const now = Math.floor(Date.now()/1000);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${t}?period1=${START}&period2=${now}&interval=1d&includeAdjustedClose=true`;
  const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!r.ok) throw new Error(t + " HTTP " + r.status);
  const j = await r.json();
  const res = j.chart.result[0];
  const adj = res.indicators.adjclose?.[0]?.adjclose || [];
  const cls = res.indicators.quote[0].close;
  const map = {};
  res.timestamp.forEach((ts, i) => {
    const p = adj[i] ?? cls[i];
    if (p != null) map[new Date(ts*1000).toISOString().slice(0,10)] = p;
  });
  return { map, price: res.meta?.regularMarketPrice ?? null,
           time: res.meta?.regularMarketTime ?? null,                    // last regular-session trade (unix s)
           end: res.meta?.currentTradingPeriod?.regular?.end ?? null };  // today's session close (unix s)
}

async function getData() {
  const got = await Promise.all(TICKERS.map(one));
  const maps = got.map(g => g.map), prices = {};
  // Market is open if something traded in the last 15 min and today's session hasn't ended.
  // Uses Yahoo's own times, so weekends, holidays and early closes come out right.
  const nowS = Date.now() / 1000;
  const lastTrade = Math.max(...got.map(g => g.time || 0));
  const end = got[TICKERS.indexOf("VOO")].end;
  const market = { open: nowS - lastTrade < 900 && (!end || nowS < end), lastTrade: new Date(lastTrade * 1000).toISOString() };
  TICKERS.forEach((t, k) => { if (got[k].price != null) prices[t] = Math.round(got[k].price * 100) / 100; });
  const dates = [...new Set(maps.flatMap(m => Object.keys(m)))].sort();
  const series = {};
  TICKERS.forEach((t, k) => {
    let base = null, last = null;
    series[t] = dates.map(d => {
      if (maps[k][d] != null) last = maps[k][d];
      if (last == null) return null;
      if (base == null) base = last;
      return Math.round((last/base - 1)*1e6)/1e6;
    });
  });
  return { updated: new Date().toISOString(), start: "2026-01-07", dates, series, prices, market };
}

/* ---------- standings ---------- */
// Ranked standings as of the last date on or before the season end (so they freeze after Dec 31).
function standings(d) {
  let L = d.dates.length - 1;
  while (L > 0 && d.dates[L] > SEASON_END) L--;
  const at = t => { const s = d.series[t] || []; for (let i = L; i >= 0; i--) if (s[i] != null) return s[i]; return null; };
  const ranked = PLAYERS.map(p => {
    let pr = 0;
    for (const [t, w] of Object.entries(p.etfs)) { const r = at(t); if (r == null) return { name: p.name, pr: null }; pr += w * r; }
    return { name: p.name, pr };
  }).filter(p => p.pr != null).sort((a, b) => b.pr - a.pr);
  return { date: d.dates[L], ranked, spy: at("VOO") };
}
const pct = v => (v >= 0 ? "+" : "") + (v * 100).toFixed(2) + "%";

async function checkLeader(env, s, send) {
  const [lead, second] = s.ranked;
  if (!lead) return;
  const prev = await env.SUBS.get("state:leader", "json");
  if (!prev) { await env.SUBS.put("state:leader", JSON.stringify({ name: lead.name })); return; }  // first run: just remember
  if (prev.name === lead.name) return;
  const old = s.ranked.find(p => p.name === prev.name);
  await env.SUBS.put("state:leader", JSON.stringify({ name: lead.name }));
  await send({
    title: `🐺 ${lead.name} takes the lead`,
    body: `${lead.name} closed ${s.date.slice(5).replace('-', '/')} at #1, ${pct(lead.pr)}` + (old ? `, passing ${old.name} (${pct(old.pr)}).` : ".") +
          (second && second.name !== prev.name ? ` ${second.name} is #2 at ${pct(second.pr)}.` : ""),
    tag: "leader",
  });
}

async function checkRecap(env, s, send) {
  if (Date.now() < RECAP_AFTER || s.date < SEASON_END) return;  // need the Dec 31 close in the data
  if (await env.SUBS.get("state:recap2026")) return;
  await env.SUBS.put("state:recap2026", new Date().toISOString());  // mark first so a retry never double-sends
  const medal = ["🥇", "🥈", "🥉"];
  const lines = s.ranked.map((p, i) => `${medal[i] || (i + 1) + "."} ${p.name} ${pct(p.pr)}`);
  const beat = s.spy == null ? null : s.ranked.filter(p => p.pr > s.spy).length;
  await send({
    title: `🏆 ${s.ranked[0].name} wins Market Wolves 2026!`,
    body: lines.join("\n") + (s.spy == null ? "" : `\nS&P 500 ${pct(s.spy)} · ${beat} of ${s.ranked.length} beat it`),
    tag: "recap-2026",
  });
}

async function runChecks(env) {
  const s = standings(await getData());
  const send = msg => broadcast(env, msg);
  await checkLeader(env, s, send);
  await checkRecap(env, s, send);
}

/* ---------- subscriptions ---------- */
async function subKey(endpoint) {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint)));
  return "sub:" + [...h].map(b => b.toString(16).padStart(2, "0")).join("");
}
function validSub(s) {
  try {
    const u = new URL(s.endpoint);
    return u.protocol === "https:" && PUSH_HOSTS.test(u.hostname) && typeof s.keys?.p256dh === "string" && typeof s.keys?.auth === "string";
  } catch { return false; }
}

async function broadcast(env, msg) {
  let cursor, sent = 0, gone = 0;
  do {
    const page = await env.SUBS.list({ prefix: "sub:", cursor });
    await Promise.all(page.keys.map(async k => {
      const sub = await env.SUBS.get(k.name, "json");
      if (!sub) return;
      const r = await webPush(env, sub, msg).catch(e => { console.warn("push failed", e); return null; });
      if (r && (r.status === 404 || r.status === 410)) { await env.SUBS.delete(k.name); gone++; }  // unsubscribed / expired
      else if (r && r.ok) sent++;
      else if (r) console.warn("push", r.status, await r.text());
    }));
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  console.log(`push "${msg.title}": ${sent} sent, ${gone} expired`);
  return { sent, gone };
}

/* ---------- Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID), WebCrypto only ---------- */
const te = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
async function hmac(key, data) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}

async function vapidAuth(env, endpoint) {
  const aud = new URL(endpoint).origin;
  const head = b64u(te.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const body = b64u(te.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SITE })));
  const key = await crypto.subtle.importKey("jwk", JSON.parse(env.VAPID_PRIVATE_JWK), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, te.encode(head + "." + body));
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${env.VAPID_PUBLIC}`;
}

export async function encrypt(sub, payload) {
  const uaPub = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const as = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", as.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, as.privateKey, 256));
  const ikm = await hmac(await hmac(auth, ecdh), cat(te.encode("WebPush: info\0"), uaPub, asPub, [1]));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, cat(te.encode("Content-Encoding: aes128gcm\0"), [1]))).slice(0, 16);
  const nonce = (await hmac(prk, cat(te.encode("Content-Encoding: nonce\0"), [1]))).slice(0, 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, cat(te.encode(payload), [2])));
  return cat(salt, [0, 0, 16, 0], [asPub.length], asPub, ct);  // header: salt | rs=4096 | idlen | keyid
}

async function webPush(env, sub, msg) {
  return fetch(sub.endpoint, {
    method: "POST",
    headers: { Authorization: await vapidAuth(env, sub.endpoint), "Content-Encoding": "aes128gcm",
               "Content-Type": "application/octet-stream", TTL: "86400", Urgency: "normal" },
    body: await encrypt(sub, JSON.stringify(msg)),
  });
}

/* ---------- handlers ---------- */
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: CORS });

export default {
  async fetch(req, env, ctx) {
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    const path = new URL(req.url).pathname;

    if (req.method === "POST" && (path === "/subscribe" || path === "/unsubscribe")) {
      let sub;
      try { sub = await req.json(); } catch { return json({ error: "bad json" }, 400); }
      if (path === "/unsubscribe") {
        if (typeof sub?.endpoint !== "string") return json({ error: "missing endpoint" }, 400);
        await env.SUBS.delete(await subKey(sub.endpoint));
        return json({ ok: true });
      }
      if (!validSub(sub)) return json({ error: "invalid subscription" }, 400);
      const clean = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } };
      const r = await webPush(env, clean, { title: "Notifications on 🐺", tag: "welcome",
        body: "You'll get a ping when there's a new leader at the close, plus the final 2026 recap on Dec 31." }).catch(e => ({ ok: false, status: 0, text: async () => String(e) }));
      if (!r.ok) return json({ error: `push service said ${r.status}: ${(await r.text()).slice(0, 200)}` }, 502);
      await env.SUBS.put(await subKey(clean.endpoint), JSON.stringify(clean));
      return json({ ok: true });
    }

    const cache = caches.default, key = new Request(new URL(req.url).origin + "/cached");
    const hit = await cache.match(key);
    if (hit) return hit;
    try {
      const resp = new Response(JSON.stringify(await getData()), { headers: { ...CORS, "Cache-Control": "public, max-age=60" } });
      ctx.waitUntil(cache.put(key, resp.clone()));
      return resp;
    } catch (e) {
      return new Response(JSON.stringify({ error: String(e) }), { status: 502, headers: CORS });
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runChecks(env));
  },
};
