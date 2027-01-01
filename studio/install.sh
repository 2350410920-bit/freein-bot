#!/bin/sh
# Install freein bot on the Lightning Studio. Safe to re-run: it only replaces code, never state.
set -e
ROOT="${BOT_ROOT:-/teamspace/freein-bot}"
WORKER="$1"
SECRET="$2"
[ -n "$WORKER" ] && [ -n "$SECRET" ] || { echo "usage: install.sh <worker-url> <studio-secret>"; exit 2; }

mkdir -p "$ROOT"
cd /tmp
rm -rf fb-src
git clone --depth 1 -q https://github.com/2350410920-bit/freein-bot fb-src
cp -r fb-src/bot "$ROOT/bot.new"
cp fb-src/studio/service.mjs "$ROOT/service.mjs"
cp fb-src/studio/start.sh "$ROOT/start.sh"
# keep state and memory: only the code is replaced
if [ -d "$ROOT/bot" ]; then
  for f in state.json; do [ -f "$ROOT/bot/$f" ] && cp "$ROOT/bot/$f" "$ROOT/bot.new/$f"; done
  for d in "$ROOT"/bot/bots/*/; do [ -d "$d" ] || continue; b=$(basename "$d"); mkdir -p "$ROOT/bot.new/bots/$b"; cp "$d/memory.json" "$ROOT/bot.new/bots/$b/" 2>/dev/null || true; done
fi
rm -rf "$ROOT/bot.old"; [ -d "$ROOT/bot" ] && mv "$ROOT/bot" "$ROOT/bot.old"
mv "$ROOT/bot.new" "$ROOT/bot"
rm -rf "$ROOT/bot.old"

if [ ! -f "$ROOT/config.json" ]; then
  KEY=$(curl -s -X POST https://freein-ai.pages.dev/v1/keys -H 'content-type: application/json' -d '{}' | sed -n 's/.*"key":"\([^"]*\)".*/\1/p')
  # 5000, not 1000: this is a work-queue poll, so the only cost of a slower one is how long a new
  # message waits, and at 1 Hz it alone was 86,400 requests a day against a 100,000 a day free
  # Worker cap - 80% of the account's traffic for a queue that is idle almost all the time.
  printf '{"worker":"%s","secret":"%s","key":"%s","poll_ms":5000}\n' "$WORKER" "$SECRET" "$KEY" > "$ROOT/config.json"
  chmod 600 "$ROOT/config.json"
fi
echo "installed to $ROOT"
