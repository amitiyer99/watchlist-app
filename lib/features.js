'use strict';

// Unified per-ticker feature assembly for the Best Picks meta-model.
// Loads every screener sidecar + delivery, merges by ticker, computes the
// normalized (higher = better) value for each registry feature, then winsorizes
// and z-scores each feature across the universe.

const fs   = require('fs');
const path = require('path');
const { REGISTRY } = require('./feature-registry');
const { loadSurveillance } = require('./surveillance');
const { evaluateHygiene, computeCfoToEbitda, isFinancialSector } = require('./hygiene');

const DOCS = path.join(__dirname, '..', 'docs');

function loadJson(file) {
  try {
    const fp = path.join(DOCS, file);
    if (!fs.existsSync(fp)) return null;
    return JSON.parse(fs.readFileSync(fp, 'utf8'));
  } catch { return null; }
}
function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }
function up(t) { return String(t || '').trim().toUpperCase(); }

// Merge all sidecars into one record per ticker.
function buildUniverse() {
  const apex = loadJson('apex-tickers.json') || [];
  const b2   = loadJson('breakout2-data.json') || loadJson('breakout-tickers.json') || [];
  const cream = loadJson('creamy-tickers.json') || [];
  const mbf  = loadJson('multibagger-tickers.json') || [];
  const ir   = loadJson('indianresearch-tickers.json') || [];
  const rocket = loadJson('rocket-tickers.json') || [];
  const deliveryData = loadJson('delivery.json');
  let getDelivery = null;
  try { ({ getDelivery } = require('./delivery')); } catch { /* optional */ }

  const map = new Map();
  const ensure = (t, base) => {
    const k = up(t);
    if (!k) return null;
    if (!map.has(k)) map.set(k, { ticker: k, name: k, sector: '', price: null, marketCap: null, url: null, screeners: [], raw: {} });
    const rec = map.get(k);
    if (base) {
      if (base.name) rec.name = base.name;
      if (base.sector) rec.sector = base.sector;
      if (base.price != null) rec.price = base.price;
      if (base.marketCap != null) rec.marketCap = base.marketCap;
      if (base.url && !rec.url) rec.url = base.url;
    }
    return rec;
  };

  for (const s of apex) {
    const r = ensure(s.ticker, s); if (!r) continue;
    r.screeners.push('apex');
    Object.assign(r.raw, {
      apexScore: num(s.score), apexAction: s.action, apexConvergence: !!s.convergence,
      p1: num(s.p1), p2: num(s.p2), p3: num(s.p3), p4: num(s.p4), p5: num(s.p5),
      rsRating: num(s.rsRating), pegVal: num(s.pegVal), fcfYield: num(s.fcfYield),
      roe: num(s.roe), roce: num(s.roce), pb: num(s.pb), evEbitda: num(s.evEbitda),
      epsGwth5Y: num(s.epsGwth5Y),
      promoterHolding: num(s.promoterHolding), promoterChg3M: num(s.promoterChg3M),
      promoterPledge: num(s.promoterPledge), cfoToEbitda: num(s.cfoToEbitda),
      vol12m: num(s.vol12m), beta: num(s.beta),
    });
  }
  for (const s of b2) {
    const r = ensure(s.ticker, s); if (!r) continue;
    r.screeners.push('breakout2');
    if (!r.url && (s.stockUrl || s.url)) r.url = s.stockUrl || s.url;
    Object.assign(r.raw, {
      price: num(s.price) ?? r.price,
      s50: num(s.s50), s150: num(s.s150), s200: num(s.s200),
      high52: num(s.high52), low52: num(s.low52),
      rsRating: num(s.rsRating) ?? r.raw.rsRating,
      atrPct: num(s.atrPct), pctBelowPivot: num(s.pctBelowPivot), pivot: num(s.pivot),
      vcpPass: !!s.vcpPass, stage2: !!(s.stage2 || s.stage2Pass),
      volSurge: !!s.volSurgeConfirmed, b2Score: num(s.score) ?? num(s.totalScore),
      ret63: num(s.ret63), ret126_21: num(s.ret126_21), adv20: num(s.adv20),
      rsLineNewHigh: s.rsLineNewHigh != null ? !!s.rsLineNewHigh : null,
      udVolRatio50: num(s.udVolRatio50),
    });
  }
  for (const s of cream)  {
    const r = ensure(s.ticker, s); if (!r) continue;
    r.screeners.push('creamy');
    r.raw.creamyScore = num(s.score);
    r.raw.earnMomScore = num(s.earnMomScore);   // earnings momentum layer (surprise/streak/revisions)
    r.raw.peadFlag = s.peadFlag != null ? !!s.peadFlag : null;
  }
  for (const s of mbf)    { const r = ensure(s.ticker, s); if (r) { r.screeners.push('multibagger'); r.raw.mbfScore = num(s.score); } }
  for (const s of rocket) { const r = ensure(s.ticker, s); if (r) { r.screeners.push('rocket'); if (num(s.rsRating) != null && r.raw.rsRating == null) r.raw.rsRating = num(s.rsRating); } }
  for (const s of ir) {
    const r = ensure(s.ticker, s); if (!r) continue;
    r.screeners.push('indianresearch');
    if (r.raw.roe == null) r.raw.roe = num(s.roe);
    if (r.raw.roce == null) r.raw.roce = num(s.roce);
    if (r.raw.epsGwth5Y == null) r.raw.epsGwth5Y = num(s.epsGrowth5Y);
    if (r.raw.promoterHolding == null) r.raw.promoterHolding = num(s.promoterHolding);
    if (r.raw.promoterPledge == null) r.raw.promoterPledge = num(s.promoterPledge);
    if (r.raw.cfoToEbitda == null) r.raw.cfoToEbitda = num(s.cfoToEbitda);
    if (r.raw.vol12m == null) r.raw.vol12m = num(s.vol12m);
    if (r.raw.beta == null) r.raw.beta = num(s.beta);
    r.raw.debtEquity = num(s.debtEquity);
  }

  // Delivery surge flag
  if (deliveryData && getDelivery) {
    for (const rec of map.values()) {
      try { const d = getDelivery(deliveryData, rec.ticker); rec.raw.deliverySurge = !!(d && d.deliverySurge); }
      catch { rec.raw.deliverySurge = false; }
    }
  }

  // Bulk/block deal BUY flag (docs/deals.json via lib/smartmoney — optional)
  try {
    const { loadDeals, hasRecentBulkBuy } = require('./smartmoney');
    const dealsData = loadDeals();
    if (dealsData) {
      for (const rec of map.values()) {
        try { rec.raw.bulkDealBuy = hasRecentBulkBuy(dealsData, rec.ticker, 30); }
        catch { rec.raw.bulkDealBuy = null; }
      }
    }
  } catch { /* optional */ }

  // Earnings acceleration (Screener.in quarters) — applied to every screener survivor,
  // not only Creamy. Distinct from earnMom (Yahoo PEAD surprise/revisions).
  try {
    const eq = loadJson('earnings-quality.json');
    if (eq) {
      const earnMap = require('./earnings-quality').buildMap(eq);
      for (const rec of map.values()) {
        const earn = earnMap.get(rec.ticker);
        if (!earn) continue;
        rec.raw.earnAccelScore = num(earn.score);
        rec.raw.earnInDrift = earn.inDrift != null ? !!earn.inDrift : null;
      }
    }
  } catch { /* optional */ }

  // Technical moving average overlay from technicals-cache.json
  try {
    const techCache = loadJson('technicals-cache.json');
    if (techCache) {
      for (const rec of map.values()) {
        const tc = techCache[rec.ticker];
        if (tc) {
          if (rec.raw.s200 == null && tc.s200 != null) rec.raw.s200 = num(tc.s200);
          if (rec.raw.s50 == null && tc.s50 != null) rec.raw.s50 = num(tc.s50);
          if (rec.raw.aboveSma200 == null && tc.aboveSma200 != null) rec.raw.aboveSma200 = !!tc.aboveSma200;
          if (rec.raw.sma200Up == null && tc.sma200Up != null) rec.raw.sma200Up = !!tc.sma200Up;
          if (rec.raw.pctFrom200 == null && tc.pctFrom200 != null) rec.raw.pctFrom200 = num(tc.pctFrom200);
        }
      }
    }
  } catch { /* optional */ }

  // Negative Veto signals from Debate (AVOID) & Special Situations (SELL)
  try {
    const debate = loadJson('debate-data.json');
    const debateAvoids = new Set();
    if (debate && Array.isArray(debate.allStocks)) {
      debate.allStocks.forEach(s => {
        if (s && s.ticker && (s.category === 'avoid' || s.score <= -15)) debateAvoids.add(s.ticker);
      });
    }

    const special = loadJson('special-data.json');
    const specialSells = new Set();
    if (special && Array.isArray(special.cards)) {
      special.cards.forEach(s => {
        if (s && s.ticker && (s.stance === 'SELL' || (s.score != null && s.score <= -2))) specialSells.add(s.ticker);
      });
    }

    for (const rec of map.values()) {
      if (debateAvoids.has(rec.ticker) || specialSells.has(rec.ticker)) {
        rec.raw.veto = true;
        rec.raw.vetoReason = debateAvoids.has(rec.ticker) ? 'Debate consensus AVOID' : 'Special Stance SELL';
      }
    }
  } catch { /* optional */ }

  // Supplement valuation/ROCE from trendingvalue-universe.json / trendingvalue-tickers.json + cashflow.json
  const tvData = loadJson('trendingvalue-universe.json') || loadJson('trendingvalue-tickers.json');
  const tvRows = Array.isArray(tvData) ? tvData : (tvData && Array.isArray(tvData.rows) ? tvData.rows : []);
  for (const t of tvRows) {
    if (!t || !t.ticker) continue;
    const rec = map.get(up(t.ticker));
    if (!rec) continue;
    if (rec.raw.pb == null && num(t.pb) != null) rec.raw.pb = num(t.pb);
    if (rec.raw.evEbitda == null && num(t.evEbitda) != null) rec.raw.evEbitda = num(t.evEbitda);
    if (rec.raw.roce == null && num(t.roce) != null) rec.raw.roce = num(t.roce);
  }
  const cfData = loadJson('cashflow.json');
  const cfRows = (cfData && cfData.rows) || {};
  const surveillance = loadSurveillance();
  const survFresh = !!(surveillance && surveillance.ageHours != null && surveillance.ageHours <= 48);
  for (const rec of map.values()) {
    const cf = cfRows[rec.ticker] || null;
    if (rec.raw.cfoToEbitda == null && cf) {
      rec.raw.cfoToEbitda = computeCfoToEbitda({ ocf: cf.ocf, ebitda: cf.ebitda });
    }
    rec.hygiene = evaluateHygiene({
      ticker: rec.ticker, sector: rec.sector, adv20: rec.raw.adv20,
      promoterPledge: rec.raw.promoterPledge, cfoToEbitda: rec.raw.cfoToEbitda,
    }, { surveillance, cashflowRow: cf, survFresh });
  }

  return Array.from(map.values());
}

