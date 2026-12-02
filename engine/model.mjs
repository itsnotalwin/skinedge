// Prices and fees are for a single unit. Percent inputs are percentage points.
// Calculation precision is retained until the UI formats a result.
export const DEFAULTS = Object.freeze({
  capital: 100, sellerPct: 2, fxPct: 1, payoutPct: 0, payoutFixed: 0,
  slippagePct: 1, holdDays: 7, settlementDays: 2,
});
export const ASSUMPTIONS = Object.freeze({
  seller: "https://tastyrock.com/projects/marketplace/guides/how-to-open-a-store-on-tastyrock-and-get-paid",
  protection: "https://help.steampowered.com/en/faqs/view/365F-4BEE-2AE2-7BDD",
  payout: "https://tastyrock.com/legal/terms", wallet: "https://help.steampowered.com/en/faqs/view/61F0-72B7-9A18-C70B",
  participation: 0.10, quoteHours: 36, fxDays: 7,
});
const DAY = 86400000;
const positive = x => Number.isFinite(x) && x > 0;
const count = x => Number.isSafeInteger(x) && x >= 0;
const text = x => typeof x === "string" && x.trim() !== "";
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const epoch = x => x instanceof Date ? x.getTime() : typeof x === "string" && x ? Date.parse(x) : typeof x === "number" ? x : NaN;
const venue = x => String(x ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const tasty = x => venue(x) === "tastyrock";

export function config(overrides = {}) {
  const result = {};
  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    const value = overrides?.[key] === undefined ? fallback : overrides[key];
    if (!Number.isFinite(value) || value < 0 || (key.endsWith("Pct") && value > 100))
      throw new RangeError("Invalid scenario setting " + key);
    result[key] = value;
  }
  return result;
}

function recent(at, now, days) {
  const age = epoch(now) - epoch(at);
  return Number.isFinite(age) && age >= 0 && age <= days * DAY;
}
export function isFreshFx(fx, now = Date.now()) {
  return /^\d{4}-\d{2}-\d{2}$/.test(fx?.date ?? "") && recent(fx.date, now, ASSUMPTIONS.fxDays)
    && (!fx.availableAt || epoch(fx.availableAt) <= epoch(now));
}
export function toZar(amount, currency, fx) {
  if (!Number.isFinite(amount) || amount < 0 || !text(currency)) return null;
  if (currency === "ZAR") return amount;
  const from = currency === fx?.base ? 1 : fx?.rates?.[currency];
  const to = fx?.base === "ZAR" ? 1 : fx?.rates?.ZAR;
  return positive(from) && positive(to) ? amount / from * to : null;
}
export function entryLeg(priceZar, {currency = "EUR", settlement = "cash", settings = {}} = {}) {
  if (!positive(priceZar)) return {costZar: null, fxZar: null, slippageZar: null};
  const s = config(settings);
  const slippageZar = priceZar * s.slippagePct / 100;
  const fxZar = currency === "ZAR" || settlement === "wallet" ? 0 : (priceZar + slippageZar) * s.fxPct / 100;
  return {costZar: priceZar + slippageZar + fxZar, fxZar, slippageZar};
}
const emptyExit = () => ({proceedsZar:null, commissionZar:null, processingZar:null, fxZar:null, payoutFeeZar:null, slippageZar:null});

