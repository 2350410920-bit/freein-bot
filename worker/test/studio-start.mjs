// The Studio sleeps when its free window ends and stays down until something starts it. This drives
// the worker's own scheduled handler against a queue object whose silence the test controls, and a
// Lightning that answers however the case needs, and checks the record /health reads afterwards.
import worker from "./_build/index.mjs";

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log("PASS |", name); }
  else { fail++; console.log("FAIL |", name, extra === undefined ? "" : "| " + JSON.stringify(extra)); }
}

function makeEnv({ depth, kvSeed = {}, lightning } = {}) {
  const kv = new Map(Object.entries(kvSeed));
  const calls = { lightning: [], pulls: 0, cron: null };
  const env = {
    DEMO_KEY: "demo-key",
    STUDIO_SECRET: "studio-secret",
    LIGHTNING_USER_ID: "uid-1",
    LIGHTNING_API_KEY: "key-1",
    STUDIO_POLL_MS: "5",
    STUDIO_READY_WINDOW_MS: "300",
    BOTKV: {
      async get(k) { return kv.has(k) ? kv.get(k) : null; },
      async put(k, v) { kv.set(k, v); },
      async delete(k) { kv.delete(k); },
    },
    FREEIN: { async fetch() { return Response.json({ ok: true, line: null, ads: [] }); } },
    QUEUE: {
      idFromName: (n) => n,
      get: () => ({
        async fetch(req, init) {
          const url = new URL(typeof req === "string" ? req : req.url);
          if (url.pathname === "/depth") return Response.json(depth);
          if (url.pathname === "/pull") { calls.pulls++; return Response.json({ ok: true, updates: [] }); }
          if (url.pathname === "/cron") { calls.cron = JSON.parse(init.body); return Response.json({ ok: true }); }
          if (url.pathname === "/beat") return Response.json({ ok: true, at: depth.beat || 0 });
          return Response.json({ ok: true });
        },
      }),
    },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    // Only the start and status calls are the subject here; the scheduled handler also reaches the
    // API worker and the ad service, and counting those as starts made every case look triggered.
    if (/lightning\.test|platform\.lightning\.ai/.test(url)) calls.lightning.push({ url, init });
    if (!lightning) return Response.json({ ok: true });
    return lightning(url, init, calls.lightning.length);
  };
  return { env, kv, calls, restore: () => { globalThis.fetch = realFetch; } };
}

// What the queue object reports. `unclaimed` is the age of the oldest turn nobody holds, which is
// the only thing that may start a Studio: a healthy bot with nobody typing has nothing unclaimed.
const dead = (unclaimed) => ({ ok: true, depth: unclaimed ? 1 : 0, ids: [], waiters: 0, beat: null, oldest_unclaimed_ms: unclaimed, silence_ms: 3600000, last_pull_at: 0, last_claim_at: 0 });

async function run(env) {
  // The handler hands its work to waitUntil; holding the promise is what lets the test wait for the
  // whole attempt - a fixed sleep shorter than the poll window read the record mid-flight.
  let work = null;
  await worker.scheduled({ cron: "*/5 * * * *" }, env, { waitUntil: (p) => { work = p; } });
  if (work) await work;
}

// 1. a live Studio is left alone
{
  const now = Date.now();
  const t = makeEnv({ depth: { ok: true, depth: 0, ids: [], waiters: 3, beat: now - 5000, oldest_unclaimed_ms: 0 } });
  await run(t.env); t.restore();
  check("a beating Studio is not started", t.calls.lightning.length === 0, t.calls.lightning.length);
  check("and nothing is recorded as an attempt", !t.kv.get("studio_start"), t.kv.get("studio_start"));
}

// 2. nobody typing is not a reason to start anything
{
  const t = makeEnv({ depth: dead(0) });
  await run(t.env); t.restore();
  check("an hour of quiet with an empty queue starts nothing", t.calls.lightning.length === 0, t.calls.lightning.length);
  check("and records no attempt", !t.kv.get("studio_start"), t.kv.get("studio_start"));
}

// 2b. a message that has been waiting less than three minutes waits
{
  const t = makeEnv({ depth: dead(2 * 60 * 1000) });
  await run(t.env); t.restore();
  check("a turn unclaimed for two minutes waits", t.calls.lightning.length === 0, t.calls.lightning.length);
}

// 3. five minutes of silence with no configuration says so instead of failing silently
{
  const t = makeEnv({
    depth: dead(3 * 60 * 1000 + 1000),
    kvSeed: { "lightning:studio": JSON.stringify({ start_url: "https://lightning.test/start", status_url: "https://lightning.test/status" }) },
  });
  t.env.LIGHTNING_USER_ID = ""; t.env.LIGHTNING_API_KEY = "";
  await run(t.env); t.restore();
  const rec = JSON.parse(t.kv.get("studio_start") || "null");
  check("silence with no credential records not_configured", rec && rec.result === "not_configured", rec);
  check("and names what is missing", rec && /LIGHTNING_USER_ID/.test(rec.detail), rec && rec.detail);
  check("and the start endpoint is never called", t.calls.lightning.length === 0, t.calls.lightning.length);
}

