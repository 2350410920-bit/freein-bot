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

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  let j = null;
  try { j = await r.json(); } catch {}
  return { status: r.status, ok: !!(j && j.ok), body: j };
}

// Telegram hands each update to this webhook. Only the owner's numeric id gets work;
// everyone else gets one refusal and leaves a record.
async function telegram(req, env) {
  if (env.TG_SECRET && req.headers.get("x-telegram-bot-api-secret-token") !== env.TG_SECRET) {
    return new Response("forbidden", { status: 401 });
  }
  let u = {};
  try { u = await req.json(); } catch {}
  const m = u.message || u.edited_message;
  if (!m || !m.text) return json({ ok: true, ignored: "no text" });
  const fromId = String((m.from && m.from.id) || "");
  const chatId = String((m.chat && m.chat.id) || "");
  const owner = String(env.TG_OWNER || "");

  if (!owner || fromId !== owner) {
    const rec = { at: new Date().toISOString(), from: fromId, who: (m.from && (m.from.username || m.from.first_name)) || "?", text: String(m.text).slice(0, 140) };
    await env.BOTKV.put("tg_refused:" + Date.now() + ":" + fromId, JSON.stringify(rec), { expirationTtl: 60 * 60 * 24 * 7 });
    let replied = false;
    if (env.TG_TOKEN) {
      const r = await tg(env, "sendMessage", { chat_id: chatId, text: "ขอโทษครับ บอทตัวนี้รับงานจากเจ้าของเท่านั้น" });
      replied = r.ok;
    }
    return json({ ok: true, refused: true, replied });
  }

  const rec = { at: new Date().toISOString(), update_id: u.update_id, from: fromId, who: (m.from && (m.from.username || m.from.first_name)) || "?", chat: chatId, message_id: m.message_id, date: m.date, text: String(m.text).slice(0, 200) };
  await env.BOTKV.put("tg_accepted:" + (u.update_id || Date.now()), JSON.stringify(rec), { expirationTtl: 60 * 60 * 24 * 7 });

  // The Studio answers in a second or two. GitHub Actions is only the fallback for when it is down.
  const payload = {
    update_id: u.update_id, text: String(m.text).slice(0, 800), chat: chatId,
    who: (m.from && (m.from.username || m.from.first_name)) || "?", message_id: m.message_id, at: new Date().toISOString(),
  };
  if (await studioAlive(env)) {
    await env.BOTKV.put("tq:" + String(Date.now()).padStart(14, "0") + ":" + (u.update_id || 0), JSON.stringify(payload), { expirationTtl: 3600 });
    return json({ ok: true, route: "studio" });
  }
  const status = await dispatch(env, "bot", {
    text: payload.text, key: env.DEMO_KEY || "", allow: "1", kind: "telegram",
    tg_chat: chatId, tg_msg: String(m.message_id || ""),
  });
  return json({ ok: true, route: "github", queued: status === 204 });
}

// ---- the Studio service: heartbeat, work queue, replies, repo sync ----
function studioAuth(req, env) {
  return (req.headers.get("authorization") || "") === "Bearer " + (env.STUDIO_SECRET || "-");
}

async function studioBeat(req, env) {
  if (!studioAuth(req, env)) return json({ ok: false }, 401);
  await env.BOTKV.put("studio_beat", String(Date.now()), { expirationTtl: 600 });
  return json({ ok: true });
}

async function studioAlive(env) {
  const t = await env.BOTKV.get("studio_beat");
  return t && Date.now() - Number(t) < 90000;
}

async function studioPull(req, env) {
  if (!studioAuth(req, env)) return json({ ok: false }, 401);
  const list = await env.BOTKV.list({ prefix: "tq:", limit: 10 });
  const updates = [];
  for (const k of list.keys) {
    const v = await env.BOTKV.get(k.name);
    await env.BOTKV.delete(k.name);
    if (v) { try { updates.push(JSON.parse(v)); } catch {} }
  }
  return json({ ok: true, updates, alive: true });
}

async function studioReply(req, env) {
  if (!studioAuth(req, env)) return json({ ok: false }, 401);
  let b = {};
  try { b = await req.json(); } catch {}
  if (!b.chat_id || !b.text) return json({ ok: false, error: "chat_id and text required" }, 400);
  const r = await tg(env, "sendMessage", { chat_id: String(b.chat_id), text: String(b.text).slice(0, 4000), disable_web_page_preview: true });
  return json({ ok: r.ok, status: r.status });
}