// Steam quotes are buyer-inclusive. Find an integral seller amount that fits the buyer's budget
// including both separately rounded fees; the dollar minimum matters for low-priced items.
function walletNet(gross, unit, schedule) {
  if (!positive(unit) || !schedule) return null;
  const rates = [schedule.platformPct, schedule.publisherPct];
  const floors = [schedule.platformMinMinor, schedule.publisherMinMinor];
  if (!rates.every(x => Number.isFinite(x) && x >= 0 && x <= 100) || !floors.every(count)) return null;
  const budget = Math.floor(gross / unit + 1e-9);
  if (!Number.isSafeInteger(budget)) return null;
  let lo = 0, hi = budget;
  while (lo < hi) {
    const net = lo + Math.ceil((hi-lo)/2);
    const fee = rates.reduce((sum,p,i) => sum + Math.max(floors[i], Math.floor(net*p/100)),0);
    if (net + fee <= budget) lo = net;
    else hi = net-1;
  }
  return lo * unit;
}
function steamSchedule(appId, currency, override) {
  if (override?.verified === true) return override;
  // Valve documents these three publisher percentages. One USD cent per component is a
  // conservative modeling assumption. Other publishers/currencies require adapter rules.
  if (currency === "USD" && ["730","440","570"].includes(String(appId)))
    return {platformPct:5, publisherPct:10, platformMinMinor:1, publisherMinMinor:1};
  return null;
}
export function exitLeg(priceZar, {currency = "EUR", settlement = "cash", market = "TastyRock",
  settings = {}, sellerPct, walletFees, minorUnitZar, appId, fx, usdZar} = {}) {
  if (!positive(priceZar)) return emptyExit();
  const s = config(settings);
  const slippageZar = priceZar * s.slippagePct / 100;
  const gross = priceZar - slippageZar;
  if (settlement === "wallet") {
    const schedule = steamSchedule(appId, currency, walletFees);
    const unit = minorUnitZar ?? (currency === "USD" ? toZar(0.01, "USD", fx) : null);
    const proceedsZar = walletNet(gross, unit, schedule);
    return proceedsZar === null ? emptyExit() : {proceedsZar, commissionZar:gross-proceedsZar, processingZar:0, fxZar:0, payoutFeeZar:0, slippageZar};
  }
  if (settlement !== "cash") return emptyExit();
  const isTasty = tasty(market);
  // Only TastyRock consumes the sellerPct scenario control. Other venues must supply their own verified schedule.
  const rate = sellerPct ?? (isTasty ? s.sellerPct : null);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) return emptyExit();
  const usdRate = usdZar ?? toZar(1,"USD",fx);
  if (isTasty && !positive(usdRate)) return emptyExit();
  const commissionZar = gross*rate/100;
  const processingZar = isTasty ? gross*0.03 + 0.30*usdRate : 0;
  const afterFees = gross-commissionZar-processingZar;
  const fxZar = currency === "ZAR" ? 0 : Math.max(0,afterFees)*s.fxPct/100;
  const payoutFeeZar = Math.max(0,afterFees-fxZar)*s.payoutPct/100 + s.payoutFixed;
  return {proceedsZar:afterFees-fxZar-payoutFeeZar, commissionZar, processingZar, fxZar, payoutFeeZar, slippageZar};
}

