#!/usr/bin/env python3
"""
FXStrength — matrix builder.

Fetches FX (and gold/silver) closes from Yahoo, computes each currency's
relative strength across three timeframes, and writes a single static
`public/data/matrix.json` that the front-end loads from a CDN.

The fiat maths mirror the FXFlow app verbatim (fx-scanner-v2.html
`computeStrength`) so the numbers here match the desktop tool:
each currency's strength = average % move vs the other seven, across all
28 crosses, measured from the start of the window.

Gold (XAU) and silver (XAG) are added as bonus "currencies": their strength
is their move vs the 8-fiat basket, derived from each fiat's USD value.

No third-party packages — standard library only, so it runs anywhere
(locally and on GitHub Actions) with zero install.
"""

import json
import statistics
import time
import urllib.request
from datetime import datetime, timezone, timedelta, date
from pathlib import Path


# ── FX trading day ────────────────────────────────────────────────────
# The intraday session resets at the 17:00 New York close — the standard FX
# daily rollover. In UTC that's 21:00 during US daylight time and 22:00 in
# winter, i.e. ~5am SGT (summer) / 6am SGT (winter): the thin-volume window
# around gold's CME break. DST is derived from the US rules so we stay
# stdlib-only (no tzdata dependency).
def _nth_sunday(year, month, n):
    first = date(year, month, 1)
    first_sun = 1 + (6 - first.weekday()) % 7          # weekday(): Mon=0 … Sun=6
    return date(year, month, first_sun + (n - 1) * 7)


def _us_eastern_is_dst(dt_utc):
    y = dt_utc.year
    start = datetime(y, 3, _nth_sunday(y, 3, 2).day, 7, tzinfo=timezone.utc)    # 2am ET, 2nd Sun Mar
    end = datetime(y, 11, _nth_sunday(y, 11, 1).day, 6, tzinfo=timezone.utc)    # 2am ET, 1st Sun Nov
    return start <= dt_utc < end


def session_key(iso_min):
    """Trading-day key (YYYY-MM-DD) for a UTC 'YYYY-MM-DDTHH:MM' timestamp,
    with the day boundary at the 17:00 New York close. The key is the session's
    opening UTC date, so 'today' = the session that opened at the last NY close."""
    dt = datetime(int(iso_min[0:4]), int(iso_min[5:7]), int(iso_min[8:10]),
                  int(iso_min[11:13]), int(iso_min[14:16]), tzinfo=timezone.utc)
    close_hour = 21 if _us_eastern_is_dst(dt) else 22   # UTC hour of 17:00 New York
    return (dt - timedelta(hours=close_hour)).strftime("%Y-%m-%d")

# ── universe ──────────────────────────────────────────────────────────
CCYS = ["USD", "EUR", "JPY", "GBP", "AUD", "CHF", "CAD", "NZD"]
MAJORS = ["EURUSD", "GBPUSD", "USDJPY", "USDCHF", "AUDUSD", "USDCAD", "NZDUSD"]
MINORS = ["EURGBP", "EURJPY", "EURCHF", "EURAUD", "EURCAD", "EURNZD",
          "GBPJPY", "GBPCHF", "GBPAUD", "GBPCAD", "GBPNZD",
          "AUDJPY", "AUDCHF", "AUDCAD", "AUDNZD",
          "CADJPY", "CHFJPY", "NZDJPY", "NZDCHF", "NZDCAD", "CADCHF"]
ALL_PAIRS = MAJORS + MINORS          # 28 crosses
# code -> Yahoo symbol. Volatile (non-fiat) assets, scored on their OWN
# volatility (see to_scores). Gold/silver via front-month futures (spot XAUUSD=X
# 404s on Yahoo); BTC trades 24/7 so it also fills the weekend FX dead-zone.
COMMODITIES = {"XAU": "GC=F", "XAG": "SI=F", "BTC": "BTC-USD"}

# Each fiat's price expressed in USD, and whether the raw USD pair is inverted.
# usdVal(F) = +ret(F+USD) if F is the base of its USD pair, else -ret(USD+F).
USD_PAIR = {"USD": None,
            "EUR": ("EURUSD", +1), "GBP": ("GBPUSD", +1),
            "AUD": ("AUDUSD", +1), "NZD": ("NZDUSD", +1),
            "JPY": ("USDJPY", -1), "CHF": ("USDCHF", -1), "CAD": ("USDCAD", -1)}

