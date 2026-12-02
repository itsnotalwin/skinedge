"""Synthetic ECB-format responses for collector tests only."""

import io
import json
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.error import HTTPError, URLError

from pipeline.fx import collect, fetch_bytes, parse_rates


TODAY = date(2026, 1, 19)
NOW = datetime(2026, 1, 19, 18, tzinfo=timezone.utc)
HEADER = "KEY,FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE,OBS_STATUS,UNIT_MULT"


def row(day, currency, value):
    return f"EXR.D.{currency}.EUR.SP00.A,D,{currency},EUR,SP00,A,{day},{value},A,0"


def sample(last=TODAY, count=99):
    lines = [HEADER]
    for offset in range(count):
        day = last - timedelta(days=offset)
        lines.extend([row(day, "USD", 1.12), row(day, "ZAR", 20.25)])
    return "\n".join(lines).encode()


class ECBRatesTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.path = Path(self.folder.name) / "fx.json"

    def test_series_identity_and_complete_pairs(self):
        history = parse_rates(sample(count=2), TODAY - timedelta(days=1), TODAY)
        self.assertEqual(list(history), ["2026-01-18", "2026-01-19"])
        self.assertEqual(history["2026-01-19"], {"EUR": 1, "USD": 1.12, "ZAR": 20.25})

    def test_rejects_missing_duplicates_future_dates_and_invalid_units(self):
        good = sample(count=1)
        for raw in [
            b"", good.splitlines()[0], b"\n".join(good.splitlines()[:2]),
            good + b"\n" + good.splitlines()[-1], sample(TODAY + timedelta(days=1), count=1),
            good.replace(b"SP00,A,2026", b"BAD,A,2026"),
            good.replace(b"20.25", b"NaN"), good.replace(b"20.25", b"0"),
        ]:
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                parse_rates(raw, TODAY, TODAY)

    def test_collection_cache_and_failure_preserve_original_fixing(self):
        calls = []

        def fetch(url):
            calls.append(url)
            return sample()

        original = collect(self.path, now=NOW, fetch=fetch)
        self.assertEqual(original["status"], "ok")
        self.assertEqual(len(original["sha256"]), 64)
        cached = collect(self.path, now=NOW + timedelta(hours=1), fetch=fetch)
        self.assertEqual(cached, original)
        self.assertEqual(len(calls), 1)

        def fail(url):
            raise URLError("test unavailable")

        result = collect(self.path, now=NOW + timedelta(days=1), fetch=fail)
        self.assertEqual(result["status"], "degraded")
        self.assertEqual(result["date"], original["date"])
        self.assertEqual(result["collectedAt"], original["collectedAt"])
        self.assertEqual(result["history"], original["history"])
        self.assertNotEqual(result["lastAttemptAt"], result["collectedAt"])
        self.assertEqual(json.loads(self.path.read_text()), result)

    def test_unavailable_partial_stale_regression_and_recovery(self):
        failure = collect(self.path, now=NOW, fetch=lambda _: sample(count=1))
        self.assertEqual(failure["status"], "unavailable")
        self.assertEqual(failure["rates"], {})
        stale = collect(self.path, now=NOW, fetch=lambda _: sample(TODAY - timedelta(days=8)))
        self.assertEqual(stale["status"], "stale")
        healthy = collect(self.path, now=NOW, fetch=lambda _: sample())
        regressed = collect(self.path, now=NOW, force=True,
                            fetch=lambda _: sample(TODAY - timedelta(days=1)))
        self.assertEqual(regressed["date"], healthy["date"])
        self.assertEqual(regressed["status"], "degraded")

    def test_rate_limit_wait_and_terminal_errors(self):
        delayed = HTTPError("https://example.invalid", 429, "", {"Retry-After": "12"}, None)
        replies = iter([delayed, io.BytesIO(b"test body")])
        waits = []

        def open_response(request, timeout):
            reply = next(replies)
            if isinstance(reply, Exception):
                raise reply
            return reply

        self.assertEqual(fetch_bytes("https://example.invalid", open_response, waits.append), b"test body")
        self.assertEqual(waits, [12])
        for status, retry in [(403, "0"), (429, "120")]:
            with self.subTest(status=status):
                def blocked(request, timeout):
                    raise HTTPError(request.full_url, status, "", {"Retry-After": retry}, None)

                with self.assertRaises(HTTPError):
                    fetch_bytes("https://example.invalid", blocked, self.fail)


if __name__ == "__main__":
    unittest.main()
