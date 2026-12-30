// The brain of freein bot: one turn of an agent with tools, its own memory, and a way to hand work
// to another bot. Every bot shares one filesystem (bot/work) but keeps its own memory.
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";

export const API = (process.env.FREEIN_API || "https://freein-ai.pages.dev/v1").replace(/\/+$/, "");
export const MODEL = process.env.FREEIN_MODEL || "deepseek-v4.1-flash";

export const paths = (root) => ({
  bot: path.join(root, "bot"),
  work: path.join(root, "bot", "work"),
  state: path.join(root, "bot", "state.json"),
  routines: path.join(root, "bot", "routines.json"),
  bots: path.join(root, "bot", "bots"),
  botsIndex: path.join(root, "bot", "bots.json"),
});

export const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return d; } };
export const writeJson = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 2) + "\n"); };
export const cut = (s, n = 4000) => { s = String(s ?? ""); return s.length > n ? s.slice(0, n) + `\n… (ตัด ${s.length - n} ตัวอักษร)` : s; };
export const stripAd = (s) => String(s ?? "").replace(/^>\s*Sponsored by[\s\S]*?\n\n/, "").trim();

export const botPaths = (root, id) => {
  const dir = path.join(paths(root).bots, id);
  return { dir, memory: path.join(dir, "memory.json"), instructions: path.join(dir, "instructions.md"), inbox: path.join(dir, "inbox") };
};

export function loadBot(root, id) {
  const p = botPaths(root, id);
  fs.mkdirSync(p.inbox, { recursive: true });
  if (!fs.existsSync(p.memory)) writeJson(p.memory, []);
  return {
    id,
    memory: readJson(p.memory, []),
    instructions: (() => { try { return fs.readFileSync(p.instructions, "utf8").trim(); } catch { return ""; } })(),
  };
}

