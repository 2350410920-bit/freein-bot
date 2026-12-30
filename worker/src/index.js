import PAGE from "./page.html";
import APP from "./app.html";
import SW from "./sw.mjs";
import { ICON192, ICON512 } from "./icons.mjs";
import { MALI_THAI_400, MALI_THAI_600, MALI_THAI_700 } from "./fonts.mjs";

const MALI_THAI = { "400": MALI_THAI_400, "600": MALI_THAI_600, "700": MALI_THAI_700 };
const woff = (b64) => new Response(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), {
  headers: { "content-type": "font/woff2", "cache-control": "public, max-age=31536000, immutable" },
});

const OWNER = "2350410920-bit";
const REPO = "freein-bot";
const BRANCH = "main";

// The installed app: a phone-shaped shell that talks to the same worker. It opens from the
// service worker's cache with no network and says the bot is offline instead of showing nothing.
const MANIFEST = {
  name: "freein bot", short_name: "bot", description: "A bot with its own computer: shell, files, memory.",
  start_url: "/app", scope: "/", display: "standalone", orientation: "portrait",
  background_color: "#ffffff", theme_color: "#ffffff", lang: "en", dir: "ltr",
  icons: [
    { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
};
const png = (b64) => new Response(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), {
  headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" },
});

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
    await Promise.all([
      queue(env).fetch("https://q/push", { method: "POST", body: JSON.stringify(payload) }),
      sponsorLine(env, "opencode.tui.line", "th", 2500),
    ]);
    return json({ ok: true, route: "studio" });
  }
  const status = await dispatch(env, "bot", {
    text: payload.text, key: env.DEMO_KEY || "", allow: "1", kind: "telegram",
    tg_chat: chatId, tg_msg: String(m.message_id || ""),
  });
  return json({ ok: true, route: "github", queued: status === 204 });
}

// ---- the app: one message in, one answer out, same queue the Telegram path uses ----
async function appSay(req, env) {
  let b = {};
  try { b = await req.json(); } catch {}
  const text = String(b.text || "").trim();
  const key = String(b.key || "").trim();
  if (!text) return json({ ok: false, code: "empty", error: "\u0e44\u0e21\u0e48\u0e21\u0e35\u0e02\u0e49\u0e2d\u0e04\u0e27\u0e32\u0e21" }, 400);
  if (!env.DEMO_KEY || key !== env.DEMO_KEY) return json({ ok: false, code: "key", error: "key \u0e44\u0e21\u0e48\u0e16\u0e39\u0e01" }, 401);
  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  if (await limited(env, "app:" + ip, 15)) return json({ ok: false, code: "slow", error: "\u0e0a\u0e49\u0e32\u0e44\u0e1b\u0e19\u0e34\u0e14 \u0e23\u0e2d\u0e2a\u0e31\u0e01\u0e04\u0e23\u0e39\u0e48" }, 429);
  const payload = { update_id: "app-" + Date.now(), text: text.slice(0, 800), chat: "app", who: "app", at: new Date().toISOString() };
  if (await studioAlive(env)) {
    await Promise.all([
      queue(env).fetch("https://q/push", { method: "POST", body: JSON.stringify(payload) }),
      sponsorLine(env, "cc.statusline", "th", 2500),
    ]);
    return json({ ok: true, route: "studio" });
  }
  const status = await dispatch(env, "bot", { text: payload.text, key: env.DEMO_KEY, allow: "1", kind: "app" });
  return json({ ok: true, route: "github", queued: status === 204 });
}

// ---- the Studio service: heartbeat, work queue, replies, repo sync ----
function studioAuth(req, env) {
  return (req.headers.get("authorization") || "") === "Bearer " + (env.STUDIO_SECRET || "-");
}

