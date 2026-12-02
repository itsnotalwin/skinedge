import { DEFAULTS, entryLeg, exitLeg, toZar } from './model.mjs';

const DAY = 86_400_000;
const MAX_AGE = 36 * 3_600_000;
const positive = value => Number.isFinite(value) && value > 0;
const pct = (n, d) => d > 0 ? 100 * n / d : null;
const sum = (rows, key) => rows.reduce((acc, row) => acc + row[key], 0);
const iso = time => new Date(time).toISOString();

function time(value) {
  if (typeof value === 'number' || value instanceof Date) return Number(value);
  return typeof value === 'string' ? Date.parse(value) : NaN;
}

function clock(value = Date.now()) {
  const result = time(value);
  if (!Number.isFinite(result)) throw new Error('A valid time is required.');
  return result;
}

function terms(options) {
  const s = { ...DEFAULTS, minDiscountPct: 10, ...options };
  for (const key of ['sellerPct','fxPct','payoutPct','slippagePct','minDiscountPct']) {
    if (!Number.isFinite(s[key]) || s[key] < 0 || s[key] >= 100) throw new Error(key + ' must be between 0 and 100 percent, exclusive of 100.');
  }
  for (const key of ['holdDays','settlementDays','payoutFixed']) {
    if (!Number.isFinite(s[key]) || s[key] < 0) throw new Error(key + ' must be non-negative.');
  }
  return s;
}

function identity(a) {
  if (!a?.id || !a.name || !a.market || a.appId == null || !a.currency) return null;
  return JSON.stringify([a.id,String(a.appId),a.name,a.variant ?? null,a.market,a.settlement,a.currency]);
}

function fresh(when, at) {
  const age = at - time(when);
  return age >= 0 && age <= MAX_AGE;
}

function ask(a, at) {
  return identity(a) && fresh(a.collectedAt, at) && fresh(a.observedAt, at) && positive(a.ask)
    && Number.isInteger(a.quantity) && a.quantity > 0 && a.tradable !== false && a.transferable !== false;
}

function sales(a, at) {
  return identity(a) && fresh(a.collectedAt, at) && fresh(a.salesAt, at);
}

function liquid(a, at) {
  // One unit consumes no more than 5% of a measured 24-hour sales window.
  return sales(a, at) && positive(a.sale1d) && Number.isInteger(a.volume1d) && a.volume1d >= 20;
}

// Date-only reference fixings become available the following UTC day. Never
// apply today's fixing to a historical entry, or interpolate from a future rate.
function convert(price, a, fx, at) {
  if (!positive(price)) return null;
  if (a.currency === 'ZAR') return price;
  if (!fx) return null;
  const today = iso(at).slice(0,10), oldest = iso(at - 7 * DAY).slice(0,10);
  for (let offset = 1; offset <= 7; offset++) {
    const date = iso(at - offset * DAY).slice(0,10);
    if (date >= today || date < oldest) continue;
    const rates = fx.history?.[date] ?? (fx.date === date ? fx.rates : null);
    if (!positive(rates?.ZAR) || !positive(rates?.[a.currency])) continue;
    const result = toZar(price, a.currency, { base: fx.base, date, rates });
    if (positive(result)) return result;
  }
  return null;
}

function buy(a, at, s) {
  const priceZar = convert(a.ask, a, s.fx, at);
  if (!positive(priceZar)) return null;
  const leg = entryLeg(priceZar, { currency: a.currency, settings: s });
  return positive(leg?.costZar) ? { priceZar, ...leg } : null;
}

function sell(price, a, at, s) {
  const priceZar = convert(price, a, s.fx, at);
  if (!positive(priceZar)) return null;
  const leg = exitLeg(priceZar, { currency:a.currency, settlement:a.settlement, market:a.market, settings:s });
  return Number.isFinite(leg?.proceedsZar) && leg.proceedsZar >= 0 ? { priceZar, ...leg } : null;
}

const holding = (a,s) => Math.max(s.holdDays, String(a.appId) === '730' ? 7 : 0);
const fixedTerms = s => Object.fromEntries(['sellerPct','fxPct','payoutPct','payoutFixed','slippagePct','holdDays','settlementDays']
  .map(key => [key,s[key]]));