# Snapshot (bar) modes: range / interval / window. Intraday is handled
# separately below because it also emits a per-day time series for the charts.
MODES = {
    "daily":  {"range": "3mo", "interval": "1d",  "win": 30,
               "label": "Daily · last 30 days"},
    "weekly": {"range": "1y",  "interval": "1wk", "win": 26,
               "label": "Weekly · last 26 weeks"},
}
INTRADAY = {"range": "5d", "interval": "15m",
            "label": "Intraday · today (resets 17:00 New York ~5–6am SGT, 15-min steps)"}
# Floor on the intraday fiat display scale. The grid's 0–10 score is RELATIVE —
# it divides each move by the biggest fiat move on the board (to_scores). On a
# dead or near-dead market (weekends; the thin minutes just after the 17:00 NY
# reset) that biggest move can be a stray ~0.01–0.02% tick, which the relative
# scale then stretches into a full 0/10 reading on otherwise-flat currencies.
# A small absolute floor stops that. 0.05% was chosen from 1 month of 15-min
# data: it sits ~3–4× above dead-market noise (closed p90 ≈ 0.02%) yet well
# below a quiet Asian session (open Asian-hours p5 ≈ 0.08%), so it collapses
# dead-market cells toward neutral while changing only ~0.3% of real weekday
# (Asian-hours) readings and ~0 active-session readings. Intraday only — the
# daily/weekly columns always have meaningful dispersion and are left untouched.
INTRADAY_SCALE_FLOOR = 0.05
TIMEFRAME_ORDER = ["intraday", "daily", "weekly"]

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120.0 Safari/537.36")


def fetch_series(sym, rng, interval, retries=3):
    """Return {date_iso: close} for a full Yahoo symbol, or None."""
    url = (f"https://query1.finance.yahoo.com/v8/finance/chart/{sym}"
           f"?range={rng}&interval={interval}")
    intraday = "m" in interval or "h" in interval
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=20) as r:
                j = json.load(r)
            res = (j.get("chart", {}).get("result") or [None])[0]
            if not res:
                return None
            ts = res.get("timestamp") or []
            q = (res.get("indicators", {}).get("quote") or [{}])[0]
            closes = q.get("close") or []
            out = {}
            for t, c in zip(ts, closes):
                if c is None:
                    continue
                iso = datetime.fromtimestamp(t, tz=timezone.utc).isoformat()
                key = iso[:16] if intraday else iso[:10]
                out[key] = c
            return out or None
        except Exception as e:                       # noqa: BLE001
            if attempt == retries - 1:
                print(f"  ! {sym} {interval} failed: {e}")
                return None
            time.sleep(1.5 * (attempt + 1))
    return None


def align(maps):
    """Union the date axes across pairs and forward-fill each onto it."""
    axis = sorted({d for m in maps.values() for d in m})
    filled = {}
    for pair, m in maps.items():
        last, col = None, []
        for d in axis:
            if d in m:
                last = m[d]
            col.append(last)
        filled[pair] = col
    return axis, filled


def pct_from_start(arr, start):
    """% change of each point vs the window-start price."""
    base = arr[start]
    if not base:
        return [0.0] * (len(arr) - start)
    return [(arr[start + k] / base - 1) * 100 for k in range(len(arr) - start)]


def strength_from_returns(ret, n):
    """Turn per-pair %-return series into per-currency strength series.

    `ret` maps a pair (or commodity symbol) -> list of % changes of length n.
    Returns {currency: [strength per step]} for the 8 fiats plus gold/silver
    (measured vs the 8-fiat basket). This is the exact FXFlow method: each
    currency = average move vs the other seven.
    """
    series = {}
    for C in CCYS:
        col = []
        for k in range(n):
            tot, cnt = 0.0, 0
            for X in CCYS:
                if X == C:
                    continue
                if C + X in ret:
                    r = ret[C + X][k]
                elif X + C in ret:
                    r = -ret[X + C][k]
                else:
                    continue
                tot += r
                cnt += 1
            col.append(tot / cnt if cnt else 0.0)
        series[C] = col

    # each fiat's value in USD, for the gold/silver basket
    usdval = {"USD": [0.0] * n}
    for F, spec in USD_PAIR.items():
        if spec is None:
            continue
        pr, sign = spec
        usdval[F] = [sign * v for v in ret[pr]] if pr in ret else [0.0] * n
    basket = [sum(usdval[F][k] for F in CCYS) / len(CCYS) for k in range(n)]
    for code, pair in COMMODITIES.items():
        if pair in ret:
            series[code] = [ret[pair][k] - basket[k] for k in range(n)]
    return series


