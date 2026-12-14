'use strict';

// Best Picks master score: blends z-scored features (from lib/features.js) into
// factor blocks, weights the blocks by regime + macro context, maps to a 0-100
// conviction, and calibrates an empirical "P(beat Nifty in 20d)". Produces
// per-horizon variants (swing / positional / long).
//
// Feature and block weights flow through lib/weights.js (namespace 'bestpicks'),
// so the gated learner (feature-lab + learn-weights) can promote/demote without
// touching this file. Everything degrades to a sensible default when no weights
// or macro exist yet.

const { REGISTRY, BLOCKS } = require('./feature-registry');
const { getMult } = require('./weights');
const macroLib = require('./macro');

// Base block weights (prior). Established factors start live at 1.0.
const BASE_BLOCK = { momentum: 1.0, technical: 1.0, quality: 1.0, value: 0.8, conviction: 0.9, lowvol: 0.7 };

// Horizon presets multiply the (regime-tilted) base block weights.
const HORIZON = {
  swing:      { momentum: 1.4, technical: 1.4, quality: 0.6, value: 0.4, conviction: 0.8, lowvol: 0.5 },
  positional: { momentum: 1.0, technical: 1.0, quality: 1.0, value: 1.0, conviction: 1.0, lowvol: 0.8 },
  long:       { momentum: 0.6, technical: 0.6, quality: 1.5, value: 1.4, conviction: 1.2, lowvol: 1.0 },
};

function erf(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x >= 0 ? y : -y;
}
function phi(z) { return 0.5 * (1 + erf(z / Math.SQRT2)); } // standard-normal CDF
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

// Regime tilt applied to base block weights (3-tier: Risk-Off / Transitional / Risk-On).
function regimeTilt(regime, macro) {
  const tier = regime && regime.regimeTier;
  const bear = !!(regime && regime.isBearMarket) || tier === 'RISK_OFF' || (macro && macro.regime === 'Risk-Off');
  const vix = (regime && regime.vixLevel != null) ? regime.vixLevel : (macro && macro.components && macro.components.vixLevel);
  const transitional = !bear && (tier === 'TRANSITIONAL' || (vix != null && vix >= 16 && vix <= 22));
  const w = { ...BASE_BLOCK };
  let tiltLabel = 'Balanced';
  if (bear) {
    w.quality *= 1.3; w.value *= 1.3; w.lowvol *= 1.5; w.momentum *= 0.7; w.technical *= 0.8; w.conviction *= 1.1;
    tiltLabel = 'Defensive (quality/value/low-vol)';
  } else if (transitional) {
    w.quality *= 1.15; w.value *= 1.15; w.lowvol *= 1.2; w.momentum *= 0.9;
    tiltLabel = 'Choppy / Transitional (quality + low-vol)';
  } else if (macro && macro.regime === 'Risk-On') {
    w.momentum *= 1.3; w.technical *= 1.2; w.quality *= 0.9; w.value *= 0.8; w.lowvol *= 0.8;
    tiltLabel = 'Aggressive (momentum)';
  }
  return { weights: w, tiltLabel };
}

// feature weight = base prior (1, or 0 if registry shadow flag) x learned multiplier.
function featureWeight(F) {
  const base = F.shadow ? 0 : 1;
  return base * getMult('bestpicks', F.id, 1);
}
function blockWeight(block, horizonPreset, tiltWeights) {
  const learned = getMult('bestpicks', 'block:' + block, 1);
  return (tiltWeights[block] || 0) * (horizonPreset[block] || 1) * learned;
}

function computeBlockScores(rec) {
  // weighted mean of feature z within each block, using learned feature weights
  const blocks = {};
  const contrib = {}; // id -> weighted z contribution (for "why")
  for (const block of BLOCKS) blocks[block] = { sum: 0, wsum: 0 };
  for (const F of REGISTRY) {
    const z = rec.z ? rec.z[F.id] : null;
    if (z == null) continue;
    const fw = featureWeight(F);
    if (fw <= 0) continue;
    blocks[F.block].sum += z * fw;
    blocks[F.block].wsum += fw;
    contrib[F.id] = z * fw;
  }
  const blockZ = {};
  for (const block of BLOCKS) blockZ[block] = blocks[block].wsum > 0 ? blocks[block].sum / blocks[block].wsum : 0;
  return { blockZ, contrib };
}

function masterForHorizon(blockZ, horizonName, tilt) {
  const preset = HORIZON[horizonName] || HORIZON.positional;
  let sum = 0, wsum = 0;
  for (const block of BLOCKS) {
    const bw = blockWeight(block, preset, tilt.weights);
    sum += blockZ[block] * bw;
    wsum += bw;
  }
  return wsum > 0 ? sum / wsum : 0;
}

