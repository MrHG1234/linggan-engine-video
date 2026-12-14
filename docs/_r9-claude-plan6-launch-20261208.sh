#!/bin/bash
set -uo pipefail
export PATH="/Users/wayne/.local/bin:/Users/wayne/.local/node/bin:$PATH"
R="/Users/wayne/WorkBuddy/短视频引擎"
D="$R/docs"
cd "$R"
P="$D/_r9-claude-plan6-prompt-20261208.txt"
OUT="$D/_r9-claude-plan6-stdout-20261208.txt"
ERR="$D/_r9-claude-plan6-stderr-20261208.txt"
{ echo "==== START $(date '+%Y-%m-%d %H:%M:%S %Z') ===="; echo "HEAD=$(git rev-parse --short HEAD)"; echo "PROMPT_BYTES=$(wc -c < "$P" 2>/dev/null || echo 0)"; } > "$OUT"
echo "==== START $(date '+%Y-%m-%d %H:%M:%S %Z') ====" > "$ERR"
[ -s "$P" ] || { echo "PROMPT FILE EMPTY/MISSING" | tee -a "$OUT" >> "$ERR"; exit 2; }
[ -s "$D/短视频版-20261208-R9执行复查-Claude.md" ] || { echo "REVIEW REPORT MISSING" | tee -a "$OUT" >> "$ERR"; exit 2; }
set +e
/Users/wayne/.local/bin/claudex --dangerously-skip-permissions --permission-mode bypassPermissions --add-dir "$D" --add-dir "$R/server/src" --add-dir "$R" -p "$(cat "$P")" >> "$OUT" 2>> "$ERR"
EC=$?
echo "==== END $(date '+%Y-%m-%d %H:%M:%S %Z') CLAUDEX_EXIT=$EC ====" >> "$OUT"
echo "==== END $(date '+%Y-%m-%d %H:%M:%S %Z') CLAUDEX_EXIT=$EC ====" >> "$ERR"
exit "$EC"
