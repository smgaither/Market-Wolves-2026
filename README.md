# Market Wolves

Fantasy finance league: pick ETFs, set weights, highest total return at year end wins.
Site: https://smgaither.github.io/Market-Wolves-2026/ (keep the repo name; renaming it changes this address and breaks installed apps)

## Running a season
Everything about a season is in `league.json`.

1. **Picks** open by themselves once the previous season ends. Players enter in the app (name, PIN, up to 3 ETFs). Picks stay sealed until the start date.
2. **Start it**: set `"start": "YYYY-MM-DD"` for that year and push. Picks lock at midnight New York time that day, everyone's are revealed, and returns count from that day's close. Set `rf` to the current 3-month T-bill rate (e.g. 0.036). Use a trading day.
   If the year isn't in `league.json` yet, copy the newest entry and change the year, dates and `"players": []`.
3. **Finish**: nothing to do. After the last close the winner banner appears, the season becomes an archive, and next year opens for picks.

To enter players by hand, fill in `players` for the season (same format as 2026). That list replaces picks made in the app.
Remove an entry: `npx wrangler kv key delete --binding SUBS --remote "pick:2027:name in lowercase"`.
Forgotten PIN: remove the entry and have them enter again.
`rules.minEtfs` / `rules.maxEtfs` set how many ETFs a player can hold.

## Data
- `seasons/YEAR.json` is the full record of a season: players, weights, daily returns, last prices. Don't delete these.
- `update_prices.py` (GitHub Action, every 5 min in market hours) updates seasons in progress. A few days after a season ends it marks the file `"final": true` and never writes it again. It also refuses to replace a file with fewer days of data.
- Yahoo sometimes misses dividends, so the script compares them with StockAnalysis once a day and adds any Yahoo lacks. A season isn't marked final until that check passes and every ETF has its last closing price; until then the job fails and says why. If the two sources disagree, check the fund company's site, correct `seasons/YEAR.json` and set `"final": true` by hand. `python update_prices.py --check YEAR` runs the comparison without changing anything.
- `worker.js` (Cloudflare Worker) serves ~1-minute live prices, stores picks, searches ETFs and sends notifications. If it's down, the page falls back to the season file. It reads `league.json` from the live site, so push the site before deploying it: `npx wrangler deploy`.

## Install as an app (PWA)
- iPhone (Safari): Share -> Add to Home Screen. Android (Chrome): menu -> Install app. Desktop Chrome/Edge: install icon in the address bar.
- Shows fresh prices when online and the last loaded data when offline (`sw.js`).

## Push notifications
The bell button turns them on per device (on iPhone, only in the installed app, iOS 16.4+).
A cron (`wrangler.toml`, 22:00 UTC on weekdays) announces a new #1 after the close, and the final standings once per season.
Setup, only if keys are lost:
1. `npx wrangler kv namespace create SUBS` -> put the id in wrangler.toml (picks live here too).
2. Generate a P-256 VAPID key pair. Public key -> VAPID_PUBLIC in wrangler.toml and index.html. Private key as JWK -> `npx wrangler secret put VAPID_PRIVATE_JWK`.
3. `npx wrangler deploy`. Changing the key invalidates every subscription.
