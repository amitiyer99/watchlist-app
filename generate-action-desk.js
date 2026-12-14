'use strict';

// ── Action Desk · Focused Short-Term & Long-Term Execution Page ───────────────
// Pulls only from already-generated JSON sidecars in docs/ (zero network calls):
//   docs/regime.json              — market gate (Bull vs Bear sizing)
//   docs/live-prices.json         — latest prices + Nifty %
//   docs/triggers.json            — short-term trigger / armed setups (incl. Sniper flags)
//   docs/bestpicks-tickers.json   — calibrated winProb + master score + screener list
//   docs/compounder-cohort.json   — long-term compounder cohort
//   docs/trendingvalue-tickers.json — long-term value + quality picks
//   docs/investors-tickers.json   — marquee investor backing
//   docs/surveillance.json        — ASM / GSM / F&O ban risk flags
//   docs/earnings-calendar.json   — upcoming earnings within 7d risk flag
//   docs/score-lab.json           — live edge & entry-extension proof
//
// Output: docs/action-desk.html

const fs = require('fs');
const path = require('path');
const { HUB_BACK_LINK } = require('./lib/hub-nav');
const { fmtPrice, esc } = require('./lib/format');
const stockActions = require('./lib/stock-actions');
const { tickertapeUrl } = require('./lib/tickertape');
const { loadSurveillance, isRestricted } = require('./lib/surveillance');

const OUTPUT_PATH = path.join(__dirname, 'docs', 'action-desk.html');

function loadJson(rel, fallback = null) {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, rel), 'utf8')); }
  catch { return fallback; }
}

function fmtPct(v, digits = 1) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  return `${n >= 0 ? '+' : ''}${n.toFixed(digits)}%`;
}

function buildContextMaps() {
  const bestPicks = loadJson('docs/bestpicks-tickers.json', []);
  const bpMap = new Map();
  for (const b of (Array.isArray(bestPicks) ? bestPicks : [])) {
    if (b && b.ticker) bpMap.set(b.ticker, b);
  }

  const invData = loadJson('docs/investors-tickers.json', {});
  const invMap = new Map();
  for (const r of (Array.isArray(invData?.rows) ? invData.rows : [])) {
    if (r && r.ticker) invMap.set(r.ticker, r);
  }

  const surv = loadSurveillance();
  const survFresh = !!(surv && surv.ageHours != null && surv.ageHours <= 48);
  const asm = surv?.asm || {};
  const gsm = surv?.gsm || {};
  const fnoBan = new Set(Array.isArray(surv?.fnoBan) ? surv.fnoBan : []);

  const earnData = loadJson('docs/earnings-calendar.json', {});
  const earnStocks = earnData?.stocks || {};

  function isSurvRestricted(ticker) {
    return !!(surv && survFresh && isRestricted(surv, ticker));
  }

  function riskFlags(ticker) {
    const flags = [];
    if (asm[ticker]) flags.push({ label: 'ASM', title: 'On NSE ASM surveillance list' });
    if (gsm[ticker]) flags.push({ label: 'GSM', title: 'On NSE GSM surveillance list' });
    if (fnoBan.has(ticker)) flags.push({ label: 'F&O BAN', title: 'In NSE F&O ban' });
    const e = earnStocks[ticker];
    if (e && e.earningsWithin7d) {
      flags.push({ label: `EARN ${e.nextEarningsDate || '≤7d'}`, title: 'Earnings within 7 days — gap risk' });
    }
    return flags;
  }

  return { bestPicks, bpMap, invMap, riskFlags, isSurvRestricted };
}

function badgeHtmlFor(ticker, { bpMap, invMap, riskFlags }) {
  const parts = [];
  const bp = bpMap.get(ticker);
  if (bp && bp.master != null) {
    parts.push(`<span class="pill info" title="Best Picks Master Score">M:${Math.round(bp.master)}</span>`);
  }
  const inv = invMap.get(ticker);
  if (inv && inv.count) {
    parts.push(`<span class="pill pos" title="Held by ${inv.count} marquee investor(s)">&#x1F3C6; ${inv.count}</span>`);
  }
  for (const f of riskFlags(ticker)) {
    parts.push(`<span class="pill neg" title="${esc(f.title)}">&#x26A0; ${esc(f.label)}</span>`);
  }
  return parts.join(' ');
}

