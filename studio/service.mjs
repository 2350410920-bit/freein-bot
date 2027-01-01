#!/usr/bin/env node
// freein bot, running on Ash's Lightning Studio as an always-on service.
// It pulls Telegram work from the worker (no inbound port needed), runs the turn locally,
// writes state and memory to /teamspace so they survive a root rebuild, and pushes the same
// files back to the repo so they stay inspectable there.
import fs from "node:fs";
import path from "node:path";
import { runTurn, paths, readJson, writeJson } from "./bot/agent.mjs";

const ROOT = process.env.BOT_ROOT || "/teamspace/freein-bot";
const CFG = readJson(path.join(ROOT, "config.json"), {});
const WORKER = (CFG.worker || process.env.WORKER_URL || "").replace(/\/+$/, "");
const SECRET = CFG.secret || process.env.STUDIO_SECRET || "";
// A gateway key in config.json means the bot talks to the gateway directly instead of through
// the public host: one hop less, and the sponsor line still comes from the worker.
const GW = CFG.gw_base && CFG.gw_key ? { base: String(CFG.gw_base).replace(/\/+$/, ""), key: CFG.gw_key } : null;
if (GW) process.env.FREEIN_API = GW.base;
// 5000, not 1000: a work-queue poll, so the only cost of a slower one is pickup latency, and at
// 1 Hz it alone was 86,400 Worker requests a day against a 100,000 a day free cap.
const POLL_MS = Number(CFG.poll_ms || 5000);
// A liveness signal, not a heartbeat the page shows: 60 s is enough and costs a third of the
// Worker requests 20 s did (4,320 a day became 1,440, against a 100,000 a day free cap).
const BEAT_MS = Number(CFG.beat_ms || 20000);
const log = (...a) => console.log(new Date().toISOString(), ...a);

if (!WORKER || !SECRET) { console.error("no worker/secret in " + path.join(ROOT, "config.json")); process.exit(1); }

const auth = { authorization: "Bearer " + SECRET, "content-type": "application/json" };

// The cloud-phone key is pulled from the worker at boot so it never lives in the repo or a chat.
try {
  const r = await fetch(WORKER + "/api/studio/phone-key", { headers: auth });
  const j = await r.json();
  if (j && j.key) { process.env.MOBILERUN_API_KEY = j.key; log("phone key loaded from worker"); }
} catch (e) { log("phone key not loaded", e.message); }

async function beat() {
  try {
    await fetch(WORKER + "/api/studio/beat", { method: "POST", headers: auth, body: JSON.stringify({ at: new Date().toISOString(), pid: process.pid }) });
  } catch (e) { log("beat failed", e.message); }
}

async function pull() {
  const r = await fetch(WORKER + "/api/studio/pull", { headers: auth });
  if (!r.ok) throw new Error("pull " + r.status);
  const j = await r.json();
  return j.updates || [];
}

async function reply(chat, text) {
  const r = await fetch(WORKER + "/api/studio/reply", { method: "POST", headers: auth, body: JSON.stringify({ chat_id: chat, text }) });
  const j = await r.json().catch(() => ({}));
  return j;
}

async function sync() {
  const p = paths(ROOT);
  const files = {};
  const add = (rel) => { try { files[rel] = fs.readFileSync(path.join(ROOT, rel), "utf8"); } catch {} };
  add("bot/state.json");
  for (const id of readJson(p.botsIndex, []).map((b) => b.id)) add(`bot/bots/${id}/memory.json`);
  try {
    const r = await fetch(WORKER + "/api/studio/sync", { method: "POST", headers: auth, body: JSON.stringify({ files }) });
    return r.ok;
  } catch { return false; }
}

async function handle(u) {
  const started = Date.now();
  log("update", u.update_id, "from", u.who, ":", String(u.text).slice(0, 80));
  let answer = "";
  let run = null;
  try {
    run = await runTurn({
      root: ROOT, botId: u.bot || "main", key: GW ? GW.key : (CFG.key || process.env.FREEIN_KEY || ""),
      message: u.text, allow: true, trigger: { kind: "telegram", id: "telegram" },
      model: u.model || undefined,
      // Who this memory belongs to. Telegram here is only ever the owner (the webhook is
      // allowlisted to his id); a web conversation is its own person and starts with nothing.
      // A web conversation with no code carries no person: it is a stranger, not the owner.
      person: u.person ? String(u.person) === "anon" ? "anon" : String(u.person)
        : String(u.chat || "").startsWith("app:") ? "web:" + String(u.chat).slice(4) : "owner",
    });
    answer = run.answer;
    log("run", run.id, run.status, (Date.now() - started) + "ms");
  } catch (e) {
    answer = "เกิดข้อผิดพลาด: " + String(e.message || e);
    log("run failed", e.message);
  }
  const sent = await reply(u.chat, answer);
  if (run && run.photo) {
    try {
      const b64 = fs.readFileSync(run.photo).toString("base64");
      const r = await fetch(WORKER + "/api/studio/photo", { method: "POST", headers: auth, body: JSON.stringify({ chat_id: u.chat, b64, caption: "หน้าจอมือถือ" }) });
      log("photo", r.status, path.basename(run.photo));
    } catch (e) { log("photo failed", e.message); }
  }
  log("reply", JSON.stringify(sent), (Date.now() - started) + "ms total");
  sync();
}

let running = true;
process.on("SIGTERM", () => { running = false; process.exit(0); });
process.on("SIGINT", () => { running = false; process.exit(0); });

await beat();
setInterval(beat, BEAT_MS);
log("freein bot service up on", ROOT, "polling", WORKER, "every", POLL_MS, "ms");

while (running) {
  try {
    const updates = await pull();
    for (const u of updates) await handle(u);
  } catch (e) {
    log("loop error", e.message);
    await new Promise((r) => setTimeout(r, 3000));
  }
  await new Promise((r) => setTimeout(r, POLL_MS));
}
