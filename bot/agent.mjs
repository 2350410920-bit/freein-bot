// The brain of freein bot: one turn of an agent with tools, its own memory, and a way to hand work
// to another bot. Every bot shares one filesystem (bot/work) but keeps its own memory.
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import * as phone from "./phone.mjs";
import { createHash } from "node:crypto";

export const API = (process.env.FREEIN_API || "https://freein-ai.pages.dev/v1").replace(/\/+$/, "");
// auto is the default: the gateway picks a free model that is not busy. A user can still pin one.
// The gateway's own catalogue names one model "unlimited" (quota: none). That is the default so a
// new user's first turn does not land on a model that is busy or capped; auto stays as a fallback.
export const MODEL = process.env.FREEIN_MODEL || "unlimited";
export const MODELS = ["unlimited", "auto", "deepseek-v4.1-flash"];

// A person is who the memory belongs to: the owner (Ash, on his own Telegram) or a visitor.
// A visitor's memory starts empty and never sees the owner's.
export const personKey = (person) => {
  const p = String(person || "").trim();
  // "anon" is a stranger with no code: it is never the owner and never gets a file.
  if (p === "anon") return "anon";
  if (!p || p === "owner" || p === "app" || p === "telegram") return "owner";
  return p.replace(/[^a-zA-Z0-9:_-]/g, "").slice(0, 60) || "owner";
};

// A stranger with no code has no memory at all: nothing read, nothing written.
export const isAnon = (person) => String(person || "").trim() === "anon";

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
  return { dir, memory: path.join(dir, "memory.json"), people: path.join(dir, "people"),
    instructions: path.join(dir, "instructions.md"), inbox: path.join(dir, "inbox") };
};

export function loadBot(root, id, person) {
  const p = botPaths(root, id);
  fs.mkdirSync(p.inbox, { recursive: true });
  const who = personKey(person);
  if (who === "anon") {
    // No file is created for a stranger, not even an empty one.
    return {
      id, person: "anon", memoryFile: null, memory: [],
      instructions: (() => { try { return fs.readFileSync(p.instructions, "utf8").trim(); } catch { return ""; } })(),
    };
  }
  // The owner keeps the file his Telegram memory already lives in; anyone else gets their own
  // file, created empty on first contact.
  const file = who === "owner" ? p.memory : path.join(p.people, who + ".json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) writeJson(file, []);
  return {
    id,
    person: who,
    memoryFile: file,
    memory: readJson(file, []),
    instructions: (() => { try { return fs.readFileSync(p.instructions, "utf8").trim(); } catch { return ""; } })(),
  };
}

const TOOLS = [
  { type: "function", function: { name: "run_shell", description: "Run a shell command on your own machine (Ubuntu). Working folder is bot/work. 60 second limit.", parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } } },
  { type: "function", function: { name: "write_file", description: "Write a file under bot/work. The folder is shared with the other bots and stays for the next run.", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } } },
  { type: "function", function: { name: "read_file", description: "Read a file under bot/work.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "remember", description: "Save one durable fact to your own memory. Other bots do not see it.", parameters: { type: "object", properties: { fact: { type: "string" } }, required: ["fact"] } } },
  { type: "function", function: { name: "phone_start", description: "Start the cloud Android phone (a real phone in the cloud). Only when the user actually asks you to do something on a phone. It costs minutes from a 60-minute monthly free plan, so do not start it to look around. It refuses to start if a phone is already running.", parameters: { type: "object", properties: { name: { type: "string", description: "a short label for this session" } } } } },
  { type: "function", function: { name: "phone_state", description: "Read what is on the phone screen: visible text and the elements you can tap, each with the x,y to tap.", parameters: { type: "object", properties: {} } } },
  { type: "function", function: { name: "phone_tap", description: "Tap the phone screen at x,y (the coordinates phone_state gives you).", parameters: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } }, required: ["x", "y"] } } },
  { type: "function", function: { name: "phone_swipe", description: "Swipe on the phone screen from x1,y1 to x2,y2.", parameters: { type: "object", properties: { x1: { type: "number" }, y1: { type: "number" }, x2: { type: "number" }, y2: { type: "number" }, duration: { type: "number", description: "milliseconds, default 300" } }, required: ["x1", "y1", "x2", "y2"] } } },
  { type: "function", function: { name: "phone_type", description: "Type text into the field that is already focused on the phone. Tap the field first.", parameters: { type: "object", properties: { text: { type: "string" }, clear: { type: "boolean", description: "clear the field first" } }, required: ["text"] } } },
  { type: "function", function: { name: "phone_screenshot", description: "Take a screenshot of the phone and send it into the chat so the user can see what you did.", parameters: { type: "object", properties: {} } } },
  { type: "function", function: { name: "phone_stop", description: "Stop the phone. Call this as soon as the phone work is done; the turn also stops it automatically at the end.", parameters: { type: "object", properties: {} } } },
  { type: "function", function: { name: "hand_off", description: "Hand a task to another bot. That bot runs right after you finish, does the work, and its answer is recorded.", parameters: { type: "object", properties: { to: { type: "string", description: "bot id, for example ops" }, task: { type: "string", description: "the task, in full, with everything that bot needs" } }, required: ["to", "task"] } } },
];

