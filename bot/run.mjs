#!/usr/bin/env node
// One turn started by a message: from the page, from Telegram, from a manual run, or from an event.
import { runTurn, MODEL } from "./agent.mjs";

// Two engines, one door. The default is still the loop in agent.mjs; BOT_ENGINE=opencode runs the
// same turn through opencode's engine instead, and it is the only thing that switches.
const ENGINE = (process.env.BOT_ENGINE || "").trim().toLowerCase();
if (ENGINE === "opencode") {
  await import("./opencode/turn.mjs");
  process.exit(0);
}

const key = (process.env.FREEIN_KEY || "").trim();
const message = (process.env.BOT_MESSAGE || "").trim();
const allow = ["1", "true", "yes"].includes((process.env.BOT_ALLOW || "").toLowerCase());
const approve = (process.env.BOT_APPROVE || "").trim();
const kind = (process.env.BOT_TRIGGER_KIND || "").trim();
const id = (process.env.BOT_TRIGGER_ID || "").trim();
const extra = (process.env.BOT_TRIGGER_NOTE || "").trim();
const botId = (process.env.BOT_ID || "main").trim();

const trigger = kind ? { kind, id: id || undefined, extra: extra || undefined } : undefined;

const run = await runTurn({ root: process.cwd(), botId, key, message, allow, approve, trigger });
console.log(JSON.stringify({ run_id: run.id, bot: run.bot, trigger: run.trigger, status: run.status, steps: run.steps.length, answer: run.answer, model: MODEL }, null, 2));
