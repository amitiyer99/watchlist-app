#!/usr/bin/env bash
# Full intraday refresh — all HTML pages + live-prices.json during NSE session.
# Called by .github/workflows/market-refresh.yml every 10 minutes.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD="${PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD:-1}"

run() {
  echo ""
  echo ">>> node $*"
  if node "$@"; then
    return 0
  fi
  echo "FAILED: node $* (exit $?)"
  return 1
}

run_optional() {
  run "$@" || echo "WARN: optional step failed: $*"
}

CRITICAL_FAILED=0
WARN_FAILED=0

echo "=== Market refresh $(TZ=Asia/Kolkata date '+%Y-%m-%d %H:%M') IST ==="

# Phase 1 — live prices + regime (fast)
run generate-prices.js || CRITICAL_FAILED=1
run generate-regime.js || CRITICAL_FAILED=1

# Phase 2 — breakout sidecars (required before triggers / confluence)
run generate-breakout2.js || CRITICAL_FAILED=1

# Phase 3 — screeners in parallel (rocket is flaky / optional — run after)
PIDS=()
for script in \
  generate-dashboard.js \
  generate-debate.js \
  generate-prediction.js \
  generate-apex.js \
  generate-multibagger.js \
  generate-creamy.js \
  generate-sectors.js \
  generate-indianresearch.js
do
  echo ">>> parallel: $script"
  node "$script" &
  PIDS+=($!)
done
for pid in "${PIDS[@]}"; do
  wait "$pid" || CRITICAL_FAILED=1
done

run_optional generate-rocket.js || WARN_FAILED=1

# Parallel generators all call appendOutcomes(). If the lock wait used to expire,
# the last writer silently dropped Multibagger rows (zero MBF lines in a 76k ledger).
# Re-stamp from the sidecar after the stampede so today's MBF names always land.
run_optional generate-multibagger.js --outcomes-only || WARN_FAILED=1

# Phase 4 — depends on breakout2 sidecars & screeners
run generate-triggers.js || CRITICAL_FAILED=1
run generate-alerts.js || CRITICAL_FAILED=1
run generate-confluence.js || CRITICAL_FAILED=1
run generate-bestpicks.js || CRITICAL_FAILED=1
run_optional generate-fiidii.js   # rebuild FII/DII page (trend/price fresh; deals fetched daily)
run_optional generate-investors.js # marquee-investor holdings page (reads sidecar fetched locally)
run_optional generate-sniper.js   # proven-signal shortlist (reads triggers.json — must run after triggers)
run_optional generate-action-desk.js # focused daily execution desk (reads sidecars)
run_optional generate-cockpit.js     # portfolio heat & exit cockpit (reads sidecars)
run_optional generate-special.js  # fixed-list special-stock dashboards (Yahoo bars + headlines)

# Phase 5 — email / exit alerts (non-fatal)
run_optional monitor.js --once

echo ""
echo "=== Staging git changes ==="
for f in \
  docs/live-prices.json docs/regime.json \
  docs/breakout2.html docs/breakout2-data.json docs/technicals.json docs/technicals-cache.json docs/nse-tickers.json \
  docs/index.html docs/alerts.html \
  docs/apex.html docs/multibagger.html docs/creamy.html \
  docs/sectors.html docs/sectors-data.json docs/indian-research.html \
  docs/confluence.html docs/debate.html docs/debate-data.json \
  docs/prediction.html docs/prediction-history.json \
  docs/triggers.html docs/triggers.json \
  docs/bestpicks.html docs/bestpicks-tickers.json \
  docs/rocket.html docs/rocket-tickers.json docs/rocket-diagnostics.json \
  docs/fiidii.html docs/sniper.html docs/action-desk.html docs/cockpit.html docs/investors.html \
  docs/special.html docs/special-data.json \
  docs/apex-tickers.json docs/creamy-tickers.json docs/multibagger-tickers.json \
  docs/indianresearch-tickers.json \
  docs/alert-log.json \
  screener-outcomes.json
do
  [ -f "$f" ] && git add -f "$f" || true
done

if ! bash scripts/ci-git-push.sh "data: market refresh $(date -u +'%H:%M') UTC"; then
  echo "ERROR: git push failed"
  exit 1
fi

if [ "$CRITICAL_FAILED" -ne 0 ]; then
  echo "WARN: one or more core generators failed — data was still pushed; check logs above"
fi
if [ "$WARN_FAILED" -ne 0 ]; then
  echo "WARN: optional generator(s) failed"
fi

echo "Market refresh OK (push succeeded)"
exit 0
