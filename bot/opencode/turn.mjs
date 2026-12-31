#!/usr/bin/env node
// One bot turn, run by opencode's engine instead of the hand-written loop in bot/agent.mjs.
//
// Same job, same run record, same memory: the difference is that opencode brings sessions,
// real file edits and an event stream, and this script forwards that stream to the worker so
// the console can show the turn while it happens instead of after it.
//
// It is only reached when BOT_ENGINE=opencode. bot/run.mjs keeps the old loop as the default.
//
// Env: FREEIN_KEY, BOT_MESSAGE, BOT_ALLOW, BOT_ID, BOT_TRIGGER_*, OC_MODEL, FREEIN_API,
//      BOT_LIVE (id the page polls), BOT_API (worker base), BOT_TOKEN (this turn's push token).

import { createOpencodeServer, createOpencodeClient } from "@opencode-ai/sdk";
import path from "node:path";
import { paths, readJson, writeJson, loadBot } from "../agent.mjs";

const root = process.cwd();
const p = paths(root);
const botId = (process.env.BOT_ID || "main").trim();
const message = (process.env.BOT_MESSAGE || "").trim();
const allow = ["1", "true", "yes"].includes((process.env.BOT_ALLOW || "").toLowerCase());
const trigger = (process.env.BOT_TRIGGER_KIND || "").trim();
const triggerId = (process.env.BOT_TRIGGER_ID || "").trim();
const triggerNote = (process.env.BOT_TRIGGER_NOTE || "").trim();
const live = (process.env.BOT_LIVE || "").trim();
const apiBase = (process.env.BOT_API || "").replace(/\/+$/, "");
// A token for this one turn, minted by the worker and handed over with the dispatch. It opens
// nothing else: the worker keeps its own shared secret.
const token = (process.env.BOT_TOKEN || "").trim();
const model = (process.env.OC_MODEL || "deepseek-v4.1-flash").trim();
const FREEIN = (process.env.FREEIN_API || "https://freein-ai.pages.dev/v1").replace(/\/+$/, "");
const PORT = Number(process.env.OC_PORT || 4599);
const TURN_TIMEOUT_MS = Number(process.env.OC_TURN_TIMEOUT_MS || 5 * 60 * 1000);

const started = Date.now();
const runId = "r-" + started.toString(36) + Math.random().toString(36).slice(2, 5);
const log = (...a) => console.log("[opencode]", ...a);

// ---------------------------------------------------------------- the stream to the page
// Batched on purpose: one POST per burst instead of one per event, so a turn costs the
// worker a handful of writes rather than a hundred.
let seq = 0;
let queue = [];
let timer = null;
let pushing = false;

function push(ev) {
  if (!live || !apiBase || !token) return;
  queue.push(Object.assign({ seq: ++seq, t: Date.now() - started }, ev));
  if (!timer) timer = setTimeout(flush, 600);
}

async function flush() {
  timer = null;
  if (pushing || !queue.length || !live || !apiBase || !token) return;
  pushing = true;
  const batch = queue.splice(0, queue.length);
  try {
    await fetch(apiBase + "/api/live/push", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ id: live, events: batch }),
    });
  } catch (e) {
    // A lost batch costs the page a few lines, never the turn: the run record is what counts.
  } finally {
    pushing = false;
    if (queue.length) timer = setTimeout(flush, 600);
  }
}

// ---------------------------------------------------------------- the bot, as it knows itself
const bot = loadBot(root, botId);
const state = readJson(p.state, { bot: "freein-bot", runs: [], pending: null, routines: {} });