function pickShortTermSetups(triggersData, pricesMap, ctx) {
  const { bpMap, invMap, riskFlags, isSurvRestricted } = ctx;
  const liveList = (triggersData && Array.isArray(triggersData.triggers)) ? triggersData.triggers : [];
  const armedList = (triggersData && Array.isArray(triggersData.armed)) ? triggersData.armed : [];

  const combined = [
    ...liveList.map(r => ({ ...r, _kind: 'LIVE' })),
    ...armedList.map(r => ({ ...r, _kind: 'ARMED' })),
  ];

  const seen = new Set();
  const candidates = [];
  for (const r of combined) {
    if (!r || !r.ticker || seen.has(r.ticker)) continue;
    seen.add(r.ticker);
    if (isSurvRestricted && isSurvRestricted(r.ticker)) continue;

    const livePrice = pricesMap[r.ticker]?.p ?? r.price ?? r.eodPrice ?? null;
    const pivot = r.pivot ?? r.entry ?? null;
    const stop = r.stop ?? null;
    const target = r.target ?? null;
    if (!livePrice || !pivot || !stop || livePrice <= stop) continue;

    // Hard-block extended entries (> 2.5% above pivot)
    const pctAbovePivot = ((livePrice - pivot) / pivot) * 100;
    if (pctAbovePivot > 2.5) continue;

    const bp = bpMap.get(r.ticker) || null;
    const rr = r.rr ?? (target && pivot > stop ? +((target - pivot) / (pivot - stop)).toFixed(2) : null);
    const sniperRank = r.volSurgeConfirmed ? 2 : (r.breakoutValid ? 1 : 0);
    const screeners = Array.isArray(bp?.screeners) ? bp.screeners : [];

    candidates.push({
      ticker: r.ticker,
      name: r.name || bp?.name || r.ticker,
      sector: r.sector || bp?.sector || '',
      url: r.url || bp?.url || null,
      kind: r._kind,
      state: r.state || r._kind,
      sniperRank,
      sniperLabel: r.volSurgeConfirmed ? 'VOL SURGE' : (r.breakoutValid ? 'VALID BREAKOUT' : null),
      price: livePrice,
      entry: r.entry ?? pivot,
      pivot,
      stop,
      target,
      rr,
      pctAbovePivot,
      stage2: !!r.stage2,
      inWatchlist: !!r.inWatchlist,
      winProb: bp?.winProb ?? null,
      master: bp?.master ?? null,
      conviction: bp?.conviction ?? r.score ?? null,
      screeners,
      marquee: invMap.get(r.ticker) || null,
      risks: riskFlags(r.ticker),
    });
  }

  candidates.sort((a, b) => {
    if (a.sniperRank !== b.sniperRank) return b.sniperRank - a.sniperRank;
    if (a.kind !== b.kind) return a.kind === 'LIVE' ? -1 : 1;
    if (a.stage2 !== b.stage2) return a.stage2 ? -1 : 1;
    const wpA = a.winProb ?? 0;
    const wpB = b.winProb ?? 0;
    if (wpA !== wpB) return wpB - wpA;
    const mA = a.master ?? 0;
    const mB = b.master ?? 0;
    if (mA !== mB) return mB - mA;
    if (a.screeners.length !== b.screeners.length) return b.screeners.length - a.screeners.length;
    return (b.rr ?? 0) - (a.rr ?? 0);
  });

  return candidates.slice(0, 5);
}

function pickLongTermCompounders(cohortData, pricesMap, ctx) {
  const { bpMap } = ctx;
  const members = Object.values((cohortData && cohortData.members) || {});
  const out = [];
  for (const m of members) {
    if (!m || !m.ticker || m.stillQualifies === false) continue;
    const entry = m.entryPrice ?? m.entry ?? null;
    const live = pricesMap[m.ticker]?.p ?? entry;
    const chgFromEntry = (entry && live) ? ((live - entry) / entry) * 100 : null;
    const bp = bpMap.get(m.ticker);
    out.push({
      ticker: m.ticker,
      name: m.name || m.ticker,
      sector: m.sector || '',
      addedOn: m.addedOn || '',
      entry,
      live,
      chgFromEntry,
      mbf: m.mbfAtEntry ?? null,
      inZone: chgFromEntry != null && chgFromEntry <= 5,
      master: bp?.master ?? 0,
    });
  }
  out.sort((a, b) => {
    if (a.inZone !== b.inZone) return a.inZone ? -1 : 1;
    if (a.master !== b.master) return b.master - a.master;
    return (a.chgFromEntry ?? 999) - (b.chgFromEntry ?? 999);
  });
  return out.slice(0, 8);
}

