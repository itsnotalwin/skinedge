"""Collect public daily EUR reference rates directly from the European Central Bank."""

import argparse
import csv
import hashlib
import io
import json
import math
import os
import tempfile
import time
from datetime import date, datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
API = "https://data-api.ecb.europa.eu/service/data/EXR/D.ZAR+USD.EUR.SP00.A"
SOURCE_PAGE = (
    "https://www.ecb.europa.eu/stats/policy_and_exchange_rates/"
    "euro_reference_exchange_rates/html/index.en.html"
)
TERMS = "https://www.ecb.europa.eu/services/using-our-site/disclaimer/html/index.en.html"
CURRENCIES = {"USD", "ZAR"}
WINDOW = 180
MAX_BODY = 2_000_000
SOURCE = "European Central Bank"


def parse_rates(raw, start, end):
    """Only accept complete, dated pairs of normal daily EUR reference observations."""
    reader = csv.DictReader(io.StringIO(raw.decode("utf-8-sig")))
    fields = {"KEY", "FREQ", "CURRENCY", "CURRENCY_DENOM", "EXR_TYPE", "EXR_SUFFIX",
              "TIME_PERIOD", "OBS_VALUE", "OBS_STATUS", "UNIT_MULT"}
    if not fields.issubset(reader.fieldnames or []):
        raise ValueError("Missing ECB series columns")

    pairs = {}
    for row in reader:
        currency = row["CURRENCY"]
        identity = (row["KEY"], row["FREQ"], row["CURRENCY_DENOM"],
                    row["EXR_TYPE"], row["EXR_SUFFIX"], row["UNIT_MULT"])
        if currency not in CURRENCIES or identity != (
            f"EXR.D.{currency}.EUR.SP00.A", "D", "EUR", "SP00", "A", "0"
        ):
            raise ValueError("Unexpected ECB series or unit")
        day = date.fromisoformat(row["TIME_PERIOD"])
        if not start <= day <= end:
            raise ValueError("ECB observation outside requested dates")
        if row["OBS_STATUS"] != "A":
            raise ValueError("ECB observation has a non-normal status")
        value = float(row["OBS_VALUE"])
        if not math.isfinite(value) or value <= 0:
            raise ValueError("Invalid ECB observation value")
        pair = pairs.setdefault(day.isoformat(), {"EUR": 1})
        if currency in pair:
            raise ValueError("Duplicate ECB observation")
        pair[currency] = value

    if not pairs or any(set(pair) != CURRENCIES | {"EUR"} for pair in pairs.values()):
        raise ValueError("Missing paired ECB observations")
    return dict(sorted(pairs.items()))


def retry_delay(error, attempt, now):
    header = error.headers.get("Retry-After") if isinstance(error, HTTPError) and error.headers else None
    if header:
        try:
            return max(0, int(header))
        except ValueError:
            try:
                return max(0, (parsedate_to_datetime(header) - now).total_seconds())
            except (ValueError, TypeError, OverflowError):
                pass
    return 2 ** (attempt + 1)


def fetch_bytes(url, opener=urlopen, sleep=time.sleep):
    request = Request(url, headers={
        "Accept": "text/csv", "User-Agent": "MarketHunter/1.0 (+https://github.com/itsnotalwin/skinedge)"
    })
    for attempt in range(3):
        try:
            with opener(request, timeout=25) as response:
                raw = response.read(MAX_BODY + 1)
                if len(raw) > MAX_BODY:
                    raise ValueError("ECB response exceeded size limit")
                return raw
        except (URLError, OSError) as error:
            if isinstance(error, HTTPError) and error.code not in (408, 429, 500, 502, 503, 504):
                raise
            wait = retry_delay(error, attempt, datetime.now(timezone.utc))
            if attempt == 2 or wait > 30:
                raise
            sleep(wait)


def read_previous(path):
    if not path.exists():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def save(path, snapshot):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", dir=path.parent, encoding="utf-8", delete=False) as handle:
        temp = handle.name
        try:
            json.dump(snapshot, handle, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        except BaseException:
            os.unlink(temp)
            raise
    try:
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def collect(path, *, now=None, fetch=fetch_bytes, force=False):
    now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    end = now.date()
    start = end - timedelta(days=WINDOW - 1)
    stamp = now.isoformat(timespec="seconds").replace("+00:00", "Z")
    url = API + "?" + urlencode({"startPeriod": start, "endPeriod": end, "format": "csvdata"})
    previous = read_previous(path)
    if previous and not force and previous.get("status") == "ok":
        last_run = datetime.fromisoformat(previous["collectedAt"].replace("Z", "+00:00"))
        if (last_run.date() == end and
                timedelta(0) <= now - last_run < timedelta(hours=3)):
            return previous

    try:
        raw = fetch(url)
        history = parse_rates(raw, start, end)
        latest = max(history)
        if len(history) < 90:
            raise ValueError("Incomplete 180-day ECB response")
        if previous and previous.get("date") and latest < previous["date"]:
            raise ValueError("ECB response regressed behind the archived fixing")
        snapshot = {
            "schemaVersion": 1, "base": "EUR", "date": latest, "rates": history[latest],
            "history": history, "source": SOURCE, "sourceId": "ecb-exr-daily",
            "url": url, "sourcePage": SOURCE_PAGE, "termsUrl": TERMS, "collectedAt": stamp,
            "lastAttemptAt": stamp, "sha256": hashlib.sha256(raw).hexdigest(),
            "unit": "Quote currency per euro",
            "method": "ECB daily reference rates for research. Market Hunter currency conversions are derived estimates.",
            "status": "ok", "message": "Daily ECB reference fixings.",
        }
        if end - date.fromisoformat(latest) > timedelta(days=7):
            snapshot.update(status="stale", message="Latest ECB fixing is more than seven calendar days old.")
    except (URLError, TimeoutError, OSError, ValueError, csv.Error) as error:
        message = f"ECB refresh failed ({type(error).__name__}"
        if isinstance(error, HTTPError):
            message += f" {error.code}"
        message += ")."
        if previous and previous.get("date"):
            snapshot = {**previous, "lastAttemptAt": stamp, "status": "degraded",
                        "message": message + " Displaying last successful collection."}
        else:
            snapshot = {"schemaVersion": 1, "base": "EUR", "date": None, "rates": {}, "history": {},
                        "source": SOURCE, "sourceId": "ecb-exr-daily", "url": url,
                        "sourcePage": SOURCE_PAGE, "termsUrl": TERMS, "collectedAt": None,
                        "lastAttemptAt": stamp, "status": "unavailable", "message": message}
    save(path, snapshot)
    return snapshot


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "data" / "fx.json")
    parser.add_argument("--force", action="store_true", help="Bypass the successful-fetch cache")
    args = parser.parse_args()
    result = collect(args.output, force=args.force)
    print(f"ECB FX {result['status']}: {len(result['history'])} dates; latest {result['date']}. {result['message']}")


if __name__ == "__main__":
    main()