function exactKey(asset) {
  if (asset == null || !text(asset.name) || !text(String(asset.appId ?? ""))) return null;
  return JSON.stringify([String(asset.appId),asset.name,asset.variant ?? null,asset.floatValue ?? null,
    asset.paintIndex ?? null,asset.paintSeed ?? null,asset.pattern ?? null,asset.stickers ?? null]);
}
export function sameVariant(a,b) {
  const key = exactKey(a);
  return key !== null && key === exactKey(b);
}
const seriesKey = a => JSON.stringify([exactKey(a),venue(a.market),a.settlement,a.currency,a.tradableOnly ?? null]);
function crossAllowed(a,b) {
  return sameVariant(a,b) && a.settlement === b.settlement && a.transferable === true && b.acceptsTransfer === true;
}
function benchmark(a) {
  const windows = [1,7].map(days => ({days,price:a["sale"+days+"d"],volume:a["volume"+days+"d"]}))
    .filter(w => positive(w.price) && count(w.volume) && w.volume > 0);
  if (!windows.length) return null;
  const substantive = windows.filter(w => w.volume >= (w.days === 1 ? 5 : 3));
  return (substantive.length ? substantive : windows).reduce((low,w) => w.price < low.price ? w : low);
}
function delayed(a,b,s) {
  const protectedDays = String(a.appId) === "730" ? 7 : 0;
  const transferDays = Math.max(protectedDays,s.holdDays);
  const saleDays = count(b.volume7d) && b.volume7d > 0 ? Math.ceil(7 / (b.volume7d*ASSUMPTIONS.participation)) : null;
  const payoutProtectionDays = tasty(b.market) && b.settlement === "cash" ? Math.max(3,protectedDays) : 0;
  const settlementDays = b.settlement === "cash" ? s.settlementDays : 0;
  // For peer-to-peer TastyRock the protected sale trade occurs AFTER the item finds a buyer.
  return {transferDays,saleDays,payoutProtectionDays,settlementDays,
    lockDays:saleDays === null ? null : transferDays+saleDays+payoutProtectionDays+settlementDays};
}
function withdrawal(a) {
  if (a.settlement === "wallet") return "wallet-only";
  // Operator profile is South Africa. The marketplace's published seller country list omits ZA.
  if (a.settlement !== "cash" || tasty(a.market) || a.withdrawalEligible === false) return "unavailable";
  return a.withdrawalEligible === true ? "verified" : "eligibility-unverified";
}
export function modelTrade(a,{fx,now=Date.now(),settings={},exitAsset=a}={}) {
  const s = config(settings);
  const b = exitAsset;
  const crossMarket = venue(a.market) !== venue(b.market);
  const matched = sameVariant(a,b) && a.settlement === b.settlement && (!crossMarket || crossAllowed(a,b));
  const comparable = matched ? benchmark(b) : null;
  const entryZar = positive(a.ask) && a.quantity !== 0 ? toZar(a.ask,a.currency,fx) : null;
  const exitZar = comparable ? toZar(comparable.price,b.currency,fx) : null;
  const entry = entryLeg(entryZar,{currency:a.currency,settlement:a.settlement,settings:s});
  const options = {currency:b.currency,settlement:b.settlement,market:b.market,settings:s,appId:b.appId,fx,
    sellerPct:b.feeVerified === true ? b.sellerPct : undefined,walletFees:b.walletFees,
    minorUnitZar:positive(b.minorUnit) ? toZar(b.minorUnit,b.currency,fx) : undefined};
  const exit = exitLeg(exitZar,options);
  const downside = exitLeg(exitZar === null ? null : 0.9*exitZar,options);
  const complete = matched && entry.costZar !== null && exit.proceedsZar !== null;
  const value = complete ? exit.proceedsZar-entry.costZar : null;
  const cash = b.settlement === "cash";
  const cashOutStatus = withdrawal(b);
  const fxStale = (a.currency !== "ZAR" || b.currency !== "ZAR" || tasty(b.market)) && !isFreshFx(fx,now);
  const feesZar = complete ? entry.fxZar+exit.fxZar+exit.commissionZar+exit.processingZar+exit.payoutFeeZar : null;
  const slippageZar = complete ? entry.slippageZar+exit.slippageZar : null;
  const cashRoute = cash && cashOutStatus !== "unavailable";
  const current = recent(a.collectedAt,now,1.5) && recent(b.collectedAt,now,1.5) && recent(a.observedAt,now,1.5) && recent(b.salesAt,now,1.5);
  return {entryZar,exitZar,costZar:entry.costZar,proceedsZar:exit.proceedsZar,
    netZar:cashRoute ? value : null, hypotheticalNetZar:cash ? value : null, walletNetZar:cash ? null : value,
    roiPct:cashRoute && complete ? 100*value/entry.costZar : null, walletRoiPct:!cash && complete ? 100*value/entry.costZar : null,
    withdrawableNetZar:complete && cashOutStatus === "verified" && !fxStale && current ? value : null,
    feesZar, slippageZar, frictionZar:complete ? feesZar+slippageZar : null,
    commissionZar:exit.commissionZar,processingZar:exit.processingZar,payoutFeeZar:exit.payoutFeeZar,
    entryFxZar:entry.fxZar,exitFxZar:exit.fxZar,entrySlippageZar:entry.slippageZar,exitSlippageZar:exit.slippageZar,
    fxCostZar:complete ? entry.fxZar+exit.fxZar : null,downsideZar:cashRoute && complete ? downside.proceedsZar-entry.costZar : null,
    matched,crossMarket,destination:b.market,exitAsset:b,comparable,fxStale,cashOutStatus,
    withdrawalEligible:cashOutStatus === "verified" ? true : cashOutStatus === "eligibility-unverified" ? null : false,...delayed(a,b,s)};
}

