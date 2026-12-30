#!/bin/sh
# Start the bot service if it is not already running. Called by hand and from on_start.sh.
ROOT="${BOT_ROOT:-/teamspace/freein-bot}"
LOG="$ROOT/service.log"
if pgrep -f "$ROOT/service.mjs" >/dev/null 2>&1; then echo "already running"; exit 0; fi
NODE=$(command -v node || echo /teamspace/tools/node/bin/node)
cd "$ROOT"
nohup "$NODE" "$ROOT/service.mjs" >> "$LOG" 2>&1 &
sleep 1
echo "started pid $!"
