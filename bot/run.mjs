#!/usr/bin/env node
// freein bot: one turn of an agent with its own computer.
// The computer is the runner this script is on: a shell, a filesystem, the internet.
// State and memory live in bot/state.json and bot/memory.json, committed by the workflow.
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";

const API = (process.env.FREEIN_API || "https://freein-ai.pages.dev/v1").replace(/\/+$/, "");
const KEY = (process.env.FREEIN_KEY || "").trim();
const MODEL = process.env.FREEIN_MODEL || "deepseek-v4.1-flash";
const MSG = (process.env.BOT_MESSAGE || "").trim();
const ALLOW = ["1", "true", "yes"].includes((process.env.BOT_ALLOW || "").toLowerCase());
const APPROVE = (process.env.BOT_APPROVE || "").trim();
const MAX_STEPS = Math.max(1, Math.min(10, Number(process.env.BOT_MAX_STEPS || 6)));
const START = Date.now();
const DEADLINE = START + 7 * 60 * 1000;

const ROOT = process.cwd();
const BOT = path.join(ROOT, "bot");
const WORK = path.join(BOT, "work");
const STATE_PATH = path.join(BOT, "state.json");
const MEM_PATH = path.join(BOT, "memory.json");
fs.mkdirSync(WORK, { recursive: true });

const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return d; } };
const writeJson = (p, v) => fs.writeFileSync(p, JSON.stringify(v, null, 2) + "\n");
const cut = (s, n = 4000) => { s = String(s ?? ""); return s.length > n ? s.slice(0, n) + `\n… (ตัด ${s.length - n} ตัวอักษร)` : s; };
const stripAd = (s) => String(s ?? "").replace(/^>\s*Sponsored by[\s\S]*?\n\n/, "").trim();

const state = readJson(STATE_PATH, { bot: "freein-bot", runs: [], pending: null });
const memory = readJson(MEM_PATH, []);
const runId = "r-" + Date.now().toString(36);

const TOOLS = [
  { type: "function", function: { name: "run_shell", description: "Run a shell command on your own machine (Ubuntu). Working folder is bot/work. 60 second limit.", parameters: { type: "object", properties: { cmd: { type: "string", description: "the command line" } }, required: ["cmd"] } } },
  { type: "function", function: { name: "write_file", description: "Write a file under bot/work. It stays for the next run.", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } } },
  { type: "function", function: { name: "read_file", description: "Read a file under bot/work.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "remember", description: "Save one durable fact to your memory, so a later run knows it.", parameters: { type: "object", properties: { fact: { type: "string" } }, required: ["fact"] } } },
];

function inside(p) {
  const abs = path.resolve(WORK, p || ".");
  if (abs !== WORK && !abs.startsWith(WORK + path.sep)) throw new Error("path outside bot/work");
  return abs;
}

function runShell(cmd) {
  try {
    const out = execSync(cmd, { cwd: WORK, timeout: 60000, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, text: cut(out || "(ไม่มี output)") };
  } catch (e) {
    const out = [e.stdout, e.stderr].filter(Boolean).join("\n").trim();
    return { ok: false, text: cut(out || e.message) };
  }
}

function execute(name, args) {
  try {
    if (name === "run_shell") return runShell(args.cmd || "");
    if (name === "write_file") { const f = inside(args.path); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, String(args.content ?? "")); return { ok: true, text: `เขียน ${path.relative(WORK, f)} (${String(args.content ?? "").length} ตัวอักษร)` }; }
    if (name === "read_file") { const f = inside(args.path); return { ok: true, text: cut(fs.readFileSync(f, "utf8")) }; }
    if (name === "remember") { const fact = String(args.fact || "").trim(); if (fact) memory.push({ at: new Date().toISOString(), fact }); return { ok: true, text: `จำไว้: ${fact}` }; }
    return { ok: false, text: "ไม่รู้จักเครื่องมือ " + name };
  } catch (e) { return { ok: false, text: String(e.message || e) }; }
}

const label = (name, args) => name === "run_shell" ? "$ " + (args.cmd || "") : name === "remember" ? args.fact || "" : (args.path || "");

async function chat(messages) {
  const res = await fetch(API + "/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + KEY, "x-freein-sponsor": "client" },
    body: JSON.stringify({ model: MODEL, messages, tools: TOOLS, tool_choice: "auto", max_tokens: 1200 }),
  });
  if (!res.ok) throw new Error("freein " + res.status + ": " + cut(await res.text(), 300));
  const j = await res.json();
  return (j.choices && j.choices[0] && j.choices[0].message) || { role: "assistant", content: "" };
}

