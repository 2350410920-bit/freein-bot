#!/usr/bin/env node
// A scheduled tick: runs whichever routines are due, and does nothing at all when none is.
import { runTurn, paths, readJson } from "./agent.mjs";

const root = process.cwd();
const p = paths(root);
const routines = readJson(p.routines, []);
const state = readJson(p.state, { runs: [], routines: {} });
const key = (process.env.FREEIN_KEY || "").trim();
const now = Date.now();

const due = routines.filter((r) => r.every_minutes && r.prompt).filter((r) => {
  const last = state.routines && state.routines[r.id] && state.routines[r.id].last_run;
  if (!last) return true;
  return now - Date.parse(last) >= r.every_minutes * 60 * 1000;
});

if (!due.length) { console.log(JSON.stringify({ due: 0, note: "ไม่มี routine ถึงเวลา" })); process.exit(0); }

for (const r of due.slice(0, 2)) {
  const run = await runTurn({
    root, botId: r.bot || "main", key, message: r.prompt, allow: r.allow !== false,
    trigger: { kind: "schedule", id: r.id, name: r.name, every_minutes: r.every_minutes, bot: r.bot || "main",
      extra: `This run was started by the schedule of the routine "${r.name || r.id}", every ${r.every_minutes} minutes. Nobody asked.` },
  });
  console.log(JSON.stringify({ routine: r.id, bot: run.bot, run: run.id, at: run.at, status: run.status, answer: run.answer.slice(0, 200) }));
}
