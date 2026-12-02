"""Collect a bounded public research basket. Account endpoints are never used."""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import tempfile
import time
from collections import defaultdict
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen

API = "https://tastyrock.com/api/public"
DOCS = "https://tastyrock.com/projects/marketplace/api"
MAX_RESPONSE = 64 * 1024 * 1024
MAX_HISTORY_DAYS = 90
GAMES = {730: "Counter-Strike 2", 570: "Dota 2", 440: "Team Fortress 2",
         252490: "Rust", 753: "Steam Community"}
BASKET = {
    730: {
        "Kilowatt Case": "Case", "Revolution Case": "Case", "Fracture Case": "Case",
        "Dreams & Nightmares Case": "Case", "Recoil Case": "Case", "Clutch Case": "Case",
        "Prisma 2 Case": "Case", "Glove Case": "Case",
        "Paris 2023 Contenders Sticker Capsule": "Capsule",
        "Paris 2023 Legends Sticker Capsule": "Capsule",
        "Sticker | BLAST.tv | Paris 2023": "Sticker", "Sticker | Dragon Lore (Foil)": "Sticker",
        "AK-47 | Redline (Field-Tested)": "Rifle", "AK-47 | Slate (Field-Tested)": "Rifle",
        "M4A1-S | Night Terror (Minimal Wear)": "Rifle", "AWP | Atheris (Field-Tested)": "Rifle",
        "Glock-18 | Moonrise (Field-Tested)": "Pistol", "USP-S | Cortex (Field-Tested)": "Pistol",
        "★ Navaja Knife | Safari Mesh (Field-Tested)": "Knife",
        "★ Driver Gloves | Racing Green (Field-Tested)": "Gloves",
        "Sealed Genesis Terminal": "Terminal",
    },
    570: {"Chest of Endless Days": "Treasure", "Frostivus 2023 Treasure Chest": "Treasure",
          "Hallowed Chest of the Diretide": "Treasure", "Demon Eater": "Cosmetic",
          "Taunt: Blades of Gory": "Taunt"},
    440: {"Mann Co. Supply Crate Key": "Key", "Tour of Duty Ticket": "Ticket",
          "Winter 2025 Cosmetic Case": "Case", "Haunted Hoard Case": "Case"},
    252490: {"Cloth": "Material", "Metal": "Material", "Wood": "Material",
             "Blue Hoodie": "Clothing", "Tempered AK47": "Skin"},
    753: {"730-FBI": "Trading card", "730-Anarchist": "Trading card", "730-SWAT": "Trading card",
          "570-Bounty Hunter (Trading Card)": "Trading card", "570-Razor (Trading Card)": "Trading card"},
}
WINDOWS = ("1d", "7d", "30d", "90d")
SOURCE_META = {
    "tastyrock-steam": ("Steam via TastyRock", "Steam Community Market", "wallet"),
    "tastyrock-cash": ("TastyRock fixed listings", "TastyRock", "cash"),
}
INACTIVE = (
    ("skinport", "Skinport", "unavailable", "Anonymous tradable-only API returned HTTP 403 in the verification environment. Direct collection is inactive.", "https://docs.skinport.com/"),
    ("csfloat", "CSFloat", "planned", "API access and permission for public display remain unverified.", "https://docs.csfloat.com/"),
    ("market-csgo", "Market.CSGO", "unavailable", "Public redistribution requires written consent under the provider's terms.", "https://market.csgo.com/de/static/terms"),
)

