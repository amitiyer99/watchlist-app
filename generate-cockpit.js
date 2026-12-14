'use strict';

// ── Portfolio, Heat & Exit Cockpit ────────────────────────────────────────────
// Reads only local docs/ sidecars (zero network calls):
//   docs/trades-data.json       — open & closed trades
//   docs/live-prices.json       — latest prices + Nifty %
//   docs/regime.json            — Regime V2 (tier, riskScore, VIX)
//   docs/surveillance.json      — ASM / GSM / F&O ban risk flags
//   docs/earnings-calendar.json — upcoming earnings <= 7d
//   docs/bestpicks-tickers.json — sector fallback
//
// Output: docs/cockpit.html

const fs = require('fs');
const path = require('path');
const { HUB_BACK_LINK } = require('./lib/hub-nav');
const { fmtPrice, esc } = require('./lib/format');
const stockActions = require('./lib/stock-actions');
const { tickertapeUrl } = require('./lib/tickertape');
const { loadSurveillance, isRestricted } = require('./lib/surveillance');
const { loadSectorTrends, evaluateSectorWind } = require('./lib/sector-wind');

const OUTPUT_PATH = path.join(__dirname, 'docs', 'cockpit.html');

function loadJson(rel, fallback = null) {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, rel), 'utf8')); }
  catch { return fallback; }
}

function fmtInr(v) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  const n = Math.round(Number(v));
  return `${n < 0 ? '-' : ''}₹${Math.abs(n).toLocaleString('en-IN')}`;
}

function fmtPct(v, digits = 1) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  return `${n >= 0 ? '+' : ''}${n.toFixed(digits)}%`;
}

