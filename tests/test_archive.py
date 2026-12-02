"""Synthetic fixtures for the TastyRock history adapter. Never shipped as market data."""
import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.error import HTTPError

from pipeline import archive


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        self.clock = datetime(2026, 12, 1, 18, tzinfo=timezone.utc)
        self.spec = (730, "Test | Skin (Field-Tested)", "Rifle")
        self.payload = {"appid": 730, "market_hash_name": self.spec[1],
                        "steam": [{"day": "2026-11-28", "price_cents": 1000},
                                  {"day": "2026-12-01", "price_cents": 900}],
                        "sales": [{"sold_at": int((self.clock - timedelta(hours=2)).timestamp()),
                                   "price_cents": 120, "steam_price_cents": 9999},
                                  {"sold_at": int((self.clock - timedelta(days=2)).timestamp()),
                                   "price_cents": 150, "steam_price_cents": 9999}]}

    def normalize(self, **overrides):
        return archive.normalize({**self.payload, **overrides}, self.spec, self.clock, self.clock)

    def test_archive_does_not_bridge_days_or_conflate_venues(self):
        row = self.normalize()
        self.assertEqual(row["points"], [{"date": "2026-11-28", "value": 10},
                                        {"date": "2026-12-01", "value": 9}])
        self.assertEqual(row["kind"], "ask")
        self.assertEqual(row["market"], "Steam Community Market")
        self.assertEqual(row["cashMarket"], "TastyRock")
        self.assertEqual(row["salesSummary"]["sale1d"], 1.2)
        self.assertEqual(row["salesSummary"]["sale7d"], 1.35)
        self.assertEqual(row["salesSummary"]["volume1d"], 1)
        self.assertEqual(row["salesSummary"]["volume7d"], 2)
        self.assertIn("%7C", row["url"])

    def test_unknown_prices_and_observed_zero_sales(self):
        item = self.normalize(steam=[], sales=[])
        self.assertIsNone(item["observedAt"])
        self.assertIsNone(item["salesSummary"]["sale90d"])
        self.assertEqual(item["salesSummary"]["volume90d"], 0)
        self.assertEqual(item["cashSales"], [])

    def test_variant_game_schema_future_and_bad_values(self):
        for override in (
            {"appid": 570}, {"market_hash_name": "Test | Skin (Factory New)"}, {"sales": None},
            {"steam": [{"day": "2026-12-02", "price_cents": 42}]},
            {"steam": [{"day": "2026-12-01", "price_cents": True}]},
            {"steam": [{"day": "2026-12-01", "price_cents": 9},
                       {"day": "2026-12-01", "price_cents": 10}]},
            {"sales": [{"sold_at": int(self.clock.timestamp()) + 1, "price_cents": 100}]},
        ):
            with self.subTest(override=override), self.assertRaises(ValueError):
                self.normalize(**override)

    def test_timestamp_boundaries_and_duplicate_observations(self):
        at = int((self.clock - timedelta(days=1)).timestamp())
        row = self.normalize(sales=[{"sold_at": at, "price_cents": 50}],
                             steam=[{"day": "2026-11-30", "price_cents": 2}] * 2)
        self.assertEqual(row["salesSummary"]["volume1d"], 0)
        self.assertEqual(row["salesSummary"]["volume7d"], 1)
        self.assertEqual(len(row["points"]), 1)

    def test_cash_sample_limit_does_not_truncate_counts(self):
        ts = int(self.clock.timestamp()) - 1
        row = self.normalize(sales=[{"sold_at": ts - i, "price_cents": 130} for i in range(20)])
        self.assertEqual(row["salesSummary"]["volume1d"], 20)
        self.assertEqual(len(row["cashSales"]), 12)

    def test_source_failure_preserves_last_success_and_as_of(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "reference.json"
            args = dict(basket=[self.spec], now=self.clock, sleep=lambda _: None)
            live = archive.collect(path, get=lambda _: (self.payload, self.clock, self.clock), **args)
            def unavailable(_):
                raise HTTPError("https://example.invalid", 503, "down", {}, None)
            cached = archive.collect(path, get=unavailable, **args)
            self.assertEqual(cached["items"], live["items"])
            down = archive.collect(path, get=unavailable, force=True, **args)
            self.assertEqual(down["status"], "degraded")
            self.assertEqual(down["items"][0]["status"], "retained")
            self.assertEqual(down["items"][0]["sourceAsOf"], live["items"][0]["sourceAsOf"])
            self.assertEqual(json.loads(path.read_text())["items"][0]["points"], live["items"][0]["points"])

    def test_rate_limit_stops_batch_and_does_not_invent_rows(self):
        calls = []
        def throttle(url):
            calls.append(url)
            raise archive.Throttled()
        with tempfile.TemporaryDirectory() as folder:
            result = archive.collect(Path(folder) / "ref.json", basket=[self.spec, (440, "Other", "Key")],
                                     now=self.clock, get=throttle, sleep=lambda _: None)
        self.assertEqual(len(calls), 1)
        self.assertEqual(result["status"], "unavailable")
        self.assertEqual(result["items"], [])
        self.assertEqual(len(result["failures"]), 2)