async function studioBeat(req, env) {
  if (!studioAuth(req, env)) return json({ ok: false }, 401);
  const now = Date.now();
  // The Durable Object is the one place a write is readable everywhere at once; KV lags up to a
  // minute across colos, and that minute is exactly how long a slept Studio looked alive.
  try { await queue(env).fetch("https://q/beat", { method: "POST", body: JSON.stringify({ at: now }) }); } catch {}
  await env.BOTKV.put("studio_beat", String(now), { expirationTtl: 600 });
  return json({ ok: true });
}

async function studioAlive(env) {
  try {
    const j = await (await queue(env).fetch("https://q/beat")).json();
    if (j && j.at) return Date.now() - Number(j.at) < 90000;
  } catch {}
  const t = await env.BOTKV.get("studio_beat");
  return !!t && Date.now() - Number(t) < 90000;
}

async function studioPull(req, env) {
  if (!studioAuth(req, env)) return json({ ok: false }, 401);
  const r = await queue(env).fetch("https://q/pull");
  const j = await r.json();
  return json({ ok: true, updates: j.updates || [], alive: true });
}

// The sponsor line under an answer: one line from the same catalog the terminal surfaces read.
// It never holds the answer up - a 1.2 s cap and a silent fall-through to no line at all.
async function sponsorLine(env, surface, lang, capMs) {
  if (!surface) return null;
  // A recent answer's ad is reused for half a minute: the catalog's own quiet gap is 60 s, and
  // an answer must never sit waiting on this fetch.
  try {
    const c = await (await queue(env).fetch("https://q/ad?surface=" + encodeURIComponent(surface) + "&lang=" + lang)).json();
    // A cached ad from before the split has a line but no headline; treat it as a miss so the
    // page always gets the pieces it draws.
    if (c && c.ad && c.ad.line && c.ad.headline) {
      const hit = Object.assign({ cached: true }, c.ad);
      hit.headline = String(hit.headline).replace(/^(sponsored|sponsor)\s*[:\u00b7-]\s*/i, "");
      return hit;
    }
  } catch {}
  const cap = capMs || 700;
  try {
    const target = "https://freein-api.zhypixa1.workers.dev/v1/ad?surface=" + encodeURIComponent(surface) + "&lang=" + lang + "&t=" + Date.now();
    const headers = { authorization: "Bearer " + (env.DEMO_KEY || "") };
    // A service-binding fetch does not take an AbortSignal, so the cap is a race instead.
    const call = env.FREEIN ? env.FREEIN.fetch(target, { headers }) : fetch(target, { headers });
    const r = await Promise.race([call, new Promise((_, rej) => setTimeout(() => rej(new Error("ad timeout")), cap))]);
    if (!r.ok) return null;
    const j = await r.json();
    const ad = j && j.ad;
    if (!ad || !ad.headline) return null;
    // The catalog's headline often opens with its own label ("sponsored: Firecrawl ..."), so
    // prefixing it printed "Sponsored · sponsored: Firecrawl". One label, once.
    const lab = ad.label || "Sponsored";
    // The label is ours, so a headline that opens with its own "sponsored:" drops it: the page
    // draws one label and the headline, never the word twice.
    const head = String(ad.headline || "").trim().replace(/^(sponsored|sponsor)\s*[:\u00b7-]\s*/i, "");
    let line = head.toLowerCase().startsWith(lab.toLowerCase()) ? head : lab + " \u00b7 " + head;
    const link = ad.click_url || ad.link || "";
    const norm = (x) => String(x).toLowerCase().replace(/^https?:\/\//, "").replace(/[^a-z0-9]/g, "");
    if (link && !norm(ad.headline).includes(norm(link).slice(0, 20))) line += " \u2192 " + link;
    // The app draws the sponsor as its own line under the answer, so the pieces travel as
    // fields and the answer text never carries them.
    const out = { line, token: ad.impression_token, surface: ad.surface, min: ad.min_visible_ms || 0,
      label: lab, headline: head, link: link || null };
    try { await queue(env).fetch("https://q/ad", { method: "POST", body: JSON.stringify({ key: surface + "|" + lang, ad: out, at: Date.now() }) }); } catch {}
    return out;
  } catch { return null; }
}

async function adStat(env, k) {
  try { await queue(env).fetch("https://q/adstat", { method: "POST", body: JSON.stringify({ k }) }); } catch {}
}

async function sponsorImpression(env, ad) {
  if (!ad || !ad.token) return;
  try {
    await fetch("https://freein-api.zhypixa1.workers.dev/v1/ad/impression", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: ad.token, surface: ad.surface, fit: "text", visible_ms: ad.min }),
    });
  } catch {}
}

