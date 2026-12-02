"""Collect attributed daily Steam asks and separately typed TastyRock cash sales."""
from __future__ import annotations

import argparse
import json
import math
import os
import statistics
import tempfile
import time
from datetime import date, datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parents[1]
SOURCE = "tastyrock-public-history"
DOCS = "https://tastyrock.com/projects/marketplace/api#item-history"
HOME = "https://tastyrock.com"
WINDOW = 90
MAX_BODY = 2_000_000
GAMES = {730: "Counter-Strike 2", 570: "Dota 2", 440: "Team Fortress 2",
         252490: "Rust", 753: "Steam Community"}
BASKET = (
    (730, "Revolution Case", "Case"),
    (730, "Kilowatt Case", "Case"),
    (730, "Fracture Case", "Case"),
    (730, "Dreams & Nightmares Case", "Case"),
    (730, "AK-47 | Redline (Field-Tested)", "Rifle"),
    (730, "AWP | Atheris (Field-Tested)", "Sniper rifle"),
    (440, "Mann Co. Supply Crate Key", "Key"),
    (252490, "Cloth", "Resource"),
    (252490, "Metal", "Resource"),
    (570, "Hallowed Chest of the Diretide", "Treasury"),
    (570, "Chest of Endless Days", "Treasury"),
    (753, "730-FBI", "Trading card"),
    (753, "730-Anarchist", "Trading card"),
    (753, "570-Bounty Hunter (Trading Card)", "Trading card"),
)


def endpoint(app_id, name):
    return f"{HOME}/api/public/items/{app_id}/{quote(name, safe='')}/history?days={WINDOW}"


def utcstamp(value):
    return value.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def as_datetime(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)


def positive_cents(value):
    if type(value) is not int or not 0 < value < 10**12:
        raise ValueError("Invalid positive price in integer USD cents")
    return value


def normalize(payload, spec, collected, provided):
    app_id, name, category = spec
    if not isinstance(payload, dict) or (payload.get("appid"), payload.get("market_hash_name")) != (app_id, name):
        raise ValueError("Game or exact market name mismatch")
    if not isinstance(payload.get("steam"), list) or not isinstance(payload.get("sales"), list):
        raise ValueError("Missing daily asking prices or cash sales")
    if provided > collected + timedelta(minutes=5):
        raise ValueError("Future server timestamp")
    source_url = endpoint(app_id, name)
    first_day = provided.date() - timedelta(days=WINDOW - 1)
    days = {}
    for row in payload["steam"]:
        if not isinstance(row, dict) or not isinstance(row.get("day"), str):
            raise ValueError("Invalid daily ask row")
        day = date.fromisoformat(row["day"])
        if day.isoformat() != row["day"] or day > provided.date():
            raise ValueError("Invalid daily ask date")
        if day < first_day:
            continue
        price = positive_cents(row.get("price_cents"))
        if day in days and days[day] != price:
            raise ValueError("Conflicting quotes for a single day")
        days[day] = price

    # TastyRock says these are completed P2P sales. Its Steam price at the time
    # is a separate comparable ask; it must never become the price paid.
    cash = []
    for row in payload["sales"]:
        if not isinstance(row, dict) or type(row.get("sold_at")) is not int:
            raise ValueError("Invalid completed-sale timestamp")
        at = datetime.fromtimestamp(row["sold_at"], timezone.utc)
        if at > provided:
            raise ValueError("Future completed sale")
        if at <= provided - timedelta(days=WINDOW):
            continue
        cash.append((at, positive_cents(row.get("price_cents"))))
    cash.sort()
    summary = {"salesAt": utcstamp(provided), "saleSource": source_url}
    for n in (1, 7, 30, 90):
        prices = [cents for at, cents in cash if at > provided - timedelta(days=n)]
        summary[f"sale{n}d"] = statistics.median(prices) / 100 if prices else None
        summary[f"volume{n}d"] = len(prices)
    return {
        "id": f"{app_id}:{name}", "appId": app_id, "game": GAMES[app_id],
        "name": name, "variant": None, "category": category, "market": "Steam Community Market",
        "settlement": "wallet", "currency": "USD", "kind": "ask", "source": SOURCE,
        "url": source_url, "observedAt": max(days).isoformat() if days else None,
        "collectedAt": utcstamp(collected), "sourceAsOf": utcstamp(provided),
        "status": "ok", "points": [{"date": day.isoformat(), "value": days[day] / 100}
                                   for day in sorted(days)],
        "cashMarket": "TastyRock", "cashKind": "completed-sale", "salesSummary": summary,
        "cashSales": [{"at": utcstamp(at), "price": cents / 100} for at, cents in cash[-12:]],
    }


class Throttled(RuntimeError):
    """Stop this batch when the venue requests a longer cooldown."""


