// The brain of freein bot: one turn of an agent with tools, plus the state and memory it keeps.
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";

export const API = (process.env.FREEIN_API || "https://freein-ai.pages.dev/v1").replace(/\/+$/, "");
export const MODEL = process.env.FREEIN_MODEL || "deepseek-v4.1-flash";

export const paths = (root) => ({
  bot: path.join(root, "bot"),
  work: path.join(root, "bot", "work"),
  state: path.join(root, "bot", "state.json"),
  memory: path.join(root, "bot", "memory.json"),
  routines: path.join(root, "bot", "routines.json"),
});

export const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return d; } };
export const writeJson = (p, v) => fs.writeFileSync(p, JSON.stringify(v, null, 2) + "\n");
export const cut = (s, n = 4000) => { s = String(s ?? ""); return s.length > n ? s.slice(0, n) + `\n… (ตัด ${s.length - n} ตัวอักษร)` : s; };
export const stripAd = (s) => String(s ?? "").replace(/^>\s*Sponsored by[\s\S]*?\n\n/, "").trim();

const TOOLS = [
  { type: "function", function: { name: "run_shell", description: "Run a shell command on your own machine (Ubuntu). Working folder is bot/work. 60 second limit.", parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } } },
  { type: "function", function: { name: "write_file", description: "Write a file under bot/work. It stays for the next run.", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } } },
  { type: "function", function: { name: "read_file", description: "Read a file under bot/work.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "remember", description: "Save one durable fact to your memory, so a later run knows it.", parameters: { type: "object", properties: { fact: { type: "string" } }, required: ["fact"] } } },
];

export const label = (name, args) => name === "run_shell" ? "$ " + (args.cmd || "") : name === "remember" ? args.fact || "" : (args.path || "");

function inside(work, p) {
  const abs = path.resolve(work, p || ".");
  if (abs !== work && !abs.startsWith(work + path.sep)) throw new Error("path outside bot/work");
  return abs;
}

function execute(work, memory, name, args) {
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
    if (name === "remember") { const fact = String(args.fact || "").trim(); if (fact) memory.push({ at: new Date().toISOString(), fact }); return { ok: true, text: `จำไว้: ${fact}` }; }
    return { ok: false, text: "ไม่รู้จักเครื่องมือ " + name };
  } catch (e) { return { ok: false, text: String(e.message || e) }; }
}

function systemPrompt(memory, extra) {
  return `You are freein Bot, an AI teammate with your own computer.
Your computer is an Ubuntu machine (a GitHub Actions runner) that belongs to you: a shell, a filesystem, and the internet.
Your working folder is bot/work. Files you write there are committed and are still there on your next run.
You can be woken by a schedule or by an event, with nobody asking. When that happens, do the job and report what you found.
Rules:
- Answer in the user's language. If the user writes Thai, answer in Thai.
- Keep answers short and concrete. Report what you actually saw.
- Plain short lines. No markdown tables, no headings, no bold: the page shows them as raw text.
- Use run_shell when a fact has to be checked on the machine. Never invent command output.
- Use remember for durable facts about the user or the work: one short sentence each.
- A command or a file write may need the user's approval first. That is normal; say what you are about to do.
${extra ? extra + "\n" : ""}What you remember:
${memory.length ? memory.map((m, i) => `${i + 1}. ${m.fact}`).join("\n") : "(ยังไม่มีอะไร)"}`;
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

// One turn. Returns a run record; memory is updated in place.
export async function runTurn({ root, key, message, allow, approve, trigger, maxSteps = 6, deadlineMs = 6 * 60 * 1000 }) {
  const p = paths(root);
  fs.mkdirSync(p.work, { recursive: true });
  const state = readJson(p.state, { bot: "freein-bot", runs: [], pending: null, routines: {} });
  const memory = readJson(p.memory, []);
  const started = Date.now();
  const runId = "r-" + started.toString(36) + Math.random().toString(36).slice(2, 5);
  const steps = [];
  let answer = "";
  let status = "ok";
  let messages;

  if (approve) {
    if (!state.pending || state.pending.runId !== approve) {
      status = "error"; answer = "ไม่พบรายการที่รออนุมัติ (" + approve + ")"; messages = null;
    } else {
      messages = state.pending.messages;
      const c = state.pending.call;
      const r = execute(p.work, memory, c.name, c.args);
      steps.push({ tool: c.name, arg: label(c.name, c.args), result: r.text, ok: r.ok });
      messages.push({ role: "tool", tool_call_id: c.id, content: r.text });
      state.pending = null;
    }
  } else if (!message) { status = "error"; answer = "ไม่มีข้อความ"; }
  else if (!key) { status = "error"; answer = "ไม่มี key ของ freein"; }
  else messages = [{ role: "system", content: systemPrompt(memory, trigger && trigger.extra) }, { role: "user", content: message }];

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
          const r = execute(p.work, memory, name, args);
          steps.push({ tool: name, arg: label(name, args), result: r.text, ok: r.ok });
          messages.push({ role: "tool", tool_call_id: call.id, content: r.text });
        }
      }
      if (status === "ok" && !answer) answer = "(จบโดยไม่มีคำตอบ)";
    } catch (e) { status = "error"; answer = String(e.message || e); }
  }

  const run = {
    id: runId, at: new Date().toISOString(), trigger: trigger ? trigger.kind : "manual",
    routine: trigger && trigger.id ? trigger.id : undefined,
    message: message || (approve ? "(อนุมัติ " + approve + ")" : ""),
    status, steps, answer, model: MODEL, ms: Date.now() - started,
  };
  state.bot = "freein-bot";
  state.runs = [run, ...(state.runs || [])].slice(0, 30);
  state.routines = state.routines || {};
  if (trigger && trigger.id) {
    const prev = state.routines[trigger.id] || { count: 0 };
    state.routines[trigger.id] = {
      name: trigger.name || prev.name || trigger.id,
      every_minutes: trigger.every_minutes || prev.every_minutes || null,
      last_run: run.at, last_status: status, last_run_id: runId, count: (prev.count || 0) + 1,
    };
  }
  state.updated_at = new Date().toISOString();
  writeJson(p.state, state);
  writeJson(p.memory, memory);
  return run;
}