// 4. silence, credential, config: start once, poll until READY
{
  const t = makeEnv({
    depth: dead(3 * 60 * 1000 + 1000),
    kvSeed: { "lightning:studio": JSON.stringify({ start_url: "https://lightning.test/start", status_url: "https://lightning.test/status" }) },
    lightning: (url, init, n) => (url.endsWith("/start") ? Response.json({ ok: true }) : Response.json({ status: n >= 4 ? "READY" : "PENDING" })),
  });
  await run(t.env); t.restore();
  const rec = JSON.parse(t.kv.get("studio_start") || "null");
  check("a dead Studio is started", t.calls.lightning.some((c) => c.url.endsWith("/start")), t.calls.lightning.map((c) => c.url));
  check("with basic auth from the two secrets", /^Basic /.test(t.calls.lightning[0].init.headers.authorization), t.calls.lightning[0].init.headers.authorization);
  check("and the start is one POST", t.calls.lightning.filter((c) => c.url.endsWith("/start")).length === 1, t.calls.lightning.length);
  check("the state is polled until READY", t.calls.lightning.filter((c) => c.url.endsWith("/status")).length >= 3, t.calls.lightning.length);
  check("and the attempt is recorded as ready", rec && rec.result === "ready", rec);
}

// 5. the floor stops a second start inside twenty minutes
{
  const t = makeEnv({
    depth: dead(3 * 60 * 1000 + 1000),
    kvSeed: {
      "lightning:studio": JSON.stringify({ start_url: "https://lightning.test/start", status_url: "https://lightning.test/status" }),
      studio_start: JSON.stringify({ at: Date.now() - 60 * 1000, result: "failed", detail: "start answered 500" }),
    },
    lightning: () => Response.json({ status: "READY" }),
  });
  await run(t.env); t.restore();
  check("a recent attempt holds the floor", t.calls.lightning.length === 0, t.calls.lightning.length);
  const rec = JSON.parse(t.kv.get("studio_start"));
  check("and the earlier attempt is left as it was", rec.result === "failed", rec);
  check("the cron record carries the floor decision", t.calls.cron && t.calls.cron.started && t.calls.cron.started.action === "floor", t.calls.cron && t.calls.cron.started);
}

// 6. a refused start is a failure in the record, not silence
{
  const t = makeEnv({
    depth: dead(3 * 60 * 1000 + 1000),
    kvSeed: { "lightning:studio": JSON.stringify({ start_url: "https://lightning.test/start", status_url: "https://lightning.test/status" }) },
    lightning: () => new Response("quota exhausted for this account", { status: 429 }),
  });
  await run(t.env); t.restore();
  const rec = JSON.parse(t.kv.get("studio_start") || "null");
  check("a refused start is recorded as failed", rec && rec.result === "failed", rec);
  check("with the status it got", rec && rec.status === 429, rec);
  check("and the reason, so /health can show it", rec && /429/.test(rec.detail), rec && rec.detail);
  check("and no status polling after a refusal", t.calls.lightning.filter((c) => c.url.endsWith("/status")).length === 0, t.calls.lightning.length);
}

// 7. an accepted start that never says READY is recorded as still starting
{
  const t = makeEnv({
    depth: dead(3 * 60 * 1000 + 1000),
    kvSeed: { "lightning:studio": JSON.stringify({ start_url: "https://lightning.test/start", status_url: "https://lightning.test/status" }) },
    lightning: (url) => (url.endsWith("/start") ? Response.json({ ok: true }) : Response.json({ status: "PENDING" })),
  });
  await run(t.env); t.restore();
  const rec = JSON.parse(t.kv.get("studio_start") || "null");
  check("not ready in the window is recorded as starting", rec && rec.result === "starting", rec);
  check("with what the state last said", rec && /PENDING/.test(rec.detail), rec && rec.detail);
}

// 8. /health shows the record, and the silence
{
  const t = makeEnv({
    depth: dead(3 * 60 * 1000 + 1000),
    kvSeed: { studio_start: JSON.stringify({ at: Date.now(), result: "failed", detail: "start answered 500" }) },
  });
  const r = await worker.fetch(new Request("https://freein.test/health"), t.env, { waitUntil: () => {} });
  const j = await r.json();
  t.restore();
  check("/health reports the unclaimed age the watch acts on", j.studio_unclaimed_ms === 3 * 60 * 1000 + 1000, j.studio_unclaimed_ms);
  check("/health shows the last start attempt", j.studio_start && j.studio_start.result === "failed", j.studio_start);
}

