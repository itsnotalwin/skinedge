import test from "node:test";
import assert from "node:assert/strict";
import {config,entryLeg,exitLeg,toZar,isFreshFx,modelTrade,analyse,sameVariant} from "../engine/model.mjs";

const now="2026-12-01T18:00:00Z";
const fx={base:"EUR",date:"2026-12-01",rates:{EUR:1,USD:1.1,ZAR:19.8}};
const costs={sellerPct:2,slippagePct:0,fxPct:0,payoutPct:0,payoutFixed:0,holdDays:0,settlementDays:2};
const close=(a,b)=>assert.ok(Math.abs(a-b)<1e-8, String(a)+" should equal "+String(b));
const fixed={fx,now,settings:costs};

// All market records in this file are invented exclusively for tests.
function asset(overrides={}) {
  return {id:"synthetic-item",appId:730,name:"Fixture | Test (Factory New)",variant:"Phase 1",
    market:"Research venue",settlement:"cash",currency:"USD",quantity:80,ask:1,sale1d:1.5,
    sale7d:1.6,volume1d:6,volume7d:70,observedAt:now,salesAt:now,collectedAt:now,
    askSource:"https://example.invalid/asks",saleSource:"https://example.invalid/sales",
    feeVerified:true,sellerPct:2,withdrawalEligible:true,...overrides};
}
function previous(days,changes={}) {
  const collectedAt=new Date(Date.parse(now)-days*86400000).toISOString();
  return {collectedAt,assets:[asset({collectedAt,observedAt:collectedAt,salesAt:collectedAt,...changes})]};
}
test("ZAR cross-rates, zero, invalid rates and future FX",()=>{
  close(toZar(2,"USD",fx),36); assert.equal(toZar(4,"ZAR",null),4);
  assert.equal(toZar(0,"EUR",fx),0); assert.equal(toZar(4,"GBP",fx),null);
  assert.equal(toZar(4,"USD",{base:"EUR",rates:{USD:0,ZAR:18}}),null);
  assert.equal(isFreshFx(fx,now),true);
  assert.equal(isFreshFx({...fx,date:"2026-12-02"},now),false);
  assert.equal(isFreshFx({...fx,date:"2026-11-20"},now),false);
  assert.equal(isFreshFx({...fx,availableAt:"2026-12-01T22:00:00Z"},now),false);
});
test("TastyRock $20 public seller example includes 2% and estimated 3% + 30 cents",()=>{
  const result=exitLeg(360,{currency:"USD",market:"TastyRock",fx,settings:costs});
  close(result.commissionZar,7.2); close(result.processingZar,16.2);
  close(result.proceedsZar,18.70*18);
  assert.equal(exitLeg(360,{currency:"USD",market:"TastyRock",settings:costs}).proceedsZar,null);
  assert.equal(exitLeg(360,{currency:"USD",market:"Unconfigured",fx,settings:costs}).proceedsZar,null);
});
test("entry/exit conversion, commission, payout and per-leg slippage reconcile",()=>{
  const settings={...costs,fxPct:1,slippagePct:2,payoutPct:1,payoutFixed:3};
  const entry=entryLeg(100,{currency:"USD",settings});
  close(entry.costZar,103.02); close(entry.fxZar,1.02);
  assert.equal(entryLeg(100,{currency:"ZAR",settings}).fxZar,0);
  const result=modelTrade(asset(),{fx,now,settings});
  close(result.exitZar-result.entryZar-result.feesZar-result.slippageZar,result.netZar);
  close(result.proceedsZar-result.costZar,result.netZar);
  close(result.roiPct,100*result.netZar/result.costZar);
  assert.ok(result.downsideZar<result.netZar);
});
test("ZA TastyRock proceeds remain hypothetical, published geography blocks cash-out",()=>{
  const a=asset({market:"TastyRock",feeVerified:false,withdrawalEligible:true});
  const m=modelTrade(a,fixed);
  assert.equal(m.cashOutStatus,"unavailable"); assert.equal(m.withdrawalEligible,false);
  assert.equal(m.netZar,null); assert.equal(m.withdrawableNetZar,null); assert.equal(m.roiPct,null);
  assert.ok(m.hypotheticalNetZar>0);
  assert.equal(analyse([a],fixed)[0].classification,"observation");
  assert.ok(analyse([a],fixed)[0].risks.some(x=>x.includes("South Africa")));
});
test("Steam Wallet uses buyer-paid, native-cent fees and no cash or payout",()=>{
  const options={currency:"USD",settlement:"wallet",market:"Steam Community Market",appId:730,fx,settings:costs};
  const result=exitLeg(0.03*18,options);
  close(result.proceedsZar,0.01*18); close(result.commissionZar,0.02*18);
  close(exitLeg(1.15*18,options).proceedsZar,18);
  assert.equal(exitLeg(18,{...options,appId:252490}).proceedsZar,null);
  assert.equal(exitLeg(18,{...options,currency:"EUR"}).proceedsZar,null);
  const m=modelTrade(asset({market:"Steam Community Market",settlement:"wallet"}),fixed);
  assert.equal(m.netZar,null); assert.equal(m.withdrawableNetZar,null);
  assert.ok(m.walletNetZar>0); assert.equal(m.cashOutStatus,"wallet-only");
  assert.equal(m.payoutFeeZar,0); assert.equal(m.fxCostZar,0);
});
test("Steam prices and cash asks alone never establish a sell price or spread",()=>{
  const a=asset({market:"Steam Community Market",settlement:"wallet",sale1d:null,sale7d:null,volume1d:null,volume7d:null,salesAt:null,saleSource:null});
  const b=asset({market:"TastyRock",ask:0.2,sale1d:null,sale7d:null,volume1d:null,volume7d:null});
  const rows=analyse([a,b],fixed);
  assert.equal(rows.length,2);
  for (const row of rows) {
    assert.equal(row.model.exitZar,null); assert.equal(row.model.roiPct,null);
    assert.equal(row.model.walletRoiPct,null); assert.equal(row.model.lockDays,null);
    assert.equal(row.classification,"observation"); assert.equal(row.liquidity,"unknown");
  }
});
test("budget and downside case use cost basis and recent comparable matching",()=>{
  const a=asset();
  const r=analyse([a],{...fixed,settings:{...costs,capital:1}})[0];
  assert.equal(r.model.comparable.days,1); assert.equal(r.model.exitZar,27);
  assert.equal(r.budgetEligible,false); assert.equal(r.type,"Comparable discount");
  assert.equal(r.model.transferDays,7); assert.equal(r.model.saleDays,1);
  assert.ok(r.model.lockDays>=10);
  assert.throws(()=>config({sellerPct:-10}),RangeError);
  assert.throws(()=>config({slippagePct:Infinity}),RangeError);
  assert.equal(modelTrade(asset({ask:-1}),fixed).costZar,null);
  assert.equal(modelTrade(asset({quantity:0}),fixed).costZar,null);
});
test("stale, future, missing and unknown-FX observations cannot trigger price signals",()=>{
  const stale="2026-11-20T18:00:00Z",future="2026-12-02T18:00:00Z";
  for(const a of [asset({salesAt:stale}),asset({observedAt:future}),asset({collectedAt:future}),
    asset({askSource:null}),asset({saleSource:null}),asset({currency:"MISSING"}),asset({quantity:null})])
    assert.equal(analyse([a],fixed)[0].classification,"observation");
  const old=analyse([asset()],{...fixed,fx:{...fx,date:"2026-11-15"}})[0];
  assert.equal(old.classification,"observation"); assert.equal(old.stale,true);
});
test("volume acceleration uses a disjoint preceding six-day baseline",()=>{
  const a=asset({market:"TastyRock",volume1d:12,volume7d:48,quantity:5000});
  const r=analyse([a],fixed)[0];
  close(r.volumeRatio,2); assert.equal(r.type,"Volume acceleration");
  assert.equal(r.model.netZar,null); assert.equal(r.liquidity,"high");
  const bad=analyse([asset({volume1d:12,volume7d:11})],fixed)[0];
  assert.equal(bad.volumeRatio,null);
});
test("cross-market routing requires transfer, destination acceptance, settlement and exact metadata",()=>{
  const a=asset({id:"a",sale1d:null,sale7d:null,transferable:true});
  const b=asset({id:"b",market:"Venue two",acceptsTransfer:true});
  assert.equal(sameVariant(a,{...b,variant:"Phase 2"}),false);
  assert.equal(sameVariant(a,{...b,appId:570}),false);
  assert.equal(sameVariant(a,{...b,paintSeed:7}),false);
  assert.equal(sameVariant(a,{...b,name:a.name.toLowerCase()}),false);
  for(const diff of [{acceptsTransfer:false},{variant:"Phase 2"},{settlement:"wallet"},{feeVerified:false},{salesAt:"2026-01-01T00:00:00Z"}])
    assert.equal(analyse([a,{...b,...diff}],fixed).find(r=>r.asset.id==="a").model.crossMarket,false);
  const row=analyse([a,b],fixed).find(r=>r.asset.id==="a");
  assert.equal(row.type,"Cross-market discount"); assert.equal(row.model.destination,"Venue two");
});
test("asking-price breakout and abnormal move require seven archived independent days",()=>{
  const a=asset({ask:1.25,market:"Steam Community Market",settlement:"wallet",sale1d:null,sale7d:null,volume1d:null,volume7d:null,salesAt:null});
  const days=Array.from({length:7},(_,i)=>previous(i+1,{market:a.market,settlement:"wallet",ask:1}));
  const rows=analyse([a],{...fixed,history:days});
  assert.ok(rows[0].signals.includes("Asking-price breakout")); assert.ok(rows[0].signals.includes("Abnormal price move"));
  assert.equal(rows[0].model.netZar,null);
  const after=previous(-1,{ask:10,market:a.market,settlement:"wallet"});
  assert.deepEqual(analyse([a],{...fixed,history:[after,...days]})[0].signals,rows[0].signals);
  assert.equal(analyse([a],{...fixed,history:Array(9).fill(days[0])})[0].classification,"observation");
  assert.equal(analyse([a],{...fixed,history:days.slice(0,6)})[0].classification,"observation");
});
test("supply and demand require two non-overlapping recorded one-day windows",()=>{
  const a=asset({market:"TastyRock",quantity:60,volume1d:10,volume7d:70});
  const before=previous(1,{market:"TastyRock",quantity:100,volume1d:5});
  const r=analyse([a],{...fixed,history:[before]})[0];
  assert.ok(r.signals.includes("Supply contraction"));
  const overlap=previous(1,{market:"TastyRock",quantity:100,volume1d:5,salesAt:"2026-11-30T19:00:00Z"});
  assert.ok(!analyse([a],{...fixed,history:[overlap]})[0].signals.includes("Supply contraction"));
});
