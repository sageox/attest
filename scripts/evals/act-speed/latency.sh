#!/bin/sh
# Latency only, on a host held for the measurement.
#   ACT_SPEED_LOCK=<file> ROUNDS=2 ./latency.sh
# Each round times a quarter of the tasks (10) per arm and phase; four rounds
# cover every task once. Arms alternate inside a round, and each lock hold
# stays under 2 minutes. Appends to results/latency.jsonl.
set -eu
cd "$(dirname "$0")"
OUT="${ACT_SPEED_OUT:-results}"
ROUNDS="${ROUNDS:-4}"
FIRST_ROUND="${FIRST_ROUND:-1}"
mkdir -p "$OUT"

hold() {
  started=$(date +%s)
  if [ -n "${ACT_SPEED_LOCK:-}" ]; then
    lockf -k "$ACT_SPEED_LOCK" sh -c "$1" || echo "HOLD FAILED: $1"
  else
    sh -c "$1" || echo "HOLD FAILED: $1"
  fi
  echo "hold took $(($(date +%s) - started))s including the wait for the lock"
}
run() {
  printf 'node run.mjs --timing locked --arm %s --phase %s --slice %s/4 --trial %s --out %s' "$1" "$2" "$3" "$3" "$OUT"
}

round="$FIRST_ROUND"
while [ "$round" -le "$ROUNDS" ]; do
  hold "$(run stagehand-cache first "$round")"
  hold "$(run replay first "$round") && $(run system1 first "$round") && $(run lexical first "$round")"
  hold "$(run attest-fast first "$round") && $(run attest-fast repeat "$round")"
  hold "$(run stagehand-cache repeat "$round") && $(run replay repeat "$round")"
  hold "$(run stagehand-cache change "$round")"
  hold "$(run replay change "$round") && $(run system1 change "$round") && $(run lexical change "$round")"
  hold "$(run attest-fast change "$round")"
  hold "$(run stagehand change "$round")"
  echo "ROUND $round DONE"
  round=$((round + 1))
done
node report.mjs "$OUT"