// 9. the real state name counts as ready
{
  const t = makeEnv({
    depth: dead(3 * 60 * 1000 + 1000),
    kvSeed: { "lightning:studio": JSON.stringify({ start_url: "https://lightning.test/start", status_url: "https://lightning.test/status" }) },
    lightning: (url) => (url.endsWith("/start") ? Response.json({ ok: true }) : Response.json({ state: "CLOUD_SPACE_STATE_READY" })),
  });
  await run(t.env); t.restore();
  const rec = JSON.parse(t.kv.get("studio_start") || "null");
  check("CLOUD_SPACE_STATE_READY is READY", rec && rec.result === "ready", rec);
}

// 10. a refused credential is not a dead Studio
{
  const t = makeEnv({
    depth: dead(3 * 60 * 1000 + 1000),
    kvSeed: { "lightning:studio": JSON.stringify({ start_url: "https://lightning.test/start", status_url: "https://lightning.test/status" }) },
    lightning: () => new Response("unauthorized", { status: 401 }),
  });
  await run(t.env); t.restore();
  const rec = JSON.parse(t.kv.get("studio_start") || "null");
  check("a 401 from the start is recorded as no_credential", rec && rec.result === "no_credential", rec);
  check("not as a failed start", rec && rec.result !== "failed", rec);
  check("and it says which status refused it", rec && /401/.test(rec.detail), rec && rec.detail);
}

// 11. a service-account key is exchanged, never sent as Basic auth, and a refused exchange is a
// credential problem rather than a dead Studio
{
  const t = makeEnv({
    depth: dead(3 * 60 * 1000 + 1000),
    kvSeed: { "lightning:studio": JSON.stringify({ start_url: "https://lightning.test/start", status_url: "https://lightning.test/status" }) },
    lightning: () => new Response('{"error":"invalid_client"}', { status: 401 }),
  });
  t.env.LIGHTNING_API_KEY = "lit_sa_abc123";
  await run(t.env); t.restore();
  const rec = JSON.parse(t.kv.get("studio_start") || "null");
  const tokenCall = t.calls.lightning.find((c) => c.url.includes("/oidc/token"));
  check("the key goes to the token endpoint, not the start endpoint", !!tokenCall && !t.calls.lightning.some((c) => c.url.endsWith("/start")), t.calls.lightning.map((c) => c.url));
  check("as a form post carrying client_secret", tokenCall && /grant_type=client_credentials/.test(String(tokenCall.init.body)) && /client_secret=lit_sa_abc123/.test(String(tokenCall.init.body)), tokenCall && tokenCall.init.body);
  check("and a refused exchange is no_credential, not failed", rec && rec.result === "no_credential", rec);
  check("with the exchange's own answer in the detail", rec && /invalid_client/.test(rec.detail), rec && rec.detail);
}

// 12. an exchange that works puts the bearer token on the start and status calls
{
  const t = makeEnv({
    depth: dead(3 * 60 * 1000 + 1000),
    kvSeed: { "lightning:studio": JSON.stringify({ start_url: "https://lightning.test/start", status_url: "https://lightning.test/status" }) },
    lightning: (url) => {
      if (url.includes("/oidc/token")) return Response.json({ access_token: "tok-123", expires_in: 3600 });
      if (url.endsWith("/start")) return Response.json({ ok: true });
      return Response.json({ state: "CLOUD_SPACE_STATE_READY" });
    },
  });
  t.env.LIGHTNING_API_KEY = "lit_sa_abc123";
  await run(t.env); t.restore();
  const start = t.calls.lightning.find((c) => c.url.endsWith("/start"));
  const status = t.calls.lightning.find((c) => c.url.endsWith("/status"));
  check("the start carries the bearer token", start && start.init.headers.authorization === "Bearer tok-123", start && start.init.headers.authorization);
  check("the status carries it too", status && status.init.headers.authorization === "Bearer tok-123", status && status.init.headers.authorization);
  check("the token is cached for the next attempt", !!t.kv.get("lightning:token"), t.kv.get("lightning:token"));
  const rec = JSON.parse(t.kv.get("studio_start") || "null");
  check("and the attempt ends ready", rec && rec.result === "ready", rec);
}

// 13. a real status answer is several kilobytes, and the state is not in the first 600 characters
{
  const padding = "x".repeat(2500);
  const t = makeEnv({
    depth: dead(3 * 60 * 1000 + 1000),
    kvSeed: { "lightning:studio": JSON.stringify({ start_url: "https://lightning.test/start", status_url: "https://lightning.test/status" }) },
    lightning: (url) => {
      if (url.endsWith("/start")) return Response.json({ ok: true });
      return Response.json({ id: "cs-1", startupStages: [{ stage: "REQUESTING_MACHINE", note: padding }], state: "CLOUD_SPACE_STATE_READY" });
    },
  });
  await run(t.env); t.restore();
  const rec = JSON.parse(t.kv.get("studio_start") || "null");
  check("a long status answer is parsed whole, not as a slice", rec && rec.result === "ready", rec);
}

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
