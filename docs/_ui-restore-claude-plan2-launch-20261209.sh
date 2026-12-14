#!/bin/bash
cd /Users/wayne/WorkBuddy/短视频引擎
nohup /Users/wayne/.local/bin/claudex --dangerously-skip-permissions --permission-mode bypassPermissions --add-dir /Users/wayne/WorkBuddy/短视频引擎 -p "$(cat docs/_ui-restore-claude-plan2-prompt-20261209.txt)" > docs/_ui-restore-claude-plan2-stdout-20261209.txt 2> docs/_ui-restore-claude-plan2-stderr-20261209.txt &
echo started $!
