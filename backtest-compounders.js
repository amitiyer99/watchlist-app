'use strict';

// Historical hold-period test for Multibagger / compounder names.
// Uses current MBF sidecar buckets vs Nifty at 1Y / 2Y / 3Y lookbacks.
// Caveat: today's MBF includes 1Y momentum, so 1Y returns are partly circular;
// 2Y/3Y CAGRs are the more honest compounder test.
//
// Usage: node backtest-compounders.js [--max 120]
// Output: console + docs/compounder-backtest.json

const fs   = require('fs');
const path = require('path');
const { makeClient, history } = require('./lib/yahoo');
const EX = require('./lib/exchange');
const yf = makeClient();

const SIDECAR     = path.join(__dirname, 'docs', 'multibagger-tickers.json');
const CACHE_DIR   = path.join(__dirname, '.backtest-cache');
const REPORT_PATH = path.join(__dirname, 'docs', 'compounder-backtest.json');
const NIFTY       = '^NSEI';
const YEARS       = 3.2;
const BATCH       = 8;

function parseArgs() {
  let max = 150;
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === '--max' && process.argv[i + 1]) max = parseInt(process.argv[++i], 10) || max;
  }
  return { max };
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function cachePath(ticker) {
  return path.join(CACHE_DIR, `${String(ticker).replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
}

async function loadBars(ticker) {
  const cp = cachePath(ticker);
  try {
    if (fs.existsSync(cp)) {
      const cached = JSON.parse(fs.readFileSync(cp, 'utf8'));
      const ageH = cached.fetchedAt ? (Date.now() - new Date(cached.fetchedAt).getTime()) / 3.6e6 : 999;
      if (cached && Array.isArray(cached.bars) && cached.bars.length > 400 && ageH < 72) return cached.bars;
    }
  } catch { /* refetch */ }

  const p2 = new Date();
  const p1 = new Date(Date.now() - Math.round(YEARS * 365.25 + 40) * 86400000);
  let rows;
  try {
    const symbol = ticker.includes('^') ? ticker : EX.yahooSymbol(ticker);
    rows = await history(yf, symbol, { period1: p1, period2: p2, interval: '1d' });
  } catch (e) {
    console.warn(`  history failed ${ticker}: ${e.message}`);
    return null;
  }
  if (!rows || !rows.length) return null;
  const bars = rows
    .filter(r => (r.adjClose ?? r.close) != null)
    .sort((a, b) => new Date(a.date) - new Date(b.date))
    .map(r => ({
      date: new Date(r.date).toISOString().slice(0, 10),
      close: r.adjClose != null ? r.adjClose : r.close,
    }));
  try {
    if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(cp, JSON.stringify({ ticker, fetchedAt: new Date().toISOString(), bars }));
  } catch { /* ignore cache write */ }
  return bars;
}

function closeNDaysAgo(bars, tradingDays) {
  if (!bars || bars.length < tradingDays + 5) return null;
  const i = bars.length - 1 - tradingDays;
  if (i < 0) return null;
  const then = bars[i].close;
  const now  = bars[bars.length - 1].close;
  if (!then || !now) return null;
  return ((now / then) - 1) * 100;
}

function cagrFromDays(retPct, tradingDays) {
  if (retPct == null) return null;
  const years = tradingDays / 252;
  if (years <= 0) return null;
  const total = 1 + retPct / 100;
  if (total <= 0) return -100;
  return (Math.pow(total, 1 / years) - 1) * 100;
}

function median(arr) {
  const s = arr.filter(v => v != null && !isNaN(v)).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function mean(arr) {
  const s = arr.filter(v => v != null && !isNaN(v));
  if (!s.length) return null;
  return s.reduce((a, b) => a + b, 0) / s.length;
}

function hitRate(arr) {
  const s = arr.filter(v => v != null && !isNaN(v));
  if (!s.length) return null;
  return 100 * s.filter(v => v > 0).length / s.length;
}

function bucketOf(score) {
  if (score >= 75) return '75+';
  if (score >= 65) return '65-74';
  if (score >= 55) return '55-64';
  if (score >= 40) return '40-54';
  return '<40';
}

function summarize(label, rows, nifty) {
  const out = { label, n: rows.length };
  for (const h of [252, 504, 756]) {
    const rets = rows.map(r => r.ret[h]).filter(v => v != null);
    const alphas = rets.map((v, i) => {
      const nr = rows.filter(r => r.ret[h] != null)[i];
      return nr && nifty[h] != null ? v - nifty[h] : null;
    });
    const key = h === 252 ? '1y' : h === 504 ? '2y' : '3y';
    out[key] = {
      n: rets.length,
      medianRet: round1(median(rets)),
      meanRet: round1(mean(rets)),
      hitRate: round1(hitRate(rets)),
      medianAlpha: round1(median(alphas)),
      nifty: round1(nifty[h]),
    };
    if (h !== 252) {
      const cagrs = rets.map(v => cagrFromDays(v, h));
      out[key].medianCagr = round1(median(cagrs));
    }
  }
  return out;
}

function round1(v) { return v == null || isNaN(v) ? null : Math.round(v * 10) / 10; }

function idxOnOrBefore(bars, date) {
  if (!bars || !bars.length) return -1;
  let lo = 0, hi = bars.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].date <= date) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

function retAsOf(bars, tIdx, lookback, skip = 0) {
  const end = tIdx - skip;
  const start = end - lookback;
  if (end < 0 || start < 0) return null;
  const a = bars[end].close, b = bars[start].close;
  if (!b) return null;
  return ((a / b) - 1) * 100;
}

function fwdFrom(bars, tIdx, hold) {
  const j = tIdx + hold;
  if (tIdx < 0 || j >= (bars || []).length) return null;
  const a = bars[j].close, b = bars[tIdx].close;
  if (!b) return null;
  return ((a / b) - 1) * 100;
}

// Freeze momentum at T (6M return, no 1Y in the rank), hold 252 trading days forward.
// Sidecar membership is still today's universe (look-ahead on WHO is in the list);
// the ranking used to judge 1Y is not today's MBF score.
function walkForward(rows, niftyBars) {
  if (!niftyBars || niftyBars.length < 800) return null;
  const hold = 252;
  const freezeOffsets = [252, 378, 504];
  const last = niftyBars.length - 1;
  const freezes = [];
  for (const off of freezeOffsets) {
    const tIdxN = last - off;
    if (tIdxN < 130) continue;
    const asOf = niftyBars[tIdxN].date;
    const niftyFwd = fwdFrom(niftyBars, tIdxN, hold);
    const scored = [];
    for (const r of rows) {
      if (!r.bars) continue;
      const ti = idxOnOrBefore(r.bars, asOf);
      const mom = retAsOf(r.bars, ti, 126, 0);
      const fwd = fwdFrom(r.bars, ti, hold);
      if (mom == null || fwd == null) continue;
      scored.push({ ticker: r.ticker, mom, fwd, quality: r.qualityScore, mbf: r.score });
    }
    if (scored.length < 20) continue;
    scored.sort((a, b) => b.mom - a.mom);
    const nTop = Math.max(10, Math.round(scored.length * 0.25));
    const top = scored.slice(0, nTop);
    const byQ = scored.filter(s => s.quality != null).sort((a, b) => (b.quality || 0) - (a.quality || 0)).slice(0, nTop);
    const medFwd = (arr) => median(arr.map(x => x.fwd));
    const mTop = medFwd(top);
    const mQ = byQ.length ? medFwd(byQ) : null;
    freezes.push({
      asOf, nUniverse: scored.length, nTop,
      niftyFwd1y: round1(niftyFwd),
      topMomMedFwd1y: round1(mTop),
      topMomAlpha: round1(mTop != null && niftyFwd != null ? mTop - niftyFwd : null),
      topQualityMedFwd1y: round1(mQ),
      topQualityAlpha: round1(mQ != null && niftyFwd != null ? mQ - niftyFwd : null),
    });
  }
  return { method: 'momentum and quality rank as-of T, 252d hold; universe is today\'s sidecar', freezes };
}

async function main() {
  const { max } = parseArgs();
  if (!fs.existsSync(SIDECAR)) {
    console.error('Missing docs/multibagger-tickers.json — run npm run multibagger first (or pull from origin).');
    process.exit(1);
  }
  const all = JSON.parse(fs.readFileSync(SIDECAR, 'utf8'));
  const list = (Array.isArray(all) ? all : [])
    .filter(s => s && s.ticker && (s.score == null || s.score >= 40))
    .sort((a, b) => (b.score || 0) - (a.score || 0))
    .slice(0, max);

  console.log(`Compounder backtest — ${list.length} names from sidecar (score ≥ 40)`);
  console.log('Fetching Nifty...');
  const niftyBars = await loadBars(NIFTY);
  const nifty = {
    252: closeNDaysAgo(niftyBars, 252),
    504: closeNDaysAgo(niftyBars, 504),
    756: closeNDaysAgo(niftyBars, 756),
  };
  console.log(`  Nifty 1Y ${round1(nifty[252])}%  2Y ${round1(nifty[504])}%  3Y ${round1(nifty[756])}%`);

  const rows = [];
  for (let i = 0; i < list.length; i += BATCH) {
    const batch = list.slice(i, i + BATCH);
    const results = await Promise.all(batch.map(async s => {
      const bars = await loadBars(s.ticker);
      const ret = {
        252: closeNDaysAgo(bars, 252),
        504: closeNDaysAgo(bars, 504),
        756: closeNDaysAgo(bars, 756),
      };
      return {
        ticker: s.ticker,
        name: s.name,
        score: s.score,
        qualityScore: s.qualityScore,
        badges: (s.badges || []).map(b => b.label || b),
        bucket: bucketOf(s.score || 0),
        compounding: (s.badges || []).some(b => (b.label || b) === 'Compounding Machine'),
        bars,
        ret,
      };
    }));
    rows.push(...results);
    process.stdout.write(`  ${Math.min(i + BATCH, list.length)}/${list.length}\r`);
    if (i + BATCH < list.length) await sleep(120);
  }
  console.log(`  ${rows.length}/${list.length}       `);

  const groups = {
    'all 40+': rows,
    '75+': rows.filter(r => r.bucket === '75+'),
    '65-74': rows.filter(r => r.bucket === '65-74'),
    '55-64': rows.filter(r => r.bucket === '55-64'),
    '40-54': rows.filter(r => r.bucket === '40-54'),
    'Compounding Machine': rows.filter(r => r.compounding),
    'not Compounding Machine': rows.filter(r => !r.compounding),
  };

  const summaries = Object.entries(groups)
    .filter(([, g]) => g.length)
    .map(([label, g]) => summarize(label, g, nifty));

  console.log('\n=== Hold-period vs Nifty (median total return) ===');
  console.log('group'.padEnd(26) + 'n'.padStart(5) + '  1Y med   α     2Y med   α     3Y med   α    3Y CAGR');
  for (const s of summaries) {
    const a = s['1y'] || {}, b = s['2y'] || {}, c = s['3y'] || {};
    console.log(
      s.label.padEnd(26)
      + String(s.n).padStart(5)
      + `  ${fmt(a.medianRet)} ${fmt(a.medianAlpha)}  ${fmt(b.medianRet)} ${fmt(b.medianAlpha)}  ${fmt(c.medianRet)} ${fmt(c.medianAlpha)}  ${fmt(c.medianCagr)}`
    );
  }

  const wf = walkForward(rows, niftyBars);
  if (wf && wf.freezes.length) {
    console.log('\n=== Walk-forward (rank at T by 6M momentum / today\'s quality, hold 1Y) ===');
    for (const f of wf.freezes) {
      console.log(`  ${f.asOf}  mom-top α ${fmt(f.topMomAlpha)}  quality-top α ${fmt(f.topQualityAlpha)}  nifty ${fmt(f.niftyFwd1y)}  n=${f.nUniverse}`);
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    caveat: 'Lookback buckets still use today\'s MBF (1Y is circular). Prefer 2Y/3Y and the walkForward block (momentum frozen at T).',
    nifty,
    walkForward: wf,
    summaries,
    sample: rows.slice(0, 15).map(r => ({
      ticker: r.ticker, score: r.score, bucket: r.bucket,
      r1y: round1(r.ret[252]), r2y: round1(r.ret[504]), r3y: round1(r.ret[756]),
    })),
  };
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
  console.log(`\nWrote ${REPORT_PATH}`);
}

function fmt(v) {
  if (v == null) return '   n/a';
  const s = (v >= 0 ? '+' : '') + v.toFixed(1);
  return s.padStart(7);
}

main().catch(err => { console.error(err); process.exit(1); });
