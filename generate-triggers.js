'use strict';

const { HUB_NAV_LINK } = require('./lib/hub-nav');
const stockActions = require('./lib/stock-actions');

// Right-Time Trigger Layer.
//
// Inputs:
//   - docs/regime.json          (bear/bull gate from lib/regime.js)
//   - docs/breakout2-data.json  (primary: pivot, atr14, volSurgeConfirmed, breakoutValid…)
//   - docs/apex-tickers.json    (APEX BUY/BUILD anchor + sector/name fallback)
//   - docs/live-prices.json     (intraday quote for live triggers)
//   - docs/multibagger-tickers.json (optional MBF score)
//   - docs/confluence-data.json / *-tickers.json (optional)
//   - ticker-urls.json          (URL lookup)
//
// Output:
//   - docs/triggers.json   (machine-readable trigger feed used by monitor.js + UIs)
//   - docs/triggers.html   (timestamped, sized, gated entries)
//   - screener-outcomes.json append (signalSource = 'triggers')

const fs   = require('fs');
const path = require('path');
const { loadRegime } = require('./lib/regime');
const { planTrade, suggestSizePct, DEFAULTS: SIG_DEF } = require('./lib/signals');
const { appendOutcomes, todayIST } = require('./lib/outcomes');
const { getMult } = require('./lib/weights');
const { loadEarnings, earningsWithin } = require('./lib/earnings');
const { loadSurveillance, getFlags, isRestricted } = require('./lib/surveillance');
const { evaluateHygiene, loadHygieneContext, MIN_ADV20_INR, INST_ADV20_INR } = require('./lib/hygiene');
const { loadDeals, hasRecentBulkBuy } = require('./lib/smartmoney');
const { loadDelivery, getDelivery } = require('./lib/delivery');
const { loadSectorTrends, evaluateSectorWind } = require('./lib/sector-wind');
const EXT = require('./lib/extension');
const { fmtPrice, fmtPct, esc } = require('./lib/format');
const { reconcile } = require('./lib/live-prices');   // guards against bad-data price spikes

const EARNINGS_BLACKOUT_DAYS = 5;   // no fresh entries within N days of results (gap risk)
const MIN_ADV20 = MIN_ADV20_INR;    // ₹5 Cr/day median traded value — Stage-1 liquidity floor
const LIVE_STALE_HOURS = 3;         // live-prices.json older than this can't confirm a LIVE_BREAKOUT
const SURV_STALE_HOURS = 48;        // surveillance.json older than this can't gate (lists change daily)
// Hysteresis so live breakouts don't flicker on/off every 10-min refresh as price
// ticks around the pivot. A NEW live break must clear the pivot by TRIGGER_BUFFER;
// once listed, a name is HELD as long as it stays within HOLD_BAND below the pivot
// (a small pullback is still a valid setup, not a vanished signal).
const TRIGGER_BUFFER = 0.003;       // +0.3% above pivot to first appear
const HOLD_BAND      = 0.02;        // keep listed until >2% back below pivot
// Post-earnings drift: how long after results the "fresh catalyst" boost applies.
const EARN_DRIFT_DAYS = 15;         // trading days

// Reliability weights for the composite blend (neutral 1.0 until learned).
const W_BREAKOUT = getMult('breakout2', '*', 1);
const W_APEX     = getMult('apex', '*', 1);

const DOCS         = path.join(__dirname, 'docs');
const B2_PATH      = path.join(DOCS, 'breakout2-data.json');
const APEX_PATH    = path.join(DOCS, 'apex-tickers.json');
const LIVE_PATH    = path.join(DOCS, 'live-prices.json');
const MBF_PATH     = path.join(DOCS, 'multibagger-tickers.json');
const IR_PATH      = path.join(DOCS, 'indianresearch-tickers.json');
const CREAMY_PATH  = path.join(DOCS, 'creamy-tickers.json');
const ROCKET_PATH  = path.join(DOCS, 'rocket-tickers.json');
const TURL_PATH    = path.join(__dirname, 'ticker-urls.json');
const WL_PATH      = path.join(__dirname, 'my-watchlists.json');
const OUT_JSON     = path.join(DOCS, 'triggers.json');
const OUT_HTML     = path.join(DOCS, 'triggers.html');

function readJson(p, fallback = null) {
  try { return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : fallback; }
  catch (e) { console.warn(`  could not read ${path.basename(p)}: ${e.message}`); return fallback; }
}

// fmtPrice, fmtPct, esc now imported from ./lib/format (behaviour-identical)

function loadWatchlistTickers() {
  try {
    if (!fs.existsSync(WL_PATH)) return new Set();
    const arr = JSON.parse(fs.readFileSync(WL_PATH, 'utf8'));
    const out = new Set();
    for (const wl of arr) {
      const data = wl.periods && (wl.periods['3M'] || wl.periods['1M'] || wl.periods['1Y']);
      if (!data || !Array.isArray(data.stocks)) continue;
      for (const s of data.stocks) {
        const parts = (s.name || '').split('\n');
        const t = parts[1];
        if (t) out.add(t);
      }
    }
    return out;
  } catch { return new Set(); }
}

function classifyTier(score) {
  if (score >= 90) return { tier: 'Elite',    cls: 'tier-elite' };
  if (score >= 75) return { tier: 'High',     cls: 'tier-high' };
  if (score >= 60) return { tier: 'Standard', cls: 'tier-mid' };
  return                  { tier: 'Watch',    cls: 'tier-low' };
}

// Timing model. A breakout is event-driven, not calendar-driven, so we don't
// invent exit dates — we surface two honest, computable signals:
//   • freshness / enter-by: how long this name has been an active trigger and
//     the window to act before the entry is "chased" (price/time both matter).
//   • time-to-target: a rough ETA assuming a trending stock advances ~0.4×ATR
//     per trading day toward the objective. Presented as a weeks *range*.
const ENTER_BY_DAYS = 7;          // ~5 trading days to act on a fresh breakout
const DRIFT_ATR_PER_DAY = 0.4;    // assumed favourable advance per trading day

function daysBetween(aIso, bMs) {
  const a = new Date(aIso).getTime();
  if (!isFinite(a)) return null;
  return Math.max(0, Math.round((bMs - a) / 86400000));
}

function computeTiming(t, firstSeenIso, nowMs) {
  const ageDays = daysBetween(firstSeenIso, nowMs);
  const enterBy = new Date(new Date(firstSeenIso).getTime() + ENTER_BY_DAYS * 86400000);
  const freshness = ageDays == null ? 'unknown'
                  : ageDays <= 1 ? 'fresh'
                  : ageDays <= ENTER_BY_DAYS ? 'aging'
                  : 'stale';
  // ETA to target from ATR-based drift (trading days → weeks range).
  let etaWeeksLow = null, etaWeeksHigh = null;
  const perDay = t.atr14 != null ? DRIFT_ATR_PER_DAY * t.atr14 : null;
  if (perDay && perDay > 0 && t.target != null && t.entry != null && t.target > t.entry) {
    const tradingDays = (t.target - t.entry) / perDay;
    const weeksMid = tradingDays / 5;
    etaWeeksLow  = Math.max(1, Math.round(weeksMid * 0.75));
    etaWeeksHigh = Math.max(etaWeeksLow + 1, Math.round(weeksMid * 1.5));
  }
  return { firstSeen: firstSeenIso, ageDays, enterBy: enterBy.toISOString(), freshness, etaWeeksLow, etaWeeksHigh };
}

// Build trigger rows from the breakout2 universe + cross-screener tags.
// ── Ride Score ─────────────────────────────────────────────────────────────────
// 0-100 "can I buy this and ride the wave?" score. Four drivers the user cares about:
//   momentum (RS + volume surge), base quality (Stage-2 + VCP tight base),
//   room to run (headroom from entry to the target), and conviction to hold
//   (confluence with other screens + Screener.in fundamentals + institutional/marquee
//   ownership). Dampened in a bear tape, where breakouts historically fail.
function rideScore({ rsRating, volSurgeConfirmed, volSurgePct, stage2, vcpPass, entry, target, confluence }, { isBear, hasFund, hasInst, hasMarquee, earn }) {
  let momentum = Math.min(20, ((rsRating || 0) / 99) * 20);
  momentum += volSurgeConfirmed ? 10 : ((volSurgePct || 0) >= 120 ? 5 : 0);   // 0-30
  const base = (stage2 ? 10 : 0) + (vcpPass ? 10 : 0);                          // 0-20
  const roomPct = (entry && target && entry > 0) ? ((target - entry) / entry) * 100 : 0;
  const room = Math.max(0, Math.min(25, roomPct));                             // 0-25 (25%+ headroom = full)
  let conviction = Math.min(12, (confluence || 0) * 4);
  if (hasFund) conviction += 5;
  if (hasInst) conviction += 4;
  if (hasMarquee) conviction += 4;
  conviction = Math.min(25, conviction);                                       // 0-25
  // Earnings fuel (0-15): accelerating quarterly growth is what sustains a breakout
  // into a multi-month move, and a fresh post-results drift window is the timeliest
  // version of it. Additive on top of the four base buckets (total still clamped 100).
  let fuel = 0;
  if (earn) {
    fuel += Math.min(10, Math.round((earn.score || 0) / 10));                   // 0-10 from acceleration
    if (earn.inDrift && (earn.score || 0) >= 50) fuel += 5;                     // fresh results + real accel
  }
  let total = momentum + base + room + conviction + fuel;
  if (isBear) total *= 0.6;                                                    // breakouts fail in bear
  return {
    score: Math.max(0, Math.min(100, Math.round(total))),
    parts: { momentum: Math.round(momentum), base, room: Math.round(room), conviction: Math.round(conviction), fuel },
  };
}

