'use strict';

// Validate every entry in screener-outcomes.json against forward returns at
// 5 / 20 / 60 trading days, compute alpha vs Nifty, persist enriched rows back
// to the same file, and aggregate per-screener stats into docs/screener-stats.json.
//
// Idempotent: only fills in result snapshots that don't already exist and have
// matured (the snapshot horizon has passed).

const fs   = require('fs');
const path = require('path');
const { makeClient, history } = require('./lib/yahoo');   // history() uses chart(); .historical() is deprecated
const yf = makeClient();
const EX = require('./lib/exchange'); // exchange-aware Yahoo symbols (NSE .NS / BSE .BO)
const { saveOutcomes } = require('./lib/outcomes');

const OUTCOMES_PATH = path.join(__dirname, 'screener-outcomes.json');
const STATS_PATH    = path.join(__dirname, 'docs', 'screener-stats.json');
const BENCH         = '^NSEI';
const HORIZONS      = [5, 20, 60];

function tradingDaysBetween(from, to) {
  let cnt = 0;
  const d = new Date(from);
  while (d < to) {
    d.setDate(d.getDate() + 1);
    if (d.getDay() >= 1 && d.getDay() <= 5) cnt++;
  }
  return cnt;
}
function addTradingDays(from, n) {
  const d = new Date(from);
  let cnt = 0;
  while (cnt < n) { d.setDate(d.getDate() + 1); if (d.getDay() >= 1 && d.getDay() <= 5) cnt++; }
  return d;
}
function medianVal(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[m - 1] + s[m]) / 2 : s[m];
}
function num(v) { return typeof v === 'number' && !isNaN(v) ? v : null; }

async function fetchBars(ticker, fromDate) {
  // Pull 30 calendar days beyond the longest horizon so weekends don't truncate
  const p1 = new Date(fromDate.getTime() - 5 * 86400000);
  const p2 = new Date(Date.now() - 86400000);
  try {
    const rows = await history(yf, ticker, { period1: p1, period2: p2, interval: '1d' }, { fetchOptions: { signal: AbortSignal.timeout(15000) } });
    if (!rows || !rows.length) return null;
    // Use adjClose when available: a bonus/split inside the horizon otherwise
    // produces a wildly wrong forward return for that row.
    return rows
      .filter(r => (r.adjClose ?? r.close) != null)
      .map(r => ({ ...r, close: r.adjClose ?? r.close }))
      .sort((a, b) => new Date(a.date) - new Date(b.date));
  } catch (e) {
    console.warn(`  history failed ${ticker}: ${e.message}`);
    return null;
  }
}

// Conservative imputation for tickers whose history has permanently disappeared
// (delisted / suspended / renamed after a crash — precisely the worst outcomes).
// Silently skipping them censors the left tail and biases every measured alpha up.
const CENSOR_AFTER_FAILURES = 5;
const CENSOR_IMPUTED_RET = -25; // conservative loss assumption for vanished tickers

function priceOnOrAfter(bars, target) {
  for (const b of bars) {
    if (new Date(b.date) >= target) return { date: new Date(b.date).toISOString().slice(0, 10), close: b.close };
  }
  return null;
}

function priceAtOrBefore(bars, target) {
  let last = null;
  for (const b of bars) {
    if (new Date(b.date) <= target) last = b;
    else break;
  }
  return last ? { date: new Date(last.date).toISOString().slice(0, 10), close: last.close } : null;
}

