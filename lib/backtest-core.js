'use strict';

// Pure backtest replay + statistics — NO network/IO dependencies (no yahoo).
// Imported by backtest.js (the CLI that fetches bars) and optimize-signals.js
// (the parameter sweep), so both replay the identical rule and neither has to
// drag in the data-fetch library to run the math. Unit-testable in isolation.

const { planTrade } = require('./signals');

// Fixed Minervini Stage-2 template windows (not tuned).
const SMA_FAST = 50, SMA_MID = 150, SMA_SLOW = 200, SMA_SLOPE_LAG = 20;

// Indian delivery round-trip friction:
//   ~0.24% statutory (0.10% buy + 0.10% sell STT, 0.015% stamp duty, exchange/SEBI/GST)
// + ~0.30% round-trip impact slippage (0.15% per side for liquid/midcap NSE names)
const DEFAULT_ROUND_TRIP_COST_PCT = 0.0054;

function prefixSum(vals) {
  const p = new Array(vals.length + 1).fill(0);
  for (let i = 0; i < vals.length; i++) p[i + 1] = p[i] + vals[i];
  return p;
}
function smaAt(prefix, i, n) {
  return (i + 1 >= n) ? (prefix[i + 1] - prefix[i + 1 - n]) / n : null;
}
function wilderAtr(bars, n) {
  const atr = new Array(bars.length).fill(null);
  if (bars.length <= n) return atr;
  const tr = i => Math.max(
    bars[i].high - bars[i].low,
    Math.abs(bars[i].high - bars[i - 1].close),
    Math.abs(bars[i].low - bars[i - 1].close)
  );
  let sum = 0;
  for (let i = 1; i <= n; i++) sum += tr(i);
  atr[n] = sum / n;
  for (let i = n + 1; i < bars.length; i++) atr[i] = (atr[i - 1] * (n - 1) + tr(i)) / n;
  return atr;
}
function priorHigh(bars, i, n) {          // highest high over [i-n .. i-1]
  if (i < n) return null;
  let h = -Infinity;
  for (let j = i - n; j < i; j++) if (bars[j].high > h) h = bars[j].high;
  return h;
}
function rollingHigh(bars, i, n) {         // highest high over [i-n+1 .. i]
  if (i + 1 < n) return null;
  let h = -Infinity;
  for (let j = i - n + 1; j <= i; j++) if (bars[j].high > h) h = bars[j].high;
  return h;
}
function emaArr(vals, n) {
  const out = new Array(vals.length).fill(null);
  if (vals.length < n) return out;
  let e = 0;
  for (let i = 0; i < n; i++) e += vals[i];
  e /= n;
  out[n - 1] = e;
  const k = 2 / (n + 1);
  for (let i = n; i < vals.length; i++) { e = vals[i] * k + e * (1 - k); out[i] = e; }
  return out;
}
function precompute(bars, atrN) {
  const closes = bars.map(b => b.close);
  const vols   = bars.map(b => b.volume);
  return {
    pc: prefixSum(closes), pv: prefixSum(vols), atr: wilderAtr(bars, atrN || 14),
    ema10: emaArr(closes, 10), ema21: emaArr(closes, 21),
  };
}