function buildTriggers({ b2, apex, mbf, ir, creamy, rocket, livePrices, liveFresh, earningsData, surveillance, dealsData, regime, urlMap, watchTickers, prevMap, fundSet, marqueeSet, earnMap, hygieneCtx }) {
  prevMap = prevMap || new Map();
  fundSet = fundSet || new Set();
  marqueeSet = marqueeSet || new Set();
  earnMap = earnMap || new Map();
  hygieneCtx = hygieneCtx || { cashflowRows: {}, metaByTicker: new Map() };
  const apexMap   = new Map(apex.map(r => [r.ticker, r]));
  const mbfMap    = new Map(mbf.map(r  => [r.ticker, r]));
  const irMap     = new Map(ir.map(r   => [r.ticker, r]));
  const creamyMap = new Map(creamy.map(r => [r.ticker, r]));
  const rocketMap = new Map(rocket.map(r => [r.ticker, r]));
  const deliveryData = loadDelivery();
  const sectorTrends = loadSectorTrends();

  const isBear = !!regime.isBearMarket;
  const minScore = isBear ? 70 : 55;

  const triggers = [];
  const armedRaw = [];
  let skippedEarnings = 0, skippedIlliquid = 0, skippedExtended = 0, skippedSurveillance = 0, skippedHygiene = 0;
  for (const r of b2) {
    if (r.score == null || r.score < minScore) continue;
    // stage-2 stays a hard requirement. vcpPass does NOT reject here any more: it only
    // decides TIER 1 vs the ARMED tier below.
    //
    // Why: measured on a live sidecar, vcpPass admitted just 21 of 251 names (8%), and a
    // same-day break is another ~7%. As two independent hard ANDs that is ~0.6% — about
    // 1.5 names out of 250, which is why the page showed one stock a day from 22 Jul (the
    // date the VCP definition was tightened). The gates ARE worth keeping — ungated
    // breakout2 signals ran -0.44% vs +0.27% for gated triggers over the same period — so
    // tier 1 is unchanged and the relaxation lives entirely in the second tier.
    if (!r.stage2) continue;
    if (r.breakoutFailed) continue;                  // never trigger on a failed break
    if (r.pivot == null || r.price == null) continue;

    // Liquidity floor: paper edge on illiquid names is fake — impact cost eats it.
    if (r.adv20 != null && r.adv20 < MIN_ADV20) { skippedIlliquid++; continue; }

    // Earnings blackout: no fresh entries right before results (binary gap risk).
    if (earningsData && earningsWithin(earningsData, r.ticker, EARNINGS_BLACKOUT_DAYS)) { skippedEarnings++; continue; }

    // Surveillance gate: ASM long-term stage ≥2 or any GSM listing means exchange
    // trading curbs (100% margin, tight price bands) — breakout follow-through
    // is structurally impossible, so never trigger these.
    if (surveillance && isRestricted(surveillance, r.ticker)) { skippedSurveillance++; continue; }

    // Stage-1 Governance & Cash-Flow Hygiene gate (pledge > 20%, ex-BFSI CFO/EBITDA < 0.70)
    const hMeta = hygieneCtx.metaByTicker.get(r.ticker) || {};
    const apexForH = apexMap.get(r.ticker) || {};
    const hygiene = evaluateHygiene({
      ticker: r.ticker,
      sector: r.sector || apexForH.sector || hMeta.sector || '',
      adv20: r.adv20,
      promoterPledge: apexForH.promoterPledge ?? hMeta.promoterPledge ?? null,
      cfoToEbitda: apexForH.cfoToEbitda ?? hMeta.cfoToEbitda ?? null,
    }, { surveillance: null, cashflowRow: hygieneCtx.cashflowRows[r.ticker] || null });
    if (hygiene.flags.highPledge || hygiene.flags.poorCashflow) { skippedHygiene++; continue; }

    const live = livePrices[r.ticker] || null;
    const livePx = live && typeof live.p === 'number' ? live.p : null;
    const eod = r.price;
    // Entry priorities:
    //   1. Live trigger      → live close >= pivot AND live > prev close (intraday confirmation)
    //      — only when live-prices.json is fresh; a days-old quote must not "confirm" a breakout
    //   2. EOD valid breakout → r.breakoutValid (2-bar hold)
    //   3. Surge today        → r.volSurgeConfirmed (one-bar surge above pivot)
    let signalType = null, trigPx = null, basis = null;
    // Live break with hysteresis: a NEW break must clear pivot by TRIGGER_BUFFER, but
    // once it was on the list last run we HOLD it while price stays within HOLD_BAND of
    // the pivot — so a small intraday pullback no longer drops the name every refresh.
    if (liveFresh && livePx != null) {
      const wasListed = prevMap.has(r.ticker);
      const newBreak = livePx >= r.pivot * (1 + TRIGGER_BUFFER) && (live.prev == null || livePx > live.prev);
      const holding  = wasListed && livePx >= r.pivot * (1 - HOLD_BAND);
      if (newBreak || holding) { signalType = 'LIVE_BREAKOUT'; trigPx = livePx; basis = 'live'; }
    }
    if (!signalType) {
      if (r.breakoutValid) {
        signalType = 'BREAKOUT_VALID'; trigPx = eod; basis = 'eod';
      } else if (r.volSurgeConfirmed) {
        signalType = 'VOL_SURGE'; trigPx = eod; basis = 'eod';
      } else if (r.dma200Cross === 'RECLAIM') {
        // Fresh reclaim of the 200-DMA — a bullish long-term trend turn, often the
        // earliest entry (before a base breakout). The 200-DMA is the reference level.
        signalType = 'DMA200_RECLAIM'; trigPx = (liveFresh && livePx != null) ? livePx : eod; basis = (liveFresh && livePx != null) ? 'live' : 'eod';
      } else {
        // Not triggered yet — this is an ARMED setup: everything is in place except the
        // break itself. Captured rather than discarded so the page shows what to
        // pre-position on, and so the ledger can later answer whether these are worth
        // trading (and whether VCP deserves to be a gate at all).
        armedRaw.push(r);
        continue;
      }
    }
    // A break WITHOUT a confirmed VCP base is not tier-1 material (that is the one gate
    // whose value factor-lab has actually measured: +1.19% median-alpha lift). It goes to
    // the armed tier flagged as broken-out-but-unconfirmed.
    if (!r.vcpPass) { armedRaw.push({ ...r, _brokeNoVcp: true }); continue; }

    // Delivery confirmation gate on VOL_SURGE / LIVE_BREAKOUT: when delivery data is
    // available for the stock, demote intraday spikes lacking delivery accumulation to ARMED.
    const deliv = getDelivery(deliveryData, r.ticker);
    const hasDeliveryConfirm = deliv.deliverySurge || (deliv.avg20d > 0 && deliv.deliveryPct != null && deliv.deliveryPct >= deliv.avg20d * 1.15);
    if ((signalType === 'VOL_SURGE' || signalType === 'LIVE_BREAKOUT') && deliv.deliveryPct != null && !hasDeliveryConfirm) {
      armedRaw.push({ ...r, _lowDelivery: true });
      continue;
    }

    // For a 200-DMA reclaim the reference ("pivot") is the 200-DMA line, not the base
    // high — that's what the stop sits under and what "too extended" is measured from.
    const planPivot = (signalType === 'DMA200_RECLAIM' && r.s200 != null) ? r.s200 : r.pivot;

    // Structural target: 52-week high when it sits meaningfully above the pivot,
    // else a measured move (pivot + 1× the base depth proxy). Gives planTrade a
    // real price objective so its R:R gate measures something.
    let structTarget = null;
    if (r.high52 != null && r.high52 > planPivot * 1.03) structTarget = r.high52;
    // A reclaim's first objective is the base high above it, if any.
    if (signalType === 'DMA200_RECLAIM' && r.pivot != null && r.pivot > trigPx * 1.02 && (structTarget == null || r.pivot < structTarget)) structTarget = r.pivot;

    const plan = planTrade({ entry: trigPx, pivot: planPivot, atr14: r.atr14, regime, structTarget });
    if (!plan) continue;
    if (!plan.meetsRR) continue;                     // real filter when structTarget exists
    if (plan.tooExtended) { skippedExtended++; continue; } // don't chase entries far above pivot

    let sizePct = suggestSizePct({ entry: plan.entry, stop: plan.stop });
    const wind = evaluateSectorWind({ ticker: r.ticker, sector: r.sector }, sectorTrends);
    if (sizePct != null && wind.wind === 'HEADWIND') sizePct = +(sizePct * 0.5).toFixed(2);

    // Confluence tags
    const apexRow = apexMap.get(r.ticker);
    const tags = [];
    if (apexRow) {
      if (apexRow.action === 'BUY')   tags.push({ k: 'APEX',  v: 'BUY',  cls: 'tag-buy' });
      else if (apexRow.action === 'BUILD') tags.push({ k: 'APEX', v: 'BUILD', cls: 'tag-build' });
    }
    if (mbfMap.has(r.ticker))    tags.push({ k: 'MBF',     v: '✓', cls: 'tag-mbf' });
    if (irMap.has(r.ticker))     tags.push({ k: 'IR',      v: '✓', cls: 'tag-ir' });
    if (creamyMap.has(r.ticker)) tags.push({ k: 'CREAMY',  v: '✓', cls: 'tag-creamy' });
    if (rocketMap.has(r.ticker)) tags.push({ k: 'ROCKET',  v: '✓', cls: 'tag-rocket' });
    if (watchTickers.has(r.ticker)) tags.push({ k: 'WL',   v: '★', cls: 'tag-wl' });
    if (r.dma200Cross === 'RECLAIM') tags.push({ k: '200DMA', v: '🔄', cls: 'tag-dma' });
    const earn = earnMap.get(r.ticker) || null;
    if (earn && earn.score >= 50) {
      tags.push({ k: 'EARN', v: earn.inDrift ? `🚀${earn.score}` : `${earn.score}`, cls: 'tag-earn' });
    }

    // Milder surveillance flags — restricted names were already skipped above, so
    // anything left here is ASM short-term (any stage) or ASM long-term stage 1:
    // tradeable but volatile, warn instead of blocking. Same for the F&O ban
    // (ban only restricts derivatives; cash is tradeable but unwinding is violent).
    if (surveillance) {
      const sv = getFlags(surveillance, r.ticker);
      if (sv.asmStage != null || sv.asmType != null) {
        const asmLabel = `${sv.asmType === 'shortterm' ? 'ST' : 'LT'}-${sv.asmStage != null ? sv.asmStage : '?'}`;
        tags.push({ k: 'ASM', v: asmLabel, cls: 'tag-asm' });
      }
      if (sv.fnoBan) tags.push({ k: 'F&O BAN', v: '', cls: 'tag-ban' });
    }
    // Smart-money marker: display only — deliberately NOT part of conviction
    // scoring (the learner will decide whether it predicts anything).
    if (hasRecentBulkBuy(dealsData, r.ticker)) tags.push({ k: 'BULK', v: '✓', cls: 'tag-bulk' });
    if (r.adv20 != null && r.adv20 >= INST_ADV20_INR) tags.push({ k: 'LIQ', v: '10Cr+', cls: 'tag-mbf' });

    const breakoutScore = r.score;
    const apexScore     = apexRow ? apexRow.score : null;
    const confluence    = tags.filter(t => ['APEX','MBF','IR','CREAMY','ROCKET'].includes(t.k)).length;

    // Composite conviction score (out of 100). Adaptive layer: the technical and
    // fundamental legs are weighted by each source screener's realized reliability,
    // then the whole score is scaled by this signal type's track record (e.g. live
    // breakouts have historically underperformed valid EOD breaks). All clamped 0.5-1.5.
    let conviction = breakoutScore * 0.45 * W_BREAKOUT;          // technical
    if (apexScore != null) conviction += apexScore * 0.25 * W_APEX; // fundamental
    conviction += Math.min(12, confluence * 3);                  // capped overlap bonus (max +12 to prevent crowding traps)
    if (r.breakoutValid) conviction += 5;
    if (r.volSurgeConfirmed) conviction += 5;

    // Empirical factor additions validated by Score Lab & Factor Lab:
    // 1. Extension penalty: entering far above pivot leads to severe negative alpha
    const extPct = (trigPx != null && planPivot > 0) ? ((trigPx - planPivot) / planPivot) * 100 : 0;
    if (extPct > 5) conviction -= 18;
    else if (extPct > 2) conviction -= 8;

    // 2. VCP Pattern confirmation (+13.3% win rate lift measured across 1,390 episodes)
    if (r.vcpPass) conviction += 8;
    else conviction -= 8;

    // 3. Relative Strength leader bonus (+2.56% alpha lift for RS >= 85)
    if (r.rsRating != null) {
      if (r.rsRating >= 85) conviction += 8;
      else if (r.rsRating < 60) conviction -= 8;
    }

    // 4. Structural 200 DMA trend gate: prevent buying falling knives
    if (r.aboveSma200 === false || (r.s200 != null && trigPx < r.s200 * 0.985)) {
      conviction = Math.min(45, conviction - 25);
    }

    if (isBear) conviction -= 15;                  // global risk discount
    conviction *= getMult('triggers', signalType, 1);
    conviction = Math.max(0, Math.min(100, Math.round(conviction)));

    const tierInfo = classifyTier(conviction);

    // Rideability: how buyable-and-holdable is this breakout wave?
    const ride = rideScore(
      { rsRating: r.rsRating, volSurgeConfirmed: r.volSurgeConfirmed, volSurgePct: r.volSurgePct, stage2: r.stage2, vcpPass: r.vcpPass, entry: plan.entry, target: plan.target, confluence },
      { isBear, hasFund: fundSet.has(r.ticker), hasInst: hasRecentBulkBuy(dealsData, r.ticker), hasMarquee: marqueeSet.has(r.ticker), earn }
    );

    triggers.push({
      rideScore: ride.score,
      rideParts: ride.parts,
      earnScore: earn ? earn.score : null,
      earnDrift: earn ? !!earn.inDrift : false,
      earnDetail: earn ? { salesYoY: earn.salesYoY, profitYoY: earn.profitYoY, salesAccel: earn.salesAccel, profitAccel: earn.profitAccel, opmDelta2Q: earn.opmDelta2Q, latestQuarter: earn.latestQuarter, driftDays: earn.driftDays } : null,
      ticker:    r.ticker,
      name:      r.name || (apexRow && apexRow.name) || r.ticker,
      sector:    r.sector || (apexRow && apexRow.sector) || null,
      url:       urlMap[r.ticker] || (apexRow && apexRow.url) || null,
      signalType,
      basis,
      conviction,
      tier:      tierInfo.tier,
      tierCls:   tierInfo.cls,
      breakoutScore,
      apexScore,
      apexAction: apexRow ? apexRow.action : null,
      rsRating:  r.rsRating ?? null,
      pivot:     planPivot,
      dma200Cross: r.dma200Cross || null,
      eodPrice:  eod,
      livePrice: livePx,
      entry:     plan.entry,
      stop:      plan.stop,
      target:    plan.target,
      targetKind: plan.targetKind,
      exitMode:  plan.exitMode,
      trailAtrMult: plan.trailAtrMult,
      runnerTarget: plan.runnerTarget,
      rr:        plan.rr,
      riskPct:   plan.riskPct,
      sizePct,
      deliverySurge: deliv.deliverySurge,
      deliveryPct: deliv.deliveryPct,
      sectorWind: wind.wind,
      sectorWindScore: wind.score,
      atr14:     r.atr14,
      atrPct:    r.atrPct,
      extPct:    +extPct.toFixed(1),
      pctBelowPivot: r.pctBelowPivot,
      volSurgeConfirmed: !!r.volSurgeConfirmed,
      volSurgePct: r.volSurgePct ?? null,
      breakoutValid: !!r.breakoutValid,
      stage2: !!r.stage2,
      vcpPass: !!r.vcpPass,
      inWatchlist: watchTickers.has(r.ticker),
      tags,
      confluence,
    });
  }

  // Proven 20d buckets first (VOL_SURGE / BREAKOUT_VALID / LIVE_BREAKOUT), not Ride Score.
  // score-lab 6 Nov 2026: Ride/conviction is INVERTED (ρ −0.105; 80+ α −3.01). Armed 60d α −6.45.
  const SIGNAL_RANK = { VOL_SURGE: 0, BREAKOUT_VALID: 1, LIVE_BREAKOUT: 2, DMA200_RECLAIM: 3 };
  triggers.sort((a, b) => {
    const ra = SIGNAL_RANK[a.signalType] ?? 9;
    const rb = SIGNAL_RANK[b.signalType] ?? 9;
    if (ra !== rb) return ra - rb;
    const wa = a.sectorWind === 'TAILWIND' ? 0 : (a.sectorWind === 'HEADWIND' ? 2 : 1);
    const wb = b.sectorWind === 'TAILWIND' ? 0 : (b.sectorWind === 'HEADWIND' ? 2 : 1);
    if (wa !== wb) return wa - wb;
    return (b.conviction - a.conviction) || (b.rideScore - a.rideScore);
  });

  // Enforce maxPctPerSector exposure cap (default 20%) across ranked triggers.
  const sectorAlloc = new Map();
  const sectorLimit = SIG_DEF.maxPctPerSector || 20;
  for (const t of triggers) {
    const sec = t.sector || 'Unknown';
    const used = sectorAlloc.get(sec) || 0;
    const desired = t.sizePct || 0;
    const avail = Math.max(0, +(sectorLimit - used).toFixed(2));
    if (desired > avail) {
      t.rawSizePct = desired;
      t.sizePct = avail;
      t.sectorCapped = true;
      t.tags.push({ k: 'SEC CAP', v: `${sectorLimit}%`, cls: 'tag-asm' });
    }
    sectorAlloc.set(sec, +(used + (t.sizePct || 0)).toFixed(2));
  }

  // ── ARMED tier ──────────────────────────────────────────────────────────────
  // Same universe and same gates as tier 1, minus the same-day break. The buy level IS
  // the pivot, so the trade plan is computed from the pivot rather than from today's
  // price — that is the price at which this becomes a tier-1 trigger.
  const trigTickers = new Set(triggers.map(t => t.ticker));
  const armed = [];
  for (const r of armedRaw) {
    if (trigTickers.has(r.ticker)) continue;                  // already live, don't duplicate
    const buyLevel = r.pivot;
    if (buyLevel == null || r.atr14 == null) continue;
    // USE THE LIVE PRICE, not the sidecar's. The first version read r.price straight off
    // breakout2-data.json — an EOD close that can be a day or more old — and then computed
    // distance-to-pivot from it. Observed on NALCO: sidecar 388 vs live 418.6 against a
    // pivot of 387.7, so the row claimed "0.08% below pivot, awaiting break" when the stock
    // was actually 8% ABOVE it and extended. That inverts the meaning of the row, and
    // extension is the one factor measured to matter (chased entries: -5.61%, 27% win rate).
    // Same freshness gate as tier 1, and reconcile() guards against bad-data spikes.
    const liveEntry = livePrices[r.ticker];
    const livePxA = (liveFresh && liveEntry && typeof liveEntry.p === 'number') ? liveEntry.p : null;
    const shownPx = reconcile(r.price, livePxA);
    const plan = planTrade({ entry: buyLevel, pivot: buyLevel, atr14: r.atr14, regime,
      structTarget: (r.high52 != null && r.high52 > buyLevel * 1.03) ? r.high52 : null });
    if (!plan || !plan.meetsRR) continue;                     // an armed setup still has to pay
    const away = shownPx != null && buyLevel > 0 ? ((buyLevel - shownPx) / buyLevel) * 100 : null;
    // A row whose CURRENT price is already above the pivot is not "awaiting a break" — it
    // broke and we simply don't have same-day volume/hold confirmation. Say so, and flag it
    // as extended once it is more than 2% through, since that is the costly case.
    const clearedPivot = shownPx != null && shownPx > buyLevel;
    const state = r._brokeNoVcp ? 'BROKE_NO_VCP'
      : clearedPivot ? (away != null && away <= -2 ? 'EXTENDED_PAST_PIVOT' : 'JUST_CLEARED')
      : 'AWAITING_BREAK';
    armed.push({
      ticker: r.ticker, name: r.name || r.ticker, sector: r.sector || null,
      url: urlMap[r.ticker] || null,
      state,
      score: r.score, stage2: !!r.stage2, vcpPass: !!r.vcpPass,
      price: shownPx != null ? +shownPx.toFixed(2) : null,
      priceBasis: livePxA != null ? 'live' : 'eod',       // so the page can say which it showed
      eodPrice: r.price != null ? +r.price.toFixed(2) : null,
      pivot: +buyLevel.toFixed(2),
      pctToPivot: away != null ? +away.toFixed(2) : null,
      entry: plan.entry, stop: plan.stop, target: plan.target, rr: plan.rr,
      targetKind: plan.targetKind,        // 'structural' (a real prior high) vs an ATR estimate
      riskPct: plan.riskPct, sizePct: suggestSizePct({ entry: plan.entry, stop: plan.stop }),
      atrPct: r.atrPct ?? null,
      inWatchlist: watchTickers.has(r.ticker),
      dma200Cross: r.dma200Cross || null,
    });
  }
  // Still-approaching names first (smallest positive distance to the pivot), because those
  // are the ones you can still enter AT the pivot. Anything already through it goes below,
  // ordered by how far past — the further past, the less it belongs in front of you.
  armed.sort((a, b) => {
    const ap = (a.pctToPivot ?? 0) >= 0, bp = (b.pctToPivot ?? 0) >= 0;
    if (ap !== bp) return ap ? -1 : 1;
    return ap ? (a.pctToPivot ?? 999) - (b.pctToPivot ?? 999)
              : (b.pctToPivot ?? -999) - (a.pctToPivot ?? -999);
  });

  if (skippedEarnings || skippedIlliquid || skippedExtended || skippedSurveillance || skippedHygiene) {
    console.log(`  Gates: ${skippedEarnings} earnings-blackout, ${skippedIlliquid} illiquid (<₹${MIN_ADV20 / 1e7} Cr ADV), ${skippedExtended} too extended, ${skippedSurveillance} surveillance-restricted, ${skippedHygiene} pledge/cashflow-hygiene`);
  }
  console.log(`  Armed (passed everything except the break): ${armed.length} (${armed.filter(a => a.vcpPass).length} with a confirmed VCP base)`);
  return { triggers, armed };
}