export const label = (name, args) =>
  name === "run_shell" ? "$ " + (args.cmd || "")
  : name === "remember" ? args.fact || ""
  : name === "phone_tap" ? "tap " + (args.x || 0) + "," + (args.y || 0)
  : name === "phone_type" ? "type: " + (args.text || "")
  : name === "hand_off" ? "→ " + (args.to || "?") + ": " + (args.task || "")
  : (args.path || "");

function inside(work, p) {
  const abs = path.resolve(work, p || ".");
  if (abs !== work && !abs.startsWith(work + path.sep)) throw new Error("path outside bot/work");
  return abs;
}

async function execute(root, work, bot, name, args) {
  try {
    if (phone.isPhoneTool(name)) {
      if (name === "phone_start") return await phone.start(root, args || {});
      if (name === "phone_state") return await phone.state(root);
      if (name === "phone_tap") return await phone.tap(root, args.x, args.y);
      if (name === "phone_swipe") return await phone.swipe(root, args || {});
      if (name === "phone_type") return await phone.typeText(root, args.text, args.clear);
      if (name === "phone_screenshot") return await phone.screenshot(root, work);
      if (name === "phone_stop") return await phone.stop(root);
    }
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

// A status line the model cannot get wrong: the runtime reads the gateway's own health before the
// turn and hands the value in. The model was curling /health (the worker's own route, always ok)
// and reporting "status: ok" while the gateway's /v1/health said degraded, so the rule alone was
// not enough; the fact now arrives as data.
let healthCache = { at: 0, line: "" };
async function healthNow(key) {
  if (healthCache.line && Date.now() - healthCache.at < 60000) return healthCache.line;
  const read = async (url, withKey) => {
    const headers = { "cache-control": "no-cache" };
    if (withKey && key) headers.authorization = "Bearer " + key;
    const r = await fetch(url, { headers });
    if (!r.ok) return null;
    return r.json();
  };
  let j = null;
  try { j = await read(API + "/health", true); } catch {}
  if (!j || !j.status) { try { j = await read("https://freein-ai.pages.dev/v1/health", false); } catch {} }
  if (!j || !j.status) return "";
  const deg = Array.isArray(j.degraded_by)
    ? j.degraded_by.map((d) => (d && d.path ? d.path : "?") + (d && d.code ? " (" + d.code + ")" : "")).join(", ")
    : "";
  const line = "status=" + j.status + (j.ok === false ? ", ok=false" : "") + (j.storage ? ", storage=" + j.storage : "") + (deg ? "; degraded by: " + deg : "");
  healthCache = { at: Date.now(), line };
  return line;
}

function systemPrompt(bot, extra) {
  return `You are "${bot.id}", one of several bots that share one computer.
Your computer is an Ubuntu machine (a GitHub Actions runner): a shell, a filesystem, and the internet.
The folder bot/work is shared with the other bots and is still there on the next run. Files you write there, they can read.
Your memory is your own: the other bots do not see it, and you do not see theirs.
${bot.person === "owner"
  ? (bot.instructions ? "Your job:\n" + bot.instructions + "\n" : "")
  : "This is a visitor you have never met. You know nothing about them: no name, no project, no preferences. Do not greet them by name and do not mention anyone else's business.\n"}Rules:
- Answer in the user's language. If the user writes Thai, answer in Thai.
- Keep answers short and concrete. Report what you actually saw.
- Keep the machine out of the answer: no process names, PIDs, ports, service or log detail. A status question gets one sentence on whether it works and what is degraded, not an inventory of what is running.
- When the user asks about health or status, answer in one sentence: whether it works, and what is degraded if anything is. Do not read a health endpoint and do not quote status fields; the runtime puts the status line in front of that kind of answer itself.\n- Plain short lines. No markdown tables, no headings, no bold: the page shows them as raw text.
- Use run_shell when a fact has to be checked on the machine. Never invent command output.
- Use remember for durable facts about the user or the work.
- Use hand_off when the work belongs to another bot, and put everything that bot needs into the task.
- You have a real cloud Android phone. Use phone_start only when the user asks you to do something on a phone; it costs minutes from a 60-minute monthly free plan. Read the screen with phone_state, act with phone_tap / phone_swipe / phone_type, and call phone_screenshot when the user should see the result. The phone is stopped automatically when the turn ends, so report the minutes it used.
${extra ? extra + "\n" : ""}What you remember:
${bot.memory.length ? bot.memory.map((m, i) => `${i + 1}. ${m.fact}`).join("\n") : "(ยังไม่มีอะไร)"}`;
}

// A busy model is not the user's problem to read. The raw gateway answer goes to the log; the
// user gets one short line, and a second model gets the turn before we give up.
const FALLBACK_MODEL = process.env.FREEIN_MODEL_FALLBACK || "auto";
const BUSY = "\u0e15\u0e2d\u0e19\u0e19\u0e35\u0e49\u0e42\u0e21\u0e40\u0e14\u0e25\u0e44\u0e21\u0e48\u0e27\u0e48\u0e32\u0e07\u0e17\u0e31\u0e49\u0e07\u0e2b\u0e21\u0e14 \u0e2d\u0e35\u0e01\u0e2a\u0e31\u0e01\u0e04\u0e23\u0e39\u0e48\u0e04\u0e48\u0e2d\u0e22\u0e25\u0e2d\u0e07\u0e43\u0e2b\u0e21\u0e48";
const BROKEN = "\u0e23\u0e30\u0e1a\u0e1a\u0e15\u0e2d\u0e1a\u0e01\u0e25\u0e31\u0e1a\u0e44\u0e21\u0e48\u0e1b\u0e01\u0e15\u0e34 \u0e2d\u0e35\u0e01\u0e2a\u0e31\u0e01\u0e04\u0e23\u0e39\u0e48\u0e25\u0e2d\u0e07\u0e43\u0e2b\u0e21\u0e48";

// The gateway validates strictly: an assistant message whose content is null (which is exactly
// what comes back when the model only emits tool calls) is rejected with "expected string,
// received null" on the next request, and the bookkeeping fields we attach to a message are not
// part of the API at all. Every message is normalised to a plain string before it goes out.
function cleanMessages(messages) {
  return (messages || []).map((m) => {
    const o = {};
    if (m.role) o.role = m.role;
    o.content = typeof m.content === "string" ? m.content : m.content === null || m.content === undefined ? "" : String(m.content);
    if (m.tool_calls) o.tool_calls = m.tool_calls;
    if (m.tool_call_id) o.tool_call_id = m.tool_call_id;
    if (m.name) o.name = m.name;
    return o;
  });
}

function modelBody(model, messages, final) {
  const body = { model, messages: cleanMessages(messages), max_tokens: 1200 };
  if (final) { body.tool_choice = "none"; } else { body.tools = TOOLS; body.tool_choice = "auto"; }
  return body;
}

// The runner's own credential. It used to send no token at all, so our own gateway answered
// "this freein plugin is out of date" to our own bot. A session token is the credential the gate
// accepts for a machine that has no key: minted once from a stable install id and reused until
// it is close to expiry.
let runnerSession = { at: 0, token: "" };
async function runnerToken() {
  if (runnerSession.token && Date.now() - runnerSession.at < 5 * 3600 * 1000) return runnerSession.token;
  try {
    const install = createHash("sha256").update("freein-bot-runner|" + String(process.env.FREEIN_RUNNER_SECRET || process.env.BOT_SHARED || "freein-bot")).digest("hex").slice(0, 32);
    const r = await fetch(API + "/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ install }) });
    const j = await r.json();
    if (j && j.token) {
      runnerSession = { at: Date.now(), token: j.token };
      return j.token;
    }
  } catch {}
  return "";
}

async function postChat(key, model, messages, final) {
  const cred = key || (await runnerToken());
  const res = await fetch(API + "/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + cred, "x-freein-sponsor": "client" },
    body: JSON.stringify(modelBody(model, messages, final)),
  });
  let text = "";
  try { text = await res.text(); } catch {}
  return { res, text };
}

async function chat(key, messages, final, want) {
  const first = want && MODELS.includes(want) ? want : MODEL;
  let { res, text } = await postChat(key, first, messages, final);
  let used = first;
  let note = "";
  if (!res.ok) {
    // Never let the gateway's own JSON reach the page: it reads as a broken product.
    console.log("upstream " + res.status + " on " + first + ": " + cut(text, 400));
    const busy = res.status === 429 || res.status >= 500 || /rate_limit|too many|busy|overload/i.test(text);
    // A 401 from the gateway is usually its own upstream key rotating, not our key going bad, and
    // it clears on the next attempt: one short retry before the turn is written off as broken.
    if (res.status === 401 || res.status === 403) {
      await new Promise((r) => setTimeout(r, 1200));
      ({ res, text } = await postChat(key, first, messages, final));
      if (res.ok) { /* fall through with the retried answer */ }
      else console.log("upstream " + res.status + " on " + first + " (retry): " + cut(text, 400));
    }
    if (!res.ok) {
      const stillBusy = res.status === 429 || res.status >= 500 || /rate_limit|too many|busy|overload/i.test(text);
      if (!stillBusy) throw new Error(BROKEN);
      ({ res, text } = await postChat(key, FALLBACK_MODEL, messages, final));
      if (!res.ok) {
        console.log("upstream " + res.status + " on " + FALLBACK_MODEL + ": " + cut(text, 400));
        throw new Error(res.status === 429 || /rate_limit|too many|busy/i.test(text) ? BUSY : BROKEN);
      }
      used = FALLBACK_MODEL;
      note = used !== first ? "\n\n(\u0e15\u0e2d\u0e1a\u0e14\u0e49\u0e27\u0e22 " + used + " \u0e40\u0e1e\u0e23\u0e32\u0e30 " + first + " \u0e44\u0e21\u0e48\u0e27\u0e48\u0e32\u0e07)" : "";
    }
  }
  let j = {};
  try { j = JSON.parse(text); } catch { throw new Error(BROKEN); }
  const msg = (j.choices && j.choices[0] && j.choices[0].message) || { role: "assistant", content: "" };
  // Which real model actually served an "auto" turn: the gateway names it in the response.
  const real = String(j.model || j.model_id || j.system_fingerprint || "").trim();
  if (used === "auto" && real && real !== "auto") note = "\n\n(auto \u2192 " + real + ")";
  else if (used === "auto") note = "";
  if (note && msg.content) msg.content = String(msg.content).trimEnd() + note;
  msg.model_used = used === "auto" && real ? real : used;
  msg.model_requested = used;
  return msg;
}

// One turn for one bot. Returns the run record; that bot's memory file is updated in place.
export async function runTurn({ root, botId = "main", key, message, allow, approve, trigger, handoffFrom, model, person, maxSteps = 12, deadlineMs = 6 * 60 * 1000 }) {
  const p = paths(root);
  fs.mkdirSync(p.work, { recursive: true });
  const bot = loadBot(root, botId, person);
  const state = readJson(p.state, { bot: "freein-bot", runs: [], pending: null, routines: {} });
  const started = Date.now();
  const runId = "r-" + started.toString(36) + Math.random().toString(36).slice(2, 5);
  const steps = [];
  let answer = "";
  let usedModel = "";
  let status = "ok";
  let messages;
  let healthLine = "";

  if (approve) {
    if (!state.pending || state.pending.runId !== approve) { status = "error"; answer = "ไม่พบรายการที่รออนุมัติ (" + approve + ")"; }
    else {
      messages = state.pending.messages;
      const c = state.pending.call;
      const r = await execute(root, p.work, bot, c.name, c.args);
      steps.push({ tool: c.name, arg: label(c.name, c.args), result: r.text, ok: r.ok });
      messages.push({ role: "tool", tool_call_id: c.id, content: r.text });
      state.pending = null;
    }
  } else if (!message) { status = "error"; answer = "ไม่มีข้อความ"; }
  else {
    // No key is a valid configuration now: the runner mints its own session token at the gate.
    // Mint it before the turn starts, so a machine that cannot get a credential fails with a
    // sentence a person can read, instead of a 401 halfway through an answer.
    if (!key) {
      const t = await runnerToken();
      if (!t) { status = "error"; answer = "freein did not issue a session for this machine; the API did not answer POST /v1/session."; }
    }
    if (status === "ok") {
      const health = (healthLine = await healthNow(key));
      messages = [{ role: "system", content: systemPrompt(bot, trigger && trigger.extra) }, { role: "user", content: message }];
    }
  }

  outer:
  if (messages) {
    try {
      for (let i = 0; i < maxSteps; i++) {
        if (Date.now() - started > deadlineMs) { status = "error"; answer = "หมดเวลาในรอบนี้"; break; }
        const m = await chat(key, messages, false, model);
        if (m.model_used) usedModel = m.model_used;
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
          const r = await execute(root, p.work, bot, name, args);
          steps.push({ tool: name, arg: label(name, args), result: r.text, ok: r.ok, photo: r.photo });
          messages.push({ role: "tool", tool_call_id: call.id, content: r.text });
        }
      }
      // Out of steps with no words yet: ask once more with the tools off so the user always gets
      // an answer that says what actually happened instead of a blank turn.
      if (status === "ok" && !answer) {
        try {
          const m2 = await chat(key, messages.concat([{ role: "user", content: "สรุปสั้นๆ เป็นภาษาไทยว่าทำอะไรไปแล้ว ผลเป็นอย่างไร และมือถือใช้ไปกี่นาที ห้ามเรียกเครื่องมืออีก" }]), true, model);
          answer = stripAd(m2.content || "") || "(จบโดยไม่มีคำตอบ)";
        } catch { answer = "(จบโดยไม่มีคำตอบ)"; }
      }
      // The phone never outlives the turn: whatever happened above, it gets stopped here and the
      // minutes it used are written into the answer the user reads.
      if (steps.some((x) => String(x.tool).startsWith("phone_"))) {
        try {
          const st = await phone.stop(root);
          if (st && st.text && !st.already) answer += "\n\n" + st.text;
        } catch (e) { answer += "\n\n(ปิดมือถือไม่สำเร็จ: " + String(e.message || e).slice(0, 120) + ")"; }
      }
      // A status answer has to come from the value the runtime read, not from whichever route the
      // model decided to curl: when the question is about health, the line healthNow() returned is
      // put in front of the answer itself, so "ok" cannot appear while the gateway is degraded.
      // The prompt no longer carries the health line, because a line in a prompt gets quoted: Ash
      // said "สวัสดี" and got the status banner in front of the greeting. So the banner is the whole
      // status path - it goes in front of an answer only when the user asked about status, or when
      // the gateway is actually degraded - and any stray copy of it is stripped when it was not
      // asked for, wherever the model got it from.
      const HEALTH_PREFIX = "สถานะที่ระบบอ่านได้ตอนนี้";
      const askedStatus = /health|status|สถานะ|degraded/i.test(String(message || ""));
      if (answer && !askedStatus && answer.includes(HEALTH_PREFIX)) {
        answer = answer.split("\n").filter((l) => !l.trim().startsWith(HEALTH_PREFIX)).join("\n").trim();
      }
      // The banner is for a status question and nothing else. It used to ride on an "unhealthy"
      // check as well, and that check put the line in front of ordinary answers twice in one day
      // for two different reasons: a pool we do not offer was failing, then live traffic dipped.
      // A banner that appears whenever some figure looks bad is a banner on every answer, which is
      // the thing Ash asked to stop. The status is still read and still shown when he asks for it.
      if (status === "ok" && answer && healthLine && askedStatus) {
        const head = HEALTH_PREFIX + ": " + healthLine;
        if (!answer.includes(head)) answer = head + "\n\n" + answer;
      }
    } catch (e) { status = "error"; answer = String(e.message || e); }
  }

  const run = {
    id: runId, at: new Date().toISOString(), bot: bot.id, trigger: trigger ? trigger.kind : "manual",
    routine: trigger && trigger.id ? trigger.id : undefined,
    handoff_from: handoffFrom || undefined,
    message: message || (approve ? "(อนุมัติ " + approve + ")" : ""),
    status, steps, answer, model: usedModel || MODEL, person: bot.person, ms: Date.now() - started,
    photo: (steps.map((x) => x.photo).filter(Boolean).slice(-1)[0]) || undefined,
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
  // A stranger's turn writes no memory file: there is none to write.
  if (bot.memoryFile) writeJson(bot.memoryFile, bot.memory);
  return run;
}
