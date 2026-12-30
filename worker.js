// Cloudflare Worker (free tier) for Market Wolves. Seasons and players come from league.json on the site.
//   GET  /?season=YEAR        live prices for a season, same JSON shape as seasons/YEAR.json (no season = 2026, for old app versions)
//   GET  /etfs?q=TEXT         US-listed ETF search for the picks form
//   GET  /picks?season=YEAR   who has entered; the ETFs stay sealed until the season starts
//   POST /picks               save picks {season,name,pin,etfs:[{t,w}]}     POST /picks/load  read your own back {season,name,pin}
//   POST /subscribe, /unsubscribe   push notifications
// A cron (see wrangler.toml) runs after each trading day's close: new-leader pings, and each season's final recap.
// Needs: KV binding SUBS, var VAPID_PUBLIC, secret VAPID_PRIVATE_JWK (see README).
const CORS = {"Access-Control-Allow-Origin":"*","Access-Control-Allow-Methods":"GET, POST, OPTIONS","Access-Control-Allow-Headers":"Content-Type","Content-Type":"application/json"};
const SITE = "https://smgaither.github.io/Market-Wolves-2026/";
const UA = { headers: { "User-Agent": "Mozilla/5.0" } };
const MAX_ENTRIES = 40, MAX_PIN_FAILS = 8;
// Only real browser push services may be subscribed (stops the Worker being used to POST anywhere).
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;

