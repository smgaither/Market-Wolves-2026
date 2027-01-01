"""Fetch dividend-adjusted daily closes (total return) and write seasons/<year>.json for every season in progress.

league.json lists the seasons. A season is updated from its start date until a few days after its end date,
then marked "final" and never touched again, so finished seasons stay frozen as the archive.
Each seasons/<year>.json is self-contained: players, weights, dates, cumulative-return series, last prices.

Players come from league.json; if a season lists none, they come from the picks made in the app
(Worker GET /picks?season=YEAR, readable once the season has started).

Yahoo sometimes misses a dividend, so once a day each ETF's dividends are compared with StockAnalysis and any that
Yahoo lacks are added to the returns (kept under "dividendCheck" in the season file). A season only becomes final
once that check has passed and every ETF has its last closing price.

python update_prices.py --check YEAR   compares dividends for a season and prints the result; writes nothing.
"""
import html, json, os, re, sys, time, datetime as dt, urllib.error, urllib.request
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


def get_page(url):
    """Page HTML, or None if the page doesn't exist (404). Anything else that goes wrong raises."""
    for attempt in range(2):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "market-wolves-updater"})
            with urllib.request.urlopen(req, timeout=15) as r:
                return r.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            if attempt:
                raise
        except OSError:
            if attempt:
                raise
        time.sleep(3)


def parse_dividends(page):
    """{ex-date: amount} from a StockAnalysis dividend page. Raises if the table isn't there."""
    if not re.search(r"Ex-Div\w*\s*Date", re.sub(r"<[^>]+>", "", page)) or "<table" not in page:
        raise ValueError("no dividend table on the page")
    out = {}
    for row in re.findall(r"<tr[^>]*>(.*?)</tr>", page, re.S):
        cells = [html.unescape(re.sub(r"<[^>]+>", "", c)).strip() for c in re.findall(r"<td[^>]*>(.*?)</td>", row, re.S)]
        if len(cells) < 2:
            continue
        day = dt.datetime.strptime(cells[0], "%b %d, %Y").date().isoformat()
        out[day] = out.get(day, 0) + float(cells[1].replace("$", "").replace(",", ""))
    if not out:
        raise ValueError("dividend table is empty")
    return out


def second_source(t):
    page = get_page(f"https://stockanalysis.com/etf/{t.lower()}/dividend/")
    if page is not None:
        return parse_dividends(page)
    # No dividend page: fine for a fund that pays nothing (GLD), but only if the site knows the fund and says so.
    page = get_page(f"https://stockanalysis.com/etf/{t.lower()}/")
    text = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", page or ""))
    if re.search(r"Dividend n/a", text):
        return {}
    raise ValueError("fund or its dividends not found")


def compare(yahoo, other, first, last):
    """Dividends Yahoo lacks, and those the sources disagree on, with ex-dates after first and up to last."""
    day, same = dt.date.fromisoformat, lambda a, b: abs(a - b) <= max(0.002, 0.01 * b)
    # The same payment listed a few days apart must not be counted twice.
    near = lambda d, amount, src, own: any(
        x not in own and abs((day(x) - day(d)).days) <= 3 and same(v, amount) for x, v in src.items())
    missing, differ = {}, []
    for d, amount in sorted(other.items()):
        if not first < d <= last or amount < 0.001:
            continue
        if d in yahoo:
            if not same(yahoo[d], amount):
                differ.append(f"{d}: Yahoo {yahoo[d]:g}, StockAnalysis {amount:g}")
        elif not near(d, amount, yahoo, other):
            missing[d] = amount
    for d, amount in sorted(yahoo.items()):
        if first < d <= last and amount >= 0.001 and d not in other and not near(d, amount, other, yahoo):
            differ.append(f"{d}: Yahoo {amount:g}, not on StockAnalysis")
    return missing, differ


def check_dividends(tickers, dividends, dates):
    """Compare every ticker with the second source. Returns (dividends to add, problems)."""
    add, problems = {}, []
    for t in tickers:
        try:
            missing, differ = compare(dividends[t], second_source(t), dates[0], dates[-1])
        except Exception as e:
            problems.append(f"{t}: second source failed ({e})")
            continue
        if missing:
            add[t] = missing
        problems += [f"{t} {x}" for x in differ]
        time.sleep(0.5)  # go easy on the site
    return add, problems


def add_dividends(adj, close, extra):
    """Scale adjusted closes before each ex-date by 1 - dividend / previous close, the same way Yahoo does."""
    adj, days = adj.copy(), [d.strftime("%Y-%m-%d") for d in adj.index]
    for day, amount in extra.items():
        i = next((k for k, d in enumerate(days) if d >= day), None)
        if not i:
            continue
        prev = close.iloc[:i].dropna()
        if prev.empty or not 0 < amount < 0.5 * prev.iloc[-1]:
            raise ValueError(f"implausible dividend {amount} on {day}")
        adj.iloc[:i] *= 1 - amount / float(prev.iloc[-1])
    return adj