async function studioReply(req, env) {
  if (!studioAuth(req, env)) return json({ ok: false }, 401);
  let b = {};
  try { b = await req.json(); } catch {}
  if (!b.chat_id || !b.text) return json({ ok: false, error: "chat_id and text required" }, 400);
  const isApp = String(b.chat_id) === "app";
  const surface = String(b.surface || (isApp ? "cc.statusline" : "opencode.tui.line"));
  const ad = b.noad ? null : await sponsorLine(env, surface, b.lang === "en" ? "en" : "th");
  if (!b.noad) await adStat(env, ad ? (ad.cached ? "hit" : "fetched") : "none");
  const answer = String(b.text).slice(0, 4000);
  const text = (ad ? answer + "\n\n" + ad.line : answer);
  if (isApp) {
    // The sponsor is its own field, never appended to the answer: one labelled line under it,
    // and a reader can tell which sentence is the model's and which is paid for.
    const item = {
      at: new Date().toISOString(),
      text: answer,
      ad: ad ? { label: ad.label || "Sponsored", headline: ad.headline, link: ad.link || null } : null,
    };
    await queue(env).fetch("https://q/last", { method: "POST", body: JSON.stringify(item) });
    await env.BOTKV.put("app_last", JSON.stringify(item), { expirationTtl: 60 * 60 * 24 * 7 });
    await sponsorImpression(env, ad);
    return json({ ok: true, app: true, ad: !!ad });
  }
  const r = await tg(env, "sendMessage", { chat_id: String(b.chat_id), text, disable_web_page_preview: true });
  if (r.ok) await sponsorImpression(env, ad);
  await env.BOTKV.put("tg_last_reply", JSON.stringify({ at: new Date().toISOString(), chat: String(b.chat_id), text, ad: !!ad }), { expirationTtl: 3600 });
  return json({ ok: r.ok, status: r.status, ad: !!ad });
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

// One Durable Object holds the work queue. KV would have been cheaper, but a write followed
// immediately by a read from another colo can miss for up to a minute, and that minute is the
// whole point of moving the bot onto the Studio.
export class Queue {
  constructor(state, env) { this.state = state; this.env = env; }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/push") {
      const item = await req.json();
      const list = (await this.state.storage.get("q")) || [];
      list.push(item);
      await this.state.storage.put("q", list.slice(-50));
      return json({ ok: true, n: list.length });
    }
    if (url.pathname === "/photo-meta") {
      const c = (await this.state.storage.get("photo")) || null;
      return json({ ok: !!c, at: c ? c.at : null });
    }
    if (url.pathname === "/photo") {
      if (req.method === "POST") {
        const b = await req.json();
        await this.state.storage.put("photo", b);
        return json({ ok: true });
      }
      const c = (await this.state.storage.get("photo")) || null;
      if (!c || !c.b64) return json({ ok: false }, 404);
      const bytes = Uint8Array.from(atob(c.b64), (x) => x.charCodeAt(0));
      return new Response(bytes, { headers: { "content-type": "image/png", "cache-control": "no-store" } });
    }
    if (url.pathname === "/adstat") {
      const cur = (await this.state.storage.get("ad_stats")) || { hit: 0, fetched: 0, none: 0, since: Date.now() };
      if (req.method === "POST") {
        const b = await req.json();
        cur[b.k] = (cur[b.k] || 0) + 1;
        await this.state.storage.put("ad_stats", cur);
        return json({ ok: true, stats: cur });
      }
      return json({ ok: true, stats: cur });
    }
    if (url.pathname === "/ad") {
      if (req.method === "POST") {
        const b = await req.json();
        await this.state.storage.put("ad:" + b.key, b);
        return json({ ok: true });
      }
      const key = url.searchParams.get("surface") + "|" + url.searchParams.get("lang");
      const c = (await this.state.storage.get("ad:" + key)) || null;
      // Fresh for 15 minutes, refilled by the 5 minute cron: three times the margin, so cron
      // drift or a slow catalog can never leave a reply with nothing. Past that, the last good
      // ad still stands in for up to six hours rather than dropping the line entirely.
      const age = c ? Date.now() - Number(c.at || 0) : Infinity;
      if (c && age < 900000) return json({ ok: true, ad: c.ad });
      if (c && age < 6 * 3600 * 1000) return json({ ok: true, ad: Object.assign({}, c.ad, { stale: true }) });
      return json({ ok: true, ad: null });
    }
    if (url.pathname === "/beat") {
      if (req.method === "POST") {
        const b = await req.json();
        await this.state.storage.put("beat", b.at || Date.now());
        return json({ ok: true });
      }
      return json({ ok: true, at: (await this.state.storage.get("beat")) || 0 });
    }
    if (url.pathname === "/last") {
      if (req.method === "POST") {
        const item = await req.json();
        await this.state.storage.put("app_last", item);
        return json({ ok: true });
      }
      return json({ ok: true, last: (await this.state.storage.get("app_last")) || null });
    }
    if (url.pathname === "/pull") {
      const list = (await this.state.storage.get("q")) || [];
      if (list.length) await this.state.storage.put("q", []);
      return json({ ok: true, updates: list });
    }
    return json({ ok: false }, 404);
  }
}