/* ---------- seasons ---------- */
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
// New York date and time as sortable strings: "2027-01-04", "16:30".
function ny(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}
// Last weekday on or before the season's end date = the final trading day.
function closeDay(s) {
  const d = new Date(s.end + "T12:00:00Z");
  while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
const started = s => !!s.start && ny().date >= s.start;

async function getLeague(env) {
  let L;
  try {
    const r = await fetch((env.SITE || SITE) + "league.json", { cf: { cacheTtl: 300, cacheEverything: true } });
    if (!r.ok) throw new Error("league.json HTTP " + r.status);
    L = await r.json();
    L.fresh = true;
  } catch (e) {
    L = await env.SUBS.get("state:league", "json");  // last good copy, saved by the cron
    if (!L) throw e;
  }
  // Once the newest season has ended, next year's opens for picks by itself (same rule as index.html).
  const top = L.seasons.reduce((a, b) => (b.year > a.year ? b : a));
  if (ny().date > top.end) L.seasons.push({ year: top.year + 1, start: null, end: `${top.year + 1}-12-31`, rf: null, players: [] });
  return L;
}
function findSeason(L, year) {
  const s = L.seasons.find(x => x.year === Number(year));
  if (!s) throw new HttpError(404, "No such season");
  return s;
}

/* ---------- prices ---------- */
async function one(t, s) {
  const p1 = Date.parse(s.start + "T00:00:00Z") / 1000;
  const p2 = Math.min(Math.floor(Date.now() / 1000), Date.parse(s.end + "T00:00:00Z") / 1000 + 86400 * 1.5);
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(t)}?period1=${p1}&period2=${p2}&interval=1d&includeAdjustedClose=true`, UA);
  if (!r.ok) throw new Error(t + " HTTP " + r.status);
  const res = (await r.json()).chart.result[0], meta = res.meta || {};
  const adj = res.indicators.adjclose?.[0]?.adjclose || [], cls = res.indicators.quote[0].close || [];
  const map = {};
  let price = null;
  (res.timestamp || []).forEach((ts, i) => {
    const d = new Date(ts * 1000).toISOString().slice(0, 10), p = adj[i] ?? cls[i];
    if (p != null && d <= s.end) { map[d] = p; price = cls[i] ?? p; }
  });
  // Yahoo sometimes leaves the newest day blank after the close; its latest quote fills the gap.
  const time = meta.regularMarketTime ?? null, day = time ? ny(new Date(time * 1000)).date : null;
  if (meta.regularMarketPrice != null && day >= s.start && day <= s.end) { price = meta.regularMarketPrice; map[day] ??= price; }
  return { map, price, time, end: meta.currentTradingPeriod?.regular?.end ?? null };  // end = today's session close (unix s)
}

async function getData(env, L, s) {
  const bench = L.benchmark.t, players = await getPlayers(env, s);
  if (!players.length) throw new HttpError(404, "No players in this season");
  const tickers = [...new Set([...players.flatMap(p => p.etfs.map(e => e.t)), bench])];
  const got = await Promise.all(tickers.map(t => one(t, s)));
  const maps = got.map(g => g.map), prices = {}, series = {};
  // Market is open if something traded in the last 15 min and today's session hasn't ended.
  // Uses Yahoo's own times, so weekends, holidays and early closes come out right.
  const nowS = Date.now() / 1000;
  const lastTrade = Math.max(...got.map(g => g.time || 0));
  const end = got[tickers.indexOf(bench)].end;
  const market = { open: nowS - lastTrade < 900 && (!end || nowS < end), lastTrade: new Date(lastTrade * 1000).toISOString() };
  const dates = [...new Set(maps.flatMap(m => Object.keys(m)))].sort();
  tickers.forEach((t, k) => {
    if (got[k].price != null) prices[t] = Math.round(got[k].price * 100) / 100;
    let base = null, last = null;
    series[t] = dates.map(d => {
      if (maps[k][d] != null) last = maps[k][d];
      if (last == null) return null;
      if (base == null) base = last;
      return Math.round((last/base - 1)*1e6)/1e6;
    });
  });
  return { year: s.year, start: s.start, end: s.end, rf: s.rf ?? null, updated: new Date().toISOString(), final: false,
           benchmark: L.benchmark, players, dates, series, prices, market };
}

/* ---------- picks ---------- */
const pickKey = (year, name) => `pick:${year}:${name.toLowerCase()}`;
async function pinHash(salt, pin) {
  const k = await crypto.subtle.importKey("raw", te.encode(pin), "PBKDF2", false, ["deriveBits"]);
  return b64u(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: unb64u(salt), iterations: 50000 }, k, 256));
}
async function listPicks(env, year) {
  const { keys } = await env.SUBS.list({ prefix: `pick:${year}:` });
  const all = await Promise.all(keys.map(k => env.SUBS.get(k.name, "json")));
  return all.filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
}
// league.json players win; otherwise the picks made in the app, saved as one record once the season is under way.
async function getPlayers(env, s) {
  if (s.players?.length) return s.players;
  if (!started(s)) return [];
  const key = "state:players" + s.year, saved = await env.SUBS.get(key, "json");
  if (saved) return saved;
  const players = (await listPicks(env, s.year)).map(({ name, etfs }) => ({ name, etfs }));
  const now = ny();  // wait an hour after picks lock, so a last-second entry isn't missed
  if (players.length && (now.date > s.start || now.time >= "01:00")) await env.SUBS.put(key, JSON.stringify(players));
  return players;
}
async function picksStatus(env, s) {
  const locked = started(s);
  if (locked || s.players?.length) return { season: s.year, locked, entries: (await getPlayers(env, s)).map(p => (locked ? p : { name: p.name })) };
  return { season: s.year, locked, entries: (await listPicks(env, s.year)).map(p => ({ name: p.name })) };
}

function whoIs(b) {
  const name = typeof b?.name === "string" ? b.name.trim().replace(/\s+/g, " ") : "", pin = String(b?.pin ?? "");
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._'-]{0,19}$/u.test(name)) throw new HttpError(400, "Use a name of up to 20 letters or numbers");
  if (!/^\d{4,8}$/.test(pin)) throw new HttpError(400, "Your PIN needs 4 to 8 digits");
  return { name, pin };
}
// The saved entry for this name (null if new). Throws unless the PIN matches.
async function openEntry(env, year, name, pin) {
  const saved = await env.SUBS.get(pickKey(year, name), "json");
  if (!saved) return null;
  const failKey = `fail:${year}:${name.toLowerCase()}`, fails = Number(await env.SUBS.get(failKey)) || 0;
  if (fails >= MAX_PIN_FAILS) throw new HttpError(429, "Too many wrong PINs. Try again in an hour");
  if (await pinHash(saved.salt, pin) !== saved.hash) {
    await env.SUBS.put(failKey, String(fails + 1), { expirationTtl: 3600 });
    throw new HttpError(403, `"${saved.name}" is already entered with a different PIN`);
  }
  return saved;
}
async function checkEtf(t) {
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(t)}?range=5d&interval=1d`, UA);
  if (r.status === 404) throw new HttpError(400, t + " wasn't found");
  if (!r.ok) throw new HttpError(502, `Couldn't check ${t} right now. Try again in a minute`);
  const m = (await r.json()).chart?.result?.[0]?.meta;
  if (m?.instrumentType !== "ETF" || m.currency !== "USD") throw new HttpError(400, t + " isn't a US-listed ETF");
  return String(m.longName || m.shortName || t);
}
async function savePicks(env, L, b) {
  const s = findSeason(L, b?.season), { name, pin } = whoIs(b);
  if (started(s) || s.players?.length) throw new HttpError(409, `Picks for ${s.year} are locked`);
  const { minEtfs, maxEtfs } = L.rules, raw = Array.isArray(b.etfs) ? b.etfs : [];
  if (raw.length < minEtfs || raw.length > maxEtfs) throw new HttpError(400, `Pick ${minEtfs} to ${maxEtfs} ETFs`);
  const etfs = raw.map(e => ({ t: String(e?.t || "").trim().toUpperCase(), w: Math.round(Number(e?.w) * 1e4) / 1e4 }));
  if (etfs.some(e => !/^[A-Z][A-Z0-9.-]{0,9}$/.test(e.t))) throw new HttpError(400, "One of those tickers isn't valid");
  if (new Set(etfs.map(e => e.t)).size < etfs.length) throw new HttpError(400, "Each ETF can only be used once");
  if (etfs.some(e => !(e.w > 0)) || Math.abs(etfs.reduce((n, e) => n + e.w, 0) - 1) > 0.00005) throw new HttpError(400, "Weights must add up to 100%");
  const saved = await openEntry(env, s.year, name, pin);
  if (!saved && (await env.SUBS.list({ prefix: `pick:${s.year}:` })).keys.length >= MAX_ENTRIES) throw new HttpError(409, "The league is full");
  const names = await Promise.all(etfs.map(e => checkEtf(e.t)));
  const salt = saved?.salt || b64u(crypto.getRandomValues(new Uint8Array(16)));
  const entry = { name: saved?.name || name, etfs: etfs.map((e, i) => ({ t: e.t, name: names[i], w: e.w })), salt, hash: saved?.hash || await pinHash(salt, pin),
                  updated: new Date().toISOString() };
  await env.SUBS.put(pickKey(s.year, name), JSON.stringify(entry));
  return { ok: true, name: entry.name, etfs: entry.etfs };
}
async function loadPicks(env, L, b) {
  const s = findSeason(L, b?.season), { name, pin } = whoIs(b), saved = await openEntry(env, s.year, name, pin);
  if (!saved) throw new HttpError(404, `No picks saved for "${name}"`);
  return { ok: true, name: saved.name, etfs: saved.etfs };
}
async function searchEtfs(q) {
  if (!q) return [];
  const r = await fetch(`https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=20&newsCount=0`, UA);
  if (!r.ok) throw new HttpError(502, "ETF search is unavailable");
  // Dots mean a foreign listing (e.g. SMH.L).
  return ((await r.json()).quotes || []).filter(x => x.quoteType === "ETF" && !x.symbol.includes("."))
    .slice(0, 6).map(x => ({ t: x.symbol, name: x.longname || x.shortname || x.symbol }));
}

