'use strict';

/**
 * Weekly Strategy Runner — incorporates the `indian-equity-stock-picker` skill
 * (synced weekly from Google Drive into skills/indian-equity-stock-picker/)
 * into the watchlist app's live universe and Best Picks meta-model.
 *
 * Implements the 6-stage pipeline from SKILL.md:
 *   Stage 1: Hygiene & Governance Hard Gates (ASM/GSM, ADTV >= 5 Cr, vetoes)
 *   Stage 2: Multi-Factor Quantitative Z-Score (30% Quality, 25% Value, 30% Mom, 15% Low-Vol)
 *   Stage 3: Technical Stage-2 & NSE Delivery Volume Confirmation
 *   Stage 4: Market Regime Overlay (Nifty + India VIX)
 *   Stage 6: Portfolio Construction & Risk Sizing (ATR 2.5x stop, 8% stock / 25% sector cap)
 */

const fs   = require('fs');
const path = require('path');

const { buildFeatureMatrix } = require('./lib/features');
const { scoreUniverse }      = require('./lib/master-score');
const { loadSurveillance, isRestricted } = require('./lib/surveillance');
const { loadRegime }         = require('./lib/regime');
const { loadMacro }          = require('./lib/macro');
const { loadOutcomes }       = require('./lib/outcomes');
const { HUB_BACK_LINK }      = require('./lib/hub-nav');
const stockActions           = require('./lib/stock-actions');
const { fmtPrice }           = require('./lib/format');

const DOCS_DIR  = path.join(__dirname, 'docs');
const JSON_OUT  = path.join(DOCS_DIR, 'weekly-strategy.json');
const HTML_OUT  = path.join(DOCS_DIR, 'weekly-strategy.html');
const SKILL_MD  = path.join(__dirname, 'skills', 'indian-equity-stock-picker', 'SKILL.md');

const MIN_ADTV_RS     = 5e7;  // INR 5 Cr/day minimum ADTV (SKILL.md Stage 1)
const INST_ADTV_RS    = 1e8;  // INR 10 Cr/day institutional sizing threshold
const MAX_STOCK_WT    = 8.0;  // Max single stock <= 8%
const MAX_SECTOR_WT   = 25.0; // Max sector exposure <= 25%
const TARGET_PICKS    = 20;   // Target 15-25 stocks

const esc = stockActions.esc;
const num = v => (typeof v === 'number' && isFinite(v)) ? v : null;