// Best-effort explanation for why a ticker that was on the previous triggers
// snapshot isn't on this one. Walks the same gates buildTriggers() applies, in
// the same order, and reports the first one that now fails. Not authoritative
// (live/EOD signal state can flip within a single refresh) but good enough for
// a human skimming an alert email.
function explainRemoval(ticker, { b2ByTicker, minScore, earningsData, surveillance }) {
  const row = b2ByTicker.get(ticker);
  if (!row) return 'dropped out of the breakout2 scan universe entirely';
  // audit-ok: inside explainRemoval, where null means "cannot explain" and the row is dropped
  if (row.score == null || row.score < minScore) return `score fell below the bar (${row.score ?? '—'} < ${minScore})`;
  if (!row.stage2 || !row.vcpPass) return 'Stage-2 / VCP setup no longer holds';
  if (row.breakoutFailed) return 'breakout failed — closed back below pivot';
  if (row.adv20 != null && row.adv20 < MIN_ADV20) return `liquidity fell below the ₹${(MIN_ADV20/1e7).toFixed(0)} Cr/day floor`;
  if (earningsData && earningsWithin(earningsData, ticker, EARNINGS_BLACKOUT_DAYS)) return `entered the ${EARNINGS_BLACKOUT_DAYS}-day earnings blackout`;
  if (surveillance && isRestricted(surveillance, ticker)) return 'now surveillance-restricted (ASM long-term / GSM)';
  if (!row.breakoutValid && !row.volSurgeConfirmed) return 'no live/EOD confirmation this run — signal faded';
  return 'no longer clears the trade-plan filter (R:R or over-extension)';
}

