// One press, one turn. The page sends the id of the message it is delivering and the same id on
// every retry, so a retry that arrives after the first attempt actually succeeded must not become a
// second turn - and a retry carrying different words must be refused rather than answered with the
// old text. Driven through the worker's own route with a queue that counts what it was given.
import worker from "./_build/index.mjs";

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log("PASS |", name); }
  else { fail++; console.log("FAIL |", name, extra === undefined ? "" : "| " + JSON.stringify(extra)); }
}

function makeEnv() {
  const kv = new Map();
  const pushed = [];
  const idemSeen = new Map();
  const env = {
    DEMO_KEY: "demo-key",
    BOTKV: {
      async get(k) { return kv.has(k) ? kv.get(k) : null; },
      async put(k, v) { kv.set(k, v); },
      async delete(k) { kv.delete(k); },
    },
    QUEUE: {
      idFromName: (n) => n,
      get: () => ({
        // The worker calls the Durable Object as fetch(url, init), not with a Request, and the push
        // now carries the idempotency record with it: the check, the write and the liveness answer
        // are one round trip.
        async fetch(req, init) {
          const url = new URL(typeof req === "string" ? req : req.url);
          if (init && init.body) req = { json: async () => JSON.parse(init.body) };
          if (url.pathname === "/push") {
            const body = await req.json();
            const item = body && body.item ? body.item : body;
            const idem = body && body.idem;
            if (idem && idem.key) {
              const prev = idemSeen.get(idem.key);
              if (prev && prev.hash !== idem.hash) return Response.json({ ok: false, code: "msg_id_reused" }, { status: 409 });
              if (prev) return Response.json({ ok: true, duplicate: true, route: prev.route, alive: true });
              idemSeen.set(idem.key, { hash: idem.hash, route: "studio" });
            }
            pushed.push(item);
            return Response.json({ ok: true, id: item.id, alive: true });
          }
          if (url.pathname === "/pull") return Response.json({ ok: true, updates: [] });
          if (url.pathname === "/cron") return Response.json({ ok: true, last_cron: null });
          return Response.json({ ok: true });
        },
      }),
    },
  };
  return { env, pushed, kv };
}

const say = (env, body, headers = {}) => worker.fetch(new Request("https://freein.test/api/app/say", {
  method: "POST",
  headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7", ...headers },
  body: JSON.stringify(body),
}), env, { waitUntil: () => {} });

// 1. the first send is queued once
{
  const { env, pushed } = makeEnv();
  const r = await say(env, { key: "demo-key", text: "explain DNS", client_msg_id: "m-1" });
  const j = await r.json();
  check("the first send is accepted and queued", r.status === 200 && j.ok === true && j.duplicate !== true, j);
  check("and it put exactly one turn in the queue", pushed.length === 1 && pushed[0].text === "explain DNS", pushed);
}

// 2. the retry with the same id is answered, not queued again
{
  const { env, pushed } = makeEnv();
  const first = await (await say(env, { key: "demo-key", text: "explain DNS", client_msg_id: "m-1" })).json();
  const again = await say(env, { key: "demo-key", text: "explain DNS", client_msg_id: "m-1" });
  const j = await again.json();
  check("a retry with the same id is not a second turn", pushed.length === 1, pushed.length);
  check("and says it is the same one", again.status === 200 && j.ok === true && j.duplicate === true, j);
  check("returning the same route the first attempt got", j.route === first.route, { first, j });
}

// 3. the same id with different words is refused
{
  const { env, pushed } = makeEnv();
  await say(env, { key: "demo-key", text: "explain DNS", client_msg_id: "m-2" });
  const r = await say(env, { key: "demo-key", text: "explain TCP instead", client_msg_id: "m-2" });
  const j = await r.json();
  check("a reused id with different words is refused", r.status === 409 && j.code === "msg_id_reused", j);
  check("and nothing extra was queued", pushed.length === 1, pushed.length);
}

// 4. no id at all still works, as it always did
{
  const { env, pushed } = makeEnv();
  // Same address, back to back: the fifteen-second cooldown that used to refuse the second one is
  // gone, and this is the assertion that keeps it gone.
  const a = await say(env, { key: "demo-key", text: "hello" });
  const b = await say(env, { key: "demo-key", text: "and again" });
  check("without an id two sends are two turns", a.status === 200 && b.status === 200 && pushed.length === 2, pushed.length);
  check("and a second send straight after the first is not refused as too fast", (await a.json()).ok === true, "first");
}

// 5. the header works as well as the body
{
  const { env, pushed } = makeEnv();
  await say(env, { key: "demo-key", text: "hi" }, { "x-freein-msg-id": "h-1" });
  const r = await say(env, { key: "demo-key", text: "hi" }, { "x-freein-msg-id": "h-1" });
  const j = await r.json();
  check("the header carries the id too", j.duplicate === true && pushed.length === 1, j);
}

// A message is a message whatever the envelope. A body that is not JSON used to become an empty
// message and a 400, which a person reads as "freein refused this request" and cannot get past.
{
  const { env, pushed } = makeEnv();
  const post = (body, type) => worker.fetch(new Request("https://freein.test/api/app/say", {
    method: "POST",
    headers: { "content-type": type, "cf-connecting-ip": "203.0.113.9" },
    body,
  }), env, { waitUntil: () => {} });

  const plain = await post("วันนี้ราคาทองเท่าไหร่", "text/plain");
  const plainBody = await plain.json();
  check("a plain text body is accepted, not refused as empty", plain.status === 200 && plainBody.ok === true, plainBody);
  check("and the words reach the queue as typed", pushed.some((p) => p.text === "วันนี้ราคาทองเท่าไหร่"), pushed.map((p) => p.text));

  const form = await post("text=" + encodeURIComponent("ราคาทองวันนี้"), "application/x-www-form-urlencoded");
  const formBody = await form.json();
  check("a form body is accepted", form.status === 200 && formBody.ok === true, formBody);
  check("and its text is decoded", pushed.some((p) => p.text === "ราคาทองวันนี้"), pushed.map((p) => p.text));

  const json = await post(JSON.stringify({ text: "json still works" }), "application/json");
  check("a JSON body still works", (await json.json()).ok === true, null);

  const empty = await post("", "application/json");
  const emptyBody = await empty.json();
  check("an empty body is still refused, with the reason", empty.status === 400 && emptyBody.code === "empty", emptyBody);
}

console.log("\n" + pass + "/" + (pass + fail) + " passed");
if (fail) process.exit(1);
