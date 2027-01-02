// A model name the deployment does not serve is answered as auto, not refused. The old guard
// returned 400 unknown_model and left a "safe substitution" below it that could never run, because
// every request that reached it had already passed the guard - 15 refusals in an hour, about one in
// nine requests, under a 100% success-rate headline. The raw name is still counted, so one stale
// internal caller can be told apart from many installed clients.
import worker from "./_build/index.mjs";

let pass = 0, fail = 0;
const check = (n, c, x) => { if (c) { pass++; console.log("PASS |", n); } else { fail++; console.log("FAIL |", n, "|", JSON.stringify(x)); } };

function makeEnv() {
  const pushed = [];
  const misses = [];
  const kv = new Map();
  const env = {
    DEMO_KEY: "demo-key",
    BOTKV: { async get(k) { return kv.has(k) ? kv.get(k) : null; }, async put(k, v) { kv.set(k, v); }, async delete(k) { kv.delete(k); } },
    DB: {
      prepare(sql) {
        const q = sql.replace(/\s+/g, " ");
        return {
          _a: [],
          bind(...a) { this._a = a; return this; },
          // The CREATE TABLE has no binds; only the upsert carries (day, asked).
          async run() { if (q.includes("bot_model_miss") && this._a.length === 2) misses.push(this._a); return { meta: { changes: 1 } }; },
          async first() { return null; },
          async all() { return { results: [] }; },
        };
      },
    },
    QUEUE: {
      idFromName: (n) => n,
      get: () => ({
        async fetch(req, init) {
          const url = new URL(typeof req === "string" ? req : req.url);
          if (init && init.body) req = { json: async () => JSON.parse(init.body) };
          if (url.pathname === "/push") { const b = await req.json(); pushed.push(b.item || b); return Response.json({ ok: true, alive: true }); }
          if (url.pathname === "/beat") return Response.json({ ok: true, at: Date.now() });
          return Response.json({ ok: true });
        },
      }),
    },
  };
  return { env, pushed, misses };
}

const say = (env, body) => worker.fetch(new Request("https://freein.test/api/app/say", {
  method: "POST",
  headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.11" },
  body: JSON.stringify(body),
}), env, { waitUntil: () => {} });

// 1. a name we do not serve is answered as auto
{
  const { env, pushed, misses } = makeEnv();
  const r = await say(env, { text: "hi", model: "freein-coder" });
  const j = await r.json();
  check("an unknown model name is accepted, not refused", r.status === 200 && j.ok === true, { status: r.status, ...j });
  check("the substitution is named in the header", r.headers.get("x-freein-model") === "auto", r.headers.get("x-freein-model"));
  check("and in the body", j.model === "auto", j.model);
  check("the queued turn runs on auto", pushed[0] && pushed[0].model === "auto", pushed[0] && pushed[0].model);
  check("the raw name is counted", misses.length === 1 && misses[0][1] === "freein-coder", misses);
}

// 2. a retired id that is still in the catalogue resolves as asked
{
  const { env, pushed } = makeEnv();
  const r = await say(env, { text: "hi", model: "deepseek-v4.1-flash" });
  const j = await r.json();
  check("a retired-but-catalogued id is not rewritten", pushed[0] && pushed[0].model === "deepseek-v4.1-flash", pushed[0] && pushed[0].model);
  check("and no substitution is announced", !r.headers.get("x-freein-model"), r.headers.get("x-freein-model"));
  check("it is not counted as a miss", j.ok === true, j);
}

// 3. no model named at all is auto, and is not a miss
{
  const { env, pushed, misses } = makeEnv();
  const r = await say(env, { text: "hi" });
  check("no model named runs on auto", pushed[0] && pushed[0].model === "auto", pushed[0] && pushed[0].model);
  check("and is not counted as a miss", misses.length === 0, misses);
}

// 4. the count keeps the raw name, so one caller can be told from many
{
  const { env, misses } = makeEnv();
  await say(env, { text: "a", model: "gpt-5.1-preview" });
  await say(env, { text: "b", model: "gpt-5.1-preview" });
  check("the same unknown name is counted every time", misses.length === 2, misses.length);
  check("and the name is stored as it arrived", misses.every((m) => m[1] === "gpt-5.1-preview"), misses);
}

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