// HTML rendering — small, mobile-friendly, dark theme matching the rest of the site.
// ── 🧠 modal data panel ───────────────────────────────────────────────────────
// The trade plan (entry/stop/target/size) and the Ride Score decomposition are the
// most decision-relevant numbers on this page, so the brain modal leads with them.
// What each signal type means. MODULE scope on purpose: this is read by both
// triggerPanel() (the 🧠 modal) and buildHtml() (the row badge). It used to be a
// const inside buildHtml, so triggerPanel threw "SIG_TIPS is not defined" and the
// WHOLE PAGE failed to generate — silently, because every caller runs the
// generators with continue-on-error. docs/triggers.html sat frozen at an old build
// while every other page refreshed around it.
const SIG_TIPS = {
  LIVE_BREAKOUT:   'Confirmed against the live intraday price right now — strongest signal, but re-check the price before entry since it can move fast.',
  BREAKOUT_VALID:  'Closed above the pivot yesterday and held for 2 days — more reliable, less time pressure than a live break.',
  VOL_SURGE:       'Today’s volume spiked >1.5× its 50-day average while closing above the pivot — earliest signal, higher false-breakout risk.',
  DMA200_RECLAIM:  'Price reclaimed its 200-day moving average in the last ~5 days — a bullish long-term trend turn. Earliest entry (often before a base breakout); the 200-DMA is the reference/stop level. Give it room and confirm with volume.',
};

function triggerPanel(t, isBear) {
  const rp = t.rideParts || {};
  const tm = t.timing || {};
  const ride = [
    { label: 'Ride Score', val: (t.rideScore || 0) + '/100', sub: isBear ? 'bear tape: halved' : 'rideability', cls: (t.rideScore || 0) >= 70 ? 'pos' : '' },
    { label: 'Momentum', val: (rp.momentum || 0) + '/30' },
    { label: 'Base Quality', val: (rp.base || 0) + '/20' },
    { label: 'Room to Run', val: (rp.room || 0) + '/25' },
    { label: 'Hold Conviction', val: (rp.conviction || 0) + '/25' },
    { label: 'Earnings Fuel', val: (rp.fuel || 0) + '/15' },
  ];
  const plan = [
    { label: 'Entry', val: fmtPrice(t.entry), sub: 'live ' + fmtPrice(t.livePrice ?? t.eodPrice) },
    { label: 'Stop', val: fmtPrice(t.stop), sub: '-' + t.riskPct + '% risk', cls: 'neg' },
    { label: 'Target', val: fmtPrice(t.target), sub: t.targetKind === 'structural' ? 'prior high' : 'volatility estimate', cls: 'pos' },
    { label: 'Reward : Risk', val: String(t.rr), cls: Number(t.rr) >= 2 ? 'pos' : '' },
    { label: 'Position Size', val: t.sizePct != null ? t.sizePct + '%' : '—', sub: 'of portfolio' },
    { label: 'Pivot', val: fmtPrice(t.pivot), sub: t.atrPct != null ? t.atrPct.toFixed(1) + '% ATR' : '' },
  ];
  const signals = [];
  signals.push({ tone: 'bull', icon: '🎯', text: (SIG_TIPS[t.signalType] || t.signalType) });
  if (tm.freshness === 'stale') signals.push({ tone: 'bear', icon: '⚠', text: 'Past the ~' + ENTER_BY_DAYS + '-day action window — chasing an extended breakout worsens risk/reward' });
  else if (tm.ageDays != null) signals.push({ tone: 'bull', icon: '🕒', text: 'Fresh: first triggered ' + (tm.ageDays === 0 ? 'today' : tm.ageDays + 'd ago') });
  if (Number(t.rr) < 2) signals.push({ tone: 'neut', icon: '◆', text: 'Reward:Risk under 2 — the target does not pay enough for the stop distance' });
  if (isBear) signals.push({ tone: 'bear', icon: '⚠', text: 'Broad market is in a bear tape — breakout failure rates rise; size down' });
  return [
    { title: '🏄 Ride Score Breakdown', metrics: ride },
    { title: '📐 Trade Plan', metrics: plan },
    { title: '📉 Signals', signals },
  ];
}

// ── ARMED tier renderer ───────────────────────────────────────────────────────
// Everything here passed the same gates as a live trigger except the break itself.
// Shown so the page is useful on the ~90% of days when nothing fires: these are the
// names to set a buy-stop or an alert on, at a price that is already calculated.
function buildArmedSection(armed) {
  if (!armed || !armed.length) return '';
  const MAX = 25;
  const shown = armed.slice(0, MAX);
  const rows = shown.map((a, i) => {
    const away = a.pctToPivot;
    const awayCls = away == null ? 'dim'
      : away < -2 ? 'near-bad'        // already extended past the pivot
      : away <= 1 ? 'near-hot' : away <= 3 ? 'near-warm' : 'dim';
    const awayTxt = away == null ? '—'
      : away > 0 ? away.toFixed(1) + '% below'
      : away > -0.1 ? 'at pivot'
      : Math.abs(away).toFixed(1) + '% ABOVE';
    const BADGES = {
      BROKE_NO_VCP: ['arm-nov', 'broke, base unconfirmed', 'Price has already cleared the pivot, but the base never formed a confirmed volatility-contraction pattern. That is the one filter with measured value on this system (+1.19% median-alpha lift), so it is held out of the main list rather than promoted.'],
      AWAITING_BREAK: ['arm-wait', '⏳ coiling (wait for break)', 'Setup is complete and the trade plan is calculated — it has not broken out yet. Forward tests show buying unconfirmed coils has only a 36.2% win rate and -0.45% alpha (MAE -5.5%). Wait for volume confirmation!'],
      JUST_CLEARED: ['arm-cleared', 'just cleared pivot', 'Price is already above the pivot but under 2% through it, without same-day volume/hold confirmation. Still enterable near the pivot — do not pay far above it.'],
      EXTENDED_PAST_PIVOT: ['arm-ext', 'already extended', 'Price is more than 2% above the pivot. Entering here is chasing: measured across every signal on this system, entries 5-10% past the pivot returned -3.01% and 10%+ returned -5.61% with a 27% win rate. Wait for the next base.'],
    };
    const [bCls, bTxt, bTip] = BADGES[a.state] || BADGES.AWAITING_BREAK;
    const badge = `<span class="arm-badge ${bCls} tip" tabindex="0" data-tip="${esc(bTip)}">${bTxt}</span>`;
    const vcp = a.vcpPass
      ? '<span class="arm-vcp tip" tabindex="0" data-tip="Confirmed VCP base — successive tighter pullbacks. The only factor this system has measured a real edge from.">VCP ✓</span>'
      : '';
    return `<tr data-ticker="${esc(a.ticker.toLowerCase())}" data-name="${esc((a.name||'').toLowerCase())}" data-vcp="${a.vcpPass?'1':'0'}" data-wl="${a.inWatchlist?'1':'0'}">
      <td class="num dim">${i + 1}</td>
      <td>
        <div class="stock">
          <div class="name-row">
            <a class="ticker" href="${esc(a.url || ('https://www.tickertape.in/stocks/' + a.ticker))}" target="_blank" rel="noopener">${esc(a.name)}</a>
            ${stockActions.buttonsHtml({ ticker: a.ticker, name: a.name, price: a.price || 0, panel: armedPanel(a) })}
          </div>
          <div class="sub">${esc(a.ticker)}${a.sector ? ' · ' + esc(a.sector) : ''}${a.inWatchlist ? ' · <span class="wl">★ WL</span>' : ''}</div>
          <div class="tags">${badge} ${vcp}</div>
        </div>
      </td>
      <td class="num" data-live-px="${esc(a.ticker)}">${fmtPrice(a.price)}${a.priceBasis === 'live' ? '' : '<div class="sub dim tip" tabindex="0" data-tip="The live feed was stale or missing this ticker, so this is the last end-of-day close from the screener sidecar — it can be a day or more old.">eod</div>'}</td>
      <td class="num"><b>${fmtPrice(a.pivot)}</b><div class="sub ${awayCls}">${awayTxt}</div></td>
      <td class="num stop">${fmtPrice(a.stop)}<div class="sub">-${a.riskPct}%</div></td>
      <td class="num targ">${fmtPrice(a.target)}<div class="sub">R:R <span class="${a.rr >= 2 ? 'near-hot' : 'dim'}">${a.rr}</span>${a.targetKind === 'structural' ? '' : ' <span class="tip tip-r" tabindex="0" data-tip="No prior high sits above this pivot, so the target is a volatility estimate rather than a structural level — the R:R number is softer than it looks. Manage the exit on the 21-EMA trail instead of trusting this price.">*</span>'}</div></td>
      <td class="num">${a.sizePct != null ? a.sizePct + '%' : '—'}<div class="sub">of portfolio</div></td>
      <td class="num dim">${a.score}</td>
    </tr>`;
  }).join('');
  const withVcp = armed.filter(a => a.vcpPass).length;
  return `
<details class="armed" open>
  <summary>&#x1F3F9; Armed &mdash; ${armed.length} setup${armed.length === 1 ? '' : 's'} waiting for the break <span class="arm-sub">${withVcp} with a confirmed VCP base${armed.length > MAX ? ` · showing the ${MAX} closest` : ''}</span></summary>
  <p class="arm-intro">
    These passed every gate a live trigger passes &mdash; score, Stage&nbsp;2, liquidity, earnings blackout, surveillance, reward:risk &mdash; <b>except the break itself</b>.
    The <b>Pivot</b> column is the price at which each becomes a real trigger, so the whole plan below is already calculated at that level.
    <b>⚠️ Forward ledger finding (n=661):</b> Buying while still coiling in the base carries a measured <b>36.2% win rate and −0.45% α</b> (median adverse excursion −5.5%). Waiting for confirmed thrust (<code>VOL_SURGE</code> / <code>BREAKOUT_VALID</code>) jumps to <b>>60% win rate and +1.56% α</b>.
    Practical use: set a price alert (&#x1F514;) at the pivot, and let the confirmed break come to you &mdash; <b>do not front-run!</b>
  </p>
  <div class="table-wrap">
    <table class="arm-table">
      <thead><tr>
        <th class="num">#</th>
        <th>Stock &amp; state</th>
        <th class="num">Last</th>
        <th class="num"><span class="tip" tabindex="0" data-tip="The trigger price. Buying before this is buying a setup that has not confirmed; buying far above it is chasing.">Buy above</span></th>
        <th class="num">Stop</th>
        <th class="num">Target</th>
        <th class="num">Size%</th>
        <th class="num">Score</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>
</details>`;
}