// Walk-forward replay of the breakout rule for one ticker.
// cfg: pivotLookback, volLookback, volMult, nearHighPct, highLookback,
//      stopAtrMult, targetRRMult, maxHoldDays, warmupBars, exitMode, roundTripCostPct.
function runTicker(ticker, bars, ind, cfg) {
  const trades = [];
  let pos = null;
  const warmup = cfg.warmupBars || 252;
  const costPct = (typeof cfg.roundTripCostPct === 'number' && isFinite(cfg.roundTripCostPct))
    ? cfg.roundTripCostPct
    : DEFAULT_ROUND_TRIP_COST_PCT;

  const pushTrade = (exitPx, exitDate, held, reason) => {
    const exitR = (exitPx - pos.entry) / pos.r;
    const grossR = pos.halfDone ? (0.5 * pos.leg1R + 0.5 * exitR) : exitR;
    const costR = (pos.entry * costPct) / pos.r;
    const netR = grossR - costR;
    trades.push({
      ticker, entryDate: pos.entryDate, exitDate,
      entry: +pos.entry.toFixed(2), exit: +exitPx.toFixed(2),
      stop: +pos.stop.toFixed(2), target: +pos.target.toFixed(2),
      grossRMult: +grossR.toFixed(3),
      costR: +costR.toFixed(3),
      rMult: +netR.toFixed(3),
      holdDays: held, reason,
    });
  };

  for (let i = warmup; i < bars.length; i++) {
    const b = bars[i];

    if (pos) {
      const held = i - pos.entryIdx;
      const mode = cfg.exitMode || 'target';
      const maxHold = cfg.maxHoldDays || 40;
      let exit = null, reason = null;
      pos.highSince = Math.max(pos.highSince || pos.entry, b.high);

      if (mode === 'target') {
        // Current live behaviour: hard stop / fixed-R target / time cap.
        if (b.low <= pos.stop) { exit = Math.min(b.open, pos.stop); reason = 'stop'; }
        else if (b.high >= pos.target) { exit = Math.max(b.open, pos.target); reason = 'target'; }
        else if (held >= maxHold) { exit = b.close; reason = 'time'; }
      } else if (mode === 'atr25') {
        // Chandelier trailing stop: max(initial stop, highest high since entry - 2.5 * ATR14).
        const atr = ind.atr[i];
        if (atr != null && atr > 0) {
          const trail = +(pos.highSince - 2.5 * atr).toFixed(2);
          if (trail > pos.stop) pos.stop = trail;
        }
        if (b.low <= pos.stop) { exit = Math.min(b.open, pos.stop); reason = 'atr25'; }
        else if (held >= (cfg.runnerMaxHoldDays || maxHold * 3)) { exit = b.close; reason = 'time'; }
      } else if (mode === 'ema10' || mode === 'ema21') {
        // Trend-trail: hard stop always; otherwise ride until first daily CLOSE below
        // the EMA (10 = fast movers, 21 = smoother). No profit cap.
        const ema = (mode === 'ema10' ? ind.ema10 : ind.ema21)[i];
        if (b.low <= pos.stop) { exit = Math.min(b.open, pos.stop); reason = 'stop'; }
        else if (ema != null && b.close < ema) { exit = b.close; reason = mode; }
        else if (held >= maxHold) { exit = b.close; reason = 'time'; }
      } else if (mode === 'half') {
        // Sell half into strength at the fixed-R target, move stop on the rest to
        // breakeven, trail the remainder on the 21-EMA. rMult = blended both legs.
        const ema = ind.ema21[i];
        if (!pos.halfDone) {
          if (b.low <= pos.stop) { exit = Math.min(b.open, pos.stop); reason = 'stop'; }
          else if (b.high >= pos.target) {
            pos.halfDone = true;
            pos.leg1R = (Math.max(b.open, pos.target) - pos.entry) / pos.r;
            pos.stop = pos.entry; // breakeven on the runner
            // fall through; runner continues from next bar
          } else if (held >= maxHold) { exit = b.close; reason = 'time'; }
        } else {
          if (b.low <= pos.stop) { exit = Math.min(b.open, pos.stop); reason = 'be-stop'; }
          else if (ema != null && b.close < ema) { exit = b.close; reason = 'ema21'; }
          else if (held >= (cfg.runnerMaxHoldDays || maxHold * 3)) { exit = b.close; reason = 'time'; }
        }
      }

      if (exit != null) {
        pushTrade(exit, b.date, held, reason);
        pos = null;
      }
      continue;
    }

    const c = b.close;
    const s50  = smaAt(ind.pc, i, SMA_FAST);
    const s150 = smaAt(ind.pc, i, SMA_MID);
    const s200 = smaAt(ind.pc, i, SMA_SLOW);
    const s200Prev = i >= SMA_SLOPE_LAG ? smaAt(ind.pc, i - SMA_SLOPE_LAG, SMA_SLOW) : null;
    if (s50 == null || s150 == null || s200 == null || s200Prev == null) continue;

    const stage2 = c > s50 && c > s150 && c > s200 && s50 > s150 && s150 > s200 && s200 > s200Prev;
    if (!stage2) continue;

    const hiN = rollingHigh(bars, i, cfg.highLookback);
    if (hiN == null || c < cfg.nearHighPct * hiN) continue;

    const pivot = priorHigh(bars, i, cfg.pivotLookback);
    if (pivot == null) continue;
    if (!(c > pivot && bars[i - 1].close <= pivot)) continue;

    if (i < cfg.volLookback) continue;
    const volAvg = (ind.pv[i] - ind.pv[i - cfg.volLookback]) / cfg.volLookback;
    if (!(volAvg > 0) || b.volume <= cfg.volMult * volAvg) continue;

    const atr = ind.atr[i];
    if (atr == null || !(atr > 0)) continue;

    const plan = planTrade({
      entry: c, pivot, atr14: atr, regime: null,
      opts: { stopAtrMult: cfg.stopAtrMult, targetRRMult: cfg.targetRRMult },
    });
    if (!plan) continue;
    if (plan.tooExtended) continue; // live skips chased entries

    pos = { entryIdx: i, entryDate: b.date, entry: plan.entry, stop: plan.stop, target: plan.target, r: plan.riskPerUnit, highSince: b.high };
  }

  if (pos) {
    const last = bars[bars.length - 1];
    pushTrade(last.close, last.date, bars.length - 1 - pos.entryIdx, 'open');
  }
  return trades;
}