/* ---------- standings + notifications ---------- */
function standings(d) {
  const at = t => (d.series[t] || []).findLast(v => v != null) ?? null;
  const ranked = d.players.map(p => {
    let pr = 0;
    for (const e of p.etfs) { const r = at(e.t); if (r == null) return { name: p.name, pr: null }; pr += e.w * r; }
    return { name: p.name, pr };
  }).filter(p => p.pr != null).sort((a, b) => b.pr - a.pr);
  return { date: d.dates.at(-1), ranked, spy: at(d.benchmark.t) };
}
const pct = v => (v >= 0 ? "+" : "") + (v * 100).toFixed(2) + "%";

async function checkLeader(env, season, s, send) {
  const [lead, second] = s.ranked;
  if (!lead) return;
  const key = season.year === 2026 ? "state:leader" : "state:leader" + season.year;
  const prev = await env.SUBS.get(key, "json");
  if (!prev) { await env.SUBS.put(key, JSON.stringify({ name: lead.name })); return; }  // first run: just remember
  if (prev.name === lead.name) return;
  const old = s.ranked.find(p => p.name === prev.name);
  await env.SUBS.put(key, JSON.stringify({ name: lead.name }));
  await send({
    title: `🐺 ${lead.name} takes the lead`,
    body: `${lead.name} closed ${s.date.slice(5).replace('-', '/')} at #1, ${pct(lead.pr)}` + (old ? `, passing ${old.name} (${pct(old.pr)}).` : ".") +
          (second && second.name !== prev.name ? ` ${second.name} is #2 at ${pct(second.pr)}.` : ""),
    tag: "leader",
  });
}

