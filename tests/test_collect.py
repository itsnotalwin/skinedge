"""Synthetic adapter fixtures. Nothing in this module ships with the terminal."""
from datetime import UTC, datetime
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
import json
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

from pipeline import collect as c

AT = "2026-12-01T18:00:00Z"
OLD = "2026-11-30T18:00:00Z"
EPOCH = int(c.parse_time(AT).timestamp())


class Stub:
    def __init__(self, payload, captured=AT):
        self.reply = c.Reply(payload, captured, captured)

    def get(self, url):
        return self.reply


def offer(name="Revolution Case", cents=80, count=15):
    return {"market_hash_name":name,"price_cents":cents,"volume":count,"updated_at":EPOCH}

def partition(source="tastyrock-steam", name="Revolution Case"):
    item = offer(name)
    item.update(seller_price_cents_min=50, count=2)
    stub = Stub({"appid":730,"items":[item]})
    return c.fetch_partition(stub,source,730)[0]

def summary(row):
    url=c.API+"/items/730/Revolution%20Case/history?days=90"
    values={**{k+w:v for w in c.WINDOWS for k,v in (("sale",1.0),("volume",4))},
            "saleSource":url,"salesAt":AT}
    return {"items":[{"appId":730,"name":row["name"],"variant":None,"salesSummary":values}]}


class AdapterTests(unittest.TestCase):
    def test_wallet_facts_preserve_listing_count_and_unknown_sales(self):
        row=partition()
        self.assertEqual((row["ask"],row["quantity"],row["currency"]),(0.8,15,"USD"))
        self.assertEqual((row["observedAt"],row["settlement"]),(AT,"wallet"))
        self.assertIsNone(row["volume7d"])
        self.assertIsNone(row["depth"])
        self.assertIsNone(row["bid"])
        self.assertTrue(row["askSource"].endswith("/prices/730"))

    def test_cash_uses_only_explicit_price_not_wallet_reference(self):
        row=partition("tastyrock-cash")
        self.assertEqual((row["ask"],row["quantity"],row["market"]),(0.5,2,"TastyRock"))
        no_cash=Stub({"appid":730,"items":[offer()]})
        self.assertEqual(c.fetch_partition(no_cash,"tastyrock-cash",730),[])

    def test_identity_markets_wear_games_and_unsupported_phases(self):
        cash, wallet=partition("tastyrock-cash"),partition()
        self.assertNotEqual(cash["id"],wallet["id"])
        self.assertEqual(cash["assetId"],wallet["assetId"])
        ft=partition(name="AK-47 | Redline (Field-Tested)")
        self.assertEqual(ft["condition"],"Field-Tested")
        alt=c.observation("tastyrock-steam",730,"AK-47 | Redline (Minimal Wear)","Rifle",82,2,AT,AT,"https://tastyrock.com/")
        self.assertNotEqual(ft["assetId"],alt["assetId"])
        phase=offer("★ Karambit | Doppler (Factory New)")
        phase.update(count=2,seller_price_cents_min=40000)
        self.assertEqual(c.fetch_partition(Stub({"appid":730,"items":[phase]}),"tastyrock-cash",730),[])

    def test_malformed_or_missing_responses_fail_closed(self):
        cases=[{"appid":440,"items":[offer()]},{"appid":730,"items":None},
               {"appid":730,"items":[]},{"appid":730,"items":[offer(),offer()]},
               {"appid":730,"items":[offer(cents=-5)]},{"appid":730,"items":[offer(count=-1)]},
               {"appid":730,"items":[dict(offer(),updated_at=EPOCH+86400)]},
               {"appid":730,"currency":"EUR","items":[offer()]}]
        for bad in cases:
            with self.subTest(bad=bad), self.assertRaises(c.SourceError):
                c.fetch_partition(Stub(bad),"tastyrock-steam",730)
        self.assertEqual(c.fetch_partition(Stub({"appid":730,"total":0,"items":[]}),"tastyrock-cash",730),[])

    def test_sales_match_exact_market_variant_and_availability(self):
        cash,wallet=partition("tastyrock-cash"),partition()
        ref=summary(cash)
        c.attach_sales([cash,wallet],ref,c.parse_time(AT))
        self.assertEqual(cash["volume7d"],4)
        self.assertEqual(cash["sale7d"],1)
        self.assertIsNone(wallet["sale7d"])
        for kwargs in ({"variant":"Phase 1"},{"appId":440},{"name":"Recoil Case"}):
            other=partition("tastyrock-cash")
            altered=summary(other)
            altered["items"][0].update(kwargs)
            c.attach_sales([other],altered,c.parse_time(AT))
            self.assertIsNone(other["sale7d"])
        for time in ("2026-12-01T16:00:00Z","2026-12-05T21:00:00Z"):
            other=partition("tastyrock-cash")
            c.attach_sales([other],ref,c.parse_time(time))
            self.assertIsNone(other["sale7d"])

    def test_retry_after_caches_and_invalid_json(self):
        url=c.API+"/prices/730"
        with TemporaryDirectory() as tmp:
            def limited(*a,**k):
                raise HTTPError(url,429,"rate-limited",{"Retry-After":"600"},None)
            client=c.PublicClient(tmp,limited,lambda _:None)
            with self.assertRaises(c.SourceError): client.get(url)
            with self.assertRaises(c.SourceError): client.get(url)
            calls=[]
            class Response(BytesIO):
                headers={}
            def get(*a,**k):
                calls.append(1)
                return Response(b'{"items":[]}')
            client=c.PublicClient(tmp,get,lambda _:None)
            self.assertEqual(client.get(url),client.get(url))
            self.assertEqual(len(calls),1)
            broken=c.PublicClient(tmp,lambda *a,**k:Response(b'<!doctype html>'),lambda _:None)
            with self.assertRaises(c.SourceError): broken.get(c.API+"/prices/440")

    def test_failed_partition_retains_old_times_no_false_history(self):
        with TemporaryDirectory() as tmp, patch.dict(c.GAMES,{730:"Counter-Strike 2"},clear=True):
            def working(*args):
                row=partition(args[1])
                row.update(collectedAt=OLD,observedAt=OLD)
                return [row]
            with patch.object(c,"fetch_partition",side_effect=working):
                c.collect(tmp,None,lambda:c.parse_time(OLD))
            with patch.object(c,"fetch_partition",side_effect=c.SourceError("HTTP 503")):
                failed=c.collect(tmp,None,lambda:c.parse_time(AT))
            self.assertTrue(all(r["collectedAt"]==OLD and r["observedAt"]==OLD for r in failed["assets"]))
            self.assertTrue(all(s["status"]=="unavailable" for s in failed["sources"][:2]))
            self.assertEqual(len(json.loads((Path(tmp)/"history.json").read_text())),1)

    def test_retention_idempotence_and_successful_empty_partition(self):
        row=partition("tastyrock-cash")
        partition_key=(row["sourceId"],row["appId"])
        clock=c.parse_time(AT)
        old=[{"collectedAt":"2025-01-01T00:00:00Z","assets":[row]}]
        once=c.update_history(old,{partition_key:[row]},clock)
        self.assertEqual(len(once),1)
        self.assertEqual(once,c.update_history(once,{partition_key:[row]},clock))
        self.assertEqual(c.update_history(once,{partition_key:[]},clock),[])

if __name__=="__main__":
    unittest.main()
