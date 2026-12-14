#!/bin/bash
set -uo pipefail
export PATH="/Users/wayne/.local/bin:/Users/wayne/.local/node/bin:$PATH"
cd "/Users/wayne/WorkBuddy/短视频引擎"
D="/Users/wayne/WorkBuddy/短视频引擎/docs"
P="$D/_sb2-claudex-prompt-20261207.txt"
OUT="$D/_sb2-claudex-stdout-20261207.txt"
ERR="$D/_sb2-claudex-stderr-20261207.txt"
{ echo "==== START $(date '+%Y-%m-%d %H:%M:%S %Z') ===="; echo "HEAD=$(git rev-parse --short HEAD)"; echo "PROMPT_BYTES=$(wc -c < "$P")"; } > "$OUT"
echo "==== START $(date '+%Y-%m-%d %H:%M:%S %Z') ====" > "$ERR"
[ -s "$P" ] || { echo "PROMPT FILE EMPTY/MISSING" | tee -a "$OUT" >> "$ERR"; exit 2; }
mkdir -p "$D/理想成品流程图"; export CLAUDEX_NOTE=round2
set +e
/Users/wayne/.local/bin/claudex --dangerously-skip-permissions --permission-mode bypassPermissions --add-dir "$D" --add-dir "/Users/wayne/.codex/plugins/cache/openai-curated-remote/impeccable" --add-dir "/Users/wayne/WorkBuddy/灵感引擎" -p "$(cat "$P")" >> "$OUT" 2>> "$ERR"
EC=$?
echo "==== END $(date '+%Y-%m-%d %H:%M:%S %Z') CLAUDEX_EXIT=$EC ====" >> "$OUT"
echo "==== END $(date '+%Y-%m-%d %H:%M:%S %Z') CLAUDEX_EXIT=$EC ====" >> "$ERR"
exit "$EC"
