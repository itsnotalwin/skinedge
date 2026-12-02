import test from 'node:test';
import assert from 'node:assert/strict';
import { createJournal, openPaper, closePaper, settlePaper, paperSummary, replay } from '../engine/replay.mjs';

// Synthetic observations are constructed in tests only. Prices and returns below
// exercise the simulator; they are never shipped with public observation data.
const day = n => new Date(Date.UTC(2025,0,n,12)).toISOString();
const options = { capital:100,sellerPct:0,fxPct:0,payoutPct:0,payoutFixed:0,slippagePct:0,
  settlementDays:2,holdDays:0,minDiscountPct:10,now:day(30) };
const item = (n, overrides = {}) => ({ id:'synthetic-case',appId:730,game:'CS2',name:'Synthetic Case',variant:null,
  category:'Case',market:'Fixture cash venue',settlement:'cash',currency:'ZAR',ask:8,quantity:1,
  sale1d:10,sale7d:10,volume1d:22,volume7d:150,collectedAt:day(n),observedAt:day(n),salesAt:day(n),
  url:'https://example.org/synthetic-test', ...overrides });
const frame = (n, overrides = {}) => ({ collectedAt:day(n),assets:[item(n, overrides)] });
const sampled = () => [frame(1),frame(2),frame(9),frame(10,{ask:12}),frame(12,{ask:12})];
const near = (a,b) => assert.ok(Math.abs(a-b) < 0.000001, [a,b].join(' != '));

test('short, missing and one-series-mismatched history is insufficient; zero is not a return observation', () => {
  for (const series of [[],[frame(1)], [frame(1),frame(2),frame(10,{variant:'another'})],
    [frame(1,{volume7d:null}),frame(2,{volume7d:null}),frame(10,{volume1d:null})]]) {
    const run = replay(series,options);
    assert.equal(run.status,'insufficient');
    assert.equal(run.metrics.netReturnPct,null);
    assert.equal(run.metrics.winRatePct,null);
  }
});

test('decision, strictly later quoted unit, full post-hold window, and settlement occur separately', () => {
  const result = replay(sampled(),options);
  assert.equal(result.status,'ready');
  assert.equal(result.coverage.qualifiedSeries,1);
  assert.equal(result.trades.length,1);
  const t = result.trades[0];
  assert.equal(t.openedAt,day(2)); assert.equal(t.unlockAt,day(9));
  assert.equal(t.closedAt,day(10)); assert.equal(t.availableAt,day(12));
  near(t.costZar,8); near(t.proceedsZar,10); near(t.profitZar,2);
  near(result.metrics.netReturnPct,2);
  assert.equal(result.metrics.winRatePct,100);
  assert.equal(result.groups.game[0].key,'CS2');
  assert.equal(result.groups.asset[0].key,'synthetic-case');
  assert.equal(result.groups.market[0].closedTrades,1);
  assert.equal(result.baseline.netReturnPct,0);
  near(result.curve.find(r => r.at === day(10)).availableZar,92);
  near(result.curve.at(-1).availableZar,102);
  assert.ok(result.metrics.capitalUtilizationPct > 0 && result.metrics.capitalUtilizationPct <= 100);
});

test('future observations and the order of input frames cannot change the earlier path', () => {
  const original = replay(sampled(),options);
  const later = frame(20,{ask:0.1,sale1d:900});
  assert.deepEqual(replay([...sampled()].reverse(),options),original);
  assert.deepEqual(replay([...sampled(),later],{...options,now:day(12)}),original);
  assert.deepEqual(replay([...sampled(),later],options).curve.slice(0,original.curve.length),original.curve);
});

test('a stale, missing, unaffordable, more expensive, or unchanged source observation cannot fill an old order', () => {
  for (const overrides of [{ask:9}, {quantity:0}, {quantity:null}, {observedAt:day(1)},
    {observedAt:day(3)}, {ask:null}, {variant:'different'}, {market:'elsewhere'}]) {
    const run = replay([frame(1),frame(2,overrides)],options);
    assert.equal(run.coverage.entries,0);
  }
  assert.equal(replay([frame(1),frame(3)],options).coverage.entries,0);
  assert.equal(replay([frame(1),frame(2)],{...options,capital:1}).coverage.entries,0);
});

