#!/usr/bin/env node
// Proof: opencode's engine, on a plain Ubuntu box, driven from Node with
// @opencode-ai/sdk, with the model pointed at freein's own endpoint.
//
// Two turns in one session: create a file, then edit that file. Everything it
// claims is written to disk as evidence, in the folder OC_OUT:
//   timeline.txt      every streamed event, with the millisecond it arrived
//   events.jsonl      the same events, whole
//   turn1.json        the assistant message for turn 1, with its tool calls
//   turn2.json        the same for turn 2
//   messages.json     the session's whole message history, from the server
//   before.txt        hello.txt on disk after turn 1
//   after.txt         hello.txt on disk after turn 2
//   create.txt        the git diff of turn 1 (the create)
//   diff.txt          the git diff of turn 2 (the edit)
//   session-diff.json opencode's own diff for the session
//   summary.json      the machine-readable result
//
// No secret is printed or written: the freein key comes from FREEIN_KEY, and
// when that is empty a throwaway key is minted from freein's own public
// endpoint (POST /v1/keys, free, no account) and kept in memory only.

import { createOpencodeServer, createOpencodeClient } from "@opencode-ai/sdk";
import { mkdir, readFile, writeFile, rm, appendFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const BASE = (process.env.FREEIN_BASE || "https://freein-ai.pages.dev/v1").trim();
const MODEL = (process.env.OC_MODEL || "deepseek-v4.1-flash").trim();
const OUT = path.resolve(process.env.OC_OUT || "bot/work/opencode-proof");
const WS = path.resolve(process.env.OC_WS || path.join(tmpdir(), "opencode-proof-ws"));
const TURN_TIMEOUT_MS = Number(process.env.OC_TURN_TIMEOUT_MS || 240000);
const PORT = Number(process.env.OC_PORT || 4599);

const t0 = Date.now();
const at = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;
const log = (...a) => console.log(at(), ...a);
const note = (line) => appendFile(path.join(OUT, "timeline.txt"), line + "\n");

const sh = (cmd, args, cwd = WS) => {
  try {
    return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
  } catch (e) {
    return String((e.stdout || "") + (e.stderr || "")).trimEnd();
  }
};

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
await writeFile(path.join(OUT, "timeline.txt"), "");

// A key for freein: the workflow's secret if there is one, otherwise one minted
// from freein's own public endpoint. Never printed, never written to disk.
let KEY = (process.env.FREEIN_KEY || "").trim();
let keySource = "FREEIN_KEY";
if (!KEY) {
  const r = await fetch(BASE.replace(/\/v1$/, "") + "/v1/keys", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  const j = await r.json().catch(() => ({}));
  if (!j.key) {
    console.error("no FREEIN_KEY and could not mint one:", r.status, JSON.stringify(j).slice(0, 200));
    process.exit(2);
  }
  KEY = j.key;
  keySource = "minted from POST /v1/keys";
}
log("freein key:", keySource);

// What machine is this: the point of the exercise is that it is a plain Ubuntu box.
const machine = {
  uname: sh("uname", ["-a"], process.cwd()),
  node: process.version,
  npm: sh("npm", ["-v"], process.cwd()),
  opencode: sh("opencode", ["--version"], process.cwd()),
  cwd: process.cwd(),
  runner: process.env.GITHUB_ACTIONS ? `github actions, ${process.env.RUNNER_OS} ${process.env.RUNNER_IMAGE || ""}, job ${process.env.GITHUB_RUN_ID}` : "not github actions",
};
log("machine:", machine.uname);
log("opencode:", machine.opencode, "| node:", machine.node, "|", machine.runner);

// The models freein itself says it serves, so the model name in the config is not a guess.
const models = await fetch(BASE + "/models").then((r) => r.json()).then((j) => (j.data || []).map((m) => m.id)).catch((e) => ({ error: e.message }));
log("freein models:", JSON.stringify(models));

const config = {
  $schema: "https://opencode.ai/config.json",
  model: `freein/${MODEL}`,
  small_model: `freein/${MODEL}`,
  autoupdate: false,
  share: "disabled",
  permission: { edit: "allow", bash: "allow", webfetch: "deny", external_directory: "deny" },
  provider: {
    freein: {
      npm: "@ai-sdk/openai-compatible",
      name: "freein",
      options: { baseURL: BASE, apiKey: KEY },
      models: {
        [MODEL]: { name: MODEL, tool_call: true, temperature: true, limit: { context: 200000, output: 32000 } },
      },
    },
  },
};

// A clean workspace with one empty commit, so opencode's diff and git's agree.
await rm(WS, { recursive: true, force: true });
await mkdir(WS, { recursive: true });
sh("git", ["init", "-q"]);
sh("git", ["config", "user.email", "proof@freein"]);
sh("git", ["config", "user.name", "opencode proof"]);
sh("git", ["commit", "-q", "--allow-empty", "-m", "empty"]);
log("workspace:", WS);
note(`${at()} workspace ${WS}`);
note(`${at()} machine ${machine.uname}`);
note(`${at()} opencode ${machine.opencode} node ${machine.node} ${machine.runner}`);
note(`${at()} freein models ${JSON.stringify(models)}`);

// The server runs where the files are: opencode's process inherits this cwd.
process.chdir(WS);
log("starting opencode server on", PORT);
const server = await createOpencodeServer({ hostname: "127.0.0.1", port: PORT, config, timeout: 90000 });
log("server up at", server.url);
note(`${at()} server up ${server.url}`);
const client = createOpencodeClient({ baseUrl: server.url, directory: WS });

const cfg = await client.config.get({ query: { directory: WS } }).then((r) => r.data).catch((e) => ({ error: e.message }));
log("server reports model:", cfg?.model, "| providers:", Object.keys(cfg?.provider || {}).join(","));
note(`${at()} server config model ${cfg?.model} providers ${Object.keys(cfg?.provider || {}).join(",")}`);

// Subscribe before the first prompt, so nothing is missed.
const events = [];
const { stream } = await client.event.subscribe({ query: { directory: WS } });
const seen = new Set();
const streaming = (async () => {
  for await (const ev of stream) {
    const t = Date.now() - t0;
    events.push({ t, type: ev.type, properties: ev.properties });
    seen.add(ev.type);
    if (ev.type === "message.part.delta") {
      const d = ev.properties?.delta;
      if (d) note(`${at()} DELTA ${JSON.stringify(d).slice(0, 120)}`);
    } else if (ev.type === "message.part.updated") {
      const p = ev.properties?.part || {};
      if (p.type === "text" && p.text) {
        note(`${at()} TEXT ${JSON.stringify(p.text).slice(0, 200)}`);
        process.stdout.write(p.text);
      } else if (p.type === "tool") {
        const st = p.state || {};
        if (st.status === "running" || st.status === "completed") {
          note(`${at()} TOOL ${p.tool} ${st.status} ${JSON.stringify(st.input || {}).slice(0, 300)}`);
          if (st.status === "completed") note(`${at()} TOOL_RESULT ${JSON.stringify(st.output ?? st.metadata ?? "").slice(0, 300)}`);
          log(`TOOL ${p.tool} ${st.status}`);
        }
      }
    } else if (ev.type === "file.edited") {
      note(`${at()} FILE.EDITED ${JSON.stringify(ev.properties)}`);
    } else if (ev.type === "session.idle") {
      note(`${at()} SESSION.IDLE`);
    } else if (ev.type === "session.error" || ev.type === "permission.updated") {
      note(`${at()} ${ev.type.toUpperCase()} ${JSON.stringify(ev.properties).slice(0, 500)}`);
      log(ev.type, JSON.stringify(ev.properties).slice(0, 300));
    }
  }
})().catch((e) => note(`${at()} event stream ended ${e.message}`));

const session = await client.session.create({ body: { title: "opencode proof" }, query: { directory: WS } });
const sid = session.data.id;
log("session", sid);
note(`${at()} session ${sid}`);

async function turn(label, text) {
  log(`--- ${label}: ${text.slice(0, 60)}...`);
  note(`${at()} PROMPT ${label} ${JSON.stringify(text)}`);
  const seenBefore = await client.session.messages({ path: { id: sid }, query: { directory: WS } }).then((r) => (r.data || []).length).catch(() => 0);
  const res = await Promise.race([
    client.session.prompt({
      path: { id: sid },
      query: { directory: WS },
      body: { model: { providerID: "freein", modelID: MODEL }, parts: [{ type: "text", text }] },
    }),
    new Promise((_, rej) => setTimeout(() => rej(new Error(`turn timeout after ${TURN_TIMEOUT_MS}ms`)), TURN_TIMEOUT_MS)),
  ]);
  const msg = res.data;
  // The whole turn, not just its last message: the tool calls are their own messages.
  const all = await client.session.messages({ path: { id: sid }, query: { directory: WS } }).then((r) => r.data || []).catch(() => []);
  const turnMsgs = all.slice(seenBefore);
  await writeFile(path.join(OUT, `${label}.json`), JSON.stringify(turnMsgs, null, 2));
  const tools = turnMsgs.flatMap((m) => (m.parts || []).filter((p) => p.type === "tool").map((p) => p.tool));
  log(`${label} done: messages=${turnMsgs.length} tools=${JSON.stringify(tools)}`);
  note(`${at()} DONE ${label} messages=${turnMsgs.length} tools=${JSON.stringify(tools)}`);
  return msg;
}

const FILE = path.join(WS, "hello.txt");

await turn("turn1", "Create a file named hello.txt in the current directory. Its exact contents must be one line: hello from opencode v1. Then reply with the word done.");
const before = existsSync(FILE) ? await readFile(FILE, "utf8") : null;
await writeFile(path.join(OUT, "before.txt"), before ?? "(file does not exist)");
log("hello.txt after turn 1:", JSON.stringify(before));
note(`${at()} DISK hello.txt ${JSON.stringify(before)}`);
sh("git", ["add", "-A"]);
await writeFile(path.join(OUT, "create.txt"), sh("git", ["diff", "--cached", "--no-color"]));
sh("git", ["commit", "-q", "-m", "turn 1"]);

await turn("turn2", "Now edit hello.txt: change the version in that line from v1 to v2, and add a second line that says second line added by the edit. Then reply with the word done.");
const after = existsSync(FILE) ? await readFile(FILE, "utf8") : null;
await writeFile(path.join(OUT, "after.txt"), after ?? "(file does not exist)");
log("hello.txt after turn 2:", JSON.stringify(after));
note(`${at()} DISK hello.txt ${JSON.stringify(after)}`);
const diff = sh("git", ["diff", "--no-color"]);
await writeFile(path.join(OUT, "diff.txt"), diff);

const sdiff = await client.session.diff({ path: { id: sid }, query: { directory: WS } }).then((r) => r.data).catch((e) => ({ error: e.message }));
await writeFile(path.join(OUT, "session-diff.json"), JSON.stringify(sdiff, null, 2));

const msgs = await client.session.messages({ path: { id: sid }, query: { directory: WS } }).then((r) => r.data).catch((e) => ({ error: e.message }));
await writeFile(path.join(OUT, "messages.json"), JSON.stringify(msgs, null, 2));

// Every tool call in the session, taken from the server's own message history.
const toolCalls = [];
for (const m of Array.isArray(msgs) ? msgs : []) {
  const info = m.info || m;
  for (const p of m.parts || []) {
    if (p.type === "tool") toolCalls.push({ role: info.role, message: info.id, tool: p.tool, status: p.state?.status, input: p.state?.input, output: p.state?.output });
  }
}

await writeFile(path.join(OUT, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
await writeFile(
  path.join(OUT, "machine.json"),
  JSON.stringify({ ...machine, freein_models: models, model: `freein/${MODEL}`, base: BASE, key_source: keySource, opencode_version: machine.opencode }, null, 2)
);

const summary = {
  machine: machine.runner,
  uname: machine.uname,
  opencode: machine.opencode,
  node: machine.node,
  model: `freein/${MODEL}`,
  base: BASE,
  key_source: keySource,
  session: sid,
  events: events.length,
  event_types: [...seen].sort(),
  deltas: events.filter((e) => e.type === "message.part.delta").length,
  tool_calls: toolCalls.map((t) => ({ tool: t.tool, status: t.status, input: t.input, output: t.output })),
  file_before: before,
  file_after: after,
  diff,
  ms: Date.now() - t0,
};
await writeFile(path.join(OUT, "summary.json"), JSON.stringify(summary, null, 2));
note(`${at()} SUMMARY ${JSON.stringify({ events: summary.events, deltas: summary.deltas, tools: summary.tool_calls.map((t) => t.tool) })}`);

console.log("\n===== SUMMARY");
console.log(JSON.stringify(summary, null, 2));

server.close();
await new Promise((r) => setTimeout(r, 500));
process.exit(toolCalls.length && before && after && diff ? 0 : 1);
