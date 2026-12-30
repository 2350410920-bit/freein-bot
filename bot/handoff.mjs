#!/usr/bin/env node
// Pick up work another bot left in an inbox and finish it. One hop per job, so a handoff loop
// cannot spin: a bot that hands off again waits for the next tick.
import fs from "node:fs";
import path from "node:path";
import { runTurn, paths, readJson, writeJson } from "./agent.mjs";

const root = process.cwd();
const p = paths(root);
const key = (process.env.FREEIN_KEY || "").trim();
const bots = readJson(p.botsIndex, []).map((b) => b.id);
let done = 0;

for (const id of bots) {
  const inbox = path.join(p.bots, id, "inbox");
  if (!fs.existsSync(inbox)) continue;
  const files = fs.readdirSync(inbox).filter((f) => f.endsWith(".json") && !f.endsWith(".done.json")).sort();
  for (const f of files) {
    const full = path.join(inbox, f);
    const task = readJson(full, null);
    if (!task || task.status !== "pending") continue;
    const run = await runTurn({
      root, botId: id, key, message: task.task, allow: true, handoffFrom: task.from,
      trigger: { kind: "handoff", id: "handoff", extra: `This task was handed to you by the bot "${task.from}". Nobody asked you directly.` },
    });
    task.status = "done";
    task.done_at = run.at;
    task.run_id = run.id;
    task.answer = run.answer.slice(0, 400);
    writeJson(full.replace(/\.json$/, ".done.json"), task);
    fs.unlinkSync(full);
    console.log(JSON.stringify({ picked_up_by: id, from: task.from, run: run.id, status: run.status, answer: run.answer.slice(0, 200) }));
    done++;
    if (done >= 2) process.exit(0);
  }
}
if (!done) console.log(JSON.stringify({ handoffs: 0 }));