function historyIndex(history,now) {
  const indexed = new Map();
  for (const snapshot of history ?? []) {
    const received = epoch(snapshot?.collectedAt);
    if (!Number.isFinite(received) || received > epoch(now) || !Array.isArray(snapshot.assets)) continue;
    for (const a of snapshot.assets) {
      if (!exactKey(a) || !recent(a.observedAt,received,1.5) || !recent(a.collectedAt,received,1.5)) continue;
      const key = seriesKey(a);
      if (!indexed.has(key)) indexed.set(key,[]);
      indexed.get(key).push({received,a});
    }
  }
  return indexed;
}
function historyEvidence(asset,records) {
  const now = epoch(asset.observedAt);
  const cutoff = Math.min(now,epoch(asset.collectedAt));
  const days = new Map();
  for (const {received,a} of records ?? []) {
    const at = epoch(a.observedAt);
    if (received >= cutoff || at >= now || now-at > 30*DAY || !positive(a.ask)) continue;
    const d = Math.floor(at/DAY);
    if (!days.has(d) || at > epoch(days.get(d).observedAt)) days.set(d,a);
  }
  days.delete(Math.floor(now/DAY));
  const series = [...days.values()].sort((a,b) => epoch(a.observedAt)-epoch(b.observedAt));
  const prior = series.at(-1);
  const evidence = {breakoutPct:null,volatilityPct:null,supplyChangePct:null,dailyDemandChangePct:null,lastMovePct:null,abnormalMove:false};
  if (!positive(asset.ask) || !prior || now-epoch(prior.observedAt)>2*DAY) return evidence;
  const tail = [prior];
  for (let i=series.length-2;i>=0 && tail.length<14;i--) {
    const gap = epoch(tail[0].observedAt)-epoch(series[i].observedAt);
    if (gap<0.75*DAY || gap>1.5*DAY) break;
    tail.unshift(series[i]);
  }
  const lastGap = now-epoch(prior.observedAt);
  if (tail.length>=7 && lastGap>=0.75*DAY && lastGap<=1.5*DAY) {
    const max = Math.max(...tail.map(a=>a.ask));
    const moves = tail.slice(1).map((a,i)=>Math.log(a.ask/tail[i].ask));
    const mean = moves.reduce((sum,x)=>sum+x,0)/moves.length;
    const sd = Math.sqrt(moves.reduce((s,x)=>s+(x-mean)**2,0)/(moves.length-1));
    evidence.breakoutPct = 100*(asset.ask/max-1);
    evidence.volatilityPct = 100*sd;
    evidence.lastMovePct = 100*(asset.ask/prior.ask-1);
    evidence.abnormalMove = Math.abs(Math.log(asset.ask/prior.ask)-mean)>=Math.max(Math.log(1.08),3*sd);
  }
  const gap = epoch(asset.salesAt)-epoch(prior.salesAt);
  if (gap>=DAY && gap<=2*DAY && recent(prior.salesAt,prior.collectedAt,1.5)
    && count(asset.quantity) && count(prior.quantity) && prior.quantity>=5
    && count(asset.volume1d) && count(prior.volume1d) && prior.volume1d>=5) {
    evidence.supplyChangePct = 100*(asset.quantity/prior.quantity-1);
    evidence.dailyDemandChangePct = 100*(asset.volume1d/prior.volume1d-1);
  }
  return evidence;
}
function volumeRatioFor(a) {
  const day = a.volume1d, week=a.volume7d;
  if (!count(day) || !count(week) || week-day<12) return null;
  return day/((week-day)/6); // Latest 24h excluded from the six-day baseline.
}
function fresh(a,now,key) {
  return recent(a.collectedAt,now,1.5) && recent(a[key],now,1.5);
}
function liquidityFor(a) {
  const n=a.volume7d;
  return !count(n) ? "unknown" : n>=35 ? "high" : n>=7 ? "medium" : "low";
}
function assess(asset,model,evidence,s,now) {
  const dest=model.exitAsset, signals=[], risks=[];
  const askFresh=fresh(asset,now,"observedAt"), salesFresh=fresh(dest,now,"salesAt");
  const stale=!askFresh || model.fxStale || (!!dest.salesAt && !salesFresh);
  const volumeRatio=volumeRatioFor(asset), liquidity=liquidityFor(dest);
  const liquid=liquidity==="high" || liquidity==="medium";
  const budgetEligible=model.costZar===null ? null : model.costZar<=s.capital;
  const roi=model.roiPct ?? model.walletRoiPct;
  const discountPct=positive(model.exitZar)&&positive(model.entryZar) ? 100*(1-model.entryZar/model.exitZar) : null;
  if (!askFresh) risks.push("The ask is undated, future-dated or older than 36 hours.");
  if (!salesFresh || !model.comparable) risks.push("A current completed-sale benchmark is unavailable.");
  if (model.fxStale) risks.push("The FX date is missing, future-dated or older than seven days.");
  if (!count(asset.quantity) || asset.quantity<1) risks.push("Positive listing quantity is unconfirmed.");
  if (!liquid) risks.push("Seven-day sale volume is thin or unknown. The count of listings is supply.");
  if (budgetEligible===false) risks.push("The modeled one-unit entry exceeds scenario capital.");
  if (model.cashOutStatus==="unavailable") risks.push(tasty(dest.market) ? "South Africa is outside TastyRock's published Stripe seller payout countries." : "A payout route is unavailable.");
  if (model.cashOutStatus==="eligibility-unverified") risks.push("Bank and seller eligibility for cash-out remain unverified.");
  if (model.cashOutStatus==="wallet-only") risks.push("Any resale proceeds stay in Steam Wallet.");
  if (asset.transferable===false) risks.push("The source marks transfer unavailable.");
  if (model.crossMarket) risks.push("Destination prices can move during the transfer hold.");
  if (model.comparable) risks.push("Recent sale medians give a hypothetical exit. They contain no executable bids.");
  if (askFresh && !model.fxStale && salesFresh && text(asset.askSource) && text(dest.saleSource)
    && asset.transferable!==false && model.cashOutStatus!=="unavailable" && count(asset.quantity) && asset.quantity>0
    && liquid && model.comparable?.volume>=5 && discountPct>=5 && roi!==null && roi>=2)
    signals.push(model.crossMarket ? "Cross-market discount" : "Comparable discount");
  if (askFresh && !model.fxStale && text(asset.askSource)) {
    if (fresh(asset,now,"salesAt") && text(asset.saleSource) && volumeRatio>=1.8 && asset.volume1d>=8) signals.push("Volume acceleration");
    if (evidence.breakoutPct!==null && evidence.breakoutPct>=5) signals.push("Asking-price breakout");
    if (evidence.abnormalMove) signals.push("Abnormal price move");
    if (fresh(asset,now,"salesAt") && text(asset.saleSource) && evidence.supplyChangePct!==null
      && evidence.supplyChangePct<=-20 && evidence.dailyDemandChangePct>=25) signals.push("Supply contraction");
  }
  const risk=stale || !liquid || model.cashOutStatus==="unavailable" || evidence.abnormalMove ? "high"
    : liquidity==="high" && model.cashOutStatus==="verified" && !model.crossMarket ? "low" : "medium";
  const confidence=clamp(Math.round((askFresh?20:0)+(salesFresh?20:0)+(!model.fxStale?10:0)
    +(model.comparable?10:0)+(liquidity==="high"?15:liquidity==="medium"?8:0)+(model.cashOutStatus==="verified"?5:0)),0,85);
  const marginPoints=Number.isFinite(roi) ? clamp(roi,-15,30) : 0;
  const capitalPoints=positive(s.capital) && positive(model.costZar) ? 8/(1+model.costZar/s.capital) : 0;
  const score=clamp(Math.round(0.43*confidence+marginPoints+(liquid?7:0)+capitalPoints+(signals.length?8:0)
    -(model.crossMarket?5:0)-(stale?20:0)-(model.lockDays===null?10:Math.min(10,model.lockDays/7))),0,100);
  const type=signals[0] ?? "Market observation";
  const descriptions={
    "Comparable discount":"The exact variant's floor is at least 5% below its completed-sale benchmark, with at least 2% modeled net return.",
    "Cross-market discount":"Matched completed sales on the destination support a conditional spread after modeled costs.",
    "Volume acceleration":"The latest 24-hour sales count is at least 1.8 times the preceding six-day daily average.",
    "Asking-price breakout":"The floor exceeds its highest value in at least seven prior daily observations by 5% or more.",
    "Abnormal price move":"The floor-price change exceeds the absolute threshold and three trailing standard deviations.",
    "Supply contraction":"Visible supply fell at least 20% while completed volume rose at least 25% across separate daily windows.",
    "Market observation":stale ? "The observation is dated or incomplete. Check the source timestamps." : "Available evidence does not meet a research signal threshold."
  };
  return {asset,model,classification:signals.length ? "signal" : "observation",type,signals,score,
    confidence,risk,liquidity,budgetEligible,stale,explanation:descriptions[type],risks,volumeRatio,discountPct,...evidence};
}
export function analyse(assets,{fx,now=Date.now(),history=[],settings={}}={}) {
  const s=config(settings), histories=historyIndex(history,now);
  const valid=(assets ?? []).filter(a=>exactKey(a));
  const variants=new Map();
  for (const a of valid) {
    const key=exactKey(a);
    if (!variants.has(key)) variants.set(key,[]);
    variants.get(key).push(a);
  }
  const results=valid.map(a=>{
    let model=modelTrade(a,{fx,now,settings:s});
    for (const b of variants.get(exactKey(a))) {
      if (venue(a.market)===venue(b.market) || !crossAllowed(a,b) || !fresh(b,now,"salesAt")
        || !["high","medium"].includes(liquidityFor(b)) || withdrawal(b)==="unavailable") continue;
      const alt=modelTrade(a,{fx,now,settings:s,exitAsset:b});
      const value=alt.netZar ?? alt.walletNetZar;
      if (!alt.fxStale && alt.comparable?.volume>=5 && value!==null && value>(model.netZar ?? model.walletNetZar ?? -Infinity)) model=alt;
    }
    return assess(a,model,historyEvidence(a,histories.get(seriesKey(a))),s,now);
  });
  return results.sort((a,b)=>Number(b.classification==="signal")-Number(a.classification==="signal")
    || b.score-a.score || a.asset.name.localeCompare(b.asset.name) || String(a.asset.id).localeCompare(String(b.asset.id)));
}