function renderHtml() {
  const tradesData = loadJson('docs/trades-data.json', { trades: [] });
  const livePrices = loadJson('docs/live-prices.json', {});
  const regime = loadJson('docs/regime.json', {});
  const earnData = loadJson('docs/earnings-calendar.json', {});
  const bestPicks = loadJson('docs/bestpicks-tickers.json', []);
  const surv = loadSurveillance();
  const sectorTrends = loadSectorTrends();

  const pricesMap = (livePrices && livePrices.prices) || {};
  const earnStocks = (earnData && earnData.stocks) || {};
  const sectorByTicker = new Map();
  for (const b of (Array.isArray(bestPicks) ? bestPicks : [])) {
    if (b && b.ticker && b.sector) sectorByTicker.set(b.ticker, b.sector);
  }

  const allTrades = Array.isArray(tradesData?.trades) ? tradesData.trades : [];
  const openTrades = allTrades.filter(t => t && t.symbol && !t.exitDate);
  const closedTrades = allTrades.filter(t => t && t.symbol && t.exitDate);

  let totalInvested = 0;
  let totalMarketVal = 0;
  let totalHeatRs = 0;
  let missingStops = 0;
  const sectorTotals = new Map();

  const openRows = openTrades.map(t => {
    const sym = String(t.symbol).toUpperCase();
    const qty = Number(t.qty) || 0;
    const entry = Number(t.price) || 0;
    const invested = Number(t.invested) || (qty * entry);
    const live = pricesMap[sym]?.p ?? entry;
    const mktVal = qty * live;
    const pnl = mktVal - invested;
    const pnlPct = invested > 0 ? (pnl / invested) * 100 : null;

    const stop = t.currentStop ?? t.initialStop ?? null;
    if (stop == null) missingStops++;
    const effStop = stop != null ? Number(stop) : entry * 0.92;
    const riskRs = Math.max(0, (live - effStop) * qty);
    const stopDistPct = (stop != null && live > 0) ? ((live - stop) / live) * 100 : null;
    const rMult = (t.initialStop != null && entry > t.initialStop)
      ? (live - entry) / (entry - t.initialStop)
      : null;

    totalInvested += invested;
    totalMarketVal += mktVal;
    totalHeatRs += riskRs;

    const sector = t.sector || sectorByTicker.get(sym) || 'Unknown';
    sectorTotals.set(sector, (sectorTotals.get(sector) || 0) + mktVal);
    const wind = evaluateSectorWind({ ticker: sym, sector }, sectorTrends);

    const flags = [];
    if (surv && isRestricted(surv, sym)) flags.push('<span class="pill neg">&#x26A0; ASM/GSM</span>');
    const e = earnStocks[sym];
    if (e && e.earningsWithin7d) flags.push(`<span class="pill warn">&#x26A0; EARN ${esc(e.nextEarningsDate || '≤7d')}</span>`);
    if (stop == null) flags.push('<span class="pill neg">NO STOP</span>');

    const href = tickertapeUrl(sym, { name: t.companyName || sym });
    const panel = [
      {
        title: '📋 Open Position',
        metrics: [
          { label: 'Entry', val: fmtPrice(entry), sub: t.date || '' },
          { label: 'Live', val: fmtPrice(live) },
          { label: 'P&L', val: `${fmtInr(pnl)} (${fmtPct(pnlPct)})`, cls: pnl >= 0 ? 'pos' : 'neg' },
          { label: 'Active Stop', val: stop != null ? fmtPrice(stop) : 'NOT SET', cls: stop == null ? 'neg' : '' },
          { label: 'R-Multiple', val: rMult != null ? `${rMult.toFixed(2)}R` : '—' },
          { label: 'Heat (to stop)', val: fmtInr(riskRs) },
        ],
      },
    ];
    const btns = stockActions.buttonsHtml({ ticker: sym, name: t.companyName || sym, price: live, sector, panel });

    return `<tr>
      <td>
        <div class="stk-cell"><a class="stock-link" href="${esc(href)}" target="_blank" rel="noopener"><strong>${esc(sym)}</strong></a>${btns}</div>
        <div class="sub">${esc(t.companyName || '')} · ${esc(t.signalSource || 'manual')}</div>
        ${flags.length ? `<div style="margin-top:3px">${flags.join(' ')}</div>` : ''}
      </td>
      <td>${esc(sector)}<div class="sub">${esc(wind.wind)} (${wind.score})</div></td>
      <td class="num">${qty.toLocaleString('en-IN')}<div class="sub">${esc(t.date || '')}</div></td>
      <td class="num">${fmtPrice(entry)}</td>
      <td class="num">${fmtPrice(live)}</td>
      <td class="num ${pnl >= 0 ? 'pos' : 'neg'}">${fmtInr(pnl)}<div class="sub">${fmtPct(pnlPct)}</div></td>
      <td class="num">${stop != null ? fmtPrice(stop) : '<span class="neg">None</span>'}<div class="sub">${stopDistPct != null ? stopDistPct.toFixed(1) + '% away' : '8% est heat'}</div></td>
      <td class="num">${rMult != null ? rMult.toFixed(2) + 'R' : '—'}</td>
    </tr>`;
  }).join('\n');

  const totalPnl = totalMarketVal - totalInvested;
  const totalPnlPct = totalInvested > 0 ? (totalPnl / totalInvested) * 100 : null;
  const heatPct = totalMarketVal > 0 ? (totalHeatRs / totalMarketVal) * 100 : 0;

  const sectorRows = [...sectorTotals.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([sec, val]) => {
      const pct = totalMarketVal > 0 ? (val / totalMarketVal) * 100 : 0;
      const warnCls = pct > 25 ? 'neg' : (pct > 18 ? 'warn' : 'pos');
      return `<tr>
        <td>${esc(sec)}</td>
        <td class="num">${fmtInr(val)}</td>
        <td class="num ${warnCls}">${pct.toFixed(1)}%</td>
        <td>${pct > 25 ? '<span class="pill neg">OVER 25% CAP</span>' : '<span class="pill pos">OK</span>'}</td>
      </tr>`;
    }).join('\n');

  const closedBySource = new Map();
  for (const c of closedTrades) {
    const src = c.signalSource || 'manual';
    const cur = closedBySource.get(src) || { n: 0, wins: 0, pnl: 0 };
    const p = Number(c.realizedPnL) || 0;
    cur.n++;
    if (p > 0) cur.wins++;
    cur.pnl += p;
    closedBySource.set(src, cur);
  }
  const attrRows = [...closedBySource.entries()].map(([src, s]) => `<tr>
    <td><strong>${esc(src)}</strong></td>
    <td class="num">${s.n}</td>
    <td class="num">${Math.round((s.wins / s.n) * 100)}%</td>
    <td class="num ${s.pnl >= 0 ? 'pos' : 'neg'}">${fmtInr(s.pnl)}</td>
  </tr>`).join('\n');

  const isBear = !!regime.isBearMarket;
  const tier = regime.regimeTier || (isBear ? 'RISK_OFF' : 'RISK_ON');
  const pricesTs = livePrices.ts ? new Date(livePrices.ts).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true }) : 'n/a';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Portfolio, Heat &amp; Exit Cockpit</title>
