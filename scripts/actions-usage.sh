#!/usr/bin/env bash
# GitHub Actions minutes used by this repo since a date (billable runner time, as GitHub counts it).
# Usage: scripts/actions-usage.sh [YYYY-MM-DD]   (default: first of this month)
set -euo pipefail
REPO=${REPO:-$(gh repo view --json nameWithOwner -q .nameWithOwner)}
SINCE=${1:-$(date +%Y-%m-01)}
total=0
echo "run | workflow | status | minutes"
for id in $(gh api --paginate "repos/$REPO/actions/runs?created=>=$SINCE&per_page=100" -q '.workflow_runs[].id'); do
  row=$(gh api "repos/$REPO/actions/runs/$id" -q '[.name,.conclusion // .status]|@tsv')
  ms=$(gh api "repos/$REPO/actions/runs/$id/timing" -q '.billable.UBUNTU.total_ms // 0')
  min=$(awk "BEGIN{printf \"%.1f\", $ms/60000}")
  echo "$id | $row | $min"
  total=$(awk "BEGIN{print $total + $ms}")
done
awk "BEGIN{printf \"TOTAL billable minutes since $SINCE: %.1f of 2000 free/month (private repo)\n\", $total/60000}"