def stamp(value: datetime) -> str:
    return value.astimezone(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")

def parse_time(value):
    if not isinstance(value, str):
        raise ValueError("missing timestamp")
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        raise ValueError("timestamp needs timezone")
    return dt.astimezone(UTC)

def integer(value, minimum=0):
    if type(value) is not int or value < minimum:
        raise ValueError("invalid integer")
    return value

def valid_time(value, fetched):
    at = datetime.fromtimestamp(integer(value, 1), UTC)
    if at.year < 2003 or at > fetched + timedelta(minutes=5):
        raise ValueError("invalid provider timestamp")
    return stamp(at)

def atomic_json(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    handle = tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False, encoding="utf-8")
    try:
        with handle:
            json.dump(data, handle, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
            handle.write("\n")
        os.replace(handle.name, path)
    finally:
        Path(handle.name).unlink(missing_ok=True)

def load_json(path, default):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default

@dataclass
class Reply:
    data: dict
    captured: str
    served: str

class SourceError(Exception):
    """A sanitized source failure suitable for the public status panel."""

def http_date(headers, fallback):
    try:
        value = parsedate_to_datetime(headers.get("Date", ""))
        if value.tzinfo and value <= fallback + timedelta(minutes=5):
            return value.astimezone(UTC)
    except (TypeError, ValueError, OverflowError):
        pass
    return fallback

def retry_seconds(raw, now):
    try:
        return max(1, int(raw))
    except (TypeError, ValueError):
        try:
            return max(1, math.ceil((parsedate_to_datetime(raw) - now).total_seconds()))
        except (TypeError, ValueError, OverflowError):
            return 60

class PublicClient:
    def __init__(self, cache, opener=urlopen, sleeper=time.sleep):
        self.cache, self.opener, self.sleep = Path(cache), opener, sleeper
        self.blocked_until = 0.0
        self.last_call = 0.0

    def get(self, url):
        if not url.startswith(API + "/"):
            raise ValueError("unsupported API origin")
        file = self.cache / (hashlib.sha256(url.encode()).hexdigest() + ".json")
        try:
            cached = load_json(file, {})
            age = (datetime.now(UTC) - parse_time(cached.get("captured"))).total_seconds()
            if 0 <= age < 660 and isinstance(cached["data"], dict):
                return Reply(cached["data"], cached["captured"], cached["served"])
        except (KeyError, TypeError, ValueError, AttributeError):
            pass
        if time.time() < self.blocked_until:
            raise SourceError("Provider rate limit is active")
        for attempt in range(3):
            self.sleep(max(0, 1.1 - (time.monotonic() - self.last_call)))
            self.last_call = time.monotonic()
            try:
                request = Request(url, headers={"Accept": "application/json", "User-Agent": "MarketHunter/1.0 read-only research (github.com/itsnotalwin/skinedge)"})
                with self.opener(request, timeout=40) as response:
                    raw = response.read(MAX_RESPONSE + 1)
                    if len(raw) > MAX_RESPONSE:
                        raise SourceError("Response exceeded collection size limit")
                    now = datetime.now(UTC)
                    served = stamp(http_date(response.headers, now))
                    content = json.loads(raw)
                if not isinstance(content, dict) or content.get("error") or not isinstance(content.get("items"), list):
                    raise SourceError("Provider returned an invalid market response")
                payload = {"data": content, "captured": stamp(now), "served": served}
                atomic_json(file, payload)
                return Reply(**payload)
            except HTTPError as error:
                if error.code == 429:
                    delay = retry_seconds(error.headers.get("Retry-After"), datetime.now(UTC))
                    self.blocked_until = time.time() + delay
                    if delay > 60 or attempt == 2:
                        raise SourceError("Provider rate limit is active") from None
                    self.sleep(delay + 1)
                elif error.code < 500 or attempt == 2:
                    raise SourceError(f"Provider returned HTTP {error.code}") from None
                else:
                    self.sleep(2 ** attempt)
            except (URLError, TimeoutError, OSError):
                if attempt == 2:
                    raise SourceError("Connection failed or timed out") from None
                self.sleep(2 ** attempt)
            except (UnicodeError, ValueError):
                raise SourceError("Provider returned invalid JSON") from None
        raise SourceError("Provider request failed")

def listing_url(app, name):
    return "https://steamcommunity.com/market/listings/" + str(app) + "/" + quote(name, safe="")

def observation(source, app, name, category, cents, quantity, observed, captured, url):
    value = integer(cents, 1) / 100
    stock = integer(quantity) if quantity is not None else None
    if stock == 0:
        raise ValueError("no stock at quoted price")
    label, market, settlement = SOURCE_META[source]
    # Explicit market_hash_name preserves wear, StatTrak, souvenir and item variant tokens.
    identity = str(app) + ":" + quote(name, safe="")
    condition = next((v for v in ("Factory New","Minimal Wear","Field-Tested","Well-Worn","Battle-Scarred") if name.endswith("(" + v + ")")), None)
    row = {"id":source+":"+identity, "assetId":identity,"appId":app,"game":GAMES[app],"name":name,
           "variant":None,"condition":condition,"category":category,"market":market,"settlement":settlement,
           "sourceId":source,"currency":"USD","ask":value,"quantity":stock,"askKind":"ask","quoteType":"ask",
           "quantityKind":"total sell listings" if settlement=="wallet" else "all listed units across stores",
           "bid":None,"depth":None,"tradeable":None,"observedAt":observed,"collectedAt":captured,
           "url":listing_url(app,name) if settlement=="wallet" else API+"/items/"+str(app)+"/"+quote(name,safe=""),
           "askSource":url,"salesAt":None,"saleSource":None}
    for w in WINDOWS:
        row["sale"+w] = row["volume"+w] = None
    return row

def category_for(app, name, raw):
    if name in BASKET[app]:
        return BASKET[app][name]
    if app == 730:
        if name.startswith("Sticker | "): return "Sticker"
        if "Capsule" in name: return "Capsule"
        if name.endswith(" Case"): return "Case"
        if "Gloves" in name or "Hand Wraps" in name: return "Gloves"
        if name.startswith("★"): return "Knife"
    return str(raw.get("item_type") or "Other")[:65]

def fetch_partition(client, source, app):
    is_cash = source == "tastyrock-cash"
    if is_cash:
        url = API+"/items?"+urlencode({"appid":app,"priced":1,"sort":"sellers","limit":24})
    elif app == 753:
        url = API+"/catalog?"+urlencode({"appid":app,"sort":"popular","limit":100})
    else:
        url = API+"/prices/"+str(app)
    result = client.get(url)
    data = result.data
    if data.get("appid") != app or not isinstance(data.get("items"), list):
        raise SourceError("Provider returned an unexpected game or schema")
    if "currency" in data and data["currency"] != "USD":
        raise SourceError("Unsupported quote currency")
    if not data["items"]:
        if is_cash and data.get("total") == 0:
            return []
        raise SourceError("Provider returned an empty quote feed")
    out = []
    seen = set()
    for obj in data["items"]:
        if not isinstance(obj,dict):
            raise SourceError("Invalid item record")
        name = obj.get("market_hash_name")
        if not isinstance(name,str) or not name or len(name)>260:
            raise SourceError("Invalid market hash name")
        if not is_cash and name not in BASKET[app]:
            continue
        # Some phase/pattern-dependent names conflate economically distinct variants.
        if any(token in name for token in ("Doppler","Case Hardened","Fade (")):
            continue
        if name in seen:
            raise SourceError("Ambiguous duplicate exact-name offer")
        seen.add(name)
        # An absent/zero price is an unavailable observation, never a free item.
        cents = obj.get("seller_price_cents_min") if is_cash else obj.get("price_cents")
        if cents in (None,0):
            continue
        try:
            if obj.get("appid",app) != app:
                raise ValueError("conflicting game")
            stock = obj.get("count") if is_cash else obj.get("volume")
            observed = result.served if is_cash else valid_time(obj.get("updated_at"),parse_time(result.captured))
            out.append(observation(source,app,name,category_for(app,name,obj),cents,stock,observed,result.captured,url))
        except (ValueError, OverflowError, OSError):
            raise SourceError("Invalid price, stock or observation timestamp") from None
    if not out and not is_cash:
        raise SourceError("No valid watchlist quotes in source response")
    return out

def attach_sales(assets, reference, cutoff):
    summaries = {}
    for item in reference.get("items", []):
        if isinstance(item, dict) and isinstance(item.get("salesSummary"), dict):
            key = (item.get("appId"), item.get("name"), item.get("variant"))
            if key in summaries:
                raise ValueError("Duplicate sales comparison")
            summaries[key] = item["salesSummary"]
    for row in assets:
        if row["sourceId"] != "tastyrock-cash":
            continue
        summary = summaries.get((row["appId"], row["name"], row["variant"]))
        if not summary:
            continue
        try:
            at = parse_time(summary["salesAt"])
            # Future data and misleadingly old rolling windows cannot join a new quote.
            if not timedelta(0) <= cutoff - at <= timedelta(hours=48):
                continue
            expected = API+"/items/"+str(row["appId"])+"/"+quote(row["name"],safe="")+"/history"
            from urllib.parse import urlsplit
            supplied = urlsplit(summary["saleSource"])
            if supplied.scheme+"://"+supplied.netloc+supplied.path != expected:
                continue
            values = {}
            for window in WINDOWS:
                volume = integer(summary["volume"+window])
                median = summary["sale"+window]
                if volume == 0 and median is not None:
                    raise ValueError("zero volume with price")
                if volume and (type(median) not in (float,int) or not math.isfinite(median) or median <= 0):
                    raise ValueError("invalid completed-sale median")
                values["volume"+window], values["sale"+window] = volume, median
            row.update(values, salesAt=stamp(at), saleSource=summary["saleSource"], saleKind="completed-sale median")
        except (TypeError, ValueError, KeyError, AttributeError):
            continue

def update_history(entries, partitions, cutoff):
    """One last successful sample per UTC day, partition, and exact market identity."""
    boundary = (cutoff.date()-timedelta(days=MAX_HISTORY_DAYS-1)).isoformat()
    today = stamp(cutoff)[:10]
    keep = [b for b in entries if boundary <= b["collectedAt"][:10] < today]
    earlier = next((b for b in entries if b["collectedAt"][:10] == today),None)
    if not partitions:
        return keep + ([earlier] if earlier else [])
    rows = {(row["sourceId"],row["appId"],row["id"]):row for row in (earlier or {}).get("assets",[])
            if (row["sourceId"],row["appId"]) not in partitions}
    for batch in partitions.values():
        for row in batch:
            if row["collectedAt"][:10] == today:
                rows[(row["sourceId"],row["appId"],row["id"])] = row
    if rows:
        keep.append({"collectedAt":stamp(cutoff),"assets":sorted(rows.values(),key=lambda r:r["id"])})
    return sorted(keep,key=lambda b:b["collectedAt"])[-MAX_HISTORY_DAYS:]

def collect(directory, client, now=lambda:datetime.now(UTC)):
    directory = Path(directory)
    current = load_json(directory/"snapshot.json",{"schemaVersion":1,"assets":[]})
    if current.get("schemaVersion") != 1 or not isinstance(current.get("assets"),list):
        raise ValueError("unexpected published snapshot schema")
    history = load_json(directory/"history.json",[])
    reference = load_json(directory/"reference.json",{})
    old = defaultdict(list)
    for row in current["assets"]:
        old[(row["sourceId"],row["appId"])].append(row)
    all_rows, successful, issues, counts = [], {}, defaultdict(list), defaultdict(int)
    for source in SOURCE_META:
        for app in GAMES:
            key = (source,app)
            try:
                new = fetch_partition(client,source,app)
            except SourceError as exc:
                issues[source].append(f"{GAMES[app]}: {exc}")
                all_rows.extend(old[key])
                continue
            counts[source] += 1
            successful[key] = new
            all_rows.extend(new)
    cutoff = now()
    # Apply present-day sale evidence only to rows actually obtained this run.
    for rows in successful.values():
        attach_sales(rows,reference,cutoff)
    sources = []
    for source,(label,market,settlement) in SOURCE_META.items():
        rows = [row for row in all_rows if row["sourceId"]==source]
        as_of = max((row["observedAt"] for row in rows),default=None)
        state = "ok"
        if not counts[source]:
            state = "unavailable"
        elif issues[source]:
            state = "partial"
        elif as_of and cutoff - parse_time(as_of) > timedelta(hours=48):
            state = "stale"
        base = f"{len(rows)} selected {settlement} quotes; {counts[source]}/{len(GAMES)} game feeds responded."
        reason = " ".join(issues[source])
        if reason:
            reason += " Last successful observations retain their original timestamps."
        sources.append({"id":source,"label":label,"status":state,"message":(base+" "+reason).strip(),
                        "url":DOCS,"asOf":as_of,"checkedAt":stamp(cutoff)})
    for id_,label,status,message,url in INACTIVE:
        sources.append({"id":id_,"label":label,"status":status,"message":message,"url":url,"asOf":None})
    snapshot = {"schemaVersion":1,"collectedAt":stamp(cutoff),"sources":sources,
                "assets":sorted(all_rows,key=lambda r:(r["appId"] != 730,r["name"],r["market"]))}
    # Publish archive before its index. A retried run is idempotent at day/market/item level.
    archive = update_history(history,successful,cutoff)
    atomic_json(directory/"history.json",archive)
    atomic_json(directory/"snapshot.json",snapshot)
    return snapshot

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, default=Path(__file__).resolve().parents[1]/"data")
    parser.add_argument("--cache-dir",type=Path,default=Path(os.getenv("XDG_CACHE_HOME",Path.home()/".cache"))/"market-hunter")
    args = parser.parse_args()
    snapshot = collect(args.data_dir,PublicClient(args.cache_dir))
    print(f"{snapshot['collectedAt']} | {len(snapshot['assets'])} market observations")
    for source in snapshot["sources"]:
        print(source["label"], source["status"], source["message"])
    # Health is persisted even when every remote failed. CI can surface the failure
    # after committing that source status, without discarding the last good snapshot.
    return 0 if any(s["status"] in {"ok","partial","stale"} for s in snapshot["sources"]) else 2

if __name__ == "__main__":
    raise SystemExit(main())