test('foreign entry and exit use separate pre-observation FX and never a future or same-day rate', () => {
  const hist = sampled().map(f => ({ ...f,assets:f.assets.map(a => ({...a,currency:'EUR'})) }));
  const fx = { base:'EUR',date:'2025-01-11',rates:{EUR:1,USD:1,ZAR:333},
    history:{ '2024-12-31':{EUR:1,USD:1,ZAR:2}, '2025-01-01':{EUR:1,USD:1,ZAR:3},
      '2025-01-09':{EUR:1,USD:1,ZAR:4}, '2025-01-10':{EUR:1,USD:1,ZAR:99} } };
  const run = replay(hist,{...options,fx});
  near(run.trades[0].costZar,24); near(run.trades[0].proceedsZar,40);
  const onlyFuture = {base:'EUR',date:'2025-01-12',rates:{EUR:1,USD:1,ZAR:100}};
  assert.equal(replay(hist,{...options,fx:onlyFuture}).coverage.entries,0);
  const old = {base:'EUR',date:'2024-12-20',rates:{EUR:1,USD:1,ZAR:2}};
  assert.equal(replay(hist,{...options,fx:old}).coverage.entries,0);
});

test('open positions retain fees and move proceeds into a settlement receivable before reuse', () => {
  const j = createJournal(100);
  const opened = openPaper(j,item(1),{...options,now:day(1),sellerPct:10,slippagePct:5,payoutFixed:1});
  assert.equal(j.cash,100); assert.equal(j.positions.length,0);
  near(opened.positions[0].costZar,8.4);
  const pos = opened.positions[0];
  assert.throws(() => closePaper(opened,pos.id,item(2),{...options,now:day(2)}),/hold/);
  assert.throws(() => closePaper(opened,pos.id,item(8),{...options,now:day(8)}),/window/);
  assert.throws(() => closePaper(opened,pos.id,item(9,{volume1d:19}),{...options,now:day(9)}),/20/);
  assert.throws(() => closePaper(opened,pos.id,item(9,{variant:'Ruby'}),{...options,now:day(9)}),/exact/);
  const closed = closePaper(opened,pos.id,item(9),{...options,now:day(9)});
  const t = closed.trades[0];
  near(t.proceedsZar,7.55);
  near(closed.cash,91.6);
  assert.equal(t.mode,'simulated');
  assert.equal(closed.positions.length,0);
  const settled = settlePaper(closed,day(11));
  near(settled.cash,99.15);
  near(paperSummary(settled).realizedProfitZar,-0.85);
  assert.deepEqual(settlePaper(settled,day(11)),settled);
});

test('paper orders enforce same settlement, unique units, valid inputs and budget', () => {
  const cash = createJournal(10), a = item(1);
  assert.throws(() => createJournal(-1),/capital/);
  assert.throws(() => openPaper(cash,item(1,{settlement:'wallet'}),{...options,now:day(1)}),/separate/);
  assert.throws(() => openPaper(cash,item(1,{tradable:false}),{...options,now:day(1)}),/in-stock/);
  assert.throws(() => openPaper(cash,item(1,{ask:11}),{...options,now:day(1)}),/balance/);
  assert.throws(() => openPaper(cash,a,{...options,now:day(3)}),/fresh/);
  const opened = openPaper(cash,a,{...options,now:day(1)});
  assert.throws(() => openPaper(opened,a,{...options,now:day(1)}),/already/);
  assert.throws(() => replay([],{...options,sellerPct:-1}),/sellerPct/);
  assert.throws(() => paperSummary({}),/invalid/i);
});

test('missing liquidity leaves a position open, with unknown recovery marked conservatively', () => {
  const noExit = [frame(1),frame(2),frame(10,{volume1d:null,sale1d:null})];
  const result = replay(noExit,options);
  assert.equal(result.openPositions.length,1); assert.equal(result.trades.length,0);
  assert.equal(result.curve.at(-1).unpriced,1); near(result.curve.at(-1).equityZar,92);
  assert.equal(result.metrics.netReturnPct,null);
});

test('repeated snapshots, conflicting rows, cash-wallet mixtures and a distinct phase produce no match', () => {
  const f = frame(2);
  const duplicate = {...f,assets:[...f.assets,item(2,{ask:0.01})]};
  assert.equal(replay([frame(1),duplicate],options).coverage.entries,0);
  assert.equal(replay([frame(1),frame(2,{settlement:'wallet'})],options).coverage.entries,0);
  assert.equal(replay([frame(1),frame(1)],options).coverage.snapshots,1);
  assert.equal(replay([frame(1),frame(2,{variant:'Phase 2'})],options).coverage.entries,0);
});

test('a liquid series with no discount reports a valid no-trade baseline', () => {
  const run = replay(sampled().map(f => ({...f,assets:f.assets.map(a => ({...a,ask:15}))})),options);
  assert.equal(run.status,'ready');
  assert.equal(run.metrics.closedTrades,0); near(run.metrics.netReturnPct,0);
  assert.equal(run.metrics.winRatePct,null); near(run.metrics.maxDrawdownPct,0);
});
