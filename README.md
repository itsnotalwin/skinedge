# SKINEDGE

A CS2 market research terminal for tracking prices, researching trade-up inputs and testing paper strategies. Reports in South African rand by default. Steam Wallet proceeds and cash-market proceeds are kept separate.

## Run locally

Use Python 3.11+ and Node.js 22+. From the repository root run `node --test tests/*.test.mjs`, `python -m unittest discover -s tests`, then `python scripts/build.py` and `python -m http.server 8080 --directory dist`. Open `http://localhost:8080`.

## Data and deployment

GitHub Actions validates the analytics, builds a static site and publishes to GitHub Pages. Daily collection uses public sources with identified reuse terms. Each chart identifies its observation date, source and unit. Full operator notes, data rights and release checks are in [PROJECT.md](PROJECT.md).