def last_trading_day(end):  # same rule as closeDay() in index.html and worker.js
    while end.weekday() > 4:
        end -= dt.timedelta(days=1)
    return end


def download(tickers, start, end):
    """Yahoo's adjusted closes, raw closes and {ticker: {ex-date: dividend}}."""
    # One ticker at a time: parallel downloads can fail with "database is locked" in yfinance's cache.
    for attempt in range(3):
        raw = yf.download(tickers, start=start.isoformat(), end=(end + dt.timedelta(days=1)).isoformat(),
                          auto_adjust=False, actions=True, progress=False, group_by="column", threads=False)
        df = raw["Adj Close"]
        if all(t in df and df[t].notna().any() for t in tickers):
            break
        time.sleep(10)
    raw = raw[[d.date() <= end for d in raw.index]]
    df = raw["Adj Close"].dropna(how="all")
    divs = {t: {d.strftime("%Y-%m-%d"): float(v) for d, v in raw["Dividends"][t].items() if v > 0}
            if t in raw["Dividends"] else {} for t in tickers}
    return df, raw["Close"].reindex(df.index), divs


def update(season):
    year, start, end = season["year"], dt.date.fromisoformat(season["start"]), dt.date.fromisoformat(season["end"])
    path = os.path.join(ROOT, "seasons", f"{year}.json")
    old = json.load(open(path)) if os.path.exists(path) else None
    if old and old.get("final"):
        return f"{year}: final, left as is"

    players = season.get("players") or picks_from_app(year)
    tickers = sorted({e["t"] for p in players for e in p["etfs"]} | {bench})
    # Adj Close is adjusted for splits AND dividends (total return)
    df, close, divs = download(tickers, start, end)
    if df.empty:
        return f"{year}: no data yet"

    dates = [d.strftime("%Y-%m-%d") for d in df.index]
    closing = today > end + dt.timedelta(days=FREEZE_AFTER_DAYS)  # time to lock the season
    check = (old or {}).get("dividendCheck") or {"date": None, "added": {}, "problems": []}
    if closing or check["date"] != today.isoformat():
        found, problems = check_dividends(tickers, divs, dates)
        # If the source failed for a ticker today, keep what was found for it before.
        failed = {p.split(":")[0] for p in problems if "second source failed" in p}
        found.update({t: v for t, v in check["added"].items() if t in failed})
        check = {"date": today.isoformat(), "added": found, "problems": problems}
    for t, extra in check["added"].items():
        if t in df:  # Yahoo may have caught up since the check
            extra = compare(divs[t], extra, dates[0], dates[-1])[0]
            df[t] = add_dividends(df[t], close[t], extra)
            for d, amount in extra.items():
                print(f"{year}: {t} dividend {amount:g} on {d} is missing from Yahoo, added")
    holds = list(check["problems"])
    for p in holds:
        print(f"::warning::{year} dividend check: {p}")
    if closing:
        if dates[-1] < last_trading_day(end).isoformat():
            holds.append(f"no closing prices for {last_trading_day(end)} yet")
        holds += [f"{t}: no closing price for {dates[-1]}" for t in tickers if t in df and df[t].isna().iloc[-1]]

    out = {"year": year, "start": season["start"], "end": season["end"], "rf": season.get("rf"),
           "updated": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
           "final": closing and not holds,
           "benchmark": league["benchmark"], "players": players,
           "dividendCheck": check, "dates": dates, "series": {}, "prices": {}}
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
        if closing:
            sys.exit(f"{year}: season is over but can't be locked yet: " + "; ".join(holds))
        return f"{year}: fetched {len(out['dates'])} days < {len(old['dates'])} on file, kept the file"
    os.makedirs(os.path.dirname(path), exist_ok=True)
    json.dump(out, open(path, "w"), separators=(",", ":"))
    if closing and holds:  # the file is saved, but fail the job so somebody looks
        sys.exit(f"{year}: season is over but can't be locked yet: " + "; ".join(holds))
    return f"{year}: wrote through {out['dates'][-1]}" + (" (final)" if out["final"] else "")


if sys.argv[1:2] == ["--check"]:
    s = json.load(open(os.path.join(ROOT, "seasons", f"{sys.argv[2]}.json")))
    names = sorted(s["series"])
    df, _, divs = download(names, dt.date.fromisoformat(s["start"]), dt.date.fromisoformat(s["end"]))
    add, problems = check_dividends(names, divs, [d.strftime("%Y-%m-%d") for d in df.index])
    print("missing from Yahoo:", add or "none")
    print("problems:", problems or "none")
    sys.exit(1 if problems else 0)

failed = False
for season in league["seasons"]:
    if season.get("start") and dt.date.fromisoformat(season["start"]) <= today:
        try:
            print(update(season))
        except (Exception, SystemExit) as e:  # one season's trouble must not stop another from being saved
            failed = True
            print(f"{season['year']}: FAILED: {e}")
sys.exit(1 if failed else 0)
