# opencode, as one engine behind a flag

opencode's engine, in place of the hand-written loop in `bot/agent.mjs`, for one turn at a time.
It is **off by default**: the loop in `bot/agent.mjs` still runs every turn unless a message asks
for `engine: "opencode"`, and the console has a checkbox for exactly that.

Two scripts live here:

- `proof.mjs` — the standalone proof. Starts a server, creates a file, edits it, records the
  streamed events and both diffs. No bot, no worker, no state.
- `turn.mjs` — one bot turn through the engine: same run record in `bot/state.json` as the old
  loop, plus a live event stream pushed to the worker for the console.

## How a turn flows

1. The console posts `/api/say` with `engine: "opencode"`. The worker makes a live id and sends
   it in the `repository_dispatch` payload as `live`, with `engine: "opencode"`.
2. `bot/run.mjs` sees `BOT_ENGINE=opencode` and imports `turn.mjs` instead of running the loop.
3. `turn.mjs` starts `opencode serve` in the repo, creates a session, and sends the message with
   the bot's own instructions and memory as the system prompt.
4. While it runs, every delta, tool call and tool result is batched and POSTed to
   `/api/live/push` with `BOT_TOKEN`, a token the worker mints for that one turn and registers
   against the live id. It opens nothing else, and it dies with the turn; the worker's own shared
   secret never reaches the runner. The console reads `/api/live?id=…&since=…` and shows it.
5. At the end the run record is written to `bot/state.json` like any other turn, and the existing
   workflow step commits it. The history, routines and memory files are unchanged.

## Turning it on

- Console: tick **opencode** next to the message box. Nothing else changes.
- By hand: `BOT_ENGINE=opencode BOT_MESSAGE="…" node bot/run.mjs`.
- The runner installs the two packages only for these turns, from `package.json`, with a cache.

## What is not done yet

- **Approvals.** The engine path does not stop and ask before a command. With "Allow commands"
  off it denies `bash` and `edit` instead of waiting for an answer the console cannot give yet.
  The old loop's approval flow is untouched and still the one that asks.
- **Memory writes.** The engine has no `remember` tool, so a turn through it reads the bot's
  memory but cannot add to it. The old loop still owns that.
- **Reloads.** The live id lives in the page, not in storage: a reload during a turn loses the
  live card, and the finished run still shows up in the history.
- **Polling cost.** The live card asks for events every 1.5 s while text is arriving, every 3 s
  while the runner is still starting, never once the turn is done, never while the tab is in the
  background, and stops for good after 12 minutes. A ten-second turn measured 6 requests; a real
  turn of about 72 seconds comes to roughly 60, and the 12-minute cap bounds it at about 480.

## Two findings worth keeping

- **A quiet runner is not a dead one.** On a real run the model took 53 seconds between two
  events while everything else took one to three. The console therefore says `thinking…` after
  three seconds of silence instead of looking frozen.
- **`session.diff` came back empty** (`[]`) on both the local run and the runner run, while the
  files were definitely written. The proof uses `git diff` for its evidence; the engine path does
  not depend on `session.diff` at all.

## Reproduce the proof

```sh
cd bot/opencode
npm install
export PATH="$PWD/node_modules/.bin:$PATH"
FREEIN_KEY=fi_... node proof.mjs      # no key needed: it mints a free one from POST /v1/keys
```

The evidence lands in `bot/work/opencode-proof/`; `timeline.txt` is the one to read first.
