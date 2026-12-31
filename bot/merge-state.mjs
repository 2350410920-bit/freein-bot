#!/usr/bin/env node
// bot/state.json is written as a whole file by whichever run just finished, and now two runs can
// be in flight at once: a person's turn and the five-minute tick are in different concurrency
// groups on purpose. Rebasing one whole-file write over another loses whichever finished first,
// so before the commit this merges what this run wrote into what origin has instead of replacing
// it: runs are unioned by id, routines keep the newer last_run, and counts keep the larger.
//
// Nothing else in the file is invented: a field this run did not write comes from origin as it is.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const FILE = "bot/state.json";
const read = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
const gitShow = () => {
  try { return JSON.parse(execFileSync("git", ["show", "origin/main:bot/state.json"], { encoding: "utf8" })); } catch { return null; }
};

const mine = read(FILE);
const base = gitShow();
if (!mine && !base) { console.log(JSON.stringify({ merged: false, note: "no state on either side" })); process.exit(0); }

const ours = mine || { runs: [], routines: {} };
const theirs = base || { runs: [], routines: {} };

// runs: one entry per id, newest first, the same 40 the file always keeps.
const byId = new Map();
for (const r of [...(theirs.runs || []), ...(ours.runs || [])]) if (r && r.id) byId.set(r.id, r);
const runs = [...byId.values()]
  .sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")))
  .slice(0, 40);

// routines: per routine, the entry with the later last_run, and the larger count.
const routines = Object.assign({}, theirs.routines || {});
for (const [id, v] of Object.entries(ours.routines || {})) {
  const old = routines[id];
  if (!old) { routines[id] = v; continue; }
  const newer = String(v.last_run || "") > String(old.last_run || "") ? v : old;
  routines[id] = Object.assign({}, old, newer, { count: Math.max(Number(old.count) || 0, Number(v.count) || 0) });
}

const merged = Object.assign({}, theirs, ours, {
  bot: ours.bot || theirs.bot || "freein-bot",
  runs,
  routines,
  updated_at: new Date().toISOString(),
});
writeFileSync(FILE, JSON.stringify(merged, null, 2) + "\n");

console.log(JSON.stringify({
  merged: true,
  runs: runs.length,
  this_run: (ours.runs || [])[0] ? (ours.runs || [])[0].id : null,
  from_origin: (theirs.runs || []).length,
  routines: Object.keys(routines).length,
}));