async function checkRecap(env, season, s, send) {
  const last = closeDay(season), now = ny(), key = "state:recap" + season.year;
  if (s.date < last || (now.date === last && now.time < "16:30")) return;  // need the final close in the data
  if (!s.ranked.length || await env.SUBS.get(key)) return;
  await env.SUBS.put(key, new Date().toISOString());  // mark first so a retry never double-sends
  const medal = ["🥇", "🥈", "🥉"];
  const lines = s.ranked.map((p, i) => `${medal[i] || (i + 1) + "."} ${p.name} ${pct(p.pr)}`);
  const beat = s.spy == null ? null : s.ranked.filter(p => p.pr > s.spy).length;
  await send({
    title: `🏆 ${s.ranked[0].name} wins Market Wolves ${season.year}!`,
    body: lines.join("\n") + (s.spy == null ? "" : `\nS&P 500 ${pct(s.spy)} · ${beat} of ${s.ranked.length} beat it`),
    tag: "recap-" + season.year,
  });
}

async function runChecks(env) {
  const L = await getLeague(env);
  if (L.fresh) await env.SUBS.put("state:league", JSON.stringify(await (await fetch((env.SITE || SITE) + "league.json")).json()));
  const send = msg => broadcast(env, msg);
  for (const season of L.seasons.filter(started)) {
    if (await env.SUBS.get("state:recap" + season.year)) continue;  // season is over and announced
    try {
      const s = standings(await getData(env, L, season));
      await checkLeader(env, season, s, send);
      await checkRecap(env, season, s, send);
    } catch (e) { console.warn("checks failed for " + season.year, e); }
  }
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
    const url = new URL(req.url), path = url.pathname;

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
        body: "You'll get a ping when there's a new leader at the close, plus the final standings when the season ends." }).catch(e => ({ ok: false, status: 0, text: async () => String(e) }));
      if (!r.ok) return json({ error: `push service said ${r.status}: ${(await r.text()).slice(0, 200)}` }, 502);
      await env.SUBS.put(await subKey(clean.endpoint), JSON.stringify(clean));
      return json({ ok: true });
    }

    const cache = caches.default, cacheKey = p => new Request(url.origin + p);
    const cached = async (p, maxAge, make) => {
      const hit = await cache.match(cacheKey(p));
      if (hit) return hit;
      const resp = new Response(JSON.stringify(await make()), { headers: { ...CORS, "Cache-Control": "public, max-age=" + maxAge } });
      ctx.waitUntil(cache.put(cacheKey(p), resp.clone()));
      return resp;
    };
    try {
      if (req.method === "POST") {
        if (path !== "/picks" && path !== "/picks/load") return json({ error: "Not found" }, 404);
        const body = await req.json().catch(() => { throw new HttpError(400, "bad json"); });
        const L = await getLeague(env);
        if (path === "/picks/load") return json(await loadPicks(env, L, body));
        const out = await savePicks(env, L, body);
        await cache.delete(cacheKey("/cached/picks/" + Number(body.season)));
        return json(out);
      }
      if (path === "/etfs") {
        const q = (url.searchParams.get("q") || "").trim().toLowerCase().slice(0, 40);
        return await cached("/cached/etfs/" + encodeURIComponent(q), 86400, () => searchEtfs(q));
      }
      const L = await getLeague(env), s = findSeason(L, url.searchParams.get("season") || 2026);
      if (path === "/picks") return await cached("/cached/picks/" + s.year, 30, () => picksStatus(env, s));
      if (path !== "/") return json({ error: "Not found" }, 404);
      if (!started(s)) return json({ error: `The ${s.year} season hasn't started` }, 404);
      return await cached("/cached/data/" + s.year, 60, () => getData(env, L, s));
    } catch (e) {
      return json({ error: e instanceof HttpError ? e.message : String(e) }, e.status || 502);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runChecks(env));
  },
};