async function main() {
  console.log('Validating screener outcomes...');
  if (!fs.existsSync(OUTCOMES_PATH)) { console.log('  No outcomes file yet — nothing to validate.'); return; }
  const data = JSON.parse(fs.readFileSync(OUTCOMES_PATH, 'utf8'));
  if (!data.rows || !data.rows.length) { console.log('  Outcomes file empty — nothing to validate.'); return; }
  console.log(`  ${data.rows.length} outcome rows`);

  const today = new Date();
  // Group rows by ticker so we minimize fetches; also figure earliest entry date per ticker.
  const byTicker = new Map();
  for (const row of data.rows) {
    if (!row.ticker) continue;
    if (!byTicker.has(row.ticker)) byTicker.set(row.ticker, []);
    byTicker.get(row.ticker).push(row);
  }

  // Filter to rows that need any horizon update
  const tickersNeeded = [];
  for (const [ticker, rows] of byTicker.entries()) {
    const needsUpdate = rows.some(r => {
      r.results = r.results || {};
      r.matured = r.matured || {};
      const entryDate = new Date(r.date);
      const horizonMissing = HORIZONS.some(h => {
        const matureDate = addTradingDays(entryDate, h);
        return matureDate <= today && !r.results[h + 'd'];
      });
      // Speed metrics (days-to-+5%, MFE/MAE): backfill any row whose 20d window
      // has started maturing but doesn't yet have a final speed snapshot.
      const speedMissing = !(r.speed && r.speed.final) && addTradingDays(entryDate, 1) <= today;
      return horizonMissing || speedMissing;
    });
    if (needsUpdate) tickersNeeded.push(ticker);
  }
  console.log(`  ${tickersNeeded.length} tickers need history fetch (${byTicker.size - tickersNeeded.length} fully validated already)`);
  if (!tickersNeeded.length) {
    writeStats(data);
    return;
  }

  // Fetch Nifty bars first (single fetch covering all entry dates)
  console.log(`  Fetching ${BENCH}...`);
  const earliestEntry = tickersNeeded
    .flatMap(t => byTicker.get(t))
    .reduce((acc, r) => { const d = new Date(r.date); return acc == null || d < acc ? d : acc; }, null);
  const niftyBars = await fetchBars(BENCH, earliestEntry || new Date(Date.now() - 365 * 86400000));
  if (!niftyBars) { console.warn('  Nifty fetch failed — alpha will be null.'); }

  // Now validate per ticker
  let validated = 0;
  data.fetchFailures = data.fetchFailures || {};
  // Tickers we could not price but which are still listed — a coverage gap, not a loss.
  const unresolved = new Set();
  const censoredTickers = new Set();
  // POSITIVE EVIDENCE ONLY before charging a loss.
  // First attempt used the exchange map as the oracle, which is wrong: that map records
  // SUCCESSFUL probes only, so a ticker's absence proves nothing about its listing. On the
  // live ledger that test would still have charged -25% to 148 tickers, including obviously
  // live companies (TANFACIND, ADCINDIA, JYOTIRES…) that Yahoo simply doesn't serve.
  // So imputation now requires an explicit delisted list. Nothing populates that file yet,
  // which means today NOTHING is imputed and every persistent failure is reported as an
  // unresolved coverage gap. That leaves survivorship bias untreated — a known, visible
  // under-statement — which is strictly better than inventing losses for live companies and
  // letting them set the learned weights.
  let delisted = new Set();
  try {
    const dl = JSON.parse(fs.readFileSync(path.join(__dirname, 'docs', 'delisted.json'), 'utf8'));
    delisted = new Set(Array.isArray(dl) ? dl : Object.keys(dl.tickers || dl));
  } catch { /* no list yet — impute nothing */ }

  for (let i = 0; i < tickersNeeded.length; i++) {
    const ticker = tickersNeeded[i];
    const rows = byTicker.get(ticker);
    const earliest = rows.reduce((acc, r) => { const d = new Date(r.date); return acc == null || d < acc ? d : acc; }, null);
    const bars = await fetchBars(EX.yahooSymbol(ticker), earliest);
    if (!bars) {
      // Survivorship guard: after N consecutive failed runs, impute a conservative
      // loss on matured horizons instead of silently dropping the ticker forever.
      data.fetchFailures[ticker] = (data.fetchFailures[ticker] || 0) + 1;
      // Distinguish "delisted" from "our data provider doesn't cover this ticker".
      // Repeated fetch failures were treated as death and charged a synthetic -25%,
      // but the names that actually trip this are live SME/microcaps Yahoo simply
      // doesn't carry — measured: 14% of Debate rows and 10% of Confluence rows were
      // imputed, which alone moved their median alpha from -0.52% to -2.59% and from
      // -1.40% to -2.84%, and those inflated losses then set the learned weights.
      // lib/exchange.js already probes .NS and .BO, so ask it before writing a loss.
      if (data.fetchFailures[ticker] >= CENSOR_AFTER_FAILURES && delisted.has(ticker)) {
        for (const r of rows) {
          r.results = r.results || {}; r.matured = r.matured || {};
          const entryDate = new Date(r.date);
          for (const h of HORIZONS) {
            const key = h + 'd';
            if (r.results[key]) continue;
            if (addTradingDays(entryDate, h) > today) continue;
            r.results[key] = {
              date: null, close: null,
              fwdRet: CENSOR_IMPUTED_RET, niftyRet: null, alpha: CENSOR_IMPUTED_RET,
              rMultiple: null, win: false, beatNifty: false, censored: true,
            };
            r.matured[key] = true;
            censoredTickers.add(ticker);
            validated++;
          }
        }
      } else if (data.fetchFailures[ticker] >= CENSOR_AFTER_FAILURES) {
        // Unfetchable but not on the delisted list: a data-coverage gap. Reported, never
        // charged. Add the ticker to docs/delisted.json if you confirm it really is gone.
        unresolved.add(ticker);
      }
      continue;
    }
    delete data.fetchFailures[ticker]; // recovered — reset the counter
    for (const r of rows) {
      r.results = r.results || {};
      r.matured = r.matured || {};
      const entryDate = new Date(r.date);
      const entryBar = priceOnOrAfter(bars, entryDate) || priceAtOrBefore(bars, entryDate);
      const realEntry = entryBar ? entryBar.close : num(r.entry);
      if (realEntry == null) continue;
      const niftyEntryBar = niftyBars ? (priceOnOrAfter(niftyBars, entryDate) || priceAtOrBefore(niftyBars, entryDate)) : null;
      const niftyEntry = niftyEntryBar ? niftyEntryBar.close : null;

      // ── Speed metrics: how FAST did this signal pay (or hurt)? ──────────────
      // Scan the first 20 trading bars after entry (adjClose basis, same as fwdRet):
      //   daysTo5pct — first bar (1-based) closing >= +5% from entry, null if never
      //   mfe20 / mae20 — max favorable / adverse excursion % within the window
      // final=true once the full 20-bar window is observable; until then it's
      // provisional and gets recomputed on later runs.
      if (!(r.speed && r.speed.final) && entryBar) {
        const entryTime = new Date(entryBar.date).getTime();
        const fwdBars = bars.filter(b => new Date(b.date).getTime() > entryTime).slice(0, 20);
        if (fwdBars.length) {
          let daysTo5 = null, mfe = -Infinity, mae = Infinity;
          fwdBars.forEach((b, bi) => {
            const ret = (b.close / realEntry - 1) * 100;
            if (daysTo5 == null && ret >= 5) daysTo5 = bi + 1;
            if (ret > mfe) mfe = ret;
            if (ret < mae) mae = ret;
          });
          r.speed = {
            daysTo5pct: daysTo5,
            mfe20: +mfe.toFixed(2),
            mae20: +mae.toFixed(2),
            barsSeen: fwdBars.length,
            final: fwdBars.length >= 20, // keep refining MFE/MAE until full window seen
          };
        }
      }

      for (const h of HORIZONS) {
        const key = h + 'd';
        if (r.results[key]) continue;
        const matureDate = addTradingDays(entryDate, h);
        if (matureDate > today) { r.matured[key] = false; continue; }
        const fwdBar = priceOnOrAfter(bars, matureDate);
        if (!fwdBar) continue;
        const fwdRet = +((fwdBar.close / realEntry - 1) * 100).toFixed(2);
        let niftyRet = null, alpha = null;
        if (niftyEntry && niftyBars) {
          const niftyFwd = priceOnOrAfter(niftyBars, matureDate);
          if (niftyFwd) {
            niftyRet = +((niftyFwd.close / niftyEntry - 1) * 100).toFixed(2);
            alpha = +(fwdRet - niftyRet).toFixed(2);
          }
        }
        // rMultiple must be computed on the SAME price basis as fwdBar.close, which
        // is adjClose (see fetchBars). r.entry/r.stop were recorded raw at signal
        // time — if a split/bonus occurred between then and now, mixing them with
        // an adjClose forward price silently produces a wildly wrong R-multiple.
        // Rescale both by the cumulative adjustment factor (realEntry/r.entry,
        // which is 1.0 when nothing has happened) before computing risk/reward.
        let rMultiple = null;
        if (num(r.entry) != null && num(r.stop) != null && r.entry > r.stop && r.entry > 0) {
          const adjFactor = realEntry / r.entry;
          const adjStop = r.stop * adjFactor;
          const risk = realEntry - adjStop;
          if (risk > 0) rMultiple = +((fwdBar.close - realEntry) / risk).toFixed(2);
        }
        r.results[key] = {
          date: fwdBar.date,
          close: fwdBar.close,
          fwdRet, niftyRet, alpha, rMultiple,
          win: fwdRet > 0,
          beatNifty: alpha != null ? alpha > 0 : null,
        };
        r.matured[key] = true;
        validated++;
      }
    }
    if ((i + 1) % 10 === 0) process.stdout.write(`  validated ${i + 1}/${tickersNeeded.length}\r`);
    // gentle pacing
    await new Promise(r => setTimeout(r, 250));
  }
  console.log(`\n  Filled ${validated} horizon snapshots.`);
  if (censoredTickers.size || unresolved.size) {
    // Two very different failures, deliberately reported apart: one is survivorship
    // (charge it), the other is a data-coverage gap (never charge it).
    if (censoredTickers.size) console.log(`  Censored (on docs/delisted.json — imputed ${CENSOR_IMPUTED_RET}%): ${censoredTickers.size} ticker(s): ${[...censoredTickers].slice(0, 8).join(', ')}${censoredTickers.size > 8 ? '…' : ''}`);
    if (unresolved.size) console.log(`  Unresolved (no price data, not confirmed delisted — NOT counted as a loss): ${unresolved.size} ticker(s): ${[...unresolved].slice(0, 8).join(', ')}${unresolved.size > 8 ? '…' : ''}`);
    if (unresolved.size) console.log(`    -> survivorship is under-stated by this many names. Confirm any that are genuinely delisted and list them in docs/delisted.json.`);
  }

  data.lastValidatedAt = new Date().toISOString();
  saveOutcomes(data);
  writeStats(data);
}