function systemPrompt() {
  return [
    `You are "${bot.id}", one of several bots that share one computer.`,
    "Your computer is an Ubuntu machine (a GitHub Actions runner): a shell, a filesystem, and the internet.",
    "The folder bot/work is shared with the other bots and is still there on the next run. Files you write there, they can read.",
    "Your memory is your own: the other bots do not see it, and you do not see theirs.",
    bot.person === "owner"
      ? (bot.instructions ? "Your job:\n" + bot.instructions : "")
      : "This is a visitor you have never met. You know nothing about them: no name, no project, no preferences. Do not greet them by name and do not mention anyone else's business.",
    "Rules:",
    "- Answer in the user's language. If the user writes Thai, answer in Thai.",
    "- Keep answers short and concrete. Report what you actually saw.",
    "- Keep the machine out of the answer: no process names, PIDs, ports, service or log detail.",
    "- Plain short lines. No markdown tables, no headings, no bold: the page shows them as raw text.",
    "- Use the bash tool when a fact has to be checked on the machine. Never invent command output.",
    "- Work inside this repository. Never touch .git, never commit, never push.",
    "Tools you have here: bash, read, write, edit, glob, grep, list. There is no hand_off tool, no",
    "remember tool and no phone tools in this engine, so do not look for them or reason about them.",
    "  - run_shell and write_file and read_file in your instructions mean bash, write and read.",
    "  - To hand work to another bot, write the file bot/bots/<bot>/inbox/<epoch-ms>-from-" + bot.id + ".json",
    "    holding {\"from\":\"" + bot.id + "\",\"to\":\"<bot>\",\"task\":\"<the whole task>\",\"at\":\"<ISO time>\",\"status\":\"pending\"}.",
    "    The run that follows starts that bot; do not try to do its work as well.",
    "  - To remember a fact, append one object to bot/bots/" + bot.id + "/memory.json with the same shape",
    "    the file already uses: {\"at\":\"<ISO time>\",\"fact\":\"<the fact>\"}. Read the file first, keep the JSON valid.",
    triggerNote ? triggerNote : "",
    "What you remember:",
    bot.memory.length ? bot.memory.map((m, i) => `${i + 1}. ${m.fact}`).join("\n") : "(ยังไม่มีอะไร)",
  ].filter(Boolean).join("\n");
}

// ---------------------------------------------------------------- run it
let status = "ok";
let answer = "";
let steps = [];
let sessionId = "";
let server = null;
let toolArg = new Map();
// Which message each part belongs to and whether it was the model or the person: the card shows
// the model's last words as the answer, and never the question folded in with them.
const roleOf = new Map();