// Empirical calibration of conviction -> P(beat Nifty 20d).
//
// Gate: needs >=50 matured points AND >=15 distinct entry dates (rows from the
// same day share one market path — they are not independent evidence).
// Method: decile bins + ISOTONIC (pool-adjacent-violators) smoothing so the
// probability can never DECREASE as conviction rises — raw bin rates on small
// samples routinely produce that embarrassment.
// The returned function carries `.calibrated` so UIs can label prior-based
// outputs as "uncalibrated" instead of presenting false precision.
// One row per ticker-EPISODE. A stock that stays on the list for 15 sessions produced
// ONE market outcome, not 15: without this, overlapping 20-day windows are counted as
// independent evidence (measured: 2,466 rows collapse to 609 episodes, so every ticker
// was being counted about 4x) and the entry-date gate is trivially satisfied by
// re-emissions rather than by genuinely new days.
function dedupeCalibrationEpisodes(rows) {
  const byTicker = new Map();
  for (const r of rows) (byTicker.get(r.ticker) || byTicker.set(r.ticker, []).get(r.ticker)).push(r);
  const out = [];
  for (const list of byTicker.values()) {
    list.sort((a, b) => new Date(a.date) - new Date(b.date));
    let nextOk = null;
    for (const r of list) {
      const d = new Date(r.date);
      if (nextOk == null || d >= nextOk) {
        out.push(r);
        // next independent episode starts once this 20-day window has fully elapsed
        const n = new Date(d); let c = 0;
        while (c < 20) { n.setDate(n.getDate() + 1); if (n.getDay() >= 1 && n.getDay() <= 5) c++; }
        nextOk = n;
      }
    }
  }
  return out;
}

function buildCalibrator(outcomes) {
  const rows = (outcomes && Array.isArray(outcomes.rows)) ? outcomes.rows : [];
  const usable = rows.filter(r => {
    if (r.screener !== 'bestpicks' || r.score == null) return false;
    const res = r.results && r.results['20d'];
    if (!res || res.beatNifty == null) return false;
    // Censored rows are IMPUTED survivorship placeholders (a synthetic -25% with
    // beatNifty=false), not observed outcomes. Fitting a probability model on them
    // teaches it that missing price data is a loss.
    if (res.censored) return false;
    return true;
  });
  const pts = [];
  const dates = new Set();
  for (const r of dedupeCalibrationEpisodes(usable)) {
    pts.push({ conv: r.score, beat: r.results['20d'].beatNifty ? 1 : 0 });
    if (r.date) dates.add(r.date);
  }
  if (pts.length < 50 || dates.size < 15) {
    // NOT a probability. A linear ramp off the conviction score, standing in until there
    // is enough independent history to fit anything. It read 53-66% while the realised
    // beat rate was 41-45%, and the page presented it as "isotonic regression on realized
    // outcomes" — hence `calibrated:false`, which consumers MUST surface to the user.
    const prior = (conv) => clamp(0.5 + (conv - 50) / 250, 0.3, 0.82);
    prior.calibrated = false;
    prior.basis = { n: pts.length, entryDates: dates.size, reason: pts.length < 50
      ? `only ${pts.length} independent episodes (need 50)`
      : `only ${dates.size} distinct entry dates (need 15)` };
    return prior;
  }
  // decile bins
  pts.sort((a, b) => a.conv - b.conv);
  const bins = 10, per = Math.ceil(pts.length / bins);
  const edges = [];
  for (let i = 0; i < bins; i++) {
    const slice = pts.slice(i * per, (i + 1) * per);
    if (!slice.length) continue;
    const lo = slice[0].conv, hi = slice[slice.length - 1].conv;
    const rate = slice.reduce((a, b) => a + b.beat, 0) / slice.length;
    edges.push({ lo, hi, rate, n: slice.length });
  }
  // Isotonic regression via pool-adjacent-violators: merge any bin whose rate is
  // below its predecessor's until the sequence is monotone non-decreasing.
  const pooled = [];
  for (const e of edges) {
    pooled.push({ ...e });
    while (pooled.length > 1) {
      const a = pooled[pooled.length - 2], b = pooled[pooled.length - 1];
      if (b.rate >= a.rate) break;
      const n = a.n + b.n;
      pooled[pooled.length - 2] = { lo: a.lo, hi: b.hi, rate: (a.rate * a.n + b.rate * b.n) / n, n };
      pooled.pop();
    }
  }
  const fn = (conv) => {
    for (const e of pooled) if (conv >= e.lo && conv <= e.hi) return clamp(e.rate, 0.15, 0.9);
    // outside the observed conviction range: clamp to nearest pooled bin, don't
    // silently fall back to the prior (which caused mid-range discontinuities)
    if (pooled.length) {
      if (conv < pooled[0].lo) return clamp(pooled[0].rate, 0.15, 0.9);
      if (conv > pooled[pooled.length - 1].hi) return clamp(pooled[pooled.length - 1].rate, 0.15, 0.9);
    }
    return clamp(0.5 + (conv - 50) / 250, 0.3, 0.82);
  };
  fn.calibrated = true;
  fn.basis = { n: pts.length, entryDates: dates.size, bins: pooled.length };
  return fn;
}