// Data panel for the armed tier's 🧠 modal — the plan, plus what is still missing.
function armedPanel(a) {
  const metrics = [
    { label: 'State', val: a.state === 'BROKE_NO_VCP' ? 'Broke, base unconfirmed' : 'Awaiting break', sub: 'not a live trigger yet' },
    { label: 'Buy Above (pivot)', val: fmtPrice(a.pivot), sub: a.pctToPivot != null ? a.pctToPivot.toFixed(1) + '% from here' : '' },
    { label: 'Last Price', val: fmtPrice(a.price), sub: a.sector || '' },
    { label: 'Stop', val: fmtPrice(a.stop), sub: '-' + a.riskPct + '%', cls: 'neg' },
    { label: 'Target', val: fmtPrice(a.target), sub: 'sell half here', cls: 'pos' },
    { label: 'Reward : Risk', val: String(a.rr), cls: (a.rr || 0) >= 2 ? 'pos' : '' },
    { label: 'Position Size', val: a.sizePct != null ? a.sizePct + '%' : '—', sub: 'of portfolio' },
    { label: 'Setup Score', val: String(a.score), sub: 'from Breakout GEN2' },
  ];
  const signals = [];
  signals.push(a.state === 'BROKE_NO_VCP'
    ? { tone: 'neut', icon: '◆', text: 'Price has cleared the pivot but the base is not a confirmed volatility-contraction pattern — held out of the main trigger list on purpose' }
    : { tone: 'neut', icon: '⏳', text: 'Waiting for a close above ' + fmtPrice(a.pivot) + '. Until then this is a setup, not a trade.' });
  if (a.vcpPass) signals.push({ tone: 'bull', icon: '▲', text: 'Confirmed VCP base — the one factor with a measured edge on this system' });
  if (a.dma200Cross === 'RECLAIM') signals.push({ tone: 'bull', icon: '🔄', text: 'Also just reclaimed its 200-day moving average' });
  if (a.atrPct != null && a.atrPct < 2.5) signals.push({ tone: 'bull', icon: '▲', text: 'Low volatility (ATR ' + a.atrPct.toFixed(1) + '% of price) — measured as the best-performing band' });
  if (a.atrPct != null && a.atrPct >= 4) signals.push({ tone: 'bear', icon: '⚠', text: 'High volatility (ATR ' + a.atrPct.toFixed(1) + '% of price) — this band performed worst; size down' });
  return [
    { title: '🏹 Armed Setup — Plan at the Pivot', metrics },
    { title: '📉 What is still missing', signals },
  ];
}