def http_wait(error, attempt):
    v = error.headers.get("Retry-After") if isinstance(error, HTTPError) and error.headers else None
    if v:
        try:
            wait = float(v)
            if math.isfinite(wait):
                return max(0, wait)
        except ValueError:
            try:
                return max(0, (parsedate_to_datetime(v) - datetime.now(timezone.utc)).total_seconds())
            except (ValueError, OverflowError, TypeError):
                pass
    return 60 if isinstance(error, HTTPError) and error.code == 429 else 2 ** (attempt + 1)


def fetch(url, opener=urlopen, sleep=time.sleep):
    req = Request(url, headers={"Accept": "application/json",
                  "User-Agent": "MarketHunter/1.0 (+https://github.com/itsnotalwin/skinedge)"})
    for attempt in range(3):
        try:
            with opener(req, timeout=18) as response:
                raw = response.read(MAX_BODY + 1)
                if len(raw) > MAX_BODY:
                    raise ValueError("History response too large")
                origin = response.headers.get("Date")
                received = datetime.now(timezone.utc)
                available = parsedate_to_datetime(origin) if origin else received
                return json.loads(raw), received, available
        except (HTTPError, URLError, OSError) as error:
            if isinstance(error, HTTPError) and error.code not in (408, 429, 500, 502, 503, 504):
                raise
            wait = http_wait(error, attempt)
            if isinstance(error, HTTPError) and error.code == 429 and (wait > 30 or attempt == 2):
                raise Throttled("Rate limited; defer remaining requests to next collection") from error
            if attempt == 2 or wait > 30:
                raise
            sleep(max(1.05, wait))


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", dir=path.parent, encoding="utf-8", delete=False) as handle:
        tmp = Path(handle.name)
        try:
            json.dump(value, handle, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        except BaseException:
            tmp.unlink(missing_ok=True)
            raise
    try:
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def collect(path, *, basket=BASKET, get=fetch, now=None, sleep=time.sleep, force=False):
    clock = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    previous = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    old = {(r["appId"], r["name"]): r for r in previous.get("items", [])}
    result, failures = [], []
    stop = False
    fetched = 0
    for spec in basket:
        app_id, name, _ = spec
        prior = old.get((app_id, name))
        if prior and not force and prior.get("status") == "ok":
            age = clock - as_datetime(prior["collectedAt"])
            if timedelta(0) <= age < timedelta(hours=6):
                result.append(prior)
                continue
        try:
            if stop:
                raise Throttled("Remaining requests deferred after throttling")
            if fetched:
                sleep(1.1)
            fetched += 1
            payload, received, provided = get(endpoint(app_id, name))
            item = normalize(payload, spec, received, provided)
            if prior and as_datetime(prior["sourceAsOf"]) > provided:
                raise ValueError("Source timestamp regressed")
            if prior and prior.get("observedAt") and (
                not item["observedAt"] or item["observedAt"] < prior["observedAt"]
            ) and date.fromisoformat(prior["observedAt"]) >= provided.date() - timedelta(days=WINDOW - 1):
                raise ValueError("History dropped a previously observed date")
            result.append(item)
        except (ValueError, TypeError, KeyError, OverflowError, OSError, Throttled) as exc:
            stop = stop or isinstance(exc, Throttled)
            error_label = f"HTTP {exc.code}" if isinstance(exc, HTTPError) else type(exc).__name__
            failures.append({"appId": app_id, "name": name, "error": error_label})
            if prior:
                result.append({**prior, "status": "retained"})

    source = {
        "schemaVersion": 1, "source": SOURCE, "label": "Steam asking-price history",
        "market": "Steam Community Market", "currency": "USD", "kind": "ask",
        "url": DOCS, "attribution": "Data by TastyRock", "attributionUrl": HOME,
        "termsUrl": HOME + "/legal/terms", "requestedDays": WINDOW,
        "collectedAt": max((i["collectedAt"] for i in result), default=None),
        "lastAttemptAt": utcstamp(clock),
        "status": ("degraded" if result else "unavailable") if failures else "ok",
        "items": result, "failures": failures,
        "method": ("Provider-observed daily lowest wallet ask. Missing days are omitted. "
                   "Each point inherits its exact item, marketplace, currency and source URL. "
                   "Quantity, depth and completed Steam sale volume are unavailable. "
                   "Separate USD cash sale-window medians and counts use verified TastyRock sale times. "
                   "The recent cash sale sample is capped at 12 per item."),
    }
    save(path, source)
    return source


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "data" / "reference.json")
    parser.add_argument("--force", action="store_true", help="Ignore fresh item caches")
    args = parser.parse_args()
    result = collect(args.output, force=args.force)
    print(f"TastyRock history {result['status']}: {len(result['items'])} items, "
          f"{sum(len(i['points']) for i in result['items'])} observed daily quotes, "
          f"{len(result['failures'])} source errors.")