const queue = (env) => env.QUEUE.get(env.QUEUE.idFromName("main"));

export default {
  // The clock for routines. GitHub's own cron is a 5 minute floor with a long, unpredictable
  // delay (a 10 minute cron went 27 minutes without a single fire here), so Cloudflare's
  // scheduler owns the time and GitHub only provides the computer.
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      let status = 0, err = "";
      try { status = await dispatch(env, "tick", { at: new Date().toISOString() }); }
      catch (e) { err = String((e && e.message) || e); }
      // A slept Studio never drains its queue, so the leftover work goes to GitHub instead of
      // sitting there looking queued. App messages are put back: only the Studio can answer them.
      // One probe per surface counts what a reply would have seen, then the cache is refilled.
      try {
        for (const sf of ["opencode.tui.line", "cc.statusline"]) {
          const got = await sponsorLine(env, sf, "th", 2500);
          await adStat(env, got ? (got.cached ? "hit" : "fetched") : "none");
        }
      } catch {}
      let drained = 0;
      try {
        if (!(await studioAlive(env))) {
          const r = await (await queue(env).fetch("https://q/pull")).json();
          for (const u of (r.updates || [])) {
            if (String(u.chat) === "app") { await queue(env).fetch("https://q/push", { method: "POST", body: JSON.stringify(u) }); continue; }
            await dispatch(env, "bot", { text: String(u.text || "").slice(0, 800), key: env.DEMO_KEY || "", allow: "1", kind: "telegram", tg_chat: String(u.chat || ""), tg_msg: String(u.message_id || "") });
            drained++;
          }
        }
      } catch {}
      await env.BOTKV.put("last_cron", JSON.stringify({ at: new Date().toISOString(), status, err, drained }));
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
      let lastReply = null;
      try { lastReply = JSON.parse((await env.BOTKV.get("tg_last_reply")) || "null"); } catch {}
      return json({ ok: true, refused: (out.tg_refused || []).length, accepted: (out.tg_accepted || []).length, rows: out.tg_refused || [], accepted_rows: out.tg_accepted || [], last_reply: lastReply });
    }
    if (url.pathname === "/health") return json({ ok: true, bot: "freein-bot", v: 8, last_cron: await env.BOTKV.get("last_cron"), studio_alive: await studioAlive(env) });
    if (url.pathname === "/app") return new Response(APP, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    if (url.pathname === "/manifest.webmanifest") return new Response(JSON.stringify(MANIFEST), { headers: { "content-type": "application/manifest+json", "cache-control": "no-store" } });
    if (url.pathname === "/sw.js") return new Response(SW, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" } });
    if (url.pathname === "/icon-192.png") return png(ICON192);
    if (url.pathname === "/icon-512.png") return png(ICON512);
    const thai = /^\/fonts\/mali-thai-(400|600|700)\.woff2$/.exec(url.pathname);
    if (thai) return woff(MALI_THAI[thai[1]]);
    if (url.pathname === "/api/studio/photo") {
      // A screenshot the bot took on the phone. Telegram gets it as a photo; the app gets it from
      // /api/app/photo.png so the same picture is visible on both surfaces.
      const a = req.headers.get("authorization") || "";
      if (!env.STUDIO_SECRET || a !== "Bearer " + env.STUDIO_SECRET) return json({ ok: false }, 401);
      const b = await req.json().catch(() => ({}));
      const b64 = String(b.b64 || "");
      if (!b64) return json({ ok: false, error: "no image" }, 400);
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const chat = String(b.chat_id || "");
      await queue(env).fetch("https://q/photo", { method: "POST", body: JSON.stringify({ b64, at: new Date().toISOString() }) }).catch(() => {});
      if (chat && chat !== "app" && env.TG_TOKEN) {
        const fd = new FormData();
        fd.append("chat_id", chat);
        fd.append("caption", String(b.caption || "หน้าจอมือถือ").slice(0, 200));
        fd.append("photo", new Blob([bytes], { type: "image/png" }), "phone.png");
        const r = await fetch("https://api.telegram.org/bot" + env.TG_TOKEN + "/sendPhoto", { method: "POST", body: fd });
        const j = await r.json().catch(() => ({}));
        return json({ ok: !!j.ok, telegram: !!j.ok, app: true });
      }
      return json({ ok: true, app: true });
    }
    if (url.pathname === "/api/app/photo.png") {
      const r = await queue(env).fetch("https://q/photo");
      if (!r.ok) return new Response("no photo", { status: 404 });
      const buf = await r.arrayBuffer();
      return new Response(buf, { headers: { "content-type": "image/png", "cache-control": "no-store" } });
    }
    if (url.pathname === "/api/studio/phone-key") {
      // The phone key never sits in the repo or in a chat message: the Studio pulls it here over
      // the same bearer secret it uses for work, and keeps it in memory only.
      const a = req.headers.get("authorization") || "";
      if (!env.STUDIO_SECRET || a !== "Bearer " + env.STUDIO_SECRET) return json({ ok: false }, 401);
      return json({ ok: true, key: env.MOBILERUN_KEY || "" });
    }
    if (url.pathname === "/api/ad-stats") {
      if ((req.headers.get("authorization") || "") !== "Bearer " + (env.BOT_SHARED || "-")) return json({ ok: false }, 401);
      const j = await (await queue(env).fetch("https://q/adstat")).json();
      return json({ ok: true, stats: j.stats, age_seconds: Math.round((Date.now() - (j.stats.since || Date.now())) / 1000) });
    }
    if (url.pathname === "/api/app/last") {
      let last = null;
      try { last = (await (await queue(env).fetch("https://q/last")).json()).last; } catch {}
      if (!last) { try { last = JSON.parse((await env.BOTKV.get("app_last")) || "null"); } catch {} }
      let photo_at = null;
      try { photo_at = (await (await queue(env).fetch("https://q/photo-meta")).json()).at || null; } catch {}
      return json({ ok: true, alive: await studioAlive(env), last, photo_at });
    }
    if (url.pathname === "/api/app/say" && req.method === "POST") return appSay(req, env);
    if (url.pathname === "/" || url.pathname === "/bot") {
      return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
    return new Response("not found", { status: 404 });
  },
};