async function studioSync(req, env) {
  if (!studioAuth(req, env)) return json({ ok: false }, 401);
  let b = {};
  try { b = await req.json(); } catch {}
  const files = b.files || {};
  const out = {};
  for (const [p, content] of Object.entries(files)) {
    if (!/^bot\/(state\.json|bots\/[a-z0-9_-]+\/memory\.json)$/.test(p)) { out[p] = "skipped"; continue; }
    const cur = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/contents/${p}?ref=${BRANCH}`, {
      headers: { authorization: "Bearer " + env.GH_TOKEN, accept: "application/vnd.github+json", "user-agent": "freein-bot-api" },
    });
    const body = { message: "studio: " + p, content: btoa(unescape(encodeURIComponent(content))), branch: BRANCH };
    if (cur.ok) { const j = await cur.json(); body.sha = j.sha; }
    const put = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/contents/${p}`, {
      method: "PUT",
      headers: { authorization: "Bearer " + env.GH_TOKEN, accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "freein-bot-api" },
      body: JSON.stringify(body),
    });
    out[p] = put.status;
  }
  return json({ ok: true, files: out });
}

async function tgReply(req, env) {
  const auth = req.headers.get("authorization") || "";
  if (!env.BOT_SHARED || auth !== "Bearer " + env.BOT_SHARED) return json({ ok: false, error: "unauthorized" }, 401);
  let b = {};
  try { b = await req.json(); } catch {}
  if (!b.chat_id || !b.text) return json({ ok: false, error: "chat_id and text required" }, 400);
  const r = await tg(env, "sendMessage", { chat_id: String(b.chat_id), text: String(b.text).slice(0, 4000), disable_web_page_preview: true });
  return json({ ok: r.ok, status: r.status });
}

export default {
  // The clock for routines. GitHub's own cron is a 5 minute floor with a long, unpredictable
  // delay (a 10 minute cron went 27 minutes without a single fire here), so Cloudflare's
  // scheduler owns the time and GitHub only provides the computer.
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      let status = 0, err = "";
      try { status = await dispatch(env, "tick", { at: new Date().toISOString() }); }
      catch (e) { err = String((e && e.message) || e); }
      await env.BOTKV.put("last_cron", JSON.stringify({ at: new Date().toISOString(), status, err }));
    })());
  },
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/api/state" || url.pathname === "/api/state/") {
      const [state, memory] = await Promise.all([getJson(env, "bot/state.json"), getJson(env, "bot/memory.json")]);
      const bad = [state && state.__err, memory && memory.__err].filter(Boolean);
      if (bad.length && url.searchParams.get("debug")) return json({ ok: false, errors: bad }, 500);
      return json({ state: state && !state.__err ? state : { runs: [], pending: null }, memory: memory && !memory.__err ? memory : [] });
    }
    if (url.pathname === "/api/memory") {
      const bots = (await getJson(env, "bot/bots.json")) || [];
      const out = {};
      await Promise.all(bots.map(async (b) => { out[b.id] = (await getJson(env, `bot/bots/${b.id}/memory.json`)) || []; }));
      return json({ ok: true, bots: out });
    }
    if (url.pathname === "/api/say" && req.method === "POST") return say(req, env);
    if (url.pathname === "/telegram/webhook" && req.method === "POST") return telegram(req, env);
    if (url.pathname === "/api/tg-reply" && req.method === "POST") return tgReply(req, env);
    if (url.pathname === "/api/studio/beat" && req.method === "POST") return studioBeat(req, env);
    if (url.pathname === "/api/studio/pull") return studioPull(req, env);
    if (url.pathname === "/api/studio/reply" && req.method === "POST") return studioReply(req, env);
    if (url.pathname === "/api/studio/sync" && req.method === "POST") return studioSync(req, env);
    if (url.pathname === "/api/tg-log") {
      if ((req.headers.get("authorization") || "") !== "Bearer " + (env.BOT_SHARED || "-")) return json({ ok: false }, 401);
      const out = {};
      for (const prefix of ["tg_refused:", "tg_accepted:"]) {
        const list = await env.BOTKV.list({ prefix, limit: 20 });
        const rows = [];
        for (const k of list.keys) rows.push(JSON.parse((await env.BOTKV.get(k.name)) || "{}"));
        out[prefix.replace(":", "")] = rows;
      }
      return json({ ok: true, refused: (out.tg_refused || []).length, accepted: (out.tg_accepted || []).length, rows: out.tg_refused || [], accepted_rows: out.tg_accepted || [] });
    }
    if (url.pathname === "/health") return json({ ok: true, bot: "freein-bot", v: 8, last_cron: await env.BOTKV.get("last_cron"), studio_alive: await studioAlive(env) });
    if (url.pathname === "/" || url.pathname === "/bot") {
      return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
    return new Response("not found", { status: 404 });
  },
};