def fetch_all(interval, rng):
    """Fetch every pair + commodity for one interval/range. Returns maps dict."""
    symbols = [(p, f"{p}=X") for p in ALL_PAIRS] + \
              [(sym, sym) for sym in COMMODITIES.values()]
    maps = {}
    for key, sym in symbols:
        s = fetch_series(sym, rng, interval)
        if s:
            maps[key] = s
        time.sleep(0.15)                              # be gentle with Yahoo
    return maps


def compute_mode(mode):
    """A snapshot (bar) timeframe: strength over a trailing window."""
    cfg = MODES[mode]
    maps = fetch_all(cfg["interval"], cfg["range"])
    have = [p for p in ALL_PAIRS if p in maps]
    if len(have) < 10:
        print(f"  ! {mode}: only {len(have)} fiat pairs - skipping")
        return None

    axis, filled = align(maps)
    win = cfg["win"]
    start = max(0, len(axis) - win)
    n = len(axis) - start
    ret = {p: pct_from_start(filled[p], start) for p in filled}
    series = strength_from_returns(ret, n)
    return {"label": cfg["label"], "win": win, "series": series,
            "dates": axis[start:], "asof": axis[-1] if axis else None}


def compute_intraday():
    """Intraday strength as a per-day time series that resets at the 17:00 NY close.

    Emits today's line (for the chart + the grid's intraday column) and the
    previous trading day's line, so the two sessions can be compared.
    """
    maps = fetch_all(INTRADAY["interval"], INTRADAY["range"])
    have = [p for p in ALL_PAIRS if p in maps]
    if len(have) < 10:
        print(f"  ! intraday: only {len(have)} fiat pairs - skipping")
        return None

    axis, filled = align(maps)
    # group timestamp indices by trading day (resets at the 17:00 NY close)
    by_day = {}
    for i, t in enumerate(axis):
        by_day.setdefault(session_key(t), []).append(i)
    days = [d for d in sorted(by_day) if len(by_day[d]) >= 3]
    if not days:
        return None

    def day_line(day):
        idxs = by_day[day]
        first = idxs[0]
        ret = {p: [(col[i] / col[first] - 1) * 100 if col[first] else 0.0
                   for i in idxs] for p, col in filled.items()}
        lines = strength_from_returns(ret, len(idxs))
        times = [axis[i][11:16] for i in idxs]        # HH:MM (UTC)
        # round for a compact JSON
        lines = {c: [round(v, 3) for v in col] for c, col in lines.items()}
        return {"date": day, "times": times, "lines": lines}

    today = day_line(days[-1])
    prev = day_line(days[-2]) if len(days) >= 2 else None
    # grid scores = latest point of today's line
    series_now = {c: col for c, col in today["lines"].items()}
    return {"label": INTRADAY["label"],
            "scores": to_scores(series_now, scale_floor=INTRADAY_SCALE_FLOOR),
            "asof": f'{today["date"]}T{today["times"][-1]}',
            "today": today, "prev": prev}