// Compute the normalized (higher = better) value for each registry feature.
// Returns rec.feat = { id: value|null }.
function computeFeatures(rec) {
  const x = rec.raw;
  const f = {};
  const price = num(x.price);
  f.rsRating   = num(x.rsRating);
  f.ret126_21  = num(x.ret126_21);   // 12-1 momentum — filled by generate-bestpicks from breakout2 bars
  f.ret63      = num(x.ret63);        // 3M return — same source
  f.high52prox = (price != null && num(x.high52)) ? +(price / x.high52).toFixed(4) : null;
  f.distSma200 = (price != null && num(x.s200)) ? +((price / x.s200) - 1).toFixed(4) : null;
  f.riskAdjMom = (num(x.rsRating) != null) ? +(x.rsRating / Math.max(num(x.atrPct) || 3, 0.5)).toFixed(3) : null;
  f.trendStack = (price != null && num(x.s50) && num(x.s150) && num(x.s200))
    ? (price > x.s50 ? 1 : 0) + (x.s50 > x.s150 ? 1 : 0) + (x.s150 > x.s200 ? 1 : 0) + (price > x.s200 ? 1 : 0) : null;
  f.vcp        = x.vcpPass != null ? (x.vcpPass ? 1 : 0) : null;
  f.stage2     = x.stage2 != null ? (x.stage2 ? 1 : 0) : null;
  f.volSurge   = x.volSurge != null ? (x.volSurge ? 1 : 0) : null;
  f.nearPivot  = num(x.pctBelowPivot) != null ? -Math.abs(x.pctBelowPivot) : null;
  f.rsLineNewHigh = x.rsLineNewHigh != null ? (x.rsLineNewHigh ? 1 : 0) : null;
  f.udVolRatio    = num(x.udVolRatio50);
  f.apexQuality = num(x.p1);
  f.apexGrowth  = num(x.p2);
  f.apexValue   = num(x.p3);
  f.roe        = num(x.roe);
  f.roce       = num(x.roce);
  f.cfoToEbitda = !isFinancialSector(rec.sector) ? num(x.cfoToEbitda) : null;
  f.epsGwth5Y  = num(x.epsGwth5Y);
  f.fcfYield   = num(x.fcfYield);
  f.pegInv     = (num(x.pegVal) != null && x.pegVal > 0) ? +(1 / x.pegVal).toFixed(4) : null;
  f.pbInv      = (!isFinancialSector(rec.sector) && num(x.pb) != null && x.pb > 0)
    ? +(1 / x.pb).toFixed(4)
    : (isFinancialSector(rec.sector) && num(x.pb) != null && x.pb > 0 ? +(1 / x.pb).toFixed(4) : null);
  f.evEbitdaInv = (!isFinancialSector(rec.sector) && num(x.evEbitda) != null && x.evEbitda > 0) ? +(1 / x.evEbitda).toFixed(4) : null;
  f.invVol     = (num(x.vol12m) != null && x.vol12m > 0)
    ? +(1 / x.vol12m).toFixed(4)
    : ((num(x.atrPct) != null && x.atrPct > 0) ? +(1 / (x.atrPct * Math.sqrt(252))).toFixed(4) : null);
  f.invBeta    = (num(x.beta) != null && x.beta > 0) ? +(1 / Math.max(x.beta, 0.2)).toFixed(4) : null;
  f.promoterHolding = num(x.promoterHolding);
  f.promoterChg3M   = num(x.promoterChg3M);
  f.deliverySurge   = x.deliverySurge != null ? (x.deliverySurge ? 1 : 0) : null;
  f.earnMom         = num(x.earnMomScore);
  // Acceleration score; small lift when still inside the post-results drift window.
  f.earnAccel       = (() => {
    const s = num(x.earnAccelScore);
    if (s == null) return null;
    return x.earnInDrift && s >= 50 ? Math.min(100, s + 10) : s;
  })();
  f.bulkDealBuy     = x.bulkDealBuy != null ? (x.bulkDealBuy ? 1 : 0) : null;
  f.screenerCount   = rec.screeners.length;
  f.apexConvergence = x.apexConvergence != null ? (x.apexConvergence ? 1 : 0) : null;
  return f;
}

