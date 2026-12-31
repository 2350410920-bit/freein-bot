# opencode engine proof

Runs [opencode](https://opencode.ai)'s agent engine on the same Ubuntu runner the bot uses,
driven from Node with `@opencode-ai/sdk`, with the model pointed at freein's own endpoint
(`https://freein-ai.pages.dev/v1`). It is a proof, not the bot: the bot's own loop in
`bot/agent.mjs` is untouched and still the default.

What it does: starts `opencode serve` where the files are, creates a session, sends a prompt
that creates `hello.txt`, then a second prompt in the same session that edits it, and reads the
event stream the whole time.

## Run it

```sh
cd bot/opencode
npm init -y
npm i opencode-ai@1.19.6 @opencode-ai/sdk@1.19.6
export PATH="$PWD/node_modules/.bin:$PATH"
FREEIN_KEY=fi_... node proof.mjs        # or leave FREEIN_KEY empty and it mints a free key itself
```

On GitHub: push to the `opencode-proof` branch, or run the `opencode-proof` workflow by hand.
The workflow installs the two packages, runs this script, and commits the evidence.

## What it leaves behind, in `bot/work/opencode-proof/`

| file | what it is |
| --- | --- |
| `timeline.txt` | every streamed event with the millisecond it arrived: prompts, tool calls, tool results, text, disk state |
| `events.jsonl` | the same events, whole, one JSON object per line |
| `turn1.json`, `turn2.json` | the assistant message each turn returned, with its tool calls |
| `messages.json` | the session's whole message history, as the server reports it |
| `before.txt`, `after.txt` | `hello.txt` on disk after turn 1 and after turn 2 |
| `create.txt` | the git diff of turn 1 (the file being created) |
| `diff.txt` | the git diff of turn 2 (the edit) |
| `session-diff.json` | opencode's own diff for the session |
| `summary.json` | machine-readable result: machine, versions, model, event counts, tool calls, before/after, diff |
| `machine.json` | what box it ran on, which models freein said it serves, where the key came from |
| `run.log` | the workflow's own log, committed even when a step fails |

## Notes

- `permission` is `allow` for edit and bash so the run does not stop for approvals; webfetch and
  external directories are denied, so the proof stays inside its own workspace.
- The workspace is `/tmp/opencode-proof-ws`, outside the repo, so the evidence folder stays plain
  files instead of a nested git repo.
- The freein key is never printed or written to disk. The workflow passes `secrets.FREEIN_KEY`;
  with no key the script mints a throwaway one from `POST /v1/keys`, which is free and needs no account.
- opencode 1.19.6 is pinned on purpose: the SDK and the server must be the same version.