// Main entry: annotate every stock with block scores, per-horizon conviction,
// calibrated probability, and top contributing features.
function scoreUniverse(stocks, { regime, macro, outcomes } = {}) {
  const mac = macro || macroLib.loadMacro();
  const tilt = regimeTilt(regime, mac);
  const riskScale = macroLib.riskScale(mac);
  const calibrate = buildCalibrator(outcomes);
  const byId = new Map(REGISTRY.map(f => [f.id, f]));

  for (const rec of stocks) {
    const { blockZ, contrib } = computeBlockScores(rec);
    rec.blockZ = {};
    for (const b of BLOCKS) rec.blockZ[b] = +blockZ[b].toFixed(3);

    const sTilt = macroLib.sectorTilt(mac, rec.sector);
    const conv = {};
    for (const h of Object.keys(HORIZON)) {
      let mz = masterForHorizon(blockZ, h, tilt);
      mz = mz + (sTilt - 1) * 0.5;           // additive sector tilt (avoids sign-flip on negative mz)
      let c = 100 * phi(mz);                 // 0-100
      c = clamp(c * riskScale, 0, 100);      // macro risk scaling
      conv[h] = Math.round(c);
    }

    // ── 200 DMA Trend Gate & Negative Veto Guardrail ──
    const p = rec.price;
    const s200 = rec.raw && rec.raw.s200;
    const sma200Up = rec.raw && rec.raw.sma200Up !== false;
    const above200 = (p != null && s200 != null) ? p >= s200 : (rec.raw && rec.raw.aboveSma200 !== false);
    const isBelow200 = (s200 != null && p != null && p < s200 * 0.985 && !sma200Up);
    const hasVeto = !!(rec.raw && rec.raw.veto);
    const hy = rec.hygiene || null;
    const hyFail = !!(hy && hy.flags && (hy.flags.restricted || hy.flags.highPledge || hy.flags.poorCashflow));

    rec.trendRisk = {
      below200: isBelow200,
      above200,
      sma200Up,
      pctFrom200: rec.raw && rec.raw.pctFrom200 != null ? rec.raw.pctFrom200 : ((p != null && s200 != null) ? +(((p - s200) / s200) * 100).toFixed(1) : null),
      hasVeto,
      vetoReason: rec.raw && rec.raw.vetoReason,
      hygieneFail: hyFail,
      hygieneReasons: hy ? hy.reasons : [],
    };

    // Apply Hard Trend Gate, Veto & Stage-1 Hygiene caps:
    for (const h of Object.keys(conv)) {
      if (hasVeto) {
        conv[h] = Math.max(0, conv[h] - 20);
      }
      if (hyFail) {
        conv[h] = Math.max(0, conv[h] - 15);
        if (hy.flags.restricted || hy.flags.highPledge) conv[h] = Math.min(49, conv[h]);
      }
      if (isBelow200) {
        // A stock in Stage 4 downtrend below a declining 200 DMA is strictly capped at 45
        // (cannot qualify as Elite or Strong, regardless of how cheap trailing fundamentals look)
        conv[h] = Math.min(45, conv[h]);
      }
    }

    rec.conviction = conv;          // {swing, positional, long}
    rec.master = conv.positional;   // headline
    rec.winProbByHorizon = {};
    for (const h of Object.keys(HORIZON)) {
      let pWin = +calibrate(conv[h]).toFixed(2);
      if (isBelow200) pWin = Math.min(0.35, pWin);
      rec.winProbByHorizon[h] = pWin;
    }
    rec.winProb = rec.winProbByHorizon.positional;

    // Top contributors (positive only) for the "why this pick" panel
    rec.why = Object.entries(contrib)
      .filter(([, v]) => v > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([id, v]) => ({ id, label: byId.get(id) ? byId.get(id).label : id, z: rec.z[id], block: byId.get(id) ? byId.get(id).block : null }));
  }

  return { stocks, tilt: tilt.tiltLabel, riskScale: +riskScale.toFixed(3), macro: mac, calibrated: !!calibrate.calibrated, calibrationBasis: calibrate.basis || null };
}

module.exports = { scoreUniverse, regimeTilt, buildCalibrator, BASE_BLOCK, HORIZON };