function winsorize(vals, loP = 0.01, hiP = 0.99) {
  const s = [...vals].sort((a, b) => a - b);
  const lo = s[Math.floor(loP * (s.length - 1))];
  const hi = s[Math.floor(hiP * (s.length - 1))];
  return { lo, hi };
}

function calcStats(vals) {
  if (vals.length < 5) return null;
  const { lo, hi } = winsorize(vals);
  const wins = vals.map(v => Math.max(lo, Math.min(hi, v)));
  const mean = wins.reduce((a, b) => a + b, 0) / wins.length;
  const variance = wins.reduce((a, b) => a + (b - mean) ** 2, 0) / wins.length;
  const std = Math.sqrt(variance) || 1;
  return { mean, std, lo, hi, n: vals.length };
}

const MIN_SECTOR_SAMPLE = 8;

// Build the universe with winsorized (1%-99%) z-scored features.
// Features flagged `sectorNeutral: true` use sector-level z-scores whenever that
// sector has >= MIN_SECTOR_SAMPLE stocks, falling back to universe stats otherwise.
function buildFeatureMatrix() {
  const stocks = buildUniverse();
  for (const rec of stocks) rec.feat = computeFeatures(rec);

  const z = {};       // id -> universe stats
  const zBySec = {};  // id -> Map(sector -> stats)
  for (const F of REGISTRY) {
    const vals = stocks.map(s => s.feat[F.id]).filter(v => typeof v === 'number' && isFinite(v));
    z[F.id] = calcStats(vals);
    if (F.sectorNeutral) {
      const bySec = new Map();
      for (const s of stocks) {
        const v = s.feat[F.id];
        if (typeof v !== 'number' || !isFinite(v) || !s.sector) continue;
        (bySec.get(s.sector) || bySec.set(s.sector, []).get(s.sector)).push(v);
      }
      const statMap = new Map();
      for (const [sec, svals] of bySec.entries()) {
        if (svals.length >= MIN_SECTOR_SAMPLE) {
          const st = calcStats(svals);
          if (st) statMap.set(sec, st);
        }
      }
      zBySec[F.id] = statMap;
    }
  }

  for (const rec of stocks) {
    rec.z = {};
    for (const F of REGISTRY) {
      const secStat = (F.sectorNeutral && rec.sector && zBySec[F.id]) ? zBySec[F.id].get(rec.sector) : null;
      const stat = secStat || z[F.id];
      const v = rec.feat[F.id];
      if (!stat || typeof v !== 'number' || !isFinite(v)) { rec.z[F.id] = null; continue; }
      const w = Math.max(stat.lo, Math.min(stat.hi, v));
      rec.z[F.id] = +(((w - stat.mean) / stat.std)).toFixed(3);
    }
  }

  return { stocks, zStats: z };
}

module.exports = { buildUniverse, computeFeatures, buildFeatureMatrix };
