#!/usr/bin/env bash
# Waits until every check run on $SHA except `ci` itself has completed, then exits 1 if any failed. A check that was
# re-run counts by its latest attempt. Needs GH_TOKEN (checks: read), REPO (owner/name) and SHA.
set -euo pipefail

SETTLE=${SETTLE:-30}     # seconds to let the other workflows register their check runs
POLL=${POLL:-20}

sleep "$SETTLE"
while :; do
  # Latest check run per name (highest id), excluding this gate: name, status, conclusion.
  runs=$(gh api --paginate "repos/$REPO/commits/$SHA/check-runs?per_page=100" --jq '.check_runs[]' \
    | jq -rs '[.[] | select(.name != "ci")] | group_by(.name) | map(max_by(.id))
              | .[] | [.name, .status, (.conclusion // "")] | @tsv')
  pending=$(awk -F'\t' '$2 != "completed"' <<<"$runs")
  if [ -z "$pending" ]; then break; fi
  echo "waiting on: $(cut -f1 <<<"$pending" | paste -sd, -)"
  sleep "$POLL"
done

echo "$runs" | column -t -s $'\t'
# success, neutral and skipped pass; failure, cancelled, timed_out, action_required and stale don't.
bad=$(awk -F'\t' '$3 != "success" && $3 != "neutral" && $3 != "skipped"' <<<"$runs")
if [ -n "$bad" ]; then
  echo "::error::checks not passing: $(cut -f1 <<<"$bad" | paste -sd, -)"
  exit 1
fi
echo "all $(grep -c . <<<"$runs" || true) checks passed"
