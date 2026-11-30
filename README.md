# Market Wolves 2026 – update speed

## Layer 1 (automatic, no setup): GitHub Action every 5 minutes
Runs every 5 min during US market hours, Mon-Fri (GitHub's minimum; runs can start a few minutes late).
Page re-reads data.json every 2 minutes. Typical lag: 5-15 minutes.

## Layer 2 (optional, ~5 min setup): Cloudflare Worker for ~1-minute data
1. Free account at dash.cloudflare.com -> Workers & Pages -> Create -> Worker -> name it `market-wolves`.
2. Edit code, paste all of worker.js, Deploy.
3. Copy the URL (https://market-wolves.<you>.workers.dev).
4. In index.html set: const LIVE_URL='https://market-wolves.<you>.workers.dev';  and commit.
The Worker caches 60s (free plan: 100k requests/day). Page refreshes every 60s. If the Worker ever fails, the page falls back to data.json automatically.

## Install as an app (PWA)
- iPhone (Safari): open the site -> Share -> Add to Home Screen.
- Android (Chrome): open the site -> menu -> Install app (or Add to Home screen).
- Desktop Chrome/Edge: click the install icon in the address bar.
The app always fetches fresh prices when online and shows the last loaded prices when offline (sw.js).

## Push notifications (leader changes + final 2026 recap)
Sent by the Cloudflare Worker; the bell button in the app header turns them on/off per device.
- iPhone: only works in the installed app (iOS 16.4+): Share -> Add to Home Screen, open it from the Home Screen, tap the bell.
- Android / desktop: tap the bell in the browser or installed app.
How it works: POST /subscribe stores the browser's push subscription in Workers KV (binding SUBS) and sends a confirmation push.
A cron (wrangler.toml) runs once per trading day after the close (22:00 UTC); if the closing #1 differs from the previous close's #1, it pushes to everyone.
After the Dec 31, 2026 close it sends the final standings once (state key `state:recap2026`). Standings freeze at Dec 31.
Setup (already done once; repeat only if keys are lost):
1. `npx wrangler kv namespace create SUBS` -> put the id in wrangler.toml.
2. Generate a P-256 VAPID key pair. Public key (base64url, uncompressed) -> VAPID_PUBLIC in wrangler.toml and index.html.
   Private key as JWK -> `npx wrangler secret put VAPID_PRIVATE_JWK`.
3. `npx wrangler deploy`.
Changing the VAPID key invalidates every existing subscription (everyone must tap the bell again).
