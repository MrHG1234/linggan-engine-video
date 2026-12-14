#!/bin/bash
set -uo pipefail
export PATH="/Users/wayne/.local/bin:/Users/wayne/.local/node/bin:$PATH"
cd "/Users/wayne/WorkBuddy/短视频引擎"
D="/Users/wayne/WorkBuddy/短视频引擎/docs"
P="$D/_拍板-claudex-prompt-20261208.txt"
OUT="$D/_拍板-claudex-stdout-20261208.txt"
ERR="$D/_拍板-claudex-stderr-20261208.txt"
{ echo "==== START $(date '+%Y-%m-%d %H:%M:%S %Z') ===="; echo "HEAD=$(git rev-parse --short HEAD)"; echo "PROMPT_BYTES=$(wc -c < "$P")"; } > "$OUT"
echo "==== START $(date '+%Y-%m-%d %H:%M:%S %Z') ====" > "$ERR"
[ -s "$P" ] || { echo "PROMPT FILE EMPTY/MISSING" | tee -a "$OUT" >> "$ERR"; exit 2; }
[ -s "$D/短视频版-20261208拍板变更说明.md" ] || { echo "BRIEF MISSING" | tee -a "$OUT" >> "$ERR"; exit 2; }
set +e
/Users/wayne/.local/bin/claudex --dangerously-skip-permissions --permission-mode bypassPermissions --add-dir "$D" --add-dir "/Users/wayne/WorkBuddy/短视频引擎/server/src" -p "$(cat "$P")" >> "$OUT" 2>> "$ERR"
EC=$?
echo "==== END $(date '+%Y-%m-%d %H:%M:%S %Z') CLAUDEX_EXIT=$EC ====" >> "$OUT"
echo "==== END $(date '+%Y-%m-%d %H:%M:%S %Z') CLAUDEX_EXIT=$EC ====" >> "$ERR"
exit "$EC"