function pickTrendingValue(tvList, pricesMap) {
  const rows = Array.isArray(tvList) ? tvList : [];
  return rows.slice(0, 8).map(r => ({
    ticker: r.ticker,
    name: r.name || r.ticker,
    sector: r.sector || '',
    rank: r.rank ?? null,
    url: r.url || null,
    price: pricesMap[r.ticker]?.p ?? r.price ?? null,
    composite: r.composite ?? null,
    roe: r.roe ?? null,
    roce: r.roce ?? null,
    ret6M: r.ret6M ?? null,
  }));
}

function renderHtml() {
  const regime = loadJson('docs/regime.json', {});
  const livePrices = loadJson('docs/live-prices.json', {});
  const triggers = loadJson('docs/triggers.json', {});
  const cohort = loadJson('docs/compounder-cohort.json', {});
  const tvList = loadJson('docs/trendingvalue-tickers.json', []);
  const scoreLab = loadJson('docs/score-lab.json', {});
  const ctx = buildContextMaps();

  const pricesMap = (livePrices && livePrices.prices) || {};
  const isBear = !!regime.isBearMarket;
  const niftyChg = livePrices.niftyChangePct;
  const pricesTs = livePrices.ts ? new Date(livePrices.ts).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true }) : 'n/a';

  const shortTerm = pickShortTermSetups(triggers, pricesMap, ctx);
  const shortTermSet = new Set(shortTerm.map(s => s.ticker));
  const compounders = pickLongTermCompounders(cohort, pricesMap, ctx);
  const valuePicks = pickTrendingValue(tvList, pricesMap);

  const armedTickers = new Set([
    ...((triggers?.triggers || []).map(x => x.ticker)),
    ...((triggers?.armed || []).map(x => x.ticker)),
  ]);
  const topBestPicks = ctx.bestPicks.slice(0, 5).map(b => {
    const status = shortTermSet.has(b.ticker)
      ? '<span class="pill pos">IN TOP 5</span>'
      : (armedTickers.has(b.ticker) ? '<span class="pill warn">ARMED / EXT</span>' : '<span class="pill">NO TRIGGER</span>');
    const href = tickertapeUrl(b.ticker, { name: b.name, url: b.url });
    return `<span class="scr-chip"><a class="stock-link" href="${esc(href)}" target="_blank" rel="noopener"><strong>${esc(b.ticker)}</strong></a> <span class="sub">M:${Math.round(b.master || 0)}</span> ${status}</span>`;
  }).join(' ');

  const extBuckets = Array.isArray(scoreLab.globalExtension) ? scoreLab.globalExtension : [];
  const screeners = scoreLab.screeners || {};
  const tvLab = screeners.trendingvalue || {};
  const tvDemote = tvLab.medianAlpha != null && tvLab.medianAlpha < 0;

  const shortTermRows = shortTerm.length ? shortTerm.map(s => {
    const riskPerShare = Math.max(0.01, s.entry - s.stop);
    const zoneCls = s.pctAbovePivot <= 0 ? 'pos' : 'warn';
    const zoneTxt = s.pctAbovePivot <= 0 ? `${s.pctAbovePivot.toFixed(1)}% (below)` : `+${s.pctAbovePivot.toFixed(1)}% (at pivot)`;
    const kindBadge = s.kind === 'LIVE'
      ? '<span class="pill pos">LIVE</span>'
      : '<span class="pill">ARMED</span>';
    const sniperBadge = s.sniperLabel ? ` <span class="pill pos">&#x1F3AF; ${esc(s.sniperLabel)}</span>` : '';
    const scrList = s.screeners.length ? `<div class="sub">${esc(s.screeners.join(' + '))}</div>` : '';
    const extraBadges = badgeHtmlFor(s.ticker, ctx);
    const href = tickertapeUrl(s.ticker, { name: s.name, url: s.url });
    const panel = [
      {
        title: '⚡ Short-Term Swing Plan',
        metrics: [
          { label: 'Status', val: s.sniperLabel ? `${s.kind} · ${s.sniperLabel}` : s.kind, cls: s.kind === 'LIVE' ? 'pos' : '' },
          { label: 'Live', val: fmtPrice(s.price) },
          { label: 'Entry / Pivot', val: fmtPrice(s.entry), sub: zoneTxt },
          { label: 'Stop', val: fmtPrice(s.stop), cls: 'neg' },
          { label: 'Target', val: s.target ? fmtPrice(s.target) : '—', cls: 'pos' },
          { label: 'R:R', val: s.rr != null ? s.rr.toFixed(2) + 'R' : '—', cls: (s.rr || 0) >= 2 ? 'pos' : '' },
          { label: 'Master / WinProb', val: `${s.master != null ? Math.round(s.master) : '—'} / ${s.winProb != null ? Math.round(s.winProb * 100) + '%' : '—'}` },
        ],
      },
    ];
    const btns = stockActions.buttonsHtml({ ticker: s.ticker, name: s.name, price: s.price || 0, sector: s.sector, panel });
    return `<tr data-entry="${s.entry.toFixed(2)}" data-stop="${s.stop.toFixed(2)}" data-risk="${riskPerShare.toFixed(2)}">
      <td>
        <div class="stk-cell"><a class="stock-link" href="${esc(href)}" target="_blank" rel="noopener"><strong>${esc(s.ticker)}</strong></a>${btns}</div>
        <div class="sub">${esc(s.name)}</div>
        ${scrList}
        ${extraBadges ? `<div style="margin-top:3px">${extraBadges}</div>` : ''}
      </td>
      <td>${kindBadge}${sniperBadge}${s.stage2 ? ' <span class="pill info">Stage 2</span>' : ''}</td>
      <td class="num">${fmtPrice(s.price)}</td>
      <td class="num">${fmtPrice(s.entry)}<div class="sub ${zoneCls}">${zoneTxt}</div></td>
      <td class="num neg">${fmtPrice(s.stop)}</td>
      <td class="num pos">${s.target ? fmtPrice(s.target) : '—'}</td>
      <td class="num">${s.rr != null ? s.rr.toFixed(2) + 'R' : '—'}</td>
      <td class="num">${s.master != null ? Math.round(s.master) : '—'}<div class="sub">${s.winProb != null ? Math.round(s.winProb * 100) + '% wp' : ''}</div></td>
      <td class="num qty-cell"><strong>—</strong><div class="sub val-cell"></div></td>
    </tr>`;
  }).join('\n') : '<tr><td colspan="9" class="empty">No non-extended at/below-pivot setups right now. Cash is a position.</td></tr>';

  const compRows = compounders.length ? compounders.map(c => {
    const chgCls = c.chgFromEntry == null ? '' : (c.chgFromEntry <= 5 ? 'pos' : 'warn');
    const tag = c.inZone ? '<span class="pill pos">ACCUMULATE</span>' : '<span class="pill">HOLD / WAIT</span>';
    const extraBadges = badgeHtmlFor(c.ticker, ctx);
    const href = tickertapeUrl(c.ticker, { name: c.name });
    const panel = [
      {
        title: '🏦 Compounder Cohort',
        metrics: [
          { label: 'Live', val: fmtPrice(c.live) },
          { label: 'Cohort Entry', val: fmtPrice(c.entry), sub: c.addedOn || '' },
          { label: 'vs Entry', val: fmtPct(c.chgFromEntry), cls: chgCls },
          { label: 'Action', val: c.inZone ? 'ACCUMULATE' : 'HOLD / WAIT', cls: c.inZone ? 'pos' : '' },
        ],
      },
    ];
    const btns = stockActions.buttonsHtml({ ticker: c.ticker, name: c.name, price: c.live || 0, sector: c.sector, panel });
    return `<tr>
      <td>
        <div class="stk-cell"><a class="stock-link" href="${esc(href)}" target="_blank" rel="noopener"><strong>${esc(c.ticker)}</strong></a>${btns}</div>
        <div class="sub">${esc(c.name)}</div>
        ${extraBadges ? `<div style="margin-top:3px">${extraBadges}</div>` : ''}
      </td>
      <td>${esc(c.sector || '—')}</td>
      <td class="num">${fmtPrice(c.live)}</td>
      <td class="num">${fmtPrice(c.entry)}</td>
      <td class="num ${chgCls}">${fmtPct(c.chgFromEntry)}</td>
      <td>${tag}</td>
    </tr>`;
  }).join('\n') : '<tr><td colspan="6" class="empty">No active compounder cohort members found.</td></tr>';

  const tvRows = valuePicks.length ? valuePicks.map(v => {
    const extraBadges = badgeHtmlFor(v.ticker, ctx);
    const href = tickertapeUrl(v.ticker, { name: v.name, url: v.url });
    const panel = [
      {
        title: '💎 Trending Value',
        metrics: [
          { label: 'Live', val: fmtPrice(v.price) },
          { label: 'Rank', val: v.rank != null ? '#' + v.rank : '—' },
          { label: 'ROCE', val: v.roce != null ? v.roce.toFixed(1) + '%' : '—' },
          { label: 'ROE', val: v.roe != null ? v.roe.toFixed(1) + '%' : '—' },
          { label: '6M Ret', val: fmtPct(v.ret6M) },
        ],
      },
    ];
    const btns = stockActions.buttonsHtml({ ticker: v.ticker, name: v.name, price: v.price || 0, sector: v.sector, panel });
    return `<tr>
      <td>
        <div class="stk-cell"><a class="stock-link" href="${esc(href)}" target="_blank" rel="noopener"><strong>${esc(v.ticker)}</strong></a>${btns}</div>
        <div class="sub">${esc(v.name)}</div>
        ${extraBadges ? `<div style="margin-top:3px">${extraBadges}</div>` : ''}
      </td>
      <td>${esc(v.sector || '—')}</td>
      <td class="num">${fmtPrice(v.price)}</td>
      <td class="num">${v.roce != null ? v.roce.toFixed(1) + '%' : '—'}</td>
      <td class="num">${v.roe != null ? v.roe.toFixed(1) + '%' : '—'}</td>
      <td class="num">${fmtPct(v.ret6M)}</td>
    </tr>`;
  }).join('\n') : '<tr><td colspan="6" class="empty">No Trending Value picks loaded.</td></tr>';

  const extRows = extBuckets.map(b => {
    const cls = b.medianAlpha > 0 ? 'pos' : (b.medianAlpha < -1 ? 'neg' : '');
    return `<tr>
      <td>${esc(b.bucket)}</td>
      <td class="num">${b.n}</td>
      <td class="num ${cls}">${b.medianAlpha >= 0 ? '+' : ''}${b.medianAlpha}%</td>
      <td class="num">${b.beatRate}%</td>
    </tr>`;
  }).join('\n');

  const scrSummary = Object.entries(screeners).map(([k, v]) => {
    const verdict = v.verdict || '—';
    const cls = verdict === 'PREDICTIVE' ? 'pos' : (verdict === 'INVERTED' ? 'neg' : 'warn');
    return `<span class="scr-chip"><strong>${esc(k)}</strong> <span class="${cls}">${esc(verdict)}</span></span>`;
  }).join(' ');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Action Desk — Focused Execution Plan</title>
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
  .gate { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; margin-bottom: 20px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; margin-bottom: 18px; }
  .gate .card { margin-bottom: 0; }
  .label { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
  .big { font-size: 1.35rem; font-weight: 700; margin-top: 4px; }
  .pos { color: var(--pos); } .neg { color: var(--neg); } .warn { color: var(--warn); } .info { color: var(--info); }
  h2 { margin: 0 0 6px; font-size: 1.12rem; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
  .hint { color: var(--muted); font-size: 0.85rem; margin-bottom: 12px; }
  .sizer { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; background: #0e1620; border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; margin-bottom: 12px; font-size: 0.85rem; }
  .sizer label { display: flex; align-items: center; gap: 6px; color: var(--muted); }
  .sizer input { width: 110px; background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 5px 8px; font-size: 0.9rem; }
  table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
  th, td { text-align: left; padding: 9px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { color: var(--muted); font-weight: 600; font-size: 0.78rem; text-transform: uppercase; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .sub { font-size: 0.76rem; color: var(--muted); }
  .pill { display: inline-block; padding: 2px 7px; border-radius: 999px; font-size: 0.72rem; border: 1px solid var(--border); color: var(--muted); }
  .pill.pos { border-color: rgba(34,197,94,.45); color: var(--pos); }
  .pill.neg { border-color: rgba(239,68,68,.45); color: var(--neg); }
  .pill.warn { border-color: rgba(234,179,8,.45); color: var(--warn); }
  .pill.info { border-color: rgba(56,189,248,.45); color: var(--info); }
  .grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(460px, 1fr)); gap: 16px; }
  .checklist { display: flex; flex-wrap: wrap; gap: 16px; margin-top: 8px; font-size: 0.88rem; }
  .checklist label { display: flex; align-items: center; gap: 6px; cursor: pointer; }
  .scr-chips { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
  .scr-chip { background: #0e1620; border: 1px solid var(--border); border-radius: 6px; padding: 4px 8px; font-size: 0.78rem; }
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
      <h1>Action Desk</h1>
      <div class="meta">Focused short-term &amp; long-term execution · Live prices as of ${esc(pricesTs)} IST</div>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      ${HUB_BACK_LINK}
      <a href="cockpit.html" class="back-link" style="color:var(--pos)">Portfolio Cockpit</a>
      <a href="playbook.html" class="back-link" style="color:var(--warn)">Playbook Guide</a>
      <a href="bestpicks.html" class="back-link" style="color:var(--text)">Best Picks</a>
    </div>
  </header>

  <!-- 1. MARKET GATE -->
  <section class="gate">
    <div class="card">
      <div class="label">1. Market Regime Gate</div>
      <div class="big ${isBear ? 'neg' : 'pos'}">${isBear ? 'BEAR — HALF SIZE / CASH' : 'BULL — NORMAL SIZE'}</div>
      <div class="sub">Nifty ${fmtPrice(regime.price)} vs 26EMA ${fmtPrice(regime.ema26)} · 22D ${fmtPct(regime.ret22D)} · Today ${fmtPct(niftyChg, 2)}</div>
    </div>
    <div class="card">
      <div class="label">2. Capital Split Rule</div>
      <div class="big info">70% Core · 30% Swing</div>
      <div class="sub">Keep long-term compounders separate from short-term swing trades.</div>
    </div>
    <div class="card">
      <div class="label">3. Pre-Trade Checklist</div>
      <div class="checklist">
        <label><input type="checkbox" id="chk1"> Regime OK</label>
        <label><input type="checkbox" id="chk2"> Not extended (&le;2.5%)</label>
        <label><input type="checkbox" id="chk3"> Stop &amp; size set</label>
      </div>
    </div>
  </section>

  <!-- 2. SHORT-TERM A+ SETUPS -->
  <section class="card" style="margin-top:18px">
    <h2>
      <span>Short-Term Swing Setups (Top 5 · Non-Extended Only)</span>
      <span class="sub">Ranked: Sniper &rarr; Live &rarr; Stage 2 &rarr; WinProb &rarr; Master &rarr; Screener Overlap</span>
    </h2>
    <div class="hint">Chasing 5–10%+ extended moves has negative alpha. Only at-pivot / below-pivot (&le;2.5%) setups appear here; <strong>ARMED</strong> means wait for pivot break.</div>
    <div class="sizer">
      <label>Swing Capital (&#8377;): <input type="number" id="capInput" value="500000" step="25000" min="10000"></label>
      <label>Risk per Trade (%): <input type="number" id="riskInput" value="1.0" step="0.25" min="0.25" max="5"></label>
      <span class="sub" id="riskBudgetText">Max loss per trade: &#8377;5,000</span>
    </div>
    <div style="overflow-x:auto">
      <table id="shortTermTable">
        <thead>
          <tr>
            <th>Stock</th><th>Status</th><th class="num">Live</th><th class="num">Entry / Pivot</th>
            <th class="num">Stop</th><th class="num">Target</th><th class="num">R:R</th>
            <th class="num">Master</th><th class="num">Qty (Pos &#8377;)</th>
          </tr>
        </thead>
        <tbody>${shortTermRows}</tbody>
      </table>
    </div>
    <div style="margin-top:12px">
      <div class="label">Top 5 Overall Best Picks (Entry Readiness Check)</div>
      <div class="scr-chips">${topBestPicks || '<span class="sub">No Best Picks loaded.</span>'}</div>
    </div>
  </section>

  <!-- 3. LONG-TERM CORE -->
  <div class="grid2">
    <section class="card">
      <h2><span>Long-Term Compounders (Core Cohort)</span></h2>
      <div class="hint">Sorted by pullback (&le;+5% vs entry) and Best Picks Master Score.</div>
      <div style="overflow-x:auto">
        <table>
          <thead>
            <tr><th>Stock</th><th>Sector</th><th class="num">Live</th><th class="num">Cohort Entry</th><th class="num">vs Entry</th><th>Action</th></tr>
          </thead>
          <tbody>${compRows}</tbody>
        </table>
      </div>
    </section>

    <section class="card">
      <h2>
        <span>Trending Value (Quality + Valuation)</span>
        ${tvDemote ? `<span class="pill neg" title="20d ledger median alpha is negative — treat as research shortlist only">&#x26A0; DEMOTE (${tvLab.medianAlpha}% &alpha;)</span>` : ''}
      </h2>
      <div class="hint">${tvDemote ? '<strong>Research shortlist only:</strong> 20d ledger shows negative median alpha vs Nifty. Cross-check quality &amp; timing before buying.' : 'High-ROCE / ROE names ranked by composite value + momentum.'}</div>
      <div style="overflow-x:auto">
        <table>
          <thead>
            <tr><th>Stock</th><th>Sector</th><th class="num">Live</th><th class="num">ROCE</th><th class="num">ROE</th><th class="num">6M Ret</th></tr>
          </thead>
          <tbody>${tvRows}</tbody>
        </table>
      </div>
    </section>
  </div>

  <!-- 4. EDGE & DISCIPLINE -->
  <section class="card">
    <h2><span>Edge &amp; Discipline Proof (from Score Lab)</span></h2>
    <div class="hint">Why we filter out extended entries and don't blindly follow inverted raw scores:</div>
    <div class="grid2">
      <div style="overflow-x:auto">
        <table>
          <thead><tr><th>Entry Extension vs Pivot</th><th class="num">Episodes</th><th class="num">Med Alpha</th><th class="num">Beat Nifty</th></tr></thead>
          <tbody>${extRows || '<tr><td colspan="4" class="empty">Run score-lab.js to populate.</td></tr>'}</tbody>
        </table>
      </div>
      <div>
        <div class="label">Screener Score Ordering Verdict</div>
        <div class="scr-chips">${scrSummary || '<span class="sub">No score-lab data</span>'}</div>
      </div>
    </div>
  </section>
</div>

<script>
(function() {
  const capEl = document.getElementById('capInput');
  const riskEl = document.getElementById('riskInput');
  const budgetEl = document.getElementById('riskBudgetText');
  const savedCap = localStorage.getItem('ad_cap');
  const savedRisk = localStorage.getItem('ad_risk');
  if (savedCap) capEl.value = savedCap;
  if (savedRisk) riskEl.value = savedRisk;

  function recalc() {
    const cap = Math.max(0, Number(capEl.value) || 0);
    const riskPct = Math.max(0, Number(riskEl.value) || 0);
    localStorage.setItem('ad_cap', cap);
    localStorage.setItem('ad_risk', riskPct);
    const riskRs = cap * (riskPct / 100);
    budgetEl.textContent = 'Max loss per trade: ₹' + Math.round(riskRs).toLocaleString('en-IN');

    document.querySelectorAll('#shortTermTable tbody tr[data-risk]').forEach(tr => {
      const riskPerShare = Number(tr.dataset.risk);
      const entry = Number(tr.dataset.entry);
      const qtyCell = tr.querySelector('.qty-cell strong');
      const valCell = tr.querySelector('.val-cell');
      if (!riskPerShare || riskPerShare <= 0) return;
      const qty = Math.floor(riskRs / riskPerShare);
      const posVal = qty * entry;
      qtyCell.textContent = qty.toLocaleString('en-IN') + ' sh';
      valCell.textContent = '₹' + Math.round(posVal).toLocaleString('en-IN');
    });
  }

  capEl.addEventListener('input', recalc);
  riskEl.addEventListener('input', recalc);
  recalc();
})();
</script>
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