function runUniverse(barsByTicker, cfg) {
  const all = [];
  for (const [t, bars] of barsByTicker) {
    const ind = precompute(bars, cfg.atrN);
    all.push(...runTicker(t, bars, ind, cfg));
  }
  return all;
}

function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[m - 1] + s[m]) / 2 : s[m];
}
function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989423 * Math.exp(-x * x / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x >= 0 ? 1 - p : p;
}

function summarize(trades, { numTrials = 1 } = {}) {
  const n = trades.length;
  if (!n) return { trades: 0, winRate: null, avgR: null, grossAvgR: null, medianR: null, profitFactor: null, avgHoldDays: null, expectancyR: null, maxDrawdownR: null, sharpe: null, calmar: null, deflatedSharpe: null };
  const rs = trades.map(t => t.rMult);
  const grossRs = trades.map(t => t.grossRMult != null ? t.grossRMult : t.rMult);
  const wins = rs.filter(r => r > 0);
  const losses = rs.filter(r => r <= 0);
  const grossWin  = wins.reduce((a, b) => a + b, 0);
  const grossLoss = Math.abs(losses.reduce((a, b) => a + b, 0));
  const avgR = rs.reduce((a, b) => a + b, 0) / n;
  const grossAvgR = grossRs.reduce((a, b) => a + b, 0) / n;
  const avgHoldDays = trades.reduce((a, t) => a + t.holdDays, 0) / n;

  // Equity curve max drawdown in R-multiples (chronological by exitDate)
  const sorted = trades.slice().sort((a, b) => String(a.exitDate || '').localeCompare(String(b.exitDate || '')));
  let eq = 0, peak = 0, maxDd = 0;
  for (const t of sorted) {
    eq += t.rMult;
    if (eq > peak) peak = eq;
    if (peak - eq > maxDd) maxDd = peak - eq;
  }

  // Per-trade Sharpe & annualized proxy + Deflated Sharpe Ratio (Bailey & Lopez de Prado)
  const variance = rs.reduce((a, r) => a + (r - avgR) ** 2, 0) / Math.max(1, n - 1);
  const std = Math.sqrt(variance);
  const tradeSharpe = std > 0 ? avgR / std : 0;
  const tradesPerYear = avgHoldDays > 0 ? 252 / avgHoldDays : 15;
  const annSharpe = tradeSharpe * Math.sqrt(tradesPerYear);
  const calmar = maxDd > 0 ? +((eq / Math.max(1, n / tradesPerYear)) / maxDd).toFixed(2) : null;

  // Approximate DSR against SR0 benchmark inflated by multiple testing
  const skew = std > 0 ? rs.reduce((a, r) => a + ((r - avgR) / std) ** 3, 0) / n : 0;
  const kurt = std > 0 ? rs.reduce((a, r) => a + ((r - avgR) / std) ** 4, 0) / n : 3;
  const sr0 = numTrials > 1 ? Math.sqrt(2 * Math.log(numTrials)) * (1 / Math.sqrt(n)) : 0;
  const denom = Math.sqrt(Math.max(1e-6, 1 - skew * tradeSharpe + ((kurt - 1) / 4) * tradeSharpe * tradeSharpe));
  const dsrZ = ((tradeSharpe - sr0) * Math.sqrt(Math.max(1, n - 1))) / denom;

  return {
    trades: n,
    winRate: +(wins.length / n * 100).toFixed(1),
    avgR: +avgR.toFixed(3),
    grossAvgR: +grossAvgR.toFixed(3),
    medianR: +median(rs).toFixed(3),
    profitFactor: grossLoss > 0 ? +(grossWin / grossLoss).toFixed(2) : (grossWin > 0 ? Infinity : null),
    avgHoldDays: +avgHoldDays.toFixed(1),
    expectancyR: +avgR.toFixed(3),
    maxDrawdownR: +maxDd.toFixed(2),
    sharpe: +annSharpe.toFixed(2),
    calmar,
    deflatedSharpe: +normCdf(dsrZ).toFixed(3),
  };
}
function byYear(trades) {
  const groups = {};
  for (const t of trades) { const y = t.entryDate.slice(0, 4); (groups[y] = groups[y] || []).push(t); }
  const out = {};
  for (const y of Object.keys(groups).sort()) out[y] = summarize(groups[y]);
  return out;
}
function splitTrainTest(trades, splitDate) {
  const train = [], test = [];
  for (const t of trades) (t.entryDate < splitDate ? train : test).push(t);
  return { train, test };
}
function defaultSplitDate() {
  return new Date(Date.now() - 365 * 86400000).toISOString().slice(0, 10);
}

module.exports = {
  DEFAULT_ROUND_TRIP_COST_PCT,
  prefixSum, smaAt, wilderAtr, priorHigh, rollingHigh, precompute,
  runTicker, runUniverse, summarize, byYear, splitTrainTest, defaultSplitDate,
};