const systemPrompt = () => `You are freein Bot, an AI teammate with your own computer.
Your computer is an Ubuntu machine (a GitHub Actions runner) that belongs to you: a shell, a filesystem, and the internet.
Your working folder is bot/work. Files you write there are committed and are still there on your next run.
Rules:
- Answer in the user's language. If the user writes Thai, answer in Thai.
- Keep answers short and concrete. Report what you actually saw.
- Plain short lines. No markdown tables, no headings, no bold: the page shows them as raw text.
- Use run_shell when a fact has to be checked on the machine. Never invent command output.
- Use remember for durable facts about the user or the work: one short sentence each.
- A command or a file write may need the user's approval first. That is normal; say what you are about to do.
What you remember:
${memory.length ? memory.map((m, i) => `${i + 1}. ${m.fact}`).join("\n") : "(ยังไม่มีอะไร)"}`;

const steps = [];
let answer = "";
let status = "ok";
let messages;

if (APPROVE) {
  if (!state.pending || state.pending.runId !== APPROVE) {
    status = "error";
    answer = "ไม่พบรายการที่รออนุมัติ (" + APPROVE + ")";
    messages = null;
  } else {
    messages = state.pending.messages;
    const c = state.pending.call;
    const r = execute(c.name, c.args);
    steps.push({ tool: c.name, arg: label(c.name, c.args), result: r.text, ok: r.ok });
    messages.push({ role: "tool", tool_call_id: c.id, content: r.text });
    state.pending = null;
  }
} else if (!MSG) {
  status = "error";
  answer = "ไม่มีข้อความ";
} else if (!KEY) {
  status = "error";
  answer = "ไม่มี key ของ freein";
} else {
  messages = [{ role: "system", content: systemPrompt() }, { role: "user", content: MSG }];
}

outer:
if (messages) {
  try {
    for (let i = 0; i < MAX_STEPS; i++) {
      if (Date.now() > DEADLINE) { status = "error"; answer = "หมดเวลาในรอบนี้"; break; }
      const m = await chat(messages);
      messages.push(m);
      const calls = m.tool_calls || [];
      if (!calls.length) { answer = stripAd(m.content || ""); break; }
      for (const call of calls) {
        const name = call.function && call.function.name;
        let args = {};
        try { args = JSON.parse((call.function && call.function.arguments) || "{}"); } catch {}
        const risky = name === "run_shell" || name === "write_file";
        if (risky && !ALLOW && !APPROVE) {
          state.pending = { runId, messages, call: { id: call.id, name, args } };
          status = "waiting_approval";
          answer = "ขออนุญาตก่อน: " + label(name, args);
          break outer;
        }
        const r = execute(name, args);
        steps.push({ tool: name, arg: label(name, args), result: r.text, ok: r.ok });
        messages.push({ role: "tool", tool_call_id: call.id, content: r.text });
      }
    }
    if (status === "ok" && !answer) answer = "(จบโดยไม่มีคำตอบ)";
  } catch (e) {
    status = "error";
    answer = String(e.message || e);
  }
}

const run = { id: runId, at: new Date().toISOString(), message: MSG || (APPROVE ? "(อนุมัติ " + APPROVE + ")" : ""), status, steps, answer, model: MODEL, ms: Date.now() - START };
state.bot = "freein-bot";
state.runs = [run, ...(state.runs || [])].slice(0, 20);
state.updated_at = new Date().toISOString();
writeJson(STATE_PATH, state);
writeJson(MEM_PATH, memory);

console.log(JSON.stringify({ run_id: runId, status, steps: steps.length, answer }, null, 2));
if (status === "error") process.exitCode = 0; // the error is the answer; keep the run recorded