function buildHtml({ triggers, armed = [], regime, generatedAt }) {
  const isBear = regime.isBearMarket;
  const banner = isBear
    ? `<div class="regime-bar regime-bear">🐻 <b>BEAR REGIME</b> — Nifty ${regime.price?.toFixed(0)} below EMA26 ${regime.ema26} · 22D ${fmtPct(regime.ret22D)}. Triggers gated tighter (R:R ≥ ${SIG_DEF.minRRBear}, score ≥ 70).</div>`
    : `<div class="regime-bar regime-bull">🐂 <b>BULL REGIME</b> — Nifty ${regime.price?.toFixed(0)} vs EMA26 ${regime.ema26} · 22D ${fmtPct(regime.ret22D)}. Standard gates active.</div>`;

  const TAG_TIPS = {
    APEX:   { BUY: 'APEX fundamental score ≥70 with technical confirmation — passed the deepest quality/growth/valuation check.', BUILD: 'APEX score positive but below the BUY bar — fundamentals still developing, watch not act.' },
    MBF:    'Also flagged by the Multibagger screener — long-term compounder traits: EPS growth, balance-sheet quality, momentum.',
    IR:     'Also flagged by Indian Research — passed the quality + growth + technical-catalyst funnel.',
    CREAMY: 'Also flagged by Creamy Layer — Tickertape’s High-Performance tag plus a growth/quality/momentum composite.',
    ROCKET: 'Also flagged by Rocket — aggressive small/mid-cap momentum scan (higher risk, size smaller).',
    ASM:    'Under NSE Additional Surveillance Measure — the exchange flagged unusual price/volume activity (ST = short-term, LT = long-term, higher stage = tighter curbs like extra margins and price bands). Still tradeable, but expect volatility and slower fills. Worse cases (LT stage ≥2, any GSM) are filtered off this page entirely.',
    'F&O BAN': 'In the NSE F&O ban list — open derivative positions crossed 95% of the market-wide limit. Cash-market buying is still allowed, but expect sharp, forced-unwinding moves while the ban lasts.',
    BULK:   'A bulk/block deal BUY was disclosed on NSE in the last 30 days — institutional money entered. Display only; it does not change the conviction score.',
    LIQ:    'Institutional liquidity tier (20-day ADTV ≥ ₹10 Cr/day).',
    'SEC CAP': `Sector exposure cap (${SIG_DEF.maxPctPerSector || 20}%) reached across higher-ranked triggers in the same sector; suggested position size is trimmed to remaining headroom.`,
  };
  const TIER_TIPS = {
    Elite:    'Conviction ≥90 — technical, fundamental and multiple screeners all agree. Highest confidence tier.',
    High:     'Conviction 75–89 — strong setup, most signals confirm.',
    Standard: 'Conviction 60–74 — meets the minimum bar. Worth a closer look before sizing up.',
    Watch:    'Conviction below 60 — shown for visibility only, not a strong signal on its own.',
  };
  const rowsHtml = triggers.map(t => {
    const tagsHtml = t.tags.map(g => {
      let tip = TAG_TIPS[g.k];
      if (tip && typeof tip === 'object') tip = tip[g.v] || '';
      if (g.k === 'WL') tip = 'This stock is on your own Tickertape watchlist.';
      if (g.k === 'EARN') {
        const d = t.earnDetail || {};
        tip = `Earnings acceleration ${t.earnScore}/100`
          + (d.latestQuarter ? ` (latest reported: ${d.latestQuarter})` : '')
          + ` — sales YoY ${d.salesYoY != null ? d.salesYoY + '%' : '—'}, profit YoY ${d.profitYoY != null ? d.profitYoY + '%' : '—'};`
          + ` accelerating quarters: profit ${d.profitAccel ?? 0}/3, sales ${d.salesAccel ?? 0}/3;`
          + ` OPM 2Q change ${d.opmDelta2Q != null ? (d.opmDelta2Q > 0 ? '+' : '') + d.opmDelta2Q + 'pp' : '—'}.`
          + (t.earnDrift ? ` 🚀 Results landed ~${d.driftDays ?? '?'} trading days ago — inside the ${EARN_DRIFT_DAYS}-day post-earnings drift window, when Indian small/midcaps re-rate most.` : '');
      }
      return `<span class="tag ${g.cls}${tip ? ' tip' : ''}"${tip ? ` tabindex="0" data-tip="${esc(tip)}"` : ''}>${esc(g.k)}${g.v ? ' ' + esc(g.v) : ''}</span>`;
    }).join('');
    const ttUrl = t.url || `https://www.tickertape.in/stocks/${(t.name || t.ticker).toLowerCase().replace(/\s+ltd$/, '').replace(/\s+/g, '-')}-${t.ticker}`;
    const sigLabel = t.signalType === 'LIVE_BREAKOUT' ? '🟢 LIVE break' : t.signalType === 'BREAKOUT_VALID' ? '✅ Valid EOD' : t.signalType === 'DMA200_RECLAIM' ? '🔄 200-DMA reclaim' : '🌊 Surge';
    const sigCls = t.signalType === 'LIVE_BREAKOUT' ? 'sig-live' : t.signalType === 'BREAKOUT_VALID' ? 'sig-valid' : t.signalType === 'DMA200_RECLAIM' ? 'sig-dma' : 'sig-surge';
    const sigBadge = `<span class="sig ${sigCls} tip" tabindex="0" data-tip="${esc(SIG_TIPS[t.signalType] || '')}">${sigLabel}</span>`;
    const extBadge = (t.extPct != null && t.extPct > 5) ? EXT.extensionBadge(t.extPct) : '';
    const tierTip = TIER_TIPS[t.tier] || '';

    // ── Timing line: freshness / enter-by window + ATR-based time-to-target ──
    const tm = t.timing || {};
    const ageTxt = tm.ageDays == null ? '' : tm.ageDays === 0 ? 'today' : tm.ageDays === 1 ? '1d ago' : `${tm.ageDays}d ago`;
    const enterByTxt = tm.enterBy ? new Date(tm.enterBy).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '';
    const freshCls = tm.freshness === 'fresh' ? 'fresh-ok' : tm.freshness === 'aging' ? 'fresh-aging' : 'fresh-stale';
    const freshTip = tm.freshness === 'stale'
      ? `First triggered ${ageTxt} — past the ~${ENTER_BY_DAYS}-day action window. Chasing an extended breakout carries worse risk/reward; prefer waiting for the next base.`
      : `First appeared on this list ${ageTxt}. Breakouts are best taken while fresh — act on or before ${enterByTxt} (about ${ENTER_BY_DAYS} days / 5 trading sessions), and only while price is still near the pivot.`;
    const etaTxt = (tm.etaWeeksLow != null && tm.etaWeeksHigh != null) ? `~${tm.etaWeeksLow}–${tm.etaWeeksHigh} wks to target` : '';
    const etaTip = 'Rough estimate only: assumes the stock advances about 0.4×ATR per trading day toward the target. Exits are condition-driven (target/stop/trailing-stop), not this date.';
    const timingHtml = `<div class="timing">`
      + `<span class="clk ${freshCls} tip" tabindex="0" data-tip="${esc(freshTip)}">🕒 ${ageTxt}${enterByTxt ? ` · buy-by ${enterByTxt}` : ''}</span>`
      + (etaTxt ? ` <span class="eta tip" tabindex="0" data-tip="${esc(etaTip)}">⏳ ${etaTxt}</span>` : '')
      + `</div>`;
    const rp = t.rideParts || {};
    const rideCls = t.rideScore >= 70 ? 'ride-hi' : t.rideScore >= 50 ? 'ride-mid' : 'ride-lo';
    const rideTip = `Rideability ${t.rideScore}/100 — momentum ${rp.momentum||0}/30 · base ${rp.base||0}/20 · room-to-run ${rp.room||0}/25 · hold-conviction ${rp.conviction||0}/25 · earnings fuel ${rp.fuel||0}/15${isBear ? ' (bear tape: halved)' : ''}`;
    return `<tr data-ticker="${esc(t.ticker.toLowerCase())}" data-name="${esc((t.name||'').toLowerCase())}" data-tier="${esc(t.tier)}" data-signal="${esc(t.signalType)}" data-wl="${t.inWatchlist?'1':'0'}" data-ride="${t.rideScore||0}">
      <td>
        <div class="stock">
          <div class="name-row">
            <a class="ticker" href="${esc(ttUrl)}" target="_blank" rel="noopener">${esc(t.name)}</a>
            ${stockActions.buttonsHtml({ ticker: t.ticker, name: t.name, price: t.entry || t.livePrice || t.eodPrice, panel: triggerPanel(t, isBear) })}
          </div>
          <div class="sub">${esc(t.ticker)}${t.sector ? ' · '+esc(t.sector) : ''}${t.inWatchlist?' · <span class="wl tip" tabindex="0" data-tip="On your personal Tickertape watchlist.">★ WL</span>':''}</div>
          <div class="tags">${sigBadge} ${tagsHtml}${extBadge ? ' ' + extBadge : ''}</div>
          ${timingHtml}
        </div>
      </td>
      <td class="num"><span class="ride ${rideCls} tip" tabindex="0" data-tip="${esc(rideTip)}">${t.rideScore}</span></td>
      <td class="num"><span class="conv ${t.tierCls}">${t.conviction}</span><div class="sub tip" tabindex="0" data-tip="${esc(tierTip)}">${esc(t.tier)}</div></td>
      <td class="num">${fmtPrice(t.entry)}<div class="sub">live <span data-live-px="${esc(t.ticker)}">${fmtPrice(t.livePrice ?? t.eodPrice)}</span></div></td>
      <td class="num">${fmtPrice(t.pivot)}<div class="sub">${t.pctBelowPivot != null && t.pctBelowPivot >= 0 ? fmtPct(-t.pctBelowPivot) : (t.pctBelowPivot != null ? fmtPct(-t.pctBelowPivot) : '—')}</div></td>
      <td class="num stop">${fmtPrice(t.stop)}<div class="sub">-${t.riskPct}%</div></td>
      <td class="num targ">${fmtPrice(t.target)}<div class="sub">R:R ${t.rr}${t.targetKind === 'structural' ? '' : ' <span class="tip tip-r" tabindex="0" data-tip="No prior high was available above the pivot, so this target is a volatility-based estimate rather than a structural level. Manage the exit actively.">*</span>'}</div></td>
      <td class="num">${t.sizePct != null ? t.sizePct + '%' : '—'}<div class="sub">of portfolio</div></td>
      <td class="num">${t.atr14 != null ? fmtPrice(t.atr14) : '—'}<div class="sub">${t.atrPct != null ? t.atrPct.toFixed(1) + '% atr' : ''}</div></td>
    </tr>`;
  }).join('');

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>Triggers — Right-Time Entry</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{--bg:#0c0c10;--s1:#12121a;--s2:#181822;--bd:#23232f;--t1:#e4e4ea;--t2:#9a9aa6;--t3:#6a6a82;--gn:#22c55e;--rd:#ef4444;--am:#f59e0b;--vi:#a855f7;--bl:#60a5fa}
*{box-sizing:border-box}
body{background:var(--bg);color:var(--t1);font-family:system-ui,-apple-system,Segoe UI,sans-serif;margin:0;padding:0;font-size:14px}
.header{background:var(--s1);border-bottom:1px solid var(--bd);padding:18px 24px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px}
.header h1{margin:0;font-size:1.2rem;display:flex;align-items:center;gap:10px}
.header .sub{color:var(--t2);font-size:.78rem}
.nav-links{display:flex;gap:8px;flex-wrap:wrap}
.nav-links a{color:var(--t2);text-decoration:none;font-size:.78rem;padding:4px 10px;border:1px solid var(--bd);border-radius:6px}
.nav-links a:hover{color:var(--t1);background:var(--s2)}
.regime-bar{padding:10px 24px;font-size:.85rem;border-bottom:1px solid var(--bd)}
.regime-bull{background:rgba(34,197,94,.08);color:#bbf7d0}
.regime-bear{background:rgba(239,68,68,.10);color:#fecaca}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;padding:14px 24px;background:var(--s1);border-bottom:1px solid var(--bd)}
.stat{background:var(--s2);border:1px solid var(--bd);border-radius:8px;padding:10px 12px}
.stat .v{font-size:1.3rem;font-weight:700}
.stat .l{color:var(--t2);font-size:.7rem;text-transform:uppercase;letter-spacing:.06em;margin-top:2px}
.controls{padding:12px 24px;background:var(--bg);border-bottom:1px solid var(--bd);display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.controls input{background:var(--s2);border:1px solid var(--bd);color:var(--t1);padding:8px 12px;border-radius:8px;font-size:.85rem;flex:1;min-width:200px}
.fbtn{background:var(--s2);border:1px solid var(--bd);color:var(--t1);padding:6px 12px;border-radius:8px;font-size:.78rem;cursor:pointer}
.fbtn.active{background:#0ea5e9;border-color:#0284c7;color:#fff}
.fbtn:hover{background:var(--s1)}
table{width:100%;border-collapse:collapse}
thead{background:var(--s1);position:sticky;top:0;z-index:2}
th{text-align:left;padding:10px 12px;font-size:.7rem;color:#7dd3fc;text-transform:uppercase;letter-spacing:.06em;border-bottom:1px solid var(--bd);font-weight:700}
td{padding:12px;border-bottom:1px solid var(--bd);vertical-align:top}
tr.hide{display:none}
.num{text-align:right;font-variant-numeric:tabular-nums}
.stop{color:#fca5a5}
.targ{color:#86efac}
.stock .ticker{color:var(--t1);font-weight:700;text-decoration:none;font-size:.95rem}
.stock .sub{color:var(--t2);font-size:.72rem;margin-top:2px}
.stock .tags{margin-top:6px;display:flex;flex-wrap:wrap;gap:4px}
.timing{margin-top:6px;display:flex;flex-wrap:wrap;gap:8px;font-size:.7rem}
.timing .clk,.timing .eta{color:var(--t2)}
.timing .clk.fresh-ok{color:#4ade80}
.timing .clk.fresh-aging{color:#fbbf24}
.timing .clk.fresh-stale{color:#f87171}
.wl{color:var(--am)}
.tag{display:inline-block;font-size:.65rem;font-weight:700;padding:1px 6px;border-radius:4px;letter-spacing:.04em;text-transform:uppercase}
.tag-buy{background:rgba(34,197,94,.18);color:#22c55e;border:1px solid rgba(34,197,94,.4)}
.tag-build{background:rgba(245,158,11,.18);color:#f59e0b;border:1px solid rgba(245,158,11,.4)}
.tag-mbf{background:rgba(96,165,250,.18);color:#60a5fa;border:1px solid rgba(96,165,250,.4)}
.tag-ir{background:rgba(168,85,247,.18);color:#c084fc;border:1px solid rgba(168,85,247,.4)}
.tag-creamy{background:rgba(236,72,153,.18);color:#f9a8d4;border:1px solid rgba(236,72,153,.4)}
.tag-rocket{background:rgba(239,68,68,.18);color:#fca5a5;border:1px solid rgba(239,68,68,.4)}
.tag-wl{background:rgba(245,158,11,.18);color:#fbbf24;border:1px solid rgba(245,158,11,.4)}
.tag-asm{background:rgba(245,158,11,.22);color:#fcd34d;border:1px solid rgba(245,158,11,.55)}
.tag-ban{background:rgba(239,68,68,.22);color:#f87171;border:1px solid rgba(239,68,68,.55)}
.tag-bulk{background:rgba(34,197,94,.18);color:#4ade80;border:1px solid rgba(34,197,94,.45)}
.tag-dma{background:rgba(59,130,246,.18);color:#93c5fd;border:1px solid rgba(59,130,246,.45)}
.tag-earn{background:rgba(168,85,247,.18);color:#d8b4fe;border:1px solid rgba(168,85,247,.45)}
.sig{display:inline-block;font-size:.65rem;font-weight:700;padding:1px 8px;border-radius:4px;letter-spacing:.04em}
.sig-live{background:#15803d;color:#dcfce7}
.sig-valid{background:#0e7490;color:#cffafe}
.sig-surge{background:#7c2d12;color:#fed7aa}
.sig-dma{background:#1e3a8a;color:#dbeafe}
.conv{display:inline-block;width:42px;text-align:center;padding:4px 0;border-radius:6px;font-weight:800;font-size:1rem}
.ride{display:inline-block;width:42px;text-align:center;padding:4px 0;border-radius:6px;font-weight:800;font-size:1.05rem}
.ride-hi{background:rgba(34,197,94,.18);color:#4ade80;box-shadow:0 0 0 1px rgba(34,197,94,.4) inset}
.ride-mid{background:rgba(234,179,8,.15);color:#facc15}
.ride-lo{background:rgba(148,163,184,.12);color:#94a3b8}
.tier-elite{background:#7c2d12;color:#fbbf24;border:1px solid #f59e0b}
.tier-high{background:#0e7490;color:#7dd3fc;border:1px solid #06b6d4}
.tier-mid{background:#1e3a8a;color:#bfdbfe;border:1px solid #60a5fa}
.tier-low{background:#374151;color:#d1d5db;border:1px solid #6b7280}
.empty{padding:48px 24px;text-align:center;color:var(--t2)}
/* ── Armed tier ── */
.armed{max-width:1500px;margin:18px auto 0;background:var(--s1);border:1px solid rgba(234,179,8,.3);border-radius:12px}
.armed summary{cursor:pointer;padding:13px 18px;font-weight:700;font-size:.92rem;color:#eab308;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.armed .arm-sub{font-size:.72rem;color:var(--t3);font-weight:400}
.arm-intro{font-size:.8rem;color:var(--t2);line-height:1.6;padding:0 18px 12px;margin:0}
.arm-intro b{color:var(--tx)}
.arm-table{font-size:.82rem}
.arm-badge{display:inline-block;padding:2px 7px;border-radius:4px;font-size:.66rem;font-weight:700;white-space:nowrap}
.arm-wait{background:rgba(234,179,8,.13);color:#eab308;border:1px solid rgba(234,179,8,.3)}
.arm-nov{background:rgba(148,163,184,.13);color:#94a3b8;border:1px solid rgba(148,163,184,.3)}
.arm-cleared{background:rgba(34,197,94,.12);color:#22c55e;border:1px solid rgba(34,197,94,.3)}
.arm-ext{background:rgba(239,68,68,.12);color:#f87171;border:1px solid rgba(239,68,68,.3)}
.arm-vcp{display:inline-block;padding:2px 7px;border-radius:4px;font-size:.66rem;font-weight:700;background:rgba(34,197,94,.12);color:#22c55e;border:1px solid rgba(34,197,94,.28)}
.near-hot{color:#22c55e;font-weight:700}
.near-warm{color:#eab308}
.near-bad{color:#f87171;font-weight:700}
.footer{padding:16px 24px;color:var(--t3);font-size:.72rem;border-top:1px solid var(--bd);line-height:1.6}
tbody tr:nth-child(even){background:rgba(255,255,255,.015)}
tbody tr:hover{background:rgba(125,211,252,.05)}
@media (max-width:680px){
  th:nth-child(8),td:nth-child(8),th:nth-child(7),td:nth-child(7){display:none}
}
/* ── Friendly hover tooltips ── */
.tip{position:relative;cursor:help;border-bottom:1px dotted var(--t3);outline:none}
.tip:hover::after,.tip:focus::after,.tip:hover::before,.tip:focus::before{opacity:1;visibility:visible}
.tip::after{content:attr(data-tip);position:absolute;left:50%;bottom:calc(100% + 8px);transform:translateX(-50%);background:#1c1c28;color:#e4e4ea;border:1px solid #2f2f42;padding:9px 11px;border-radius:8px;font-size:.72rem;font-weight:500;text-transform:none;letter-spacing:normal;white-space:normal;width:230px;line-height:1.45;box-shadow:0 10px 28px rgba(0,0,0,.5);opacity:0;visibility:hidden;transition:opacity .12s ease,visibility .12s ease;z-index:30;pointer-events:none}
.tip::before{content:'';position:absolute;left:50%;bottom:calc(100% + 3px);transform:translateX(-50%);border:5px solid transparent;border-top-color:#2f2f42;opacity:0;visibility:hidden;transition:opacity .12s ease;z-index:30}
.tip.tip-r::after{left:auto;right:-6px;transform:none}
.tip.tip-r::before{left:auto;right:14px;transform:none}
th .tip{color:inherit;text-transform:inherit;letter-spacing:inherit;font-weight:inherit}
.tip-ic{opacity:.55;font-size:.85em;margin-left:2px}
/* ── Legend / glossary ── */
details.legend{background:var(--s1);border-bottom:1px solid var(--bd)}
details.legend summary{padding:10px 24px;cursor:pointer;color:#7dd3fc;font-size:.8rem;font-weight:600;list-style:none;user-select:none}
details.legend summary::-webkit-details-marker{display:none}
details.legend summary::before{content:'▸ ';display:inline-block;transition:transform .15s}
details.legend[open] summary::before{transform:rotate(90deg)}
.legend-body{padding:4px 24px 18px;display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px;font-size:.78rem;color:var(--t2);line-height:1.55}
.legend-body h4{margin:0 0 6px;color:var(--t1);font-size:.75rem;text-transform:uppercase;letter-spacing:.05em}
.legend-body p{margin:0 0 6px}
.legend-chip{display:inline-block;padding:1px 7px;border-radius:4px;font-size:.68rem;font-weight:700;margin-right:2px}
${stockActions.css}
</style></head>
<body>
<div class="header">
  <h1>🎯 Triggers <span class="sub">Right-Time Entry Layer · ${esc(generatedAt)} IST</span></h1>
  <div class="nav-links">
    ${HUB_NAV_LINK}
    <a href="index.html">Dashboard</a>
    <a href="confluence.html">Confluence</a>
    <a href="breakout2.html">Breakout</a>
    <a href="apex.html">APEX</a>
    <a href="debate.html">Debate</a>
    <a href="prediction.html">Prediction</a>
  </div>
</div>
${banner}
<details class="legend">
  <summary>How to read this page — tiers, signals, tags &amp; the trade math (tap to expand)</summary>
  <div class="legend-body">
    <div>
      <h4>Conviction tiers</h4>
      <p><span class="legend-chip tier-elite">Elite</span> ≥90 — everything lines up: technical, fundamental and multiple screeners agree. Highest confidence.</p>
      <p><span class="legend-chip tier-high">High</span> 75–89 — strong setup, most signals confirm.</p>
      <p><span class="legend-chip tier-mid">Standard</span> 60–74 — meets the minimum bar. Worth a closer look before sizing up.</p>
      <p><span class="legend-chip tier-low">Watch</span> below 60 — shown for visibility only, not a strong signal on its own.</p>
    </div>
    <div>
      <h4>Signal badges</h4>
      <p><span class="sig sig-live">🟢 LIVE break</span> happening right now, intraday. Strongest confirmation — but re-check the live price before entry, it can move fast.</p>
      <p><span class="sig sig-valid">✅ Valid EOD</span> broke out yesterday and held for 2 days. More reliable, less time pressure.</p>
      <p><span class="sig sig-surge">🌊 Surge</span> today's volume spike closed above pivot. Earliest signal, higher chance of a false breakout.</p>
    </div>
    <div>
      <h4>Overlap tags</h4>
      <p><span class="tag tag-buy">APEX BUY</span>/<span class="tag tag-build">BUILD</span> fundamental quality check (profits, growth, debt, promoters) &nbsp; <span class="tag tag-mbf">MBF</span> long-term compounder scan &nbsp; <span class="tag tag-ir">IR</span> quality+growth+catalyst funnel &nbsp; <span class="tag tag-creamy">CREAMY</span> Tickertape High-Performance layer &nbsp; <span class="tag tag-rocket">ROCKET</span> aggressive momentum scan &nbsp; <span class="tag tag-wl">★ WL</span> on your own watchlist.</p>
      <p>More tags = more independent screeners agree on this stock — that's the Conviction overlap bonus.</p>
    </div>
    <div>
      <h4>The trade, in one line</h4>
      <p><b>Entry</b> → buy near here. <b>Stop</b> → set it the moment you buy, this is the whole risk plan. <b>Target</b> → a candidate SELL-HALF level (book half, breakeven-stop the rest, trail on the 21-day EMA). That hybrid was measured in <code>exit-lab.js</code> on a historical replay — it is <b>not</b> on Daily Refresh and is not a live proven rule. <b>Size%</b> → already sized so a stop-out costs ~1% of your portfolio.</p>
      <p>Every row already passed a ₹2 Cr/day liquidity floor and a 5-day earnings blackout — you're not seeing the risky, illiquid, or event-risk names.</p>
    </div>
    <div>
      <h4>Timing — the two clocks</h4>
      <p><span class="clk fresh-ok">🕒 fresh</span> / <span class="clk fresh-aging">aging</span> / <span class="clk fresh-stale">stale</span> shows how long a name has been an active trigger. Breakouts are best taken while fresh — the <b>buy-by</b> date is roughly ${ENTER_BY_DAYS} days (≈5 trading sessions) from when it first appeared. After that you're chasing an extended move.</p>
      <p><b>⏳ weeks to target</b> is a rough ATR-based estimate (assumes ~0.4×ATR of favourable drift per day), not a deadline. <b>Exits are condition-driven</b> — a stop, target, or trailing-stop hit — never a fixed calendar date. Once you enter, the exit engine manages trailing stops and flags a review if the trade stalls past ~60 days.</p>
    </div>
  </div>
</details>
<div class="stats">
  <div class="stat"><div class="v">${triggers.length}</div><div class="l tip" data-tip="Every stock currently on this page — already passed all gates below.">Active triggers</div></div>
  <div class="stat"><div class="v">${triggers.filter(t=>t.signalType==='LIVE_BREAKOUT').length}</div><div class="l tip" data-tip="Confirmed within the last live price update — happening right now.">Live breakouts</div></div>
  <div class="stat"><div class="v">${triggers.filter(t=>t.signalType==='BREAKOUT_VALID').length}</div><div class="l tip" data-tip="Broke out yesterday and held above the pivot for 2 days.">Valid EOD</div></div>
  <div class="stat"><div class="v">${triggers.filter(t=>t.signalType==='VOL_SURGE').length}</div><div class="l tip" data-tip="One-day volume spike above the pivot — earliest but least confirmed signal.">Vol surges</div></div>
  <div class="stat"><div class="v">${triggers.filter(t=>t.apexAction==='BUY').length}</div><div class="l tip" data-tip="Also rated BUY by the APEX fundamental screener — technical + fundamentals agree.">APEX BUY overlap</div></div>
  <div class="stat"><div class="v">${triggers.filter(t=>t.inWatchlist).length}</div><div class="l tip" data-tip="Stocks you're already tracking on your personal Tickertape watchlist.">In watchlist</div></div>
  <div class="stat"><div class="v" style="color:#eab308">${armed.length}</div><div class="l tip" data-tip="Armed setups: passed every gate except the break itself. Listed in their own section below with the exact price that turns each into a trigger.">🏹 Armed</div></div>
</div>
<div class="controls">
  <input id="q" placeholder="Search ticker or name…">
  <button class="fbtn active" data-f="all">All</button>
  <button class="fbtn" data-f="thrust" style="color:#4ade80;font-weight:700">🚀 Confirmed Thrust (+1.56% α)</button>
  <button class="fbtn" data-f="ride">🌊 Rideable (≥60)</button>
  <button class="fbtn" data-f="LIVE_BREAKOUT">🟢 Live</button>
  <button class="fbtn" data-f="BREAKOUT_VALID">✅ EOD Valid</button>
  <button class="fbtn" data-f="VOL_SURGE">🌊 Surge</button>
  <button class="fbtn" data-f="Elite">Elite tier</button>
  <button class="fbtn" data-f="High">High tier</button>
  <button class="fbtn" data-f="wl">★ My WL</button>
</div>
${triggers.length ? `<table>
  <thead><tr>
    <th>Stock &amp; Signal</th>
    <th class="num"><span class="tip" tabindex="0" data-tip="0-100 rideability score (momentum / base / room / hold-conviction / earnings fuel). Not the primary sort — score-lab found high Ride/conviction inverted vs 20-day alpha. Rows are ordered VOL_SURGE, then valid EOD, then live break, then conviction.">🌊 Ride</span></th>
    <th class="num"><span class="tip" tabindex="0" data-tip="0-100 score: 50% technical strength + 30% fundamental (APEX, if available) + a bonus for agreement across screeners. Discounted in bear regime.">Conviction</span></th>
    <th class="num"><span class="tip" tabindex="0" data-tip="The price that confirmed the trigger. Buy at or near this — if the stock has already run well past it, the setup is stale, wait for the next one.">Entry</span></th>
    <th class="num"><span class="tip" tabindex="0" data-tip="Top of the base the stock just broke out of (30-day high). Entry should sit at or just above this.">Pivot</span></th>
    <th class="num"><span class="tip" tabindex="0" data-tip="Your exit if the trade goes wrong. Set this as a stop-loss order immediately — it is not optional. = pivot minus 2x ATR(14).">Stop</span></th>
    <th class="num"><span class="tip tip-r" tabindex="0" data-tip="Candidate SELL-HALF level (prior high when available, else volatility-based). Hybrid half+EMA21 was measured in exit-lab on historical replay, not Daily. R:R below it is reward vs risk.">Target</span></th>
    <th class="num"><span class="tip tip-r" tabindex="0" data-tip="Suggested % of your total portfolio for this one position, sized so a stop-out costs about 1% of your equity (capped at 5%/name).">Size%</span></th>
    <th class="num"><span class="tip tip-r" tabindex="0" data-tip="Average daily price range over 14 days — how much this stock typically moves. Used to set the stop distance.">ATR14</span></th>
  </tr></thead>
  <tbody>${rowsHtml}</tbody>
</table>` : `<div class="empty">No <b>live</b> triggers right now — normal, most days nothing breaks out cleanly.${armed.length ? ` The <b>${armed.length} armed setup${armed.length === 1 ? '' : 's'}</b> below have finished plans and are waiting on a break; set an alert at the pivot.` : ' Check <a href="breakout2.html" style="color:#7dd3fc">breakout2.html</a> for setups still forming.'}</div>`}
${buildArmedSection(armed)}
<div class="footer">
  Entry = first confirmed close above pivot · Stop = pivot − ${SIG_DEF.stopAtrMult}×ATR(14) · Target = prior high when available, else entry + ${SIG_DEF.targetRRMult}×(entry−stop) · Size% = risk budget ${SIG_DEF.riskBudgetPct}% ÷ stop loss% (capped at ${SIG_DEF.maxPctPerName}%/name).
  <br>Every row already passed: liquidity floor (≥₹${(MIN_ADV20/1e7).toFixed(0)} Cr/day traded value), earnings blackout (≥${EARNINGS_BLACKOUT_DAYS} days to results), an over-extension check (entry not chased too far above pivot), and a surveillance gate (no ASM long-term stage ≥2 or GSM-listed names — exchange curbs kill breakout follow-through; milder ASM flags and the F&amp;O ban show as warning tags instead). Bear regime tightens the R:R floor to ${SIG_DEF.minRRBear} and suppresses score &lt; 70.
  <br>Not financial advice. Validate manually before placing orders.
</div>
${stockActions.bannerHtml}
${stockActions.modalHtml}
${stockActions.researchModalHtml}
<script>
${stockActions.setupScript}
${stockActions.js}
(function(){
  var q=document.getElementById('q');
  // Scope to the TRIGGER table only. 'tbody tr' would also grab the Armed tier's rows,
  // which have no data-signal/data-tier — so every signal-type filter would have hidden
  // the whole armed section, and the search box would have emptied it.
  var mainTable=document.querySelector('table:not(.arm-table)');
  var rows=mainTable?Array.from(mainTable.querySelectorAll('tbody tr')):[];
  var armedRows=Array.from(document.querySelectorAll('.arm-table tbody tr'));
  var activeF='all';
  function apply(){
    var term=(q.value||'').trim().toLowerCase();
    rows.forEach(function(r){
      var ok=true;
      if(activeF==='all'){} else if(activeF==='wl') ok = r.dataset.wl==='1';
      else if(activeF==='thrust') ok = r.dataset.signal==='VOL_SURGE' || r.dataset.signal==='BREAKOUT_VALID';
      else if(activeF==='ride') ok = (+r.dataset.ride) >= 60;
      else if(activeF==='Elite'||activeF==='High') ok = r.dataset.tier===activeF;
      else ok = r.dataset.signal===activeF;
      if(ok && term){ ok = r.dataset.ticker.includes(term)||r.dataset.name.includes(term); }
      r.classList.toggle('hide', !ok);
    });
    // The armed tier responds to the search box (and to the WL / VCP-ish filters where
    // they make sense) but never to a signal-type filter, since it has no signal yet.
    armedRows.forEach(function(r){
      var ok=true;
      if(activeF==='wl') ok = r.dataset.wl==='1';
      if(ok && term){ ok = r.dataset.ticker.includes(term)||r.dataset.name.includes(term); }
      r.classList.toggle('hide', !ok);
    });
  }
  q && q.addEventListener('input', apply);
  document.querySelectorAll('.fbtn').forEach(function(b){
    b.addEventListener('click', function(){
      document.querySelectorAll('.fbtn').forEach(function(x){x.classList.remove('active');});
      b.classList.add('active'); activeF=b.dataset.f; apply();
    });
  });
})();
</script>
${stockActions.sectorWindScript}
</body></html>`;
}

async function main() {
  console.log('Building triggers...');
  const regime = loadRegime();
  if (!regime.available) console.warn('  regime.json not available — FAIL-CLOSED: bear gates active');
  else if (regime.degraded) console.warn(`  regime.json ${regime.degradedReason} — keeping last known regime (${regime.isBearMarket ? 'BEAR' : 'BULL'})`);

  const b2Raw    = readJson(B2_PATH, []) || [];
  const apex     = readJson(APEX_PATH, []) || [];
  const mbf      = readJson(MBF_PATH, []) || [];
  const ir       = readJson(IR_PATH, []) || [];
  const creamy   = readJson(CREAMY_PATH, []) || [];
  const rocket   = readJson(ROCKET_PATH, []) || [];
  const liveRaw  = readJson(LIVE_PATH, { prices: {} }) || { prices: {} };
  const livePrices = liveRaw.prices || {};
  // Staleness check: a LIVE_BREAKOUT confirmed against a days-old quote is fiction.
  let liveFresh = false;
  const liveTs = liveRaw.ts || (liveRaw.generatedAt ? new Date(liveRaw.generatedAt).getTime() : null);
  if (liveTs) {
    const ageH = (Date.now() - liveTs) / 3.6e6;
    liveFresh = isFinite(ageH) && ageH <= LIVE_STALE_HOURS;
    if (!liveFresh) console.warn(`  live-prices.json is ${ageH.toFixed(1)}h old — LIVE_BREAKOUT confirmation disabled this run`);
  } else {
    console.warn('  live-prices.json has no timestamp — LIVE_BREAKOUT confirmation disabled this run');
  }
  const earningsData = loadEarnings();
  if (!earningsData) console.warn('  earnings-calendar.json not available — earnings blackout inactive');
  let surveillance = loadSurveillance();
  if (!surveillance) {
    console.warn('  surveillance.json not available — surveillance gate inactive');
  // audit-ok: an untimestamped feed is treated as stale, which DISABLES the gate and is logged loudly; blocking every name on missing data would empty the page
  } else if (surveillance.ageHours == null || surveillance.ageHours > SURV_STALE_HOURS) {
    console.warn(`  surveillance.json is ${surveillance.ageHours == null ? 'untimestamped' : surveillance.ageHours.toFixed(0) + 'h old'} (>${SURV_STALE_HOURS}h) — surveillance gate inactive this run`);
    surveillance = null;
  }
  const dealsData = loadDeals();
  const urlMap = readJson(TURL_PATH, {}) || {};
  // Conviction-to-hold inputs for the Ride Score: Screener.in fundamental screen +
  // marquee-investor holdings (both optional sidecars; empty sets if absent).
  const _screenerin = readJson(path.join(DOCS, 'screenerin-tickers.json'), null);
  const fundSet = new Set(((_screenerin && _screenerin.rows) || []).map(r => (r.ticker || '').toUpperCase()));
  const _investors = readJson(path.join(DOCS, 'investors-tickers.json'), null);
  const marqueeSet = new Set(((_investors && _investors.rows) || []).map(r => (r.ticker || '').toUpperCase()));
  // Earnings acceleration + post-results drift (optional sidecar from fetch-earnings-quality).
  const _eq = readJson(path.join(DOCS, 'earnings-quality.json'), null);
  const earnMap = _eq ? require('./lib/earnings-quality').buildMap(_eq, { windowDays: EARN_DRIFT_DAYS }) : new Map();
  if (earnMap.size) {
    const drifting = [...earnMap.values()].filter(e => e.inDrift).length;
    console.log(`  Earnings quality: ${earnMap.size} stocks scored · ${drifting} in post-results drift window (${EARN_DRIFT_DAYS}d)`);
  }
  const watchTickers = loadWatchlistTickers();

  // Detect old (compact) breakout2 sidecars and warn so the operator knows to regen
  if (b2Raw.length && b2Raw[0].pivot === undefined) {
    console.warn('  breakout2-data.json missing pivot/atr14/breakoutValid fields — regenerate via `npm run breakout2` to populate. Skipping trigger build.');
    return { triggers: [], skipped: true };
  }

  // Load the previous snapshot FIRST — buildTriggers uses it for hysteresis (holding a
  // just-broken name through small pullbacks), and the list-diff below uses it too.
  const prevPayload = readJson(OUT_JSON, null);
  const prevTriggers = (prevPayload && Array.isArray(prevPayload.triggers)) ? prevPayload.triggers : [];
  const prevMap = new Map(prevTriggers.map(t => [t.ticker, t]));

  const hygieneCtx = loadHygieneContext(DOCS);
  const { triggers, armed } = buildTriggers({
    b2: b2Raw, apex, mbf, ir, creamy, rocket, livePrices, liveFresh, earningsData,
    surveillance, dealsData, regime, urlMap, watchTickers, prevMap, fundSet, marqueeSet, earnMap, hygieneCtx,
  });

  // List-diff: compare against the snapshot this run is about to overwrite so
  // we can flag stocks that just entered or dropped off the trigger list —
  // distinct from checkBreakoutTriggers() in monitor.js, which re-confirms
  // whether an *existing* trigger is still live-actionable.
  const currMap = new Map(triggers.map(t => [t.ticker, t]));

  const added = triggers
    .filter(t => !prevMap.has(t.ticker))
    .map(t => ({ ticker: t.ticker, name: t.name, sector: t.sector, url: t.url, signalType: t.signalType, conviction: t.conviction, tier: t.tier, entry: t.entry }));

  const b2ByTicker = new Map(b2Raw.map(r => [r.ticker, r]));
  const isBearNow = !!regime.isBearMarket;
  const minScoreNow = isBearNow ? 70 : 55;
  const removed = [];
  for (const [ticker, prevT] of prevMap) {
    if (currMap.has(ticker)) continue;
    removed.push({
      ticker, name: prevT.name, sector: prevT.sector,
      lastSignalType: prevT.signalType, lastConviction: prevT.conviction, lastTier: prevT.tier,
      reason: explainRemoval(ticker, { b2ByTicker, minScore: minScoreNow, earningsData, surveillance }),
    });
  }
  if (added.length || removed.length) console.log(`  List diff: +${added.length} entered, -${removed.length} dropped`);

  // Freshness clock: carry forward firstSeen from the previous snapshot (keyed by
  // ticker = "the opportunity"); a name absent last run is treated as newly fresh.
  // Then attach the timing model (enter-by window + ATR-based time-to-target).
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  for (const t of triggers) {
    const prev = prevMap.get(t.ticker);
    const firstSeen = (prev && prev.timing && prev.timing.firstSeen) ? prev.timing.firstSeen : nowIso;
    t.timing = computeTiming(t, firstSeen, nowMs);
  }

  // Persist machine-readable feed
  const payload = {
    generatedAt: nowIso,
    regime: { isBearMarket: regime.isBearMarket, ema26: regime.ema26, price: regime.price, ret22D: regime.ret22D },
    counts: {
      total: triggers.length,
      live: triggers.filter(t => t.signalType === 'LIVE_BREAKOUT').length,
      valid: triggers.filter(t => t.signalType === 'BREAKOUT_VALID').length,
      surge: triggers.filter(t => t.signalType === 'VOL_SURGE').length,
      reclaim: triggers.filter(t => t.signalType === 'DMA200_RECLAIM').length,
      armed: armed.length,
    },
    changes: { added, removed },
    triggers,
    // Tier 2: consumers (Trade Simulator, email) can pre-load these buy levels.
    armed,
  };
  fs.writeFileSync(OUT_JSON, JSON.stringify(payload, null, 2));

  // HTML
  const generatedAt = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
  fs.writeFileSync(OUT_HTML, buildHtml({ triggers, armed, regime, generatedAt }));

  // Append to outcome ledger (one row per trigger, deduped per day+ticker+signalType)
  const date = todayIST();
  const rows = triggers.map(t => ({
    date,
    screener: 'triggers',
    signalType: t.signalType,
    ticker: t.ticker,
    name: t.name,
    sector: t.sector,
    entry: t.entry,
    pivot: t.pivot,
    stop: t.stop,
    target: t.target,
    rr: t.rr,
    sizePct: t.sizePct,
    score: t.conviction,
    regime: regime.isBearMarket ? 'BEAR' : 'BULL',
    extras: {
      breakoutScore: t.breakoutScore,
      apexScore: t.apexScore,
      apexAction: t.apexAction,
      rsRating: t.rsRating,
      confluence: t.confluence,
      tier: t.tier,
      basis: t.basis,
    },
  }));
  // Log the ARMED tier too, under its own signalType, entered at the pivot (the price at
  // which it would become a real trigger). This is a SHADOW cohort: it costs nothing, and
  // in a few weeks score-lab/factor-lab can answer two questions with data instead of
  // opinion — is the armed tier worth trading at all, and does a confirmed VCP base
  // actually beat one without (i.e. should vcpPass be a gate or just points)?
  const armedRows = armed.map(a => ({
    date,
    screener: 'triggers',
    signalType: a.state === 'BROKE_NO_VCP' ? 'ARMED_NO_VCP' : 'ARMED',
    ticker: a.ticker,
    name: a.name,
    sector: a.sector,
    entry: a.entry,            // the pivot — a limit order would fill here, not at today's price
    pivot: a.pivot,
    stop: a.stop,
    target: a.target,
    rr: a.rr,
    sizePct: a.sizePct,
    score: a.score,
    regime: regime.isBearMarket ? 'BEAR' : 'BULL',
    extras: {
      vcpPass: a.vcpPass, stage2: a.stage2, atrPct: a.atrPct,
      pctToPivot: a.pctToPivot, dma200Cross: a.dma200Cross, tier: 'ARMED',
    },
  }));
  const lg = appendOutcomes(rows.concat(armedRows));
  console.log(`  Outcomes: +${lg.added} added (${lg.skipped} dupes/skipped, ${lg.total} total) — incl. ${armedRows.length} armed shadow rows`);

  console.log(`Triggers: ${triggers.length} live + ${armed.length} armed | live:${payload.counts.live} eod-valid:${payload.counts.valid} surge:${payload.counts.surge} 200dma-reclaim:${payload.counts.reclaim}`);
  console.log(`Wrote ${OUT_JSON} and ${OUT_HTML}`);
  return payload;
}

if (require.main === module) main().catch(e => { console.error('Error:', e); process.exit(1); });
module.exports = { main };
