
# freein bot v2 (Instinct, 2026-12-30): /teamspace can still be mounting when on_start runs,
# and node may not be on PATH, so wait for the files and use an absolute interpreter.
(
  BOT=/teamspace/studios/this_studio/freein-bot
  LOG=/tmp/freein-bot-onstart.log
  for i in $(seq 1 90); do [ -f "$BOT/config.json" ] && break; sleep 2; done
  if [ ! -f "$BOT/config.json" ]; then echo "$(date -Is) no config.json after 180s" >> "$LOG"; exit 1; fi
  if pgrep -f "$BOT/service.mjs" >/dev/null 2>&1; then echo "$(date -Is) already running" >> "$LOG"; exit 0; fi
  cd "$BOT" || exit 1
  NODE=$(command -v node 2>/dev/null || echo /usr/bin/node)
  BOT_ROOT="$BOT" nohup "$NODE" "$BOT/service.mjs" >> "$BOT/service.log" 2>&1 &
  echo "$(date -Is) started with $NODE pid $!" >> "$LOG"
) >/dev/null 2>&1 &
