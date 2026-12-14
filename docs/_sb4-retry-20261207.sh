#!/bin/bash
D="/Users/wayne/WorkBuddy/短视频引擎/docs"
LOG="$D/_sb4-retry-log-20261207.txt"
for i in $(seq 1 12); do
  echo "attempt $i $(date '+%H:%M:%S')" >> "$LOG"
  bash "$D/_sb4-claudex-launch-20261207.sh"
  if grep -q "Request rejected (429)" "$D/_sb4-claudex-stdout-20261207.txt"; then
    echo "  429, sleep 180" >> "$LOG"; sleep 180
  else
    echo "  finished/other (see stdout)" >> "$LOG"; break
  fi
done
echo "retry loop ended $(date '+%H:%M:%S')" >> "$LOG"