def compute_weekly_trend():
    """Weekly strength as a per-day time series that resets each Monday.

    Emits this week's line (Monday-to-date) and last week's completed line, each
    rebased to the week's first trading day, so the two weeks can be compared on a
    daily x-axis. The ISO week starts Monday, so the view naturally rolls forward
    every Monday as a new week's data arrives.
    """
    maps = fetch_all("1d", "3mo")                      # daily bars
    have = [p for p in ALL_PAIRS if p in maps]
    if len(have) < 10:
        print(f"  ! weekly trend: only {len(have)} fiat pairs - skipping")
        return None

    axis, filled = align(maps)
    by_week = {}                                        # (iso_year, iso_week) -> [indices]
    for i, t in enumerate(axis):
        y, w, _ = date.fromisoformat(t[:10]).isocalendar()
        by_week.setdefault((y, w), []).append(i)
    if not by_week:
        return None

    # Anchor on the actual calendar week, not "the last two buckets with data".
    # Early on a Monday the new week has only 1 bar (or none yet), so the stale
    # prior week must never be relabelled "this week" — tie the labels to today.
    cur_key = datetime.now(timezone.utc).date().isocalendar()[:2]
    order = sorted(by_week)
    prior = [k for k in order if k < cur_key]              # completed weeks before now

    def week_line(key):
        idxs = by_week[key]
        # Rebase to the PRIOR week's last close, plotted as a 0 "open" node. That
        # way the week's first daily bar (Monday) already shows a real move, so the
        # chart renders from day one instead of needing a second close to draw a line.
        pos = order.index(key)
        base = by_week[order[pos - 1]][-1] if pos > 0 else idxs[0]
        ret = {p: [0.0] + [(col[i] / col[base] - 1) * 100 if col[base] else 0.0
                           for i in idxs] for p, col in filled.items()}
        lines = strength_from_returns(ret, len(idxs) + 1)
        times = ["open"]
        for i in idxs:                                 # "26 Oct" — portable (no %-d)
            d = date.fromisoformat(axis[i][:10])
            times.append(f"{d.day} {d.strftime('%b')}")
        lines = {c: [round(v, 3) for v in col] for c, col in lines.items()}
        return {"week": f"{key[0]}-W{key[1]:02d}",
                "start": axis[idxs[0]][:10], "end": axis[idxs[-1]][:10],
                "times": times, "lines": lines}

    # "This week" renders as soon as the current week has any daily bar; the 0
    # "open" node guarantees a two-point line even on the first trading day.
    thisweek = week_line(cur_key) if by_week.get(cur_key) else None
    lastweek = week_line(prior[-1]) if prior else None
    return {"label": "Weekly trend · daily points, resets Monday",
            "thisweek": thisweek, "lastweek": lastweek}


def arrow(col):
    """Short-term slope over the last few points → up / down / flat."""
    if len(col) < 2:
        return "flat"
    k = min(3, len(col) - 1)
    slope = col[-1] - col[-1 - k]
    if slope > 0.03:
        return "up"
    if slope < -0.03:
        return "down"
    return "flat"


def to_scores(series, scale_floor=0.0):
    """Latest strength per currency + a 0–10 display score.

    The eight FIATS share one scale — the largest current fiat move — so the
    strongest/weakest fiat peg at 10/0 and the rest spread out, keeping
    fiat-to-fiat scores directly comparable (the core grid's value).

    VOLATILE assets (gold, silver, later BTC) can't use the fiat scale: gold
    routinely moves several % when the biggest fiat move is <1%, so on the fiat
    yardstick it clamps to 0/10 every single day. Each volatile asset instead
    gets its OWN scale — a multiple of its own recent strength dispersion — so
    its score reads "how strong is this asset vs its OWN normal" (0–10). A
    strong gold day lands ~9, a quiet day mid-range; only extremes peg.
    Trade-off (noted in the UI): a metal's score is relative to its own normal,
    NOT directly comparable in raw % to the fiats.
    """
    latest = {c: col[-1] for c, col in series.items() if col}
    fiat_scale = max(scale_floor, 1e-9, max(abs(latest[c]) for c in CCYS if c in latest))
    volatile = set(COMMODITIES)                 # XAU, XAG (and later BTC)
    out = {}
    for c, col in series.items():
        if not col:
            continue
        pct = col[-1]
        if c in volatile:
            # Dispersion of the asset's own strength path. This ratio is scale-
            # invariant (a steady full-window trend ≈ 3.46·std regardless of
            # magnitude), so ×4 maps a strong trend to ~9 and reserves 10 for
            # genuine extremes — metals stop pegging on ordinary days.
            sd = statistics.pstdev(col) if len(col) > 1 else abs(pct)
            scale = max(1e-9, 4 * sd)
        else:
            scale = fiat_scale
        score = max(0.0, min(10.0, 5 + 5 * pct / scale))
        out[c] = {"pct": round(pct, 3),
                  "score": round(score, 2),
                  "arrow": arrow(col)}
    ranked = sorted(out, key=lambda c: out[c]["pct"], reverse=True)
    for rank, c in enumerate(ranked, 1):
        out[c]["rank"] = rank
    return out


