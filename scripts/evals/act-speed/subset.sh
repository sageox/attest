#!/bin/sh
# The hard cases only, one trial: a control that changed behind the same
# selector, a target or value that is missing or gone, a page that really says
# "None", near-duplicates, and the over-limit page.
cd "$(dirname "$0")"
ACT_SPEED_OUT="${ACT_SPEED_OUT:-results-subset}" TRIALS=1 \
  TAGS=same-selector-new-control,missing,literal-none,gone-in-v2,near-dup,over-limit ./run.sh