function meanZ(zObj, ids) {
  const vals = ids.map(id => num(zObj && zObj[id])).filter(v => v != null);
  if (!vals.length) return 0;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

function classifyRegime(regime, macro) {
  const vix = macro && macro.vix != null ? macro.vix : (macro && macro.indiaVix != null ? macro.indiaVix : null);
  const bear = !!(regime && regime.isBearMarket) || (macro && macro.regime === 'Risk-Off');
  if (bear || (vix != null && vix > 22)) {
    return {
      label: 'Risk-Off (Bear / Shock)',
      color: '#ef4444',
      exposure: '40–60% Equity (Raise Cash / Liquidbees)',
      tilt: 'Low-Vol + Defensive Quality',
      vix,
    };
  }
  if ((vix != null && vix >= 16) || (macro && macro.regime === 'Neutral')) {
    return {
      label: 'Choppy / Transitional',
      color: '#eab308',
      exposure: '70–85% Equity (Tighter Stops)',
      tilt: 'Quality + Value Large-Caps',
      vix,
    };
  }
  return {
    label: 'Risk-On (Bull)',
    color: '#22c55e',
    exposure: '90–100% Full Equity',
    tilt: 'Momentum + Quality + Stage-2 Breakouts',
    vix,
  };
}

function buildWeeklyPortfolio(ranked) {
  const picks = [];
  const sectorWt = new Map();

  for (const s of ranked) {
    if (picks.length >= TARGET_PICKS) break;
    const atrPct = num(s.raw && s.raw.atrPct) || 3.0;
    // SKILL.md Stage 6: Risk per trade = 1% / (2 * ATR%) -> capped at MAX_STOCK_WT
    const rawWt = Math.min(MAX_STOCK_WT, Math.max(2.0, +(100 / (2 * Math.max(atrPct, 1.0))).toFixed(1)));
    const sec = s.sector || 'Other';
    const curSec = sectorWt.get(sec) || 0;
    if (curSec + rawWt > MAX_SECTOR_WT) continue;

    sectorWt.set(sec, +(curSec + rawWt).toFixed(1));
    const price = num(s.price);
    const atrStop = price != null ? +(price * (1 - 2.5 * (atrPct / 100))).toFixed(2) : null;
    picks.push({ ...s, weightPct: rawWt, atrPct: +atrPct.toFixed(2), atrStop });
  }
  return { picks, sectorWeights: Object.fromEntries(sectorWt) };
}

function buildHtml(data) {
  const { generatedAt, skillSynced, regimeOverlay, gates, picks } = data;
  const rows = picks.map((p, i) => {
    const stage2Badge = p.stage2
      ? '<span class="tag tag-ok">Stage-2</span>'
      : '<span class="tag tag-dim">Base/Forming</span>';
    const delivBadge = p.deliverySurge
      ? ' <span class="tag tag-hi">Deliv Surge</span>'
      : '';
    const instNote = p.adtvCr != null && p.adtvCr < 10
      ? ' <span class="tag tag-warn">ADTV &lt;10Cr</span>'
      : '';
    const url = p.url || `https://www.tickertape.in/stocks/${esc(p.ticker)}`;
    return `<tr>
      <td class="num dim">${i + 1}</td>
      <td>
        <a class="stock-link" href="${esc(url)}" target="_blank" rel="noopener">${esc(p.name || p.ticker)}</a>
        <div class="sub">${esc(p.ticker)}${p.sector ? ' · ' + esc(p.sector) : ''}</div>
        <div class="tags">${stage2Badge}${delivBadge}${instNote}</div>
      </td>
      <td class="num">${p.price != null ? fmtPrice(p.price) : '—'}</td>
      <td class="num"><strong>${p.weeklyScore.toFixed(1)}</strong><div class="sub">Master ${p.master}/100</div></td>
      <td class="num">${p.skillComposite >= 0 ? '+' : ''}${p.skillComposite.toFixed(2)}
        <div class="sub">Q:${p.zQuality.toFixed(1)} V:${p.zValue.toFixed(1)} M:${p.zMomentum.toFixed(1)} LV:${p.zLowVol.toFixed(1)}</div>
      </td>
      <td class="num">${p.atrStop != null ? fmtPrice(p.atrStop) : '—'}<div class="sub">2.5× ATR (${p.atrPct}%)</div></td>
      <td class="num"><strong>${p.weightPct}%</strong><div class="sub">${p.adtvCr != null ? '₹' + p.adtvCr.toFixed(1) + 'Cr' : '—'}</div></td>
    </tr>`;
  }).join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Weekly Stock-Picking Strategy — Indian Equity Stock Picker</title>
<style>
  :root{--bg:#0b0f17;--card:#121826;--bd:#1f2937;--tx:#e5e7eb;--dim:#9ca3af;--ac:#00d4aa;}
  *{box-sizing:border-box} body{margin:0;background:var(--bg);color:var(--tx);font:14px/1.5 system-ui,-apple-system,sans-serif;padding:20px}
  .wrap{max-width:1200px;margin:0 auto}
  .top{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;margin-bottom:16px}
  .back-link{padding:6px 12px;border:1px solid var(--bd);border-radius:8px;text-decoration:none;font-weight:600}
  .banner{background:var(--card);border:1px solid var(--bd);border-left:4px solid ${regimeOverlay.color};border-radius:10px;padding:14px 18px;margin-bottom:16px;display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px}
  .k{font-size:11px;text-transform:uppercase;color:var(--dim);letter-spacing:.05em}
  .v{font-size:15px;font-weight:700;margin-top:2px}
  table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--bd);border-radius:10px;overflow:hidden}
  th,td{padding:10px 12px;border-bottom:1px solid var(--bd);text-align:left;vertical-align:top}
  th{font-size:12px;text-transform:uppercase;color:var(--dim);background:#0f1522}
  .num{text-align:right;font-variant-numeric:tabular-nums}
  .dim,.sub{color:var(--dim);font-size:12px}
  .stock-link{color:#fff;font-weight:700;text-decoration:none} .stock-link:hover{color:var(--ac)}
  .tags{margin-top:4px;display:flex;gap:4px;flex-wrap:wrap}
  .tag{font-size:11px;padding:1px 6px;border-radius:4px;font-weight:600}
  .tag-ok{background:rgba(34,197,94,.15);color:#22c55e}
  .tag-hi{background:rgba(0,212,170,.15);color:var(--ac)}
  .tag-warn{background:rgba(234,179,8,.15);color:#eab308}
  .tag-dim{background:rgba(156,163,175,.12);color:var(--dim)}
  .foot{margin-top:16px;color:var(--dim);font-size:12px}
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <div>
      <h1 style="margin:0;font-size:22px">Weekly Stock-Picking Strategy</h1>
      <div class="sub">Powered by Google Drive skill <code>indian-equity-stock-picker</code> · Updated ${esc(generatedAt)}${skillSynced ? ' · Skill synced' : ''}</div>
    </div>
    ${HUB_BACK_LINK}
  </div>
  <div class="banner">
    <div><div class="k">Stage 4 Regime</div><div class="v" style="color:${regimeOverlay.color}">${esc(regimeOverlay.label)}</div></div>
    <div><div class="k">Gross Exposure</div><div class="v">${esc(regimeOverlay.exposure)}</div></div>
    <div><div class="k">Factor Tilt</div><div class="v">${esc(regimeOverlay.tilt)}</div></div>
    <div><div class="k">Stage 1 Hygiene Gates</div><div class="v">${gates.passed} passed / ${gates.total} universe</div><div class="sub">${gates.surveillanceRejected} ASM/GSM · ${gates.liquidityRejected} &lt;₹5Cr ADTV · ${gates.vetoRejected} vetoed</div></div>
  </div>
  <table>
    <thead><tr>
      <th class="num">#</th><th>Stock &amp; Setup</th><th class="num">LTP</th>
      <th class="num">Weekly Score</th><th class="num">4-Factor Z (Q/V/M/LV)</th>
      <th class="num">2.5× ATR Stop</th><th class="num">Size% / ADTV</th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>
  <div class="foot">Quantitative research output only — not SEBI-registered investment advice. Sector cap: ≤${MAX_SECTOR_WT}%, max single stock: ≤${MAX_STOCK_WT}%.</div>
</div>
</body>
</html>`;
}

function main() {
  console.log('📅 Weekly Strategy — running 6-stage Indian Equity Stock Picker pipeline');
  const regime       = loadRegime();
  const macro        = loadMacro();
  const outcomes     = loadOutcomes();
  const surveillance = loadSurveillance();

  const { stocks } = buildFeatureMatrix();
  scoreUniverse(stocks, { regime, macro, outcomes });

  let surveillanceRejected = 0;
  let liquidityRejected    = 0;
  let vetoRejected         = 0;
  const passed = [];

  for (const s of stocks) {
    if (surveillance && isRestricted(surveillance, s.ticker)) {
      surveillanceRejected++;
      continue;
    }
    const adv = num(s.raw && s.raw.adv20);
    if (adv != null && adv < MIN_ADTV_RS) {
      liquidityRejected++;
      continue;
    }
    if (s.raw && s.raw.veto) {
      vetoRejected++;
      continue;
    }

    const zQuality  = meanZ(s.z, ['apexQuality', 'roe', 'earnAccel', 'epsGwth5Y']);
    const zValue    = meanZ(s.z, ['apexValue', 'fcfYield', 'pegInv']);
    const zMomentum = meanZ(s.z, ['ret126_21', 'riskAdjMom', 'rsRating']);
    const zLowVol   = meanZ(s.z, ['lowVol']);

    // SKILL.md Stage 2 Composite: 0.30*Q + 0.25*V + 0.30*M + 0.15*LV
    const skillComposite = 0.30 * zQuality + 0.25 * zValue + 0.30 * zMomentum + 0.15 * zLowVol;
    const stage2 = !!(s.raw && (s.raw.stage2 || (s.feat && s.feat.trendStack === 4)));
    const deliverySurge = !!(s.raw && s.raw.deliverySurge);

    // Blend skill 4-factor score (normalized ~0-100) with Best Picks master conviction
    const skillNorm = Math.max(0, Math.min(100, 50 + skillComposite * 15));
    const stageBonus = (stage2 ? 4 : 0) + (deliverySurge ? 3 : 0);
    const weeklyScore = +(0.5 * skillNorm + 0.5 * (s.master || 50) + stageBonus).toFixed(2);

    passed.push({
      ticker: s.ticker,
      name: s.name,
      sector: s.sector || 'Unknown',
      price: s.price,
      marketCap: s.marketCap,
      url: s.url || null,
      adtvCr: adv != null ? +(adv / 1e7).toFixed(2) : null,
      master: s.master || 0,
      winProb: s.winProb || 0,
      zQuality: +zQuality.toFixed(3),
      zValue: +zValue.toFixed(3),
      zMomentum: +zMomentum.toFixed(3),
      zLowVol: +zLowVol.toFixed(3),
      skillComposite: +skillComposite.toFixed(3),
      stage2,
      deliverySurge,
      weeklyScore,
      raw: s.raw,
    });
  }

  passed.sort((a, b) => b.weeklyScore - a.weeklyScore);
  const regimeOverlay = classifyRegime(regime, macro);
  const portfolio = buildWeeklyPortfolio(passed);

  const output = {
    generatedAt: new Date().toISOString(),
    skillSource: 'google-drive:1WYb84yTQUhN9gVcYDjbhutCTancYOUTzkOUu-IqyaBY',
    skillSynced: fs.existsSync(SKILL_MD),
    regimeOverlay,
    gates: {
      total: stocks.length,
      passed: passed.length,
      surveillanceRejected,
      liquidityRejected,
      vetoRejected,
    },
    sectorWeights: portfolio.sectorWeights,
    picks: portfolio.picks.map(({ raw, ...rest }) => rest),
  };

  if (!fs.existsSync(DOCS_DIR)) fs.mkdirSync(DOCS_DIR, { recursive: true });
  fs.writeFileSync(JSON_OUT, JSON.stringify(output, null, 2), 'utf8');
  fs.writeFileSync(HTML_OUT, buildHtml(output), 'utf8');

  console.log(`  Gates: ${passed.length}/${stocks.length} passed (${surveillanceRejected} ASM/GSM, ${liquidityRejected} <5Cr ADTV, ${vetoRejected} vetoed)`);
  console.log(`  Regime: ${regimeOverlay.label} -> ${regimeOverlay.exposure}`);
  console.log(`  Wrote ${JSON_OUT} (${portfolio.picks.length} portfolio picks) and ${HTML_OUT}`);
}

if (require.main === module) {
  try { main(); } catch (e) { console.error('weekly-strategy error:', e); process.exit(1); }
}

module.exports = { main };
