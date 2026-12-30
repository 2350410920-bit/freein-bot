# freein bot

An agent with its own computer, built on free tiers only: no card, no account.

- **Computer:** an Ubuntu GitHub Actions runner. Shell, filesystem, internet, 6 hours per job.
- **Filesystem:** `bot/work/`, committed back to this repo, so files are still there on the next run.
- **Memory:** `bot/memory.json`, written by the bot itself and read at the start of every run.
- **Log:** `bot/state.json` holds the last 20 runs, each with its steps and their real output.
- **Approval:** a shell command or a file write can stop the run and wait for a yes. The pending call is
  stored in `bot/state.json`, and approving it starts the next run from the same place.
- **Brain:** any OpenAI-compatible endpoint; `https://freein-ai.pages.dev/v1` by default.
- **UI:** a page served by the `freein-bot-api` Cloudflare Worker: the run log, the composer, the
  approval button, and the bot's memory.

## A turn

`repository_dispatch` (or a manual run) starts `bot/run.mjs` with a message. The script gives the model
four tools (`run_shell`, `write_file`, `read_file`, `remember`), runs the loop, writes `bot/state.json`
and `bot/memory.json`, and the workflow commits them. The runner is thrown away afterwards; what
survives is what it wrote into `bot/`.

## Run it yourself

```sh
FREEIN_KEY=fi_... BOT_MESSAGE="uname -a แล้วบอกว่าเครื่องเป็นอะไร" BOT_ALLOW=1 node bot/run.mjs
```

## What it is not

Not a VM that stays on, and not multi-tenant: GitHub's terms do not allow using Actions as compute for
other people's work. This is one bot with one computer, which is exactly what it needs to be.
