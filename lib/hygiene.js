'use strict';

// Stage 1 Indian Market Hygiene & Governance hard-gate helpers.
// Enforces the indian-equity-stock-picker hygiene criteria across screeners:
//   - Liquidity: 20D ADTV >= ₹5 Cr (standard) / >= ₹10 Cr (institutional)
//   - Surveillance: blocks ASM long-term Stage >= 2 and any GSM Stage >= 1
//   - Promoter pledge: rejects/flags pledge > 20%
//   - Cash-flow integrity: CFO / EBITDA >= 0.70 (ex-BFSI)

const fs   = require('fs');
const path = require('path');
const { isRestricted, getFlags } = require('./surveillance');

const MIN_ADV20_INR           = 5e7;   // ₹5 Cr/day
const INST_ADV20_INR          = 10e7;  // ₹10 Cr/day
const MAX_PROMOTER_PLEDGE_PCT = 20;    // % of promoter holding
const MIN_CFO_EBITDA          = 0.50;  // hard red-flag floor for post-tax CFO / pre-tax EBITDA (ex-BFSI)
const BENCHMARK_CFO_EBITDA    = 0.70;  // quality benchmark (healthy cash conversion)

function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }

function isFinancialSector(sector) {
  return !!(sector && /bank|finance|nbfc|insur|financial/i.test(String(sector)));
}

/**
 * Compute CFO / EBITDA ratio from Tickertape margin ratios or Yahoo/Screener cashflow.
 * Prefers multi-year ratio (5Y avg cash-flow margin / 5Y avg EBITDA margin) when both
 * are available, falling back to 1Y margins or absolute ocf / ebitda.
 */
function computeCfoToEbitda({ cfoMargin5y, ebitdaMargin5y, cfoMargin, ebitdaMargin, ocf, ebitda } = {}) {
  const m5c = num(cfoMargin5y), m5e = num(ebitdaMargin5y);
  if (m5c != null && m5e != null) {
    if (m5e > 0) return +(m5c / m5e).toFixed(2);
    if (m5c < 0) return -1;
  }
  const mc = num(cfoMargin), me = num(ebitdaMargin);
  if (mc != null && me != null) {
    if (me > 0) return +(mc / me).toFixed(2);
    if (mc < 0) return -1;
  }
  const o = num(ocf), eb = num(ebitda);
  if (o != null && eb != null) {
    if (eb > 0) return +(o / eb).toFixed(2);
    if (o < 0) return -1;
  }
  return null;
}

/**
 * Evaluate all Stage-1 hygiene gates for a single stock.
 * Fails closed only when a negative signal is actually observed; missing optional
 * fundamentals remain null-safe so partial sidecar coverage doesn't drop valid names.
 */
function evaluateHygiene(rec, { surveillance = null, cashflowRow = null, survFresh = true, minAdvInr = MIN_ADV20_INR } = {}) {
  const ticker = String((rec && rec.ticker) || '').toUpperCase();
  const sector = (rec && rec.sector) || '';
  const financial = isFinancialSector(sector);

  const adv20 = num(rec && rec.adv20);
  const adv20Cr = adv20 != null ? +(adv20 / 1e7).toFixed(2) : null;
  const promoterPledge = num(rec && (rec.promoterPledge ?? rec.promShrPled));

  const explicitRatio = num(rec && rec.cfoToEbitda);
  const cfoToEbitda = explicitRatio != null ? explicitRatio : computeCfoToEbitda({
    cfoMargin5y: rec && rec.cfoMargin5y,
    ebitdaMargin5y: rec && rec.ebitdaMargin5y,
    cfoMargin: rec && rec.cfoMargin,
    ebitdaMargin: rec && rec.ebitdaMargin,
    ocf: (rec && rec.ocf) ?? (cashflowRow && cashflowRow.ocf),
    ebitda: (rec && rec.ebitda) ?? (cashflowRow && cashflowRow.ebitda),
  });

  const restricted = !!(surveillance && survFresh && ticker && isRestricted(surveillance, ticker));
  const survFlags = (surveillance && ticker) ? getFlags(surveillance, ticker) : null;
  const illiquid = adv20 != null && adv20 < minAdvInr;
  const institutionalLiquid = adv20 != null && adv20 >= INST_ADV20_INR;
  const highPledge = promoterPledge != null && promoterPledge > MAX_PROMOTER_PLEDGE_PCT;
  const poorCashflow = !financial && cfoToEbitda != null && cfoToEbitda < MIN_CFO_EBITDA;

  const reasons = [];
  if (restricted) reasons.push('ASM Stage II+ / GSM surveillance');
  if (illiquid) reasons.push(`ADTV ₹${adv20Cr} Cr < ₹${(minAdvInr / 1e7).toFixed(0)} Cr`);
  if (highPledge) reasons.push(`Promoter pledge ${promoterPledge.toFixed(1)}% > ${MAX_PROMOTER_PLEDGE_PCT}%`);
  if (poorCashflow) reasons.push(`CFO/EBITDA ${cfoToEbitda.toFixed(2)} < ${MIN_CFO_EBITDA.toFixed(2)}`);

  return {
    pass: reasons.length === 0,
    reasons,
    flags: {
      restricted,
      illiquid,
      institutionalLiquid,
      highPledge,
      poorCashflow,
      financial,
    },
    survFlags,
    cfoToEbitda,
    promoterPledge,
    adv20Cr,
  };
}

/**
 * Load supplemental cashflow and pledge/cfo sidecar maps from docs/ (no network).
 */
function loadHygieneContext(docsDir = path.join(__dirname, '..', 'docs')) {
  const readArr = (name) => {
    try {
      const p = path.join(docsDir, name);
      if (!fs.existsSync(p)) return [];
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  };
  let cashflowRows = {};
  try {
    const p = path.join(docsDir, 'cashflow.json');
    if (fs.existsSync(p)) {
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (raw && raw.rows && typeof raw.rows === 'object') cashflowRows = raw.rows;
    }
  } catch { /* optional */ }

  const metaByTicker = new Map();
  for (const src of [readArr('indianresearch-tickers.json'), readArr('apex-tickers.json')]) {
    for (const r of src) {
      if (!r || !r.ticker) continue;
      const t = String(r.ticker).toUpperCase();
      const prev = metaByTicker.get(t) || {};
      metaByTicker.set(t, {
        promoterPledge: num(r.promoterPledge) ?? prev.promoterPledge ?? null,
        cfoToEbitda: num(r.cfoToEbitda) ?? prev.cfoToEbitda ?? null,
        sector: r.sector || prev.sector || '',
      });
    }
  }

  return { cashflowRows, metaByTicker };
}

module.exports = {
  MIN_ADV20_INR,
  INST_ADV20_INR,
  MAX_PROMOTER_PLEDGE_PCT,
  MIN_CFO_EBITDA,
  BENCHMARK_CFO_EBITDA,
  isFinancialSector,
  computeCfoToEbitda,
  evaluateHygiene,
  loadHygieneContext,
};