export function createJournal(capital = 100, settlement = 'cash') {
  if (!positive(capital)) throw new Error('Starting capital must be greater than zero.');
  if (!['cash','wallet'].includes(settlement)) throw new Error('Choose a cash or Steam Wallet ledger.');
  return { version:1, capital, cash:capital, settlement, positions:[], trades:[], receivables:[] };
}

function check(j) {
  if (j?.version !== 1 || !positive(j.capital) || !Number.isFinite(j.cash) || j.cash < 0
    || !['cash','wallet'].includes(j.settlement) || !Array.isArray(j.positions) || !Array.isArray(j.trades)
    || !Array.isArray(j.receivables)) throw new Error('Invalid saved paper journal.');
}

export function settlePaper(j, now = Date.now()) {
  check(j);
  const at = clock(now);
  const matured = j.receivables.filter(r => time(r.availableAt) <= at);
  return matured.length ? { ...j, cash:j.cash + sum(matured,'amountZar'),
    receivables:j.receivables.filter(r => time(r.availableAt) > at) } : j;
}

export function openPaper(journal, a, options = {}) {
  const at = clock(options.now), s = terms(options);
  const j = settlePaper(journal, at);
  if (a?.settlement !== j.settlement) throw new Error('This item requires a separate settlement ledger.');
  if (j.settlement === 'wallet') throw new Error('Wallet replay needs verified native fee and rounding rules for the venue.');
  if (!ask(a, at)) throw new Error('A fresh, transferable in-stock ask is required.');
  const key = identity(a);
  if (j.positions.some(p => p.key === key)) throw new Error('A unit is already open for this exact variant.');
  if (j.trades.some(t => t.key === key && t.entryObservedAt === a.observedAt)) throw new Error('This floor quote was already used.');
  const leg = buy(a, at, s);
  if (!leg) throw new Error('No prior-day FX fixing is available for this entry.');
  if (leg.costZar > j.cash) throw new Error('Insufficient available paper balance after costs.');
  const pos = { id: key + '@' + at, key, assetId:a.id, name:a.name, variant:a.variant, game:a.game,
    market:a.market, settlement:a.settlement, currency:a.currency, quantity:1, entryPrice:a.ask,
    entryObservedAt:a.observedAt, entrySource:a.askSource ?? a.url, openedAt:iso(at),
    unlockAt:iso(at + holding(a,s) * DAY), costZar:leg.costZar, entryLeg:leg, terms:fixedTerms(s), mode:'simulated' };
  return { ...j, cash:j.cash - leg.costZar, positions:[...j.positions,pos] };
}

function canExit(pos, a, at) {
  return identity(a) === pos.key && liquid(a, at) && time(a.salesAt) - DAY >= time(pos.unlockAt);
}

export function closePaper(journal, positionId, a, options = {}) {
  const at = clock(options.now), j = settlePaper(journal, at);
  const pos = j.positions.find(p => p.id === positionId);
  if (!pos) throw new Error('Paper position was not found.');
  if (identity(a) !== pos.key) throw new Error('Exit must match the exact item, variant, venue and settlement.');
  if (at < time(pos.unlockAt)) throw new Error('The modeled transfer hold is still active.');
  if (!canExit(pos,a,at)) throw new Error('Exit requires a fresh full 24-hour window entirely after unlock, with at least 20 sales.');
  const s = terms({ ...options, ...pos.terms }), leg = sell(a.sale1d, a, at, s);
  if (!leg) throw new Error('No valid exit fee or prior-day FX fixing is available.');
  const availableAt = iso(at + s.settlementDays * DAY);
  const trade = { ...pos, closedAt:iso(at), availableAt, exitPrice:a.sale1d, exitObservedAt:a.salesAt,
    exitSource:a.saleSource ?? a.url, exitLeg:leg, proceedsZar:leg.proceedsZar, profitZar:leg.proceedsZar - pos.costZar };
  return settlePaper({ ...j, positions:j.positions.filter(p => p.id !== positionId), trades:[...j.trades,trade],
    receivables:[...j.receivables,{ id:trade.id, amountZar:trade.proceedsZar, availableAt }] }, at);
}

