#!/usr/bin/env bash
# Re-run the compounder walk-forward when docs/compounder-backtest.json is missing
# or older than STALE_DAYS (weekly by default). Capped --max so Daily stays in budget.
set -euo pipefail

REPORT=docs/compounder-backtest.json
STALE_DAYS=${COMPOUNDER_BT_STALE_DAYS:-7}
NOW_EPOCH=$(date +%s)
STALE_SECS=$((STALE_DAYS * 86400))

need_refresh=false
reason=""

if [ ! -f "$REPORT" ]; then
  need_refresh=true
  reason="missing"
else
  iso=$(git log -1 --format="%cI" -- "$REPORT" 2>/dev/null || true)
  if [ -z "$iso" ]; then
    then_epoch=$(stat -c %Y "$REPORT" 2>/dev/null || echo 0)
  else
    then_epoch=$(date -d "$iso" +%s)
  fi
  age=$((NOW_EPOCH - then_epoch))
  if [ "$age" -ge "$STALE_SECS" ]; then
    need_refresh=true
    reason="age-$((age / 86400))d"
  fi
fi

if [ "$need_refresh" != true ]; then
  echo "compounder-backtest.json is fresh (<${STALE_DAYS}d) — skip"
  exit 0
fi

echo "Refreshing compounder backtest ($reason) via node backtest-compounders.js --max 80 ..."
node backtest-compounders.js --max 80
echo "Wrote $REPORT"
