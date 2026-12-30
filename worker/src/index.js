import PAGE from "./page.html";

const OWNER = "2350410920-bit";
const REPO = "freein-bot";
const BRANCH = "main";

const json = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

// raw.githubusercontent.com is CDN-cached for 5 minutes and ignores a cache-busting query,
// so a run committed a minute ago would still read as missing. The contents API is never stale.
async function getJson(env, path) {
  try {
    const r = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/contents/${path}?ref=${BRANCH}`, {
      headers: {
        authorization: "Bearer " + env.GH_TOKEN,
        accept: "application/vnd.github.raw",
        "user-agent": "freein-bot-api",
        "cache-control": "no-cache",
      },
    });
    if (!r.ok) return { __err: "http " + r.status };
    return JSON.parse(await r.text());
  } catch (e) {
    return { __err: String((e && e.message) || e) };
  }
}

async function limited(env, key, seconds) {
  const last = await env.BOTKV.get(key);
  const now = Date.now();
  if (last && now - Number(last) < seconds * 1000) return true;
  await env.BOTKV.put(key, String(now), { expirationTtl: Math.max(60, seconds * 2) });
  return false;
}

async function dispatch(env, eventType, payload) {
  const res = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/dispatches`, {
    method: "POST",
    headers: {
      authorization: "Bearer " + env.GH_TOKEN,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "freein-bot-api",
    },
    body: JSON.stringify({ event_type: eventType, client_payload: payload || {} }),
  });
  return res.status;
}

async function say(req, env) {
  let body = {};
  try { body = await req.json(); } catch {}
  const text = String(body.text || "").slice(0, 800).trim();
  const approve = String(body.approve || "").trim();
  const key = String(body.key || "").trim() || env.DEMO_KEY || "";
  if (!approve && !text) return json({ ok: false, error: "ไม่มีข้อความ" }, 400);
  if (!key) return json({ ok: false, error: "ไม่มี key" }, 400);

  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  if (await limited(env, "g", 8)) return json({ ok: false, error: "มีงานเข้าคิวอยู่ รอสักครู่" }, 429);
  if (await limited(env, "ip:" + ip, 20)) return json({ ok: false, error: "ช้าไปนิด รอ 20 วินาที" }, 429);

  const payload = { text, key, allow: body.allow ? "1" : "0" };
  if (approve) payload.approve = approve;

  const status = await dispatch(env, "bot", payload);
  if (status !== 204) return json({ ok: false, error: "GitHub ตอบ " + status }, 502);
  return json({ ok: true, queued: true });
}

export default {
  // The clock for routines. GitHub's own cron is a 5 minute floor with a long, unpredictable
  // delay (a 10 minute cron went 27 minutes without a single fire here), so Cloudflare's
  // scheduler owns the time and GitHub only provides the computer.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(dispatch(env, "tick", { at: new Date().toISOString() }));
  },
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/api/state" || url.pathname === "/api/state/") {
      const [state, memory] = await Promise.all([getJson(env, "bot/state.json"), getJson(env, "bot/memory.json")]);
      const bad = [state && state.__err, memory && memory.__err].filter(Boolean);
      if (bad.length && url.searchParams.get("debug")) return json({ ok: false, errors: bad }, 500);
      return json({ state: state && !state.__err ? state : { runs: [], pending: null }, memory: memory && !memory.__err ? memory : [] });
    }
    if (url.pathname === "/api/say" && req.method === "POST") return say(req, env);
    if (url.pathname === "/health") return json({ ok: true, bot: "freein-bot", v: 6 });
    if (url.pathname === "/" || url.pathname === "/bot") {
      return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
    return new Response("not found", { status: 404 });
  },
};
