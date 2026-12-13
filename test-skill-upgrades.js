'use strict';

const assert = require('assert');
const { computeCfoToEbitda, evaluateHygiene, isFinancialSector } = require('./lib/hygiene');
const { getSessionState, isMarketHoliday } = require('./lib/market-hours');
const { computeRegimeV2 } = require('./lib/regime');
const { buildFeatureMatrix } = require('./lib/features');
const { scoreUniverse, regimeTilt } = require('./lib/master-score');
const { runTicker, summarize, precompute } = require('./lib/backtest-core');

let passed = 0;
function check(name, cond, detail) {
  if (!cond) {
    console.error(`FAIL ${name}: ${detail || ''}`);
    process.exitCode = 1;
    return;
  }
  console.log(`ok   ${name}`);
  passed++;
}

// 1. Hygiene & Governance
check('cfoToEbitda prefers 5Y margins', computeCfoToEbitda({ cfoMargin5y: 12, ebitdaMargin5y: 15, cfoMargin: 5, ebitdaMargin: 20 }) === 0.8);
check('cfoToEbitda negative denominator + negative ocf fails', computeCfoToEbitda({ ocf: -10, ebitda: -5 }) === -1);
check('isFinancialSector detects banks/NBFCs', isFinancialSector('Financials') && isFinancialSector('NBFC') && !isFinancialSector('Materials'));

const survMock = { asm: { BADASM: { stage: 2, type: 'longterm' }, MILDASM: { stage: 1, type: 'shortterm' } }, gsm: { BADGSM: { stage: 1 } }, fnoBan: [] };
const hGood = evaluateHygiene({ ticker: 'GOODCO', sector: 'Industrials', adv20: 12e7, promoterPledge: 5, cfoToEbitda: 0.92 }, { surveillance: survMock });
check('hygiene passes clean institutional stock', hGood.pass && hGood.flags.institutionalLiquid && hGood.adv20Cr === 12);

const hBad = evaluateHygiene({ ticker: 'BADASM', sector: 'Materials', adv20: 3e7, promoterPledge: 28, cfoToEbitda: 0.45 }, { surveillance: survMock });
check('hygiene flags all 4 violations', !hBad.pass && hBad.flags.restricted && hBad.flags.illiquid && hBad.flags.highPledge && hBad.flags.poorCashflow && hBad.reasons.length === 4);

const hBank = evaluateHygiene({ ticker: 'HDFCBANK', sector: 'Financials', adv20: 50e7, promoterPledge: 0, cfoToEbitda: 0.10 }, { surveillance: survMock });
check('hygiene exempts Financials from CFO/EBITDA', hBank.pass && !hBank.flags.poorCashflow);

// 2. SEBI Dec 7, 2026 market timings
const sCont = getSessionState(new Date('2026-12-14T15:25:00+05:30'));
check('15:25 IST is CONTINUOUS and live', sCont.phase === 'CONTINUOUS' && sCont.isLiveWindow);
const sCas = getSessionState(new Date('2026-12-14T15:35:00+05:30'));
check('15:35 IST is CLOSING_AUCTION and live', sCas.phase === 'CLOSING_AUCTION' && sCas.isLiveWindow);
const sPost = getSessionState(new Date('2026-12-14T15:42:00+05:30'));
check('15:42 IST is POST_CLOSE and not live', sPost.phase === 'POST_CLOSE' && !sPost.isLiveWindow);
check('Christmas 2026 is NSE holiday', isMarketHoliday('2026-12-25') && getSessionState(new Date('2026-12-25T11:00:00+05:30')).phase === 'CLOSED');

// 3. Regime V2 with 200-DMA & India VIX tiers
const upBars = Array.from({ length: 210 }, (_, i) => ({ close: 20000 + i * 25, volume: 1000 }));
const rOn = computeRegimeV2(upBars, { vixLevel: 13.5 });
check('regime RISK_ON when >200DMA and VIX < 16', rOn.regimeTier === 'RISK_ON' && !rOn.isBearMarket && rOn.aboveSma200 === true);
const rTrans = computeRegimeV2(upBars, { vixLevel: 18.5 });
check('regime TRANSITIONAL when VIX 16-22', rTrans.regimeTier === 'TRANSITIONAL' && !rTrans.isBearMarket);
const downBars = Array.from({ length: 210 }, (_, i) => ({ close: 26000 - i * 20, volume: 1000 }));
const rOff = computeRegimeV2(downBars, { vixLevel: 24.5 });
check('regime RISK_OFF when <200DMA and VIX > 22', rOff.regimeTier === 'RISK_OFF' && rOff.isBearMarket);

// 4. Master score 3-tier tilt & lowvol block
const tTrans = regimeTilt({ isBearMarket: false, regimeTier: 'TRANSITIONAL', vixLevel: 18 }, null);
check('transitional tilt boosts lowvol & quality', tTrans.weights.lowvol > 0.7 && tTrans.weights.quality > 1.0);
const tOff = regimeTilt({ isBearMarket: true, regimeTier: 'RISK_OFF', vixLevel: 25 }, null);
check('risk-off tilt strongly boosts lowvol', tOff.weights.lowvol > tTrans.weights.lowvol);

// 5. Feature matrix & scoring on local sidecars
const { stocks } = buildFeatureMatrix();
check('feature matrix builds with lowvol block', stocks.length > 0 && stocks[0].hygiene != null);
const scored = scoreUniverse(stocks.slice(0, 50), { regime: rOn });
check('scoreUniverse computes lowvol blockZ', scored.stocks[0].blockZ.lowvol != null);

// 6. Backtest friction + atr25 trail + Sharpe/DSR
const simBars = [];
for (let i = 0; i < 320; i++) {
  const base = i < 255 ? 100 + i * 0.1 : (i < 275 ? 125.5 + (i - 255) * 1.5 : 155 - (i - 275) * 0.8);
  simBars.push({
    date: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`,
    open: base, high: base * 1.01, low: base * 0.99, close: base,
    volume: i === 256 ? 500000 : 100000,
  });
}
const ind = precompute(simBars, 14);
const tNet = runTicker('TEST', simBars, ind, {
  pivotLookback: 20, volLookback: 20, volMult: 1.5, nearHighPct: 0.75,
  highLookback: 252, stopAtrMult: 2, targetRRMult: 1.5, maxHoldDays: 40, warmupBars: 252,
  exitMode: 'atr25', roundTripCostPct: 0.0054,
});
const tGross = runTicker('TEST', simBars, ind, {
  pivotLookback: 20, volLookback: 20, volMult: 1.5, nearHighPct: 0.75,
  highLookback: 252, stopAtrMult: 2, targetRRMult: 1.5, maxHoldDays: 40, warmupBars: 252,
  exitMode: 'atr25', roundTripCostPct: 0,
});
assert(tNet.length > 0, 'expected synthetic breakout trade');
check('backtest cost reduces net R vs gross R', tNet[0].rMult < tGross[0].rMult && tNet[0].costR > 0);
const sum = summarize(tNet, { numTrials: 3 });
check('backtest summary includes sharpe, maxDrawdownR, deflatedSharpe', sum.sharpe != null && sum.maxDrawdownR != null && sum.deflatedSharpe != null);

console.log(`\n${passed} checks passed.`);
