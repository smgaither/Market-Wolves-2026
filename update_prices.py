"""Fetch dividend-adjusted daily closes (total return) and write seasons/<year>.json for every season in progress.

league.json lists the seasons. A season is updated from its start date until a few days after its end date,
then marked "final" and never touched again, so finished seasons stay frozen as the archive.
Each seasons/<year>.json is self-contained: players, weights, dates, cumulative-return series, last prices.

Players come from league.json; if a season lists none, they come from the picks made in the app
(Worker GET /picks?season=YEAR, readable once the season has started).
"""
import json, os, sys, time, datetime as dt, urllib.request
from zoneinfo import ZoneInfo
import yfinance as yf

ROOT = os.path.dirname(os.path.abspath(__file__))
LIVE_URL = os.environ.get("LIVE_URL", "https://market-wolves.arket--olves-2026.workers.dev")
FREEZE_AFTER_DAYS = 3  # keep refreshing this long past the end date, to catch late final closes

league = json.load(open(os.path.join(ROOT, "league.json")))
bench = league["benchmark"]["t"]
today = dt.datetime.now(ZoneInfo("America/New_York")).date()


def picks_from_app(year):
    req = urllib.request.Request(f"{LIVE_URL}/picks?season={year}", headers={"User-Agent": "market-wolves-updater"})
    with urllib.request.urlopen(req, timeout=20) as r:
        d = json.load(r)
    if not d.get("locked"):
        sys.exit(f"{year}: picks are not locked yet")
    return [{"name": e["name"], "etfs": e["etfs"]} for e in d["entries"] if e.get("etfs")]


def update(season):
    year, start, end = season["year"], dt.date.fromisoformat(season["start"]), dt.date.fromisoformat(season["end"])
    path = os.path.join(ROOT, "seasons", f"{year}.json")
    old = json.load(open(path)) if os.path.exists(path) else None
    if old and old.get("final"):
        return f"{year}: final, left as is"

    players = season.get("players") or picks_from_app(year)
    tickers = sorted({e["t"] for p in players for e in p["etfs"]} | {bench})
    # auto_adjust=True -> Close is adjusted for splits AND dividends (total return)
    # One ticker at a time: parallel downloads can fail with "database is locked" in yfinance's cache.
    for attempt in range(3):
        df = yf.download(tickers, start=start.isoformat(), end=(end + dt.timedelta(days=1)).isoformat(),
                         auto_adjust=True, progress=False, group_by="column", threads=False)["Close"]
        if all(t in df and df[t].notna().any() for t in tickers):
            break
        time.sleep(10)
    df = df.dropna(how="all")
    df = df[[d.date() <= end for d in df.index]]
    if df.empty:
        return f"{year}: no data yet"

    out = {"year": year, "start": season["start"], "end": season["end"], "rf": season.get("rf"),
           "updated": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
           "final": today > end + dt.timedelta(days=FREEZE_AFTER_DAYS),
           "benchmark": league["benchmark"], "players": players,
           "dates": [d.strftime("%Y-%m-%d") for d in df.index], "series": {}, "prices": {}}
    missing = []
    for t in tickers:
        s = df[t].ffill() if t in df else None
        first = None if s is None else s.first_valid_index()
        if first is None:
            missing.append(t); continue
        base = float(s.loc[first])
        out["prices"][t] = round(float(s.dropna().iloc[-1]), 2)  # latest adjusted close = actual latest price
        out["series"][t] = [None if s.isna().iloc[i] else round(float(s.iloc[i]) / base - 1, 6) for i in range(len(s))]
    if missing:
        sys.exit(f"{year}: missing tickers {missing}")
    # Never replace good data with less of it (a partial Yahoo response must not shrink the archive).
    if old and len(out["dates"]) < len(old["dates"]):
        return f"{year}: fetched {len(out['dates'])} days < {len(old['dates'])} on file, kept the file"
    os.makedirs(os.path.dirname(path), exist_ok=True)
    json.dump(out, open(path, "w"), separators=(",", ":"))
    return f"{year}: wrote through {out['dates'][-1]}" + (" (final)" if out["final"] else "")


failed = False
for season in league["seasons"]:
    if season.get("start") and dt.date.fromisoformat(season["start"]) <= today:
        try:
            print(update(season))
        except (Exception, SystemExit) as e:  # one season's trouble must not stop another from being saved
            failed = True
            print(f"{season['year']}: FAILED: {e}")
sys.exit(1 if failed else 0)
