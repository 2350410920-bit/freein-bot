#!/usr/bin/env node
// Load test for the single Studio. Runs on the Studio itself.
//   node loadtest.mjs chat 10      -> 10 concurrent agent turns (model + tools, same code the bot uses)
//   node loadtest.mjs heavy 5      -> 5 concurrent shell tasks that each burn ~5 s of CPU
// Prints per-level: throughput, median, p95, errors, and the CPU/memory peak seen while it ran.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runTurn, readJson } from "./bot/agent.mjs";

const mode = process.argv[2] || "chat";
const n = Number(process.argv[3] || 10);
const ROOT = process.env.BOT_ROOT || "/teamspace/studios/this_studio/freein-bot";
const CFG = readJson(path.join(ROOT, "config.json"), {});
const KEY = CFG.key || process.env.FREEIN_KEY || "";
const TMP = fs.mkdtempSync("/tmp/lt-");

// seed a bot with the same layout the service uses
fs.mkdirSync(path.join(TMP, "bot", "bots", "main"), { recursive: true });
fs.writeFileSync(path.join(TMP, "bot", "bots.json"), JSON.stringify([{ id: "main", name: "main" }]));
fs.writeFileSync(path.join(TMP, "bot", "bots", "main", "memory.json"), "[]");
fs.writeFileSync(path.join(TMP, "bot", "state.json"), JSON.stringify({ runs: [], pending: null, routines: {} }));

const cpuTimes = () => {
  const parts = fs.readFileSync("/proc/stat", "utf8").split("\n")[0].trim().split(/\s+/).slice(1).map(Number);
  const idle = parts[3] + (parts[4] || 0);
  return { total: parts.reduce((a, b) => a + b, 0), idle };
};
const memUsed = () => {
  const m = fs.readFileSync("/proc/meminfo", "utf8");
  const total = Number((m.match(/MemTotal:\s+(\d+)/) || [])[1]);
  const avail = Number((m.match(/MemAvailable:\s+(\d+)/) || [])[1]);
  return (total - avail) / 1024; // MiB
};

const procStart = process.cpuUsage();
const start = cpuTimes();
let memPeak = memUsed();
const sampler = setInterval(() => { const m = memUsed(); if (m > memPeak) memPeak = m; }, 250);

const prompts = mode === "heavy"
  ? (i) => `รันคำสั่งนี้แล้วบอกผลสั้น ๆ: node -e 'const t=Date.now();while(Date.now()-t<5000){};console.log("burn ok")'`
  : (i) => `ตอบสั้น ๆ คำเดียวว่า ok (งานที่ ${i})`;

const t0 = Date.now();
const results = [];
async function one(i) {
  const s = Date.now();
  try {
    const run = await runTurn({ root: TMP, botId: "main", key: KEY, message: prompts(i), allow: true, maxSteps: 2, deadlineMs: 120000 });
    results.push({ i, ms: Date.now() - s, ok: run.status === "ok", status: run.status, answer: String(run.answer).slice(0, 40) });
  } catch (e) {
    results.push({ i, ms: Date.now() - s, ok: false, status: "throw", answer: String(e.message || e).slice(0, 80) });
  }
}

await Promise.all(Array.from({ length: n }, (_, i) => one(i)));
clearInterval(sampler);
const wall = (Date.now() - t0) / 1000;
const end = cpuTimes();
const proc = process.cpuUsage(procStart);
const rssPeakMiB = Number((process.memoryUsage().rss / 1048576).toFixed(0));
const cpuPct = (1 - (end.idle - start.idle) / Math.max(1, end.total - start.total)) * 100;

const times = results.map((r) => r.ms).sort((a, b) => a - b);
const pct = (p) => times[Math.min(times.length - 1, Math.floor((p / 100) * times.length))] || 0;
const out = {
  mode, concurrent: n, wall_s: Number(wall.toFixed(1)),
  throughput_per_s: Number((results.length / wall).toFixed(2)),
  median_ms: pct(50), p95_ms: pct(95), max_ms: times[times.length - 1] || 0,
  ok: results.filter((r) => r.ok).length, errors: results.filter((r) => !r.ok).length,
  cpu_cores: os.cpus().length,
  sys_cpu_busy_pct: Number(cpuPct.toFixed(1)),
  proc_cpu_s: Number(((proc.user + proc.system) / 1e6).toFixed(1)),
  sys_mem_used_peak_mib: Number(memPeak.toFixed(0)),
  proc_rss_end_mib: rssPeakMiB,
  loadavg: fs.readFileSync("/proc/loadavg", "utf8").trim().split(" ").slice(0, 3).join(" "),
  error_sample: results.find((r) => !r.ok) || null,
};
console.log(JSON.stringify(out));
fs.rmSync(TMP, { recursive: true, force: true });