export function paperSummary(j) {
  check(j);
  const openCostZar = sum(j.positions,'costZar'), pendingZar = sum(j.receivables,'amountZar');
  return { capital:j.capital, availableZar:j.cash, openCostZar, pendingZar, realizedProfitZar:sum(j.trades,'profitZar'),
    equityAtCostZar:j.cash + openCostZar + pendingZar, openCount:j.positions.length, closedCount:j.trades.length };
}

function makeFrames(history, s) {
  const times = new Map(), end = clock(s.now);
  for (const frame of Array.isArray(history) ? history : []) {
    const at = time(frame?.collectedAt);
    if (!Number.isFinite(at) || at > end || !Array.isArray(frame.assets) || times.has(at)) continue;
    const rows = new Map(), duplicates = new Set();
    for (const a of frame.assets) {
      const key = identity(a);
      if (!key || a.settlement !== s.settlement || (s.game && s.game !== a.game)
        || (s.market && s.market !== a.market) || (s.assetId && s.assetId !== a.id)) continue;
      if (rows.has(key)) duplicates.add(key);
      else rows.set(key,a);
    }
    for (const key of duplicates) rows.delete(key);
    times.set(at,rows);
  }
  return [...times].sort(([left],[right]) => left - right);
}

function examine(key, a, at, s, series, eligible, orders) {
  const state = series.get(key) ?? {};
  if (state.unlock !== undefined && liquid(a, at) && time(a.salesAt) - DAY >= state.unlock
    && sell(a.sale1d, a, at, s)) eligible.add(key);
  if (ask(a,at)) {
    const entry = buy(a,at,s);
    if (entry && state.last !== undefined && state.unlock === undefined && at - state.last <= MAX_AGE
      && time(a.observedAt) > state.last) state.unlock = at + holding(a,s) * DAY;
    if (entry && sales(a,at) && positive(a.sale7d) && Number.isInteger(a.volume7d) && a.volume7d >= 20) {
      const exit = sell(a.sale7d,a,at,s);
      if (exit) {
        state.last = at;
        const discount = 100 * (1 - a.ask / a.sale7d);
        if (discount >= s.minDiscountPct && exit.proceedsZar > entry.costZar) {
          orders.push({ key, at, limit:a.ask, score:exit.proceedsZar / entry.costZar - 1 });
        }
      }
    }
  }
  series.set(key,state);
}

function mark(j, rows, at, s) {
  let equity = j.cash + sum(j.receivables,'amountZar'), unpriced = 0;
  for (const p of j.positions) {
    const a = rows.get(p.key);
    const leg = a && liquid(a,at) && sell(a.sale1d,a,at,s);
    if (leg) equity += leg.proceedsZar;
    else unpriced++;
  }
  return { at:iso(at), equityZar:equity, availableZar:j.cash, unpriced };
}

function exposure(j, from, to) {
  const open = sum(j.positions,'costZar'), pending = sum(j.receivables,'amountZar');
  const basis = j.cash + open + pending;
  let area = open * (to - from);
  for (const receipt of j.receivables) {
    const duration = Math.max(0,Math.min(time(receipt.availableAt),to) - from);
    area += receipt.amountZar * duration;
  }
  return basis > 0 ? area / basis : 0;
}

function group(trades, field) {
  const groups = new Map();
  for (const t of trades) {
    const key = field === 'asset' ? t.assetId : t[field];
    const row = groups.get(key) ?? { key, closedTrades:0, wins:0, netProfitZar:0, entryCostZar:0 };
    row.closedTrades++;
    row.wins += Number(t.profitZar > 0);
    row.netProfitZar += t.profitZar;
    row.entryCostZar += t.costZar;
    groups.set(key,row);
  }
  return [...groups.values()].map(row => ({ ...row, winRatePct:pct(row.wins,row.closedTrades),
    returnOnDeployedPct:pct(row.netProfitZar,row.entryCostZar) }));
}