// Select non-overlapping episodes per (screener, signalType, ticker, horizon):
// a stock re-emitted daily creates rows whose forward windows overlap ~95% — they
// are nearly the same observation, so counting them all wildly inflates n (the
// old stats reported n≈1000 from ~22 days of one regime). Keep only the first
// row per ticker-episode, where a new episode starts once the previous window
// has fully matured.
function selectNonOverlapping(rows, horizonDays) {
  const sorted = [...rows].sort((a, b) => new Date(a.date) - new Date(b.date));
  const out = [];
  let nextOk = null;
  for (const r of sorted) {
    const d = new Date(r.date);
    if (nextOk == null || d >= nextOk) {
      out.push(r);
      nextOk = addTradingDays(d, horizonDays);
    }
  }
  return out;
}

function writeStats(data) {
  // Group rows by (screener|signalType|ticker) so we can dedupe overlapping episodes
  const groups = new Map();
  for (const r of data.rows) {
    if (!r.results || !r.ticker) continue;
    for (const sig of ['*', r.signalType]) {
      const gk = `${r.screener}|${sig}|${r.ticker}`;
      if (!groups.has(gk)) groups.set(gk, []);
      groups.get(gk).push(r);
    }
  }

  // Aggregate per (screener, signalType, horizon) over non-overlapping episodes only
  const buckets = new Map();
  for (const [gk, rows] of groups.entries()) {
    const [screener, signalType] = gk.split('|');
    for (const h of HORIZONS) {
      const key = `${screener}|${signalType}|${h}d`;
      const episodes = selectNonOverlapping(rows.filter(r => r.results[h + 'd']), h);
      if (!episodes.length) continue;
      if (!buckets.has(key)) buckets.set(key, { rets: [], alphas: [], rs: [], wins: 0, beats: 0, count: 0, rawCount: 0, dates: new Set(), censored: 0, days5: [], mfes: [], maes: [], reached5: 0, speedN: 0 });
      const b = buckets.get(key);
      b.rawCount += rows.filter(r => r.results[h + 'd']).length;
      for (const r of episodes) {
        const res = r.results[h + 'd'];
        // Censored rows are IMPUTED (a synthetic -25%), not observed. They are counted
        // for survivorship transparency but kept OUT of the return/alpha statistics,
        // because learn-weights sets every page's multiplier off this median — and
        // imputed losses were dragging Debate's median to -2.59% when the observed figure was
        // -0.52%, and Confluence's to -2.84% against an observed -1.40%, then discounting
        // both pages for losses that never happened.
        if (res.censored) { b.censored++; b.count++; b.dates.add(r.date); continue; }
        b.rets.push(res.fwdRet);
        if (res.alpha != null) b.alphas.push(res.alpha);
        if (res.rMultiple != null) b.rs.push(res.rMultiple);
        if (res.win) b.wins++;
        if (res.beatNifty) b.beats++;
        b.count++;
        b.dates.add(r.date);
        // Speed metrics only make sense per-episode on the 20d horizon bucket
        if (h === 20 && r.speed && r.speed.final) {
          b.speedN++;
          if (r.speed.daysTo5pct != null) { b.days5.push(r.speed.daysTo5pct); b.reached5++; }
          if (r.speed.mfe20 != null) b.mfes.push(r.speed.mfe20);
          if (r.speed.mae20 != null) b.maes.push(r.speed.mae20);
        }
      }
    }
  }

  const stats = [];
  for (const [key, b] of buckets.entries()) {
    const [screener, signalType, horizon] = key.split('|');
    stats.push({
      screener,
      signalType,
      horizon,
      count: b.count,              // non-overlapping episodes (the honest n)
      rawCount: b.rawCount,        // total rows incl. daily re-emissions (for reference)
      entryDates: b.dates.size,    // distinct entry dates — cross-sectional clustering unit
      censored: b.censored,        // imputed delisted/vanished tickers included above
      hitRate: b.count ? +((b.wins / b.count) * 100).toFixed(1) : null,
      beatNiftyRate: b.alphas.length ? +((b.beats / b.alphas.length) * 100).toFixed(1) : null,
      medianRet: medianVal(b.rets) != null ? +medianVal(b.rets).toFixed(2) : null,
      medianAlpha: medianVal(b.alphas) != null ? +medianVal(b.alphas).toFixed(2) : null,
      medianR: medianVal(b.rs) != null ? +medianVal(b.rs).toFixed(2) : null,
      // Speed (20d bucket only): how fast winners pay, and worst drawdown en route
      speedN: b.speedN || 0,
      reach5Rate: b.speedN ? +((b.reached5 / b.speedN) * 100).toFixed(1) : null, // % episodes hitting +5% within 20 bars
      medianDaysTo5: medianVal(b.days5) != null ? +medianVal(b.days5).toFixed(1) : null,
      medianMFE20: medianVal(b.mfes) != null ? +medianVal(b.mfes).toFixed(2) : null,
      medianMAE20: medianVal(b.maes) != null ? +medianVal(b.maes).toFixed(2) : null,
    });
  }
  stats.sort((a, b) => {
    if (a.screener !== b.screener) return a.screener.localeCompare(b.screener);
    if (a.signalType !== b.signalType) return a.signalType.localeCompare(b.signalType);
    return parseInt(a.horizon) - parseInt(b.horizon);
  });

  // Per-screener "best/worst" summary using 20d horizon (the workhorse comparison).
  // Long-horizon products overlay 60d when that bucket has ≥15 entry dates.
  const LONG_HORIZON = { multibagger: '60d', creamy: '60d' };
  const summary = {};
  for (const s of stats) {
    if (s.signalType !== '*' || s.horizon !== '20d') continue;
    // Require enough distinct entry dates before flagging: 22 days of one regime
    // is not evidence, however many rows it produced.
    const enoughDates = s.entryDates >= 15;
    summary[s.screener] = {
      count: s.count,
      entryDates: s.entryDates,
      flagHorizon: '20d',
      hitRate20d: s.hitRate,
      medianAlpha20d: s.medianAlpha,
      medianRet20d: s.medianRet,
      flag: !enoughDates ? 'INSUFFICIENT'
            : s.medianAlpha != null && s.medianAlpha < -2 ? 'DEMOTE'
            : s.medianAlpha != null && s.medianAlpha > 2 ? 'PROMOTE'
            : 'NEUTRAL',
    };
  }
  for (const s of stats) {
    const want = LONG_HORIZON[s.screener];
    if (!want || s.signalType !== '*' || s.horizon !== want) continue;
    if (s.entryDates < 15) continue;
    summary[s.screener] = {
      count: s.count,
      entryDates: s.entryDates,
      flagHorizon: want,
      hitRate20d: s.hitRate,
      medianAlpha20d: s.medianAlpha,
      medianRet20d: s.medianRet,
      flag: s.medianAlpha != null && s.medianAlpha < -2 ? 'DEMOTE'
            : s.medianAlpha != null && s.medianAlpha > 2 ? 'PROMOTE'
            : 'NEUTRAL',
    };
  }

  const out = {
    generatedAt: new Date().toISOString(),
    totalOutcomes: data.rows.length,
    summary,
    stats,
  };
  if (!fs.existsSync(path.dirname(STATS_PATH))) fs.mkdirSync(path.dirname(STATS_PATH), { recursive: true });
  fs.writeFileSync(STATS_PATH, JSON.stringify(out, null, 2));
  console.log(`  Wrote ${STATS_PATH} (${stats.length} buckets, ${Object.keys(summary).length} screener summaries)`);
}

if (require.main === module) {
  main().catch(e => { console.error('Error:', e); process.exit(1); });
}
module.exports = { main, writeStats };