const TOOLS = [
  { type: "function", function: { name: "run_shell", description: "Run a shell command on your own machine (Ubuntu). Working folder is bot/work. 60 second limit.", parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } } },
  { type: "function", function: { name: "write_file", description: "Write a file under bot/work. The folder is shared with the other bots and stays for the next run.", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } } },
  { type: "function", function: { name: "read_file", description: "Read a file under bot/work.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "remember", description: "Save one durable fact to your own memory. Other bots do not see it.", parameters: { type: "object", properties: { fact: { type: "string" } }, required: ["fact"] } } },
  { type: "function", function: { name: "hand_off", description: "Hand a task to another bot. That bot runs right after you finish, does the work, and its answer is recorded.", parameters: { type: "object", properties: { to: { type: "string", description: "bot id, for example ops" }, task: { type: "string", description: "the task, in full, with everything that bot needs" } }, required: ["to", "task"] } } },
];

export const label = (name, args) =>
  name === "run_shell" ? "$ " + (args.cmd || "")
  : name === "remember" ? args.fact || ""
  : name === "hand_off" ? "→ " + (args.to || "?") + ": " + (args.task || "")
  : (args.path || "");

function inside(work, p) {
  const abs = path.resolve(work, p || ".");
  if (abs !== work && !abs.startsWith(work + path.sep)) throw new Error("path outside bot/work");
  return abs;
}

function execute(root, work, bot, name, args) {
  try {
    if (name === "run_shell") {
      try {
        const out = execSync(args.cmd || "", { cwd: work, timeout: 60000, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
        return { ok: true, text: cut(out || "(ไม่มี output)") };
      } catch (e) {
        const out = [e.stdout, e.stderr].filter(Boolean).join("\n").trim();
        return { ok: false, text: cut(out || e.message) };
      }
    }
    if (name === "write_file") { const f = inside(work, args.path); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, String(args.content ?? "")); return { ok: true, text: `เขียน ${path.relative(work, f)} (${String(args.content ?? "").length} ตัวอักษร)` }; }
    if (name === "read_file") { return { ok: true, text: cut(fs.readFileSync(inside(work, args.path), "utf8")) }; }
    if (name === "remember") { const fact = String(args.fact || "").trim(); if (fact) bot.memory.push({ at: new Date().toISOString(), fact }); return { ok: true, text: `จำไว้ (เฉพาะ ${bot.id}): ${fact}` }; }
    if (name === "hand_off") {
      const to = String(args.to || "").trim();
      const task = String(args.task || "").trim();
      if (!to || !task) return { ok: false, text: "ต้องมี to และ task" };
      const bp = botPaths(root, to);
      fs.mkdirSync(bp.inbox, { recursive: true });
      const file = path.join(bp.inbox, `${Date.now()}-from-${bot.id}.json`);
      writeJson(file, { from: bot.id, to, task, at: new Date().toISOString(), status: "pending" });
      return { ok: true, text: `ส่งงานให้ ${to} แล้ว (${path.basename(file)})` };
    }
    return { ok: false, text: "ไม่รู้จักเครื่องมือ " + name };
  } catch (e) { return { ok: false, text: String(e.message || e) }; }
}

function systemPrompt(bot, extra) {
  return `You are "${bot.id}", one of several bots that share one computer.
Your computer is an Ubuntu machine (a GitHub Actions runner): a shell, a filesystem, and the internet.
The folder bot/work is shared with the other bots and is still there on the next run. Files you write there, they can read.
Your memory is your own: the other bots do not see it, and you do not see theirs.
${bot.instructions ? "Your job:\n" + bot.instructions + "\n" : ""}Rules:
- Answer in the user's language. If the user writes Thai, answer in Thai.
- Keep answers short and concrete. Report what you actually saw.
- Plain short lines. No markdown tables, no headings, no bold: the page shows them as raw text.
- Use run_shell when a fact has to be checked on the machine. Never invent command output.
- Use remember for durable facts about the user or the work.
- Use hand_off when the work belongs to another bot, and put everything that bot needs into the task.
${extra ? extra + "\n" : ""}What you remember:
${bot.memory.length ? bot.memory.map((m, i) => `${i + 1}. ${m.fact}`).join("\n") : "(ยังไม่มีอะไร)"}`;
}

async function chat(key, messages) {
  const res = await fetch(API + "/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + key, "x-freein-sponsor": "client" },
    body: JSON.stringify({ model: MODEL, messages, tools: TOOLS, tool_choice: "auto", max_tokens: 1200 }),
  });
  if (!res.ok) throw new Error("freein " + res.status + ": " + cut(await res.text(), 300));
  const j = await res.json();
  return (j.choices && j.choices[0] && j.choices[0].message) || { role: "assistant", content: "" };
}

// One turn for one bot. Returns the run record; that bot's memory file is updated in place.
export async function runTurn({ root, botId = "main", key, message, allow, approve, trigger, handoffFrom, maxSteps = 6, deadlineMs = 6 * 60 * 1000 }) {
  const p = paths(root);
  fs.mkdirSync(p.work, { recursive: true });
  const bot = loadBot(root, botId);
  const state = readJson(p.state, { bot: "freein-bot", runs: [], pending: null, routines: {} });
  const started = Date.now();
  const runId = "r-" + started.toString(36) + Math.random().toString(36).slice(2, 5);
  const steps = [];
  let answer = "";
  let status = "ok";
  let messages;

  if (approve) {
    if (!state.pending || state.pending.runId !== approve) { status = "error"; answer = "ไม่พบรายการที่รออนุมัติ (" + approve + ")"; }
    else {
      messages = state.pending.messages;
      const c = state.pending.call;
      const r = execute(root, p.work, bot, c.name, c.args);
      steps.push({ tool: c.name, arg: label(c.name, c.args), result: r.text, ok: r.ok });
      messages.push({ role: "tool", tool_call_id: c.id, content: r.text });
      state.pending = null;
    }
  } else if (!message) { status = "error"; answer = "ไม่มีข้อความ"; }
  else if (!key) { status = "error"; answer = "ไม่มี key ของ freein"; }
  else messages = [{ role: "system", content: systemPrompt(bot, trigger && trigger.extra) }, { role: "user", content: message }];

  outer:
  if (messages) {
    try {
      for (let i = 0; i < maxSteps; i++) {
        if (Date.now() - started > deadlineMs) { status = "error"; answer = "หมดเวลาในรอบนี้"; break; }
        const m = await chat(key, messages);
        messages.push(m);
        const calls = m.tool_calls || [];
        if (!calls.length) { answer = stripAd(m.content || ""); break; }
        for (const call of calls) {
          const name = call.function && call.function.name;
          let args = {};
          try { args = JSON.parse((call.function && call.function.arguments) || "{}"); } catch {}
          const risky = name === "run_shell" || name === "write_file";
          if (risky && !allow && !approve) {
            state.pending = { runId, messages, call: { id: call.id, name, args } };
            status = "waiting_approval";
            answer = "ขออนุญาตก่อน: " + label(name, args);
            break outer;
          }
          const r = execute(root, p.work, bot, name, args);
          steps.push({ tool: name, arg: label(name, args), result: r.text, ok: r.ok });
          messages.push({ role: "tool", tool_call_id: call.id, content: r.text });
        }
      }
      if (status === "ok" && !answer) answer = "(จบโดยไม่มีคำตอบ)";
    } catch (e) { status = "error"; answer = String(e.message || e); }
  }

  const run = {
    id: runId, at: new Date().toISOString(), bot: bot.id, trigger: trigger ? trigger.kind : "manual",
    routine: trigger && trigger.id ? trigger.id : undefined,
    handoff_from: handoffFrom || undefined,
    message: message || (approve ? "(อนุมัติ " + approve + ")" : ""),
    status, steps, answer, model: MODEL, ms: Date.now() - started,
  };
  state.bot = "freein-bot";
  state.runs = [run, ...(state.runs || [])].slice(0, 40);
  state.routines = state.routines || {};
  if (trigger && trigger.id) {
    const prev = state.routines[trigger.id] || { count: 0 };
    state.routines[trigger.id] = {
      name: trigger.name || prev.name || trigger.id,
      every_minutes: trigger.every_minutes || prev.every_minutes || null,
      bot: trigger.bot || prev.bot || "main",
      last_run: run.at, last_status: status, last_run_id: runId, count: (prev.count || 0) + 1,
    };
  }
  state.updated_at = new Date().toISOString();
  writeJson(p.state, state);
  writeJson(botPaths(root, bot.id).memory, bot.memory);
  return run;
}
