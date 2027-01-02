#!/bin/sh
# Reruns the correctness and token matrix, then prints the table.
#   ./run.sh            3 trials
#   TRIALS=1 ./run.sh   quick pass
# Correctness, wrong clicks, refusals, model calls and token counts do not
# depend on host load, so this needs no quiet machine. The latency it records
# is labeled "contended"; ./latency.sh measures latency on a held host.
# Resumable: tasks already in the results directory are skipped, so rerunning
# this after a stop only runs what is missing. FRESH=1 starts over.
# TAGS=a,b limits the run to tasks with those hard-case tags, in that order.
set -eu
cd "$(dirname "$0")"
OUT="${ACT_SPEED_OUT:-results}"
TRIALS="${TRIALS:-3}"
FIRST_TRIAL="${FIRST_TRIAL:-1}"
[ -z "${FRESH:-}" ] || rm -rf "$OUT"
mkdir -p "$OUT"
# The attest-fast arm runs the built product module. Built every time: a dist
# left from before an edit would be measured as if it were the edit.
(cd ../../.. && pnpm build)

# A failed cell must not end the run: report.mjs names every cell that came up
# short, and refuses to pass.
cell() {
  # Every cell that was asked for, so the report can name one that left no
  # sample at all.
  grep -qx "$1 $2 $3" "$OUT/cells.txt" 2>/dev/null || echo "$1 $2 $3" >>"$OUT/cells.txt"
  node run.mjs --arm "$1" --phase "$2" --trial "$3" --out "$OUT" ${TAGS:+--tags "$TAGS"} ||
    echo "CELL FAILED: $*"
}

# One model request at a time. `system1` and `lexical` keep nothing between
# runs, so they have no repeat phase. Stagehand without a cache is measured on
# the changed page only: on the first page it takes the same path as
# stagehand-cache starting from an empty cache.
trial="$FIRST_TRIAL"
while [ "$trial" -le "$TRIALS" ]; do
  for phase in first repeat change; do
    cell replay "$phase" "$trial"
    cell attest-fast "$phase" "$trial"
    cell stagehand-cache "$phase" "$trial"
    if [ "$phase" != repeat ]; then
      cell system1 "$phase" "$trial"
      cell lexical "$phase" "$trial"
    fi
  done
  cell stagehand change "$trial"
  echo "TRIAL $trial DONE"
  trial=$((trial + 1))
done
node report.mjs "$OUT"