<style>
  :root {
    --bg: #0b1117; --card: #121a24; --border: #223042;
    --text: #e6edf3; --muted: #8b9bb0; --ac: #00d4aa;
    --pos: #22c55e; --neg: #ef4444; --warn: #eab308; --info: #38bdf8;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; }
  .wrap { max-width: 1220px; margin: 0 auto; padding: 20px 18px 48px; }
  header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 18px; }
  h1 { margin: 0; font-size: 1.5rem; }
  .meta { color: var(--muted); font-size: 0.85rem; }
  .back-link { display: inline-block; padding: 6px 12px; border: 1px solid var(--border); border-radius: 8px; text-decoration: none; font-size: 0.85rem; }
  .gate { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; margin-bottom: 18px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; margin-bottom: 18px; }
  .gate .card { margin-bottom: 0; }
  .label { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
  .big { font-size: 1.3rem; font-weight: 700; margin-top: 4px; }
  .pos { color: var(--pos); } .neg { color: var(--neg); } .warn { color: var(--warn); } .info { color: var(--info); }
  h2 { margin: 0 0 6px; font-size: 1.12rem; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
  .hint { color: var(--muted); font-size: 0.85rem; margin-bottom: 12px; }
  table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
  th, td { text-align: left; padding: 9px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { color: var(--muted); font-weight: 600; font-size: 0.78rem; text-transform: uppercase; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .sub { font-size: 0.76rem; color: var(--muted); }
  .pill { display: inline-block; padding: 2px 7px; border-radius: 999px; font-size: 0.72rem; border: 1px solid var(--border); color: var(--muted); }
  .pill.pos { border-color: rgba(34,197,94,.45); color: var(--pos); }
  .pill.neg { border-color: rgba(239,68,68,.45); color: var(--neg); }
  .pill.warn { border-color: rgba(234,179,8,.45); color: var(--warn); }
  .grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(460px, 1fr)); gap: 16px; }
  .empty { text-align: center; color: var(--muted); padding: 18px; }
  .stk-cell { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .stock-link { color: var(--text); text-decoration: none; }
  .stock-link:hover { color: var(--ac); text-decoration: underline; }
  @media (max-width: 640px) { .grid2 { grid-template-columns: 1fr; } }
  ${stockActions.css}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>Portfolio, Heat &amp; Exit Cockpit</h1>
      <div class="meta">Post-entry risk, stop proximity &amp; attribution · Live prices as of ${esc(pricesTs)} IST</div>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      ${HUB_BACK_LINK}
      <a href="action-desk.html" class="back-link" style="color:var(--ac)">Action Desk</a>
      <a href="trades.html" class="back-link" style="color:var(--pos)">Log / Edit Trades</a>
    </div>
  </header>

  <section class="gate">
    <div class="card">
      <div class="label">Market Regime (V2)</div>
      <div class="big ${isBear ? 'neg' : 'pos'}">${esc(tier)}</div>
      <div class="sub">Risk Score: ${regime.riskScore ?? '—'}/100 · VIX: ${regime.vixLevel ?? '—'} · Today ${fmtPct(livePrices.niftyChangePct, 2)}</div>
    </div>
    <div class="card">
      <div class="label">Open Market Value</div>
      <div class="big">${fmtInr(totalMarketVal)}</div>
      <div class="sub">Invested: ${fmtInr(totalInvested)} · ${openTrades.length} open position(s)</div>
    </div>
    <div class="card">
      <div class="label">Open Unrealized P&amp;L</div>
      <div class="big ${totalPnl >= 0 ? 'pos' : 'neg'}">${fmtInr(totalPnl)}</div>
      <div class="sub">${fmtPct(totalPnlPct)} across open book</div>
    </div>
    <div class="card">
      <div class="label">Total Portfolio Heat (to Stops)</div>
      <div class="big ${heatPct > 6 ? 'neg' : (heatPct > 3 ? 'warn' : 'pos')}">${fmtInr(totalHeatRs)} (${heatPct.toFixed(1)}%)</div>
      <div class="sub">${missingStops > 0 ? `<span class="neg">${missingStops} position(s) missing stop!</span>` : 'All open positions have stops'}</div>
    </div>
  </section>

  <section class="card" style="margin-top:18px">
    <h2><span>Open Positions &amp; Stop Monitor</span><span class="sub">Edit stops/exits in trades.html</span></h2>
    <div class="hint">Tracks live P&amp;L, active stop distance, R-multiple, sector wind, and ASM/earnings traps on what you already hold.</div>
    <div style="overflow-x:auto">
      <table>
        <thead>
          <tr><th>Stock</th><th>Sector / Wind</th><th class="num">Qty</th><th class="num">Entry</th><th class="num">Live</th><th class="num">P&amp;L</th><th class="num">Stop</th><th class="num">R</th></tr>
        </thead>
        <tbody>${openRows || '<tr><td colspan="8" class="empty">No open positions in docs/trades-data.json.</td></tr>'}</tbody>
      </table>
    </div>
  </section>

  <div class="grid2">
    <section class="card">
      <h2><span>Sector Concentration Guard</span></h2>
      <div class="hint">Keep any single sector &le;25% of open book to avoid correlated drawdowns.</div>
      <table>
        <thead><tr><th>Sector</th><th class="num">Exposure</th><th class="num">Share</th><th>Status</th></tr></thead>
        <tbody>${sectorRows || '<tr><td colspan="4" class="empty">No open positions.</td></tr>'}</tbody>
      </table>
    </section>

    <section class="card">
      <h2><span>Closed Trade Attribution</span></h2>
      <div class="hint">Realized P&amp;L grouped by signal source from docs/trades-data.json.</div>
      <table>
        <thead><tr><th>Signal Source</th><th class="num">Trades</th><th class="num">Win Rate</th><th class="num">Realized P&amp;L</th></tr></thead>
        <tbody>${attrRows || '<tr><td colspan="4" class="empty">No closed trades recorded yet.</td></tr>'}</tbody>
      </table>
    </section>
  </div>
</div>
${stockActions.bannerHtml}
${stockActions.modalHtml}
${stockActions.researchModalHtml}
<script>${stockActions.setupScript}</script>
<script>${stockActions.js}</script>
${stockActions.sectorWindScript}
</body>
</html>`;
}

function main() {
  const html = renderHtml();
  fs.writeFileSync(OUTPUT_PATH, html, 'utf8');
  console.log(`Wrote ${OUTPUT_PATH} (${(html.length / 1024).toFixed(1)} KB)`);
}

main();