def fetch_context():
    """Cross-asset risk barometers from Yahoo (free, no key): VIX and S&P 500.

    Each = latest daily level + change vs the prior close. Used alongside the
    FX-derived risk gauge to show whether the broader market agrees.
    """
    ctx = {}
    # (key, Yahoo symbol URL-encoded: ^ -> %5E)
    for key, sym in [("vix", "%5EVIX"), ("sp500", "%5EGSPC")]:
        s = fetch_series(sym, "5d", "1d")
        if not s:
            continue
        items = sorted(s.items())                 # by date ascending
        closes = [v for _, v in items]
        if len(closes) < 2:
            continue
        latest, prev = closes[-1], closes[-2]
        ctx[key] = {
            "level": round(latest, 2),
            "chg": round(latest - prev, 2),
            "pct": round((latest / prev - 1) * 100, 2),
            "asof": items[-1][0],
        }
        time.sleep(0.15)
    return ctx


RISK_ON = ("AUD", "NZD", "CAD")      # commodity currencies
HAVENS = ("USD", "JPY", "CHF")       # safe havens


def compute_risk_series(series, dates, days=7):
    """Day-by-day risk gauge, so the UI can show movement, not just a bare number.

    Reproduces the frontend gauge exactly — avg(commodity 0–10 scores) minus
    avg(haven scores) on each day's fiat scale — for the last `days` daily
    points. The latest value matches the live meter; the rest give it context
    (is +1.2 a shift from yesterday, or just where it has been sitting?).
    """
    if not series or not dates:
        return None
    n = len(dates)
    out = []
    for k in range(max(0, n - days), n):
        pcts = {c: series[c][k] for c in CCYS if c in series and k < len(series[c])}
        if len(pcts) < len(CCYS):
            continue
        scale = max(1e-9, max(abs(v) for v in pcts.values()))
        score = {c: max(0.0, min(10.0, 5 + 5 * pcts[c] / scale)) for c in pcts}
        g = (sum(score[c] for c in RISK_ON) / len(RISK_ON)
             - sum(score[c] for c in HAVENS) / len(HAVENS))
        d = date.fromisoformat(dates[k][:10])
        out.append({"d": f"{d.day} {d.strftime('%b')}", "g": round(g, 2)})
    if len(out) < 2:
        return None
    gauge = out[-1]["g"]
    prev = out[-2]["g"]
    return {"gauge": gauge, "prev": prev, "delta": round(gauge - prev, 2),
            "history": out}


def market_open(now):
    """FX cash market: ~Sun 21:00 UTC → Fri 21:00 UTC."""
    wd, hr = now.weekday(), now.hour            # Mon=0 … Sun=6
    if wd == 5:                                 # Saturday
        return False
    if wd == 6 and hr < 21:                     # Sunday before open
        return False
    if wd == 4 and hr >= 21:                    # Friday after close
        return False
    return True


def main():
    now = datetime.now(timezone.utc)
    timeframes = {}

    print("- intraday ...")
    intra = compute_intraday()
    if intra:
        timeframes["intraday"] = {
            "label": intra["label"], "asof": intra["asof"],
            "scores": intra["scores"], "today": intra["today"],
            "prev": intra["prev"],
        }

    risk = None
    for mode in MODES:
        print(f"- {mode} ...")
        r = compute_mode(mode)
        if not r:
            continue
        timeframes[mode] = {"label": r["label"], "window": r["win"],
                            "asof": r["asof"], "scores": to_scores(r["series"])}
        if mode == "daily":
            risk = compute_risk_series(r["series"], r["dates"])

    print("- weekly trend ...")
    weekly_trend = compute_weekly_trend()

    print("- market context ...")
    market = fetch_context()

    matrix = {
        "generated_at": now.isoformat(timespec="seconds"),
        "market_open": market_open(now),
        "currencies": CCYS + list(COMMODITIES),
        "timeframe_order": [t for t in TIMEFRAME_ORDER if t in timeframes],
        "timeframes": timeframes,
        "weekly_trend": weekly_trend,
        "market": market,
        "risk": risk,
        "source": "Yahoo Finance",
    }

    out = Path(__file__).resolve().parent.parent / "public" / "data" / "matrix.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(matrix, indent=2), encoding="utf-8")
    print(f"OK wrote {out}  ({len(timeframes)} timeframes)")


if __name__ == "__main__":
    main()
