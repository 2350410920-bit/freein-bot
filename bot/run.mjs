#!/usr/bin/env node
// One turn started by a message: from the page, from a manual run, or from an event.
import { runTurn, MODEL } from "./agent.mjs";

const key = (process.env.FREEIN_KEY || "").trim();
const message = (process.env.BOT_MESSAGE || "").trim();
const allow = ["1", "true", "yes"].includes((process.env.BOT_ALLOW || "").toLowerCase());
const approve = (process.env.BOT_APPROVE || "").trim();
const kind = (process.env.BOT_TRIGGER_KIND || "").trim();
const id = (process.env.BOT_TRIGGER_ID || "").trim();
const extra = (process.env.BOT_TRIGGER_NOTE || "").trim();

const trigger = kind ? { kind, id: id || undefined, extra: extra || undefined } : undefined;

const run = await runTurn({ root: process.cwd(), key, message, allow, approve, trigger });
console.log(JSON.stringify({ run_id: run.id, trigger: run.trigger, status: run.status, steps: run.steps.length, answer: run.answer, model: MODEL }, null, 2));