const assumptions = [
  'Decide on a discount against a rolling seven-day median with at least 20 sales. A later updated in-stock floor at or below the limit must appear within 36 hours.',
  'One simulated unit per exact item and venue. Aggregate stock gives no queue or floor depth.',
  'Use the first qualifying subsequent 24-hour median with at least 20 sales after the entire hold. CS2 has a seven-day minimum hold.',
  'Use a strictly earlier FX fixing, up to seven calendar days old. Apply entry and exit costs on their respective dates.',
  'Open items are marked at fresh net proxy proceeds or zero when sale evidence is missing. Utilization time-weights open cost plus unsettled proceeds as a fraction of ledger equity at cost.',
  'Compare to holding the initial balance. Aggregate-based simulations cannot establish executable fills or a repeatable edge.'
];

export function replay(history, options = {}) {
  const s = terms({ settlement:'cash', ...options });
  const frames = makeFrames(history,s), series = new Map(), eligible = new Set(), curve = [];
  let j = createJournal(s.capital,s.settlement), orders = [], previous;
  let area = 0, peak = s.capital, drawdown = 0, signals = 0, entries = 0;
  for (const [at,rows] of frames) {
    if (previous !== undefined) area += exposure(j,previous,at);
    j = settlePaper(j,at);
    for (const pos of j.positions) {
      const a = rows.get(pos.key);
      if (a && canExit(pos,a,at) && sell(a.sale1d,a,at,s)) j = closePaper(j,pos.id,a,{ ...s,now:at });
    }
    if (s.settlement === 'cash') {
      for (const order of orders) {
        const a = rows.get(order.key);
        if (!a || !ask(a,at) || at - order.at > MAX_AGE || time(a.observedAt) <= order.at
          || a.ask > order.limit || j.positions.some(p => p.key === order.key)) continue;
        const leg = buy(a,at,s);
        if (leg && leg.costZar <= j.cash) {
          j = openPaper(j,a,{ ...s,now:at });
          entries++;
        }
      }
    }
    const next = [];
    if (s.settlement === 'cash') for (const [key,a] of rows) examine(key,a,at,s,series,eligible,next);
    orders = next.filter(o => !j.positions.some(p => p.key === o.key))
      .sort((a,b) => b.score - a.score || a.key.localeCompare(b.key));
    signals += orders.length;
    const point = mark(j,rows,at,s);
    curve.push(point);
    peak = Math.max(peak,point.equityZar);
    drawdown = Math.max(drawdown,100 * (peak - point.equityZar) / peak);
    previous = at;
  }
  const ready = eligible.size > 0, trades = j.trades;
  const profit = (curve.at(-1)?.equityZar ?? s.capital) - s.capital;
  const elapsed = frames.length ? frames.at(-1)[0] - frames[0][0] : 0;
  const metrics = { netProfitZar:ready ? profit : null,netReturnPct:ready ? pct(profit,s.capital) : null,
    realizedProfitZar:sum(trades,'profitZar'),winRatePct:pct(trades.filter(t => t.profitZar > 0).length,trades.length),
    maxDrawdownPct:ready ? drawdown : null, capitalUtilizationPct:ready ? pct(area,elapsed) : null,
    closedTrades:trades.length, openPositions:j.positions.length, pendingSettlementZar:sum(j.receivables,'amountZar') };
  let reason = 'Insufficient comparable evidence: a decision, a later fresh ask, and a liquid 24-hour sale window wholly after the hold are needed for the same variant, with dated FX.';
  if (s.settlement === 'wallet') reason = 'Wallet execution requires verified native fee and rounding rules. Wallet funds stay separate.';
  if (ready) reason = entries ? 'Walk-forward simulation with aggregate fill proxies.' : 'Comparable history available. No qualifying order filled.';
  return { status:ready ? 'ready' : 'insufficient',reason,metrics,assumptions:[...assumptions],trades,
    openPositions:j.positions,curve,groups:{ game:group(trades,'game'),asset:group(trades,'asset'),market:group(trades,'market') },
    baseline:{ name:s.settlement === 'wallet' ? 'Hold wallet balance' : 'Hold cash', capitalZar:s.capital, endingZar:s.capital, netReturnPct:0, maxDrawdownPct:0 },
    coverage:{ snapshots:frames.length,series:series.size,qualifiedSeries:eligible.size,signals,entries,
      firstAt:curve[0]?.at ?? null,lastAt:curve.at(-1)?.at ?? null } };
}