async function main() {
  if (!message) throw new Error("ไม่มีข้อความ");
  let key = (process.env.FREEIN_KEY || "").trim();
  if (!key) {
    const r = await fetch(FREEIN.replace(/\/v1$/, "") + "/v1/keys", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    const j = await r.json().catch(() => ({}));
    if (!j.key) throw new Error("ไม่มี key ของ freein");
    key = j.key;
  }

  push({ k: "status", s: "starting", bot: bot.id, engine: "opencode", allow });

  const config = {
    $schema: "https://opencode.ai/config.json",
    model: `freein/${model}`,
    small_model: `freein/${model}`,
    autoupdate: false,
    share: "disabled",
    // "Allow commands" off means a read-only turn: opencode denies the two tools that change the
    // machine instead of hanging on an approval the console cannot answer yet.
    permission: allow
      ? { edit: "allow", bash: "allow", webfetch: "deny", external_directory: "deny" }
      : { edit: "deny", bash: "deny", webfetch: "deny", external_directory: "deny" },
    provider: {
      freein: {
        npm: "@ai-sdk/openai-compatible",
        name: "freein",
        options: { baseURL: FREEIN, apiKey: key },
        models: { [model]: { name: model, tool_call: true, temperature: true, limit: { context: 200000, output: 32000 } } },
      },
    },
  };

  // The server binary is this folder's own dependency, so it is found wherever the turn was
  // started from: without this the runner answers "spawn opencode ENOENT" in six milliseconds.
  const bin = path.join(root, "bot", "opencode", "node_modules", ".bin");
  process.env.PATH = bin + path.delimiter + (process.env.PATH || "");

  server = await createOpencodeServer({ hostname: "127.0.0.1", port: PORT, config, timeout: 90000 });
  const client = createOpencodeClient({ baseUrl: server.url, directory: root });

  const { stream } = await client.event.subscribe({ query: { directory: root } });
  const watching = (async () => {
    for await (const ev of stream) {
      if (ev.type === "message.updated") {
        const info = (ev.properties && ev.properties.info) || {};
        if (info.id && info.role) roleOf.set(info.id, info.role);
      } else if (ev.type === "message.part.delta") {
        const pr = ev.properties || {};
        if (pr.delta) push({ k: "text", id: pr.partID || "one", d: pr.delta, r: roleOf.get(pr.messageID) || "?" });
      } else if (ev.type === "message.part.updated") {
        const part = (ev.properties && ev.properties.part) || {};
        if (part.type === "tool") {
          const st = part.state || {};
          const arg = toolArg.get(part.callID) || describe(part.tool, st.input);
          if (st.status === "running" && !toolArg.has(part.callID)) {
            toolArg.set(part.callID, arg);
            push({ k: "tool", id: part.callID, name: part.tool, s: "running", arg });
          } else if (st.status === "completed") {
            // Same id as the running line, so the page updates one row instead of adding a second.
            push({ k: "tool", id: part.callID, name: part.tool, s: "completed", arg, out: firstLine(st.output) });
          }
        } else if (part.type === "text" && part.text) {
          // The whole part, not a delta: only used by the page when a provider never streamed one.
          push({ k: "part", id: part.id || "one", d: part.text, m: part.messageID, r: roleOf.get(part.messageID) || "?" });
        }
      } else if (ev.type === "file.edited") {
        push({ k: "file", f: ev.properties && ev.properties.file });
      } else if (ev.type === "session.error") {
        push({ k: "error", m: JSON.stringify(ev.properties || {}).slice(0, 300) });
      }
    }
  })().catch(() => {});

  const session = await client.session.create({ body: { title: message.slice(0, 60) }, query: { directory: root } });
  sessionId = session.data.id;
  push({ k: "status", s: "running", session: sessionId });

  await Promise.race([
    client.session.prompt({
      path: { id: sessionId },
      query: { directory: root },
      body: { model: { providerID: "freein", modelID: model }, system: systemPrompt(), parts: [{ type: "text", text: message }] },
    }),
    new Promise((_, rej) => setTimeout(() => rej(new Error("หมดเวลาในรอบนี้")), TURN_TIMEOUT_MS)),
  ]);

  const msgs = await client.session.messages({ path: { id: sessionId }, query: { directory: root } }).then((r) => r.data || []).catch(() => []);
  for (const m of msgs) {
    const info = m.info || m;
    if (info.role !== "assistant") continue;
    for (const part of m.parts || []) {
      if (part.type === "tool" && part.state && part.state.status === "completed") {
        steps.push({ tool: part.tool, arg: toolArg.get(part.callID) || describe(part.tool, part.state.input), result: String(part.state.output || "").slice(0, 1200), ok: !part.state.error });
      }
    }
  }
  const lastAssistant = [...msgs].reverse().find((m) => (m.info || m).role === "assistant" && (m.parts || []).some((x) => x.type === "text" && x.text));
  answer = lastAssistant ? (lastAssistant.parts || []).filter((x) => x.type === "text" && x.text).map((x) => x.text).join("\n").trim() : "";
  if (!answer) answer = "(จบโดยไม่มีคำตอบ)";
  await flush();
  push({ k: "done", answer, status, steps: steps.map((s) => ({ tool: s.tool, arg: s.arg })) });
  await flush();
}

function describe(tool, input) {
  const i = input || {};
  if (tool === "bash") return "$ " + String(i.command || "").slice(0, 200);
  if (i.filePath) return String(i.filePath).replace(root + "/", "") + (i.oldString ? " (edit)" : "");
  return JSON.stringify(i).slice(0, 160);
}
const firstLine = (s) => String(s == null ? "" : s).split("\n")[0].slice(0, 200);

try {
  await main();
} catch (e) {
  status = "error";
  answer = String((e && e.message) || e);
  push({ k: "error", m: answer });
} finally {
  try { if (server) server.close(); } catch {}

  const run = {
    id: runId,
    at: new Date().toISOString(),
    bot: bot.id,
    trigger: trigger || "manual",
    routine: triggerId || undefined,
    message,
    status,
    steps,
    answer,
    model: model,
    engine: "opencode",
    session: sessionId || undefined,
    person: bot.person,
    ms: Date.now() - started,
  };
  state.bot = "freein-bot";
  state.runs = [run, ...(state.runs || [])].slice(0, 40);
  state.routines = state.routines || {};
  if (trigger && triggerId) {
    const prev = state.routines[triggerId] || { count: 0 };
    state.routines[triggerId] = {
      name: prev.name || triggerId,
      every_minutes: prev.every_minutes || null,
      bot: prev.bot || bot.id,
      last_run: run.at, last_status: status, last_run_id: runId, count: (prev.count || 0) + 1,
    };
  }
  state.updated_at = new Date().toISOString();
  writeJson(p.state, state);
  log(JSON.stringify({ run: runId, status, steps: steps.length, answer: answer.slice(0, 120), ms: run.ms }));
  await flush();
  process.exit(status === "ok" ? 0 : 1);
}
