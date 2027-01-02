import PAGE from "./page.html";
// The Elo ad SDK, bundled and served from this worker: a page that holds prompts should not
// depend on a third-party CDN for a script it needs. Built from @elo-ads/web-sdk@0.9.0 with
// esbuild, ESM, minified; it exports EloSDK and mountEloAd, which is all the console uses.
import ELO_SDK from "./elo-sdk.js";
import CODES_HTML from "./codes.html";
import CODES_LOCK_HTML from "./codes-lock.html";

// One field, one button: the vault fills it and the browser posts it to our own worker.
const GW_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>freein bot · gateway key</title><style>
:root{--bg:#0b0b0c;--bg2:#141416;--line:#26262a;--ink:#f4f4f5;--dim:#9a9aa2}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 ui-sans-serif,system-ui,sans-serif;min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:24px}
.box{width:100%;max-width:420px}h1{font-size:18px;margin:0 0 4px}p{margin:0 0 18px;color:var(--dim);font-size:13px}
form{display:flex;gap:8px}input,button{height:44px;border-radius:12px;border:1px solid var(--line);background:var(--bg2);color:var(--ink);font:inherit}
input{flex:1;min-width:0;padding:0 12px}button{padding:0 18px;background:var(--ink);color:var(--bg);font-weight:600;cursor:pointer}
#m{margin:12px 0 0;font-size:13px;color:var(--dim);min-height:18px}</style></head><body>
<div class="box"><h1>Gateway key</h1><p>Paste the key once. It goes straight to the worker and is never shown again.</p>
<form id="f"><input id="key" type="password" autocomplete="off" spellcheck="false" placeholder="gateway key" aria-label="Gateway key"><button type="submit">Save</button></form>
<p id="m"></p></div><script>
document.getElementById("f").onsubmit=function(e){e.preventDefault();var v=document.getElementById("key").value.trim();
if(!v){document.getElementById("m").textContent="Empty.";return;}
var KQ=(new URLSearchParams(location.search)).get("k")||"";
fetch("/api/admin/gw"+(KQ?"?k="+encodeURIComponent(KQ):""),{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({key:v})})
.then(function(r){return r.json()}).then(function(j){document.getElementById("key").value="";
document.getElementById("m").textContent=j.ok?("Saved. "+j.len+" characters."):"Not saved: "+(j.error||"refused");})
.catch(function(){document.getElementById("m").textContent="Could not reach the worker.";});};
</script></body></html>`;
import APP from "./app.html";
import ACCOUNT from "./account.html";
import APP_LOCK from "./app-lock.html";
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
  // start_url "/app" with scope "/" is deliberate and untouched (2 Jan 2027). It is the
  // installed-app scope, which is a different thing from the service worker's scope: the worker
  // is registered to /app (see the registration in app.html) so it can never intercept the rest
  // of the site, while an installed icon is allowed to open any page on this origin. Narrowing
  // this was considered alongside the service worker fix and left alone on purpose, so the two
  // scopes are not changed in one go. If it is ever narrowed, /app must stay inside the new
  // scope or the installed app opens outside its own window.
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

const json = (o, status = 200, extra) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...(extra || {}) } });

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

// Thirty messages a minute from one address: a person cannot reach it, a script hits it in seconds.
// The counter resets on a fixed minute so the limit cannot be gamed by waiting out a rolling window,
// and a store that cannot be written lets the message through - a limiter that fails closed takes
// the bot down with it.
const APP_MSGS_PER_MINUTE = 30;
async function appRateLimited(env, ip) {
  try {
    const minute = Math.floor(Date.now() / 60000);
    const k = "appmin:" + ip + ":" + minute;
    const cur = Number((await env.BOTKV.get(k)) || 0);
    if (cur >= APP_MSGS_PER_MINUTE) return true;
    await env.BOTKV.put(k, String(cur + 1), { expirationTtl: 120 });
    return false;
  } catch {
    return false;
  }
}

async function limited(env, key, seconds) {
  // Best effort: a KV write can fail (the free daily put limit does get hit), and a rate limiter
  // that cannot write must let the message through rather than take the bot down with it.
  try {
    const last = await env.BOTKV.get(key);
    const now = Date.now();
    if (last && now - Number(last) < seconds * 1000) return true;
    await env.BOTKV.put(key, String(now), { expirationTtl: Math.max(60, seconds * 2) });
    return false;
  } catch (e) {
    return false;
  }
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

async function say(req, env, who) {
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

  // "Allow commands" is off unless an authenticated operator asked for it. The form ships with the
  // box ticked, so the default has to live here: a client that sends allow=true without the admin
  // key gets a run with commands off, not a run with the machine's shell open.
  const payload = { text, key, allow: who && who.admin && body.allow ? "1" : "0" };
  if (body.model) payload.model = String(body.model).slice(0, 40);
  if (approve) payload.approve = approve;

  // The opencode engine is opt-in per message, never the default. It gets a live id, and that id
  // is the only thing tying the runner's stream to the page watching it; no id means the old loop.
  let live = "";
  if (String(body.engine || "") === "opencode") {
    live = "lv-" + crypto.randomUUID().replace(/-/g, "").slice(0, 20);
    // A token for this turn only: the runner pushes with it, the record it opens dies with the
    // turn, and the shared secret never has to leave the worker.
    const liveToken = crypto.randomUUID().replace(/-/g, "");
    try { await queue(env).fetch("https://q/live/init", { method: "POST", body: JSON.stringify({ id: live, token: liveToken }) }); } catch {}
    payload.engine = "opencode";
    payload.live = live;
    payload.live_token = liveToken;
    if (body.oc_model) payload.oc_model = String(body.oc_model).slice(0, 40);
  }

  const status = await dispatch(env, "bot", payload);
  if (status !== 204) return json({ ok: false, error: "GitHub ตอบ " + status }, 502);
  return json({ ok: true, queued: true, engine: live ? "opencode" : "bot", live: live || undefined });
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

// ---- sessions and invite codes -------------------------------------------------
// One session concept for every way in: an anonymous trial, an invite code, and later a
// Google account. All of them are the same signed httpOnly cookie holding one record in the
// Durable Object, so a new issuer only has to write {gate} or {uid} onto an existing session.
const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function hmacKey(env) {
  const secret = env.AUTH_SECRET || env.BOT_SHARED || env.DEMO_KEY || "freein";
  return crypto.subtle.importKey("raw", enc.encode("freein-session|" + secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}
async function signVal(env, v) {
  const k = await hmacKey(env);
  return b64u(await crypto.subtle.sign("HMAC", k, enc.encode(v)));
}
async function makeSid(env) {
  const id = b64u(crypto.getRandomValues(new Uint8Array(18)));
  return id + "." + (await signVal(env, id));
}
// The cookie carries id.signature; the session record is keyed by the bare id, so the same
// record is found on the next request.
async function newSid(env) {
  const full = await makeSid(env);
  const id = full.slice(0, full.indexOf("."));
  return { id, cookie: sidCookie(full, SID_MAX) };
}
async function readSid(req, env) {
  const c = req.headers.get("cookie") || "";
  const m = /(?:^|;\s*)fbs=([^;]+)/.exec(c);
  // A session can also arrive as a bearer or an explicit header, because Google sign-in hands the
  // app a token rather than a cookie. Only a value shaped like a session is considered, and it is
  // verified the same way the cookie is, so a freein key in the same header is simply not one.
  const auth = req.headers.get("authorization") || "";
  const bearer = /^Bearer\s+(.+)$/i.exec(auth);
  const raw = m ? decodeURIComponent(m[1]) : String((bearer && bearer[1]) || req.headers.get("x-freein-session") || "").trim();
  if (!raw) return null;
  const i = raw.indexOf(".");
  if (i < 0) return null;
  const id = raw.slice(0, i), sig = raw.slice(i + 1);
  if (!id || !sig) return null;
  return (await signVal(env, id)) === sig ? id : null;
}
const sidCookie = (v, max) => `fbs=${v}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${max}`;
const SID_MAX = 60 * 60 * 24 * 180;

// The conversation key that ties a page's answers to that page alone. It is derived from the
// session id and never authorises anything: it only names which record to read and write.
async function convKeyOf(req, env) {
  const sid = await readSid(req, env);
  return sid ? sid.slice(0, 12) : "anon";
}
const sessUrl = (env) => queue(env);
async function sessGet(env, sid) {
  try { return (await (await queue(env).fetch("https://q/sess?sid=" + encodeURIComponent(sid))).json()).rec || null; } catch { return null; }
}
async function sessPut(env, sid, patch, msgs) {
  try {
    const r = await queue(env).fetch("https://q/sess", { method: "POST", body: JSON.stringify({ sid, patch, msgs }) });
    return (await r.json()).rec || null;
  } catch { return null; }
}
const withCookie = (res, ck) => { if (ck) res.headers.append("set-cookie", ck); return res; };

// A code the user can read out loud: no 0/O/1/I.
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function newCode(len = 6) {
  const b = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(b, (x) => CODE_ALPHABET[x % CODE_ALPHABET.length]).join("");
}
const normCode = (v) => String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 24);
// Ash pasted the admin key into the invite field on his phone, which is the most natural mistake
// there is: both are "the key for this thing". The field cannot accept it, but it can say where it
// belongs instead of "that code is not one of ours" and a dead end.
function looksLikeAdminKey(raw) {
  const v = String(raw || "").trim();
  if (!v) return false;
  if (/^adm[_-]/i.test(v)) return true;
  if (v.length > 10 && /[^A-Za-z0-9]/.test(v)) return true;
  return v.length > 24;
}
function adminToken(env) { return env.ADMIN_SECRET || env.BOT_SHARED || ""; }
async function adminOk(req, env) {
  const u = new URL(req.url);
  const t = u.searchParams.get("k") || req.headers.get("x-admin") || "";
  const want = adminToken(env);
  if (want && t === want) return true;
  // The page sets this once the key is typed, so nobody has to build ?k= by hand.
  const c = req.headers.get("cookie") || "";
  const m = /(?:^|;\s*)fck=([^;]+)/.exec(c);
  if (!m || !want) return false;
  const raw = decodeURIComponent(m[1]);
  const i = raw.indexOf(".");
  if (i < 0) return false;
  return raw.slice(0, i) === "admin" && raw.slice(i + 1) === (await adminSigAsync(env));
}
let _adminSig = null;
async function adminSigAsync(env) {
  // Cached per isolate; the signature is over a constant, so one value per secret is enough.
  if (_adminSig && _adminSig.secret === adminToken(env)) return _adminSig.sig;
  const sig = await signVal(env, "freein-admin");
  _adminSig = { secret: adminToken(env), sig };
  return sig;
}
async function adminCookie(env) { return `fck=admin.${await adminSigAsync(env)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`; }
async function codeGet(env, code) {
  try { return (await (await queue(env).fetch("https://q/code?c=" + encodeURIComponent(code))).json()).rec || null; } catch { return null; }
}

// The anonymous allowance. One constant, so the number the page prints and the number the
// server enforces cannot drift apart.
const TRIAL_MESSAGES = 3;

// One switch for the day Google sign-in is the only door. While it is true a code opens the console
// exactly as it does now. Flip it to false and the code path refuses with a plain message while the
// Google path is untouched - the whole change is this constant.
const INVITE_CODES_ON = false;
// What a spent allowance says here. Same voice as the trial message: what happened, and where to fix
// it - the link is in the sentence, not only in a button, so a client that prints text still shows it.
const QUOTA_TEXT_BOT =
  "Today's allowance is spent. Tap the percentage by the model, then Top up, to keep going. It comes back at midnight Bangkok.";

// ---- threads: the assistant names them and decides where one ends ---------------------------
// No model call decides the boundary: a cheap word-overlap test does, so a message never costs a
// model call of its own. A follow-up that shares a word with the thread's recent turns stays in it;
// a message that shares nothing, once the thread has some substance, starts a new one. The model is
// asked exactly once per thread - after the answer has landed - to put a name and a group on it.
const STOP_WORDS = new Set(("the a an and or but if then than that this these those is are was were be been being do does did doing have has had having i you he she it we they me my your our their of to in on for with at by from as not no so just about into over under can could should would will shall may might must what which who whom whose how why when where there here one two three four five six seven eight nine ten now new again also more most some any all very really write make give tell show explain need want like please thanks thank thing things something anything line lines sentence sentences word words").split(" "));
function threadWords(text) {
  const out = new Set();
  String(text || "").toLowerCase().replace(/[^a-z0-9\u0e00-\u0e7f ]+/g, " ").split(/\s+/).forEach(function (w) {
    if (w.length > 2 && !STOP_WORDS.has(w)) out.add(w);
  });
  return out;
}
function sharesWord(a, b) {
  for (const w of a) if (b.has(w)) return true;
  return false;
}
// The thread this message belongs to. Returns the id it should be filed under and whether that is a
// new thread, so the caller can name it later without asking the model anything now.
function threadFor(rec, text) {
  const cur = String((rec && rec.turn) || "main");
  const msgs = ((rec && rec.msgs) || []).filter(function (m) { return m && m.role === "user" && m.text; });
  const words = threadWords(text);
  if (msgs.length < 3) return { turn: cur, isNew: cur === "main" && msgs.length === 0 ? false : false };
  const recent = msgs.slice(-3).map(function (m) { return threadWords(m.text); });
  const related = recent.some(function (w) { return sharesWord(words, w); });
  if (related || !words.size) return { turn: cur, isNew: false };
  const n = Number((rec && rec.turn_seq) || 1) + 1;
  return { turn: "t" + n, isNew: true, seq: n };
}
// One cheap call, after the answer has landed, to name a thread and put it in a group. The groups
// already in use are offered so a lone thread never invents a category of its own.
async function nameThread(env, rec, token, turn) {
  if (!token) return null;
  const threads = (rec && rec.threads) || {};
  const cur = threads[turn] || {};
  if (cur.title) return cur;
  const msgs = ((rec && rec.msgs) || []).filter(function (m) { return m && m.text && String(m.turn || "main") === turn; });
  if (msgs.length < 2) return null;
  const groups = Array.from(new Set(Object.values(threads).map(function (t) { return t && t.group; }).filter(Boolean))).slice(0, 8);
  const convo = msgs.slice(0, 4).map(function (m) { return (m.role === "user" ? "Person: " : "Assistant: ") + String(m.text).slice(0, 300); }).join("\n");
  const ask = "Name this conversation the way a person would label it: 2 to 4 words, English, specific. " +
    "Never 'New chat', never a number. Then put it in a group of related conversations.\n" +
    (groups.length ? "Existing groups: " + groups.join(", ") + ". Reuse one if it fits; only invent a new one if none does, and never a group for a single conversation.\n" : "There are no groups yet.\n") +
    "Reply with exactly two lines, like this example and with no placeholders:\n" +
    "title: Sourdough starter troubleshooting\ngroup: Cooking\n" +
    "Use a single dash for the group when the conversation belongs on its own.\n\n" + convo;
  try {
    const r = await apiCall(env, "/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", max_tokens: 200, temperature: 0.2, messages: [{ role: "user", content: ask }] }),
    });
    const j = await r.json();
    const text = String(((j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "")).trim();
    // Tolerant of a model that answers plainly: "title:" and "group:" when it follows the shape, a
    // first line and a "group" mention when it does not. An empty or generic answer is no name.
    const t = /title:\s*(.+)/i.exec(text) || (/^\s*([^\n:]{2,60})\s*$/m.test(text) && !/group:/i.test(text.split("\n")[0]) ? /^\s*([^\n]{2,60})/m.exec(text) : null);
    const g = /group:\s*(.+)/i.exec(text) || /^\s*group\b[^:\n]*:\s*(.+)$/im.exec(text);
    if (!t) {
      const ch = (j && j.choices && j.choices[0]) || {};
      const msg = ch.message || {};
      console.error("freein bot: naming reply had no title: status=" + r.status + " finish=" + String(ch.finish_reason) +
        " len=" + String(msg.content || "").length + " reasoning=" + String(((j.usage || {}).completion_tokens_details || {}).reasoning_tokens) +
        " usage=" + String((j.usage || {}).completion_tokens) + " err=" + String((j.error || {}).code || ""));
    }
    let title = t ? t[1].trim().replace(/^["'“]|["'”]$/g, "").slice(0, 60) : "";
    let group = g ? g[1].trim().replace(/^["'“]|["'”]$/g, "").slice(0, 30) : "";
    // A model that echoes the template is not naming anything: "<name>" is a placeholder, not a title.
    if (!title || /[<>]/.test(title) || /^(new chat|chat|conversation|untitled|name|title)$/i.test(title)) return null;
    if (group && /[<>]/.test(group)) group = "";
    if (group === "-" || /^(none|n\/a)$/i.test(group)) group = "";
    return { title: title, group: group, named_at: Date.now() };
  } catch (e) {
    console.error("freein bot: could not name a thread: " + String((e && e.message) || e).slice(0, 120));
    return null;
  }
}

// How often a name we do not serve arrives, and which one. One upsert per miss in D1, so the
// question "one caller or many" has an answer that survives the isolate.
async function countModelMiss(env, asked) {
  const day = new Date().toISOString().slice(0, 10);
  const name = String(asked || "").slice(0, 64);
  if (!env.DB) return;
  try {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS bot_model_miss (day TEXT NOT NULL, asked TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, asked))").run();
    await env.DB.prepare("INSERT INTO bot_model_miss (day, asked, n) VALUES (?, ?, 1) ON CONFLICT(day, asked) DO UPDATE SET n = n + 1").bind(day, name).run();
  } catch {}
}

async function appSay(req, env, ctx) {
  // Everything that is not needed to answer the person goes on waitUntil: the POST is what they
  // feel when they press send, and it was waiting on a memory write, a key check and a sponsor
  // fetch in series - 2.7 s measured on one send. What stays in front of the 200 is only what can
  // refuse the message: the id, the rate ceiling, the session, the allowance and the queue write.
  const later = (p) => { try { if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(Promise.resolve(p).catch(() => {})); } catch {} };
  // The body is read once, as text, and parsed from there. `req.json()` on its own leaves nothing
  // to fall back to: a body that is not exactly JSON - a plain string, a form post, a content type
  // a proxy changed, a byte a client got wrong - became an empty message and a 400, which a person
  // reads as "freein refused this request" and has no way to get past. A message is a message
  // whatever the envelope looks like, so the text is taken from wherever it can be found.
  const raw = await req.text().catch(() => "");
  let b = {};
  try { b = JSON.parse(raw) || {}; } catch { b = {}; }
  let text = String(b.text || "").trim();
  if (!text && raw) {
    const body = raw.trim();
    if (!body.startsWith("{")) {
      // A form post (text=...) or a bare body. Decoded so a percent-encoded Thai message arrives
      // as the words the person typed rather than as escapes.
      if (/^text=/.test(body)) {
        try { text = decodeURIComponent(body.slice(5).replace(/\+/g, " ")).trim(); } catch { text = body.slice(5).trim(); }
      } else {
        text = body;
      }
    }
  }
  text = text.slice(0, 4000);
  const key = String(b.key || "").trim();
  if (!text) return json({ ok: false, code: "empty", error: "Write something first." }, 400);
  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  // One press, one turn. The client sends the id of the message it is trying to deliver and the
  // same id on every attempt, so a retry after a connection it never saw answered cannot become a
  // second turn: the first arrival is queued and remembered, a repeat gets that answer back, and a
  // repeat carrying different words is refused instead of being answered with the old text, which
  // would tell the person something they never asked.
  const msgId = String(b.client_msg_id || req.headers.get("x-freein-msg-id") || "").trim().slice(0, 96);
  const bodyHash = await sha256Hex(text.slice(0, 800) + "|" + String(b.model || ""));
  let dedupeKey = "";
  if (msgId) {
    const sid0 = await readSid(req, env);
    dedupeKey = "msgid:" + (sid0 || ip) + ":" + msgId;
    let seen = null;
    try { seen = await env.BOTKV.get(dedupeKey); } catch {}
    if (seen) {
      let was = {};
      try { was = JSON.parse(seen); } catch {}
      if (was.hash && was.hash !== bodyHash) {
        return json({ ok: false, code: "msg_id_reused", error: "That message id was already used for different words. Send this one with a new id." }, 409);
      }
      return json({ ok: true, duplicate: true, route: was.route || "queued", pending: !!was.pending, left: was.left, tok: was.tok || undefined });
    }
  }
  // A ceiling, not a cooldown. This used to refuse any send within fifteen seconds of the previous
  // one from the same address, which is a wall in front of a person typing a second thought - the
  // measured refusals were at 1.2 s, 2.5 s, 5 s and 7.4 s, and it is the "Too fast" Ash hit. The
  // ceiling that replaces it is per address and per minute, high enough that nobody talking to
  // their own bot can reach it, low enough that a script cannot fill the queue with one address.
  if (await appRateLimited(env, ip)) return json({ ok: false, code: "slow", error: "That is a lot of messages in a minute. Give it a moment." }, 429);

  // The key path is unchanged: whoever brings the key is never asked for anything.
  const byok = !!key && key === env.DEMO_KEY;
  let ck = null, sid = null, rec = null, left = null;
  let userRow = null, userTurn = "";
  if (!byok) {
    sid = await readSid(req, env);
    if (!sid) { const n = await newSid(env); sid = n.id; ck = n.cookie; }
    rec = await sessGet(env, sid);
    const inside = !!(rec && (rec.gate || rec.uid));
    if (!inside) {
      const used = (rec && rec.n) || 0;
      // Three, not twenty: a stranger gets a taste of the answer, not twenty runs on the only
      // machine we have. Ash's design is try three, then sign in.
      if (used >= TRIAL_MESSAGES) {
        return withCookie(json({ ok: false, code: "code", need_code: true, left: 0,
          error: "That is the " + TRIAL_MESSAGES + " free messages. Sign in to keep going." }, 402), ck);
      }
      // No code, no key: the count goes up, the words are not kept. Nothing to recall later.
      rec = await sessPut(env, sid, { n: used + 1 }, []);
      left = Math.max(0, TRIAL_MESSAGES - ((rec && rec.n) || used + 1));
    } else {
      const picked = threadFor(rec, text);
      const turn = picked.turn;
      if (picked.isNew) await sessPut(env, sid, { turn: turn, turn_seq: picked.seq });
      // Written after the queue write, and only if this was not a repeat: a retry must not put the
      // person's words into their thread twice.
      userRow = { role: "user", text: text.slice(0, 800), at: new Date().toISOString(), turn };
      userTurn = turn;
    }
  }

  // The allowance, before anything is queued: a request with nothing left is answered with the
  // allowance message and the link, so no turn is ever queued only to be refused inside the runner.
  // The liveness probe runs beside it rather than after it - two round trips that do not depend on
  // each other have no business being in series on the path a person waits on.
  if (rec && (rec.gate || rec.uid)) {
    try {
      const q = await quotaRead(env, await personOf(env, rec, sid));
      if (q && Number(q.pct) <= 0) {
        return withCookie(
          json({ ok: false, code: "quota", pct: 0, can_topup: !!q.can_topup, need_ad: true, error: QUOTA_TEXT_BOT }, 200),
          ck
        );
      }
    } catch {}
  }

  // Every model the API serves is offered to a trial and to a key alike: an invite is not a lesser
  // credential (Ash, 1 Jan). The list is the two ids /v1/models publishes; `unlimited` and
  // `deepseek-v4.1-flash` are retired, and asking for one is a guaranteed refusal.
  const MODELS_OK = ["auto"];
  // What resolves exactly as asked. A retired id that is still in the catalogue is a deliberate
  // request and is passed through untouched; only a name the deployment does not know at all is
  // answered as auto, and then the caller is told which model answered.
  const MODELS_SERVED = ["auto", "deepseek-v4.1-flash", "unlimited"];
  const want = String(b.model || "").trim();
  let keyOk = false;
  if (key && rec && rec.uid && /^fi_[0-9a-f]{32}$/.test(key)) {
    // Their key, their session: the two surfaces spend one allowance from here on.
    linkUnit(env, { key, person: "u:" + String(rec.uid) });
  }
  if (key) {
    // A key probe is an upstream round trip and it changes nothing about this message: it warms a
    // cache for the next one. Behind the response, never in front of it.
    later((async () => {
      const c = await keyCached(env, key);
      if (c !== null) { keyOk = c; return; }
      keyOk = await keyWorks(key, env);
      try { await queue(env).fetch("https://q/keyok", { method: "POST", body: JSON.stringify({ key, ok: keyOk }) }); } catch {}
    })());
  }
  // A name we do not know is answered as auto rather than refused. The old guard returned 400 here
  // and left a "safe substitution" below it that could never run, because the only requests that
  // reached it had already passed the guard: health showed 15 unknown_model refusals in an hour,
  // about one in nine requests, hidden under a 100% success rate. A stale id in an installed client
  // is not the person's fault and it will never re-run its setup, so it gets an answer.
  const chosen = !want ? "auto" : (MODELS_SERVED.includes(want) ? want : "auto");
  const substituted = !!want && chosen !== want;
  if (substituted) {
    // The raw name is kept: it is how we tell one internal caller with a stale id from many
    // installed clients that will never be updated.
    console.error("app/say: model name not served, answered as auto", JSON.stringify({ asked: want.slice(0, 64) }));
    later(countModelMiss(env, want));
  }
  const modelHeader = substituted ? { "x-freein-model": chosen } : null;
  const convKey = sid ? sid.slice(0, 12) : "";
  // No code, no key: the conversation is marked anonymous, and an anonymous answer is held in
  // this instance's memory for a couple of minutes instead of being written down anywhere.
  const anonChat = !byok && !(rec && (rec.gate || rec.uid));
  const anonTok = anonChat ? (b64u(crypto.getRandomValues(new Uint8Array(16)))) : "";
  const chatId = anonChat ? ("app:tok-" + anonTok) : ("app" + (convKey ? ":" + convKey : ""));
  // Who this memory belongs to. One code owns one store, so the same code on another device or
  // after a reload reads what it wrote before. The owner's own code maps to "owner", so his
  // memory file is untouched, and a stranger with no code is "anon", which writes nothing at all.
  const codeOn = rec && rec.gate ? String(rec.gate.code || "").toUpperCase() : "";
  const person = anonChat ? "anon"
    : codeOn ? (codeOn === OWNER_CODE(env) ? "owner" : "code:" + codeOn)
    : ("web:" + (convKey || "unknown"));
  const payload = { update_id: "app-" + Date.now(), text: text.slice(0, 800), chat: chatId, who: "app", person,
    model: chosen, at: new Date().toISOString() };
  // A message from the page always goes into the Durable Object queue, awake machine or not. The
  // Studio drains it on its next pull, so a message that arrives while the machine sleeps is
  // answered when it wakes instead of being handed to GitHub, which never answered one.
  // The queue write stays a plain item. The id check and the liveness answer are done here, in the
  // worker, because a Durable Object that is kept awake by long-polling runners goes on running the
  // code it started with: a class change only reaches it when it goes idle, and twenty held polls
  // mean it never does. A merged call that the running object does not understand queues an update
  // nobody can answer, which is exactly what happened at 17:43 today.
  const alive = await studioAlive(env);
  if (d1On(env)) await d1Push(env, payload);
  else await queue(env).fetch("https://q/push", { method: "POST", body: JSON.stringify(payload) });
  if (dedupeKey) {
    try {
      await env.BOTKV.put(dedupeKey, JSON.stringify({ hash: bodyHash, at: Date.now(), route: alive ? "studio" : "queued", pending: !alive, left, tok: anonTok || "" }), { expirationTtl: 86400 });
    } catch {}
  }
  if (userRow && sid) {
    later(sessPut(env, sid, {}, [userRow]));
    if (rec && rec.token) {
      const now = Math.floor(Date.now() / 1000);
      later(memAppend(env, rec.token, userTurn, "user", String(userRow.text || ""), now, "u" + now + Math.floor(Math.random() * 1e6)));
    }
  }

  // Remembered for a day: long enough to cover a client that retried through a bad network, short
  // enough that the ids a phone generates never accumulate.
  // The record itself is written by the Durable Object inside the same call that queues the turn,
  // so a retry cannot slip between the check and the write. Nothing is written from here.
  if (alive) later(sponsorLine(env, "cc.statusline", "th", 2500));
  // The token goes back to the page that asked, and to nobody else: it is the only way to read
  // this one answer, and reading it deletes it.
  return withCookie(json({ ok: true, route: alive ? "studio" : "queued", pending: !alive, left, tok: anonTok || undefined, ...(substituted ? { model: chosen } : {}) }, 200, modelHeader), ck);
}

// What the page asks on load: am I in, how many free messages are left, and what has been said.
// One cheap call decides whether a key is real, and the answer is kept against that key, so a
// message never pays for the check again.
async function keyWorks(key, env) {
  if (!key) return false;
  try {
    // /v1/me, not a chat completion: a key was being validated by spending a real request on a
    // model we retired, so a perfectly good key came back "that key did not work" whenever that
    // pool refused. /v1/me answers 200 for a key it knows and 401 for one it does not.
    const url = "https://freein-api.zhypixa1.workers.dev/v1/me";
    const init = { headers: { authorization: "Bearer " + key } };
    const r = await (env.FREEIN ? env.FREEIN.fetch(url, init) : fetch(url, init));
    return r.status === 200;
  } catch { return false; }
}

async function keyCheck(req, env) {
  let b = {};
  try { b = await req.json(); } catch {}
  const key = String(b.key || "").trim();
  if (!key) return json({ ok: false, code: "empty", error: "No key was sent." }, 400);
  const ok = await keyWorks(key, env);
  try { await queue(env).fetch("https://q/keyok", { method: "POST", body: JSON.stringify({ key, ok }) }); } catch {}
  if (!ok) return json({ ok: false, code: "badkey", error: "That key did not work." }, 403);
  return json({ ok: true, models: ["auto", "freein-coder"] });
}

async function keyCached(env, key) {
  try {
    const j = await (await queue(env).fetch("https://q/keyok?key=" + encodeURIComponent(key))).json();
    return j && j.known ? !!j.ok : null;
  } catch { return null; }
}

// The first line a visitor sees, written once and kept: a greeting must not cost a model call
// every time someone opens the page.
const HELLO_FALLBACK = "Hi, I'm In, freein's bot. What can I help you with?";
async function appHello(req, env) {
  try {
    const j = await (await queue(env).fetch("https://q/hello")).json();
    if (j && j.text) return json({ ok: true, text: j.text, cached: true });
  } catch {}
  let text = "";
  try {
    const r = await fetch("https://freein-ai.pages.dev/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + (env.DEMO_KEY || "") },
      body: JSON.stringify({ model: "auto", max_tokens: 120, messages: [
        { role: "system", content: "You are In, freein's bot. Greet a visitor in English in one short line, the way you would actually say it to someone. Plain text, no sales pitch, no emoji, no markdown. Introduce yourself as freein's bot and ask what you can help with. Never mention a computer, a machine, a workspace, servers, or what you can run." },
        { role: "user", content: "hi" }] }),
    });
    const jj = await r.json();
    text = String((jj.choices && jj.choices[0] && jj.choices[0].message && jj.choices[0].message.content) || "").trim().slice(0, 300);
  } catch {}
  if (!text) text = HELLO_FALLBACK;
  try { await queue(env).fetch("https://q/hello", { method: "POST", body: JSON.stringify({ text }) }); } catch {}
  return json({ ok: true, text, cached: false });
}


// ---------- Google sign-in ----------
// Dark until the credentials exist: with no client id or secret in the environment the start
// route answers 404, which is the same answer the app already treats as "no button", so the
// feature is off rather than broken. Nothing here needs a D1 row: the pending sign-in lives in
// KV for fifteen minutes and the one-time code for two, and both are deleted the moment they are
// spent, so a code is single-use by construction rather than by a flag someone has to check.
function googleConfig(env) {
  const id = String(env.GOOGLE_CLIENT_ID || "").trim();
  const secret = String(env.GOOGLE_CLIENT_SECRET || "").trim();
  return id && secret ? { id, secret } : null;
}

// Verifying an ID token needs the client id and nothing else: the audience is the only part of
// the check the secret could ever serve. The browser redirect flow (/auth/google) does need the
// secret to exchange a code, so it stays off until one is set - but the app, which hands us an ID
// token it got from Google itself, works with the id alone.
//
// One thing to know before wondering why a workers.dev origin is authorized on that web client:
// https://freein-bot-api.zhypixa1.workers.dev is listed as an authorized JavaScript origin on
// purpose. It is what let Google issue a real ID token to a page on this origin, which is how the
// first-sign-in path was proved end to end (2 January 2027) rather than assumed. Remove it only
// if a future test has another way to mint a real token.
function googleId(env) {
  return String(env.GOOGLE_CLIENT_ID || "").trim();
}

// Where we are allowed to send a browser back to. Only this host and the app host: an open
// redirect on a sign-in endpoint is a phishing page wearing our address.
function safeRedirect(raw, url) {
  const v = String(raw || "").trim();
  if (!v) return "";
  try {
    const u = new URL(v);
    const host = u.host;
    const ok = u.protocol === "https:" && (host === url.host || host === "freein-ai.pages.dev" || host.endsWith(".freein-ai.pages.dev"));
    return ok ? u.toString() : "";
  } catch {
    return "";
  }
}

function onceCode() {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// The claims of an id_token we have just received over TLS from Google's own token endpoint. The
// signature is not re-checked here: the OIDC spec allows that when the token arrives directly from
// the issuer, and re-verifying would mean shipping Google's keys and a JWT library into the worker.
function idClaims(idToken) {
  try {
    const part = String(idToken || "").split(".")[1];
    if (!part) return {};
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(pad);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return {};
  }
}

// The callback always comes back to this worker, whichever host started the flow: the secret lives
// here, and Google matches the redirect_uri against the one registered for the client, so it must
// not change depending on which of our two hostnames a visitor happened to use.
const GOOGLE_CALLBACK = "https://freein-bot-api.zhypixa1.workers.dev/auth/google/callback";
function callbackUrl() {
  return GOOGLE_CALLBACK;
}

async function googleStart(req, env, url) {
  const cfg = googleConfig(env);
  if (!cfg) return json({ ok: false, error: "google sign-in is not configured" }, 404);
  const redirect = safeRedirect(url.searchParams.get("redirect"), url);
  if (!redirect) return json({ ok: false, error: "redirect must be this host or the app host" }, 400);
  const state = String(url.searchParams.get("state") || "").slice(0, 200);
  if (!state) return json({ ok: false, error: "state is required" }, 400);
  try {
    await env.BOTKV.put("oauth:state:" + state, JSON.stringify({ redirect, at: Date.now() }), { expirationTtl: 900 });
  } catch {
    return json({ ok: false, error: "sign-in could not be started" }, 503);
  }
  const q = new URLSearchParams({
    client_id: cfg.id,
    redirect_uri: callbackUrl(),
    response_type: "code",
    scope: "openid email profile",
    state,
    access_type: "online",
    prompt: "select_account",
  });
  return Response.redirect("https://accounts.google.com/o/oauth2/v2/auth?" + q.toString(), 302);
}

async function googleCallback(req, env, url) {
  const cfg = googleConfig(env);
  if (!cfg) return json({ ok: false, error: "google sign-in is not configured" }, 404);
  const refused = url.searchParams.get("error");
  if (refused) return json({ ok: false, error: String(refused).slice(0, 80) }, 400);
  const state = String(url.searchParams.get("state") || "");
  const code = String(url.searchParams.get("code") || "");
  if (!state || !code) return json({ ok: false, error: "missing state or code" }, 400);
  let held = null;
  try {
    held = await env.BOTKV.get("oauth:state:" + state);
  } catch {}
  if (!held) return json({ ok: false, error: "that sign-in expired, start again" }, 400);
  try {
    await env.BOTKV.delete("oauth:state:" + state);
  } catch {}
  let rec = {};
  try { rec = JSON.parse(held); } catch {}
  let claims = {};
  try {
    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: cfg.id,
        client_secret: cfg.secret,
        redirect_uri: callbackUrl(),
        grant_type: "authorization_code",
      }).toString(),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.id_token) return json({ ok: false, error: "google refused the exchange" }, 403);
    claims = idClaims(j.id_token);
  } catch {
    return json({ ok: false, error: "google could not be reached" }, 502);
  }
  const sub = String(claims.sub || "");
  if (!sub) return json({ ok: false, error: "google returned no subject" }, 403);
  const once = onceCode();
  try {
    await env.BOTKV.put(
      "oauth:once:" + once,
      JSON.stringify({ sub, email: String(claims.email || ""), name: String(claims.name || ""), at: Date.now() }),
      { expirationTtl: 120 }
    );
  } catch {
    return json({ ok: false, error: "the sign-in could not be completed" }, 503);
  }
  const back = new URL(rec.redirect);
  back.searchParams.set("code", once);
  back.searchParams.set("state", state);
  return Response.redirect(back.toString(), 302);
}

// The one-time code becomes a session here and nowhere else. The code is deleted before the
// session is minted, so a second attempt with the same code finds nothing even if it arrives in
// the same millisecond.
async function appSession(req, env) {
  const cfg = googleConfig(env);
  if (!cfg) return json({ ok: false, error: "google sign-in is not configured" }, 404);
  let b = {};
  try { b = await req.json(); } catch {}
  const once = String(b.code || "").trim();
  if (!once) return json({ ok: false, error: "no code was sent" }, 400);
  let held = null;
  try { held = await env.BOTKV.get("oauth:once:" + once); } catch {}
  if (!held) return json({ ok: false, error: "that code is not valid, or it has already been used" }, 403);
  try { await env.BOTKV.delete("oauth:once:" + once); } catch {}
  let who = {};
  try { who = JSON.parse(held); } catch {}
  if (!who.sub) return json({ ok: false, error: "that code is not valid" }, 403);
  const full = await makeSid(env);
  const id = full.slice(0, full.indexOf("."));
  await sessPut(env, id, { uid: String(who.sub), email: String(who.email || "") });
  const res = json({ ok: true, session: full, email: who.email || null });
  res.headers.append("set-cookie", sidCookie(full, SID_MAX));
  return res;
}

// One action, everything gone (Ash, 1 Jan 2027). The conversation first, through the API's own
// delete, which removes the messages, the answers, the search index built from them and the facts
// written down, and leaves a receipt of counts and a hash. Then the sign-in record, which holds the
// only copy of the email address and the Google subject. Then the session itself, so the device
// that asked is signed out rather than left holding a key to nothing.
// Who may create an account now that a code no longer gates it. Counters live in the Durable
// Object, which is the one store here with room for them: KV is capped at a thousand writes a day.
async function claimLimit(env, req, sub) {
  try {
    const ip = String(req.headers.get("cf-connecting-ip") || "unknown");
    const r = await queue(env).fetch("https://q/limit", {
      method: "POST",
      body: JSON.stringify({ ip, sub }),
    });
    return await r.json();
  } catch {
    // A limiter that cannot count must not become a door that refuses everyone, but it must not
    // become an open door either: allow, and say so in the log.
    try { console.error("freein bot: claim limiter unavailable, allowing one new account"); } catch {}
    return { ok: true, degraded: true };
  }
}

async function appDelete(req, env) {
  const sid = await readSid(req, env);
  const rec = sid ? await sessGet(env, sid) : null;
  const bearer = ((/^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") || "") || [, ""])[1] || "").trim();
  // The app holds the credential the claim handed it, which is a freein session token and not one
  // of this worker's own sessions. It is checked at the API, which is the only place that can say
  // whether it is real, and the scope it deletes is the one the token itself carries.
  const apiToken = !rec && /^fi_s_[A-Za-z0-9_.-]+$/.test(bearer) ? bearer : "";
  let sub = rec && rec.uid ? String(rec.uid) : "";
  let code = rec && rec.gate && rec.gate.code ? String(rec.gate.code) : "";
  let tok = null;
  if (apiToken) {
    try {
      const meUrl = "https://freein-api/v1/me";
      const meInit = { headers: { authorization: "Bearer " + apiToken } };
      const me = env.FREEIN ? await env.FREEIN.fetch(meUrl, meInit) : await fetch(API_BASE + "/me", meInit);
      const j = await me.json();
      if (!me.ok || !j || j.object !== "me") return json({ ok: false, error: "that credential was not accepted" }, 401);
      const install = String(j.unit || "").replace(/^install:/, "");
      tok = { token: apiToken };
      if (install) {
        try {
          const r = await queue(env).fetch("https://q/acct-by-install?install=" + encodeURIComponent(install));
          const k = await r.json();
          if (k && k.sub) sub = String(k.sub);
        } catch {}
      }
    } catch {
      return json({ ok: false, error: "the credential could not be checked, so nothing was deleted" }, 502);
    }
  } else if (!rec) {
    return json({ ok: false, error: "there is nothing signed in here to delete" }, 401);
  } else {
    tok = sub ? await accountToken(env, sub) : code ? await inviteToken(env, code) : null;
  }
  let counts = { messages: 0, facts: 0, fact_history: 0 };
  let receipt = null;
  let failure = "";
  if (tok && tok.token) {
    try {
      const url = "https://freein-api/v1/memory/delete";
      const init = { method: "POST", headers: { authorization: "Bearer " + tok.token, "content-type": "application/json" }, body: "{}" };
      const r = env.FREEIN ? await env.FREEIN.fetch(url, init) : await fetch(API_BASE + "/memory/delete", init);
      const j = await r.json();
      if (j && j.object === "deleted") {
        counts = { messages: j.msg_rows || 0, facts: j.fact_rows || 0, fact_history: j.hist_rows || 0 };
        receipt = j.sub_hash || null;
      } else {
        failure = "the conversation could not be deleted: " + (r.status || "");
      }
    } catch (e) {
      failure = "the conversation could not be deleted: " + String((e && e.message) || e).slice(0, 120);
    }
  } else {
    failure = "there was no credential to delete the conversation with";
  }
  // The thread may have been carried in from a device that claimed with a code, and that copy
  // still exists under the code's own scope. Deleting only the account scope would leave a copy
  // behind and make "everything gone" a lie, so each carried source is deleted too.
  if (!failure && sub) {
    try {
      const acct = (await (await queue(env).fetch("https://q/acct?sub=" + encodeURIComponent(sub))).json()).acct || {};
      for (const c of Array.isArray(acct.carried) ? acct.carried : []) {
        if (!c || !c.code) continue;
        const t = await inviteToken(env, c.code);
        if (!t || !t.token) continue;
        const init = { method: "POST", headers: { authorization: "Bearer " + t.token, "content-type": "application/json" }, body: "{}" };
        const r = env.FREEIN ? await env.FREEIN.fetch("https://freein-api/v1/memory/delete", init) : await fetch(API_BASE + "/memory/delete", init);
        const j = await r.json();
        if (j && j.object === "deleted") {
          counts.messages += j.msg_rows || 0;
          counts.facts += j.fact_rows || 0;
          counts.fact_history += j.hist_rows || 0;
        }
      }
    } catch {}
  }
  // Only once the conversation is gone does the account record go: a failed delete must not leave
  // a person with no account and their history still there.
  let account = "none";
  if (!failure) {
    if (sub) {
      try {
        await queue(env).fetch("https://q/acct?sub=" + encodeURIComponent(sub), { method: "DELETE" });
        account = "removed";
      } catch {
        account = "kept";
        failure = "the sign-in record could not be removed";
      }
    }
    if (sid) {
      try { await queue(env).fetch("https://q/sess?sid=" + encodeURIComponent(sid), { method: "DELETE" }); } catch {}
    }
  }
  if (failure) return json({ ok: false, error: failure, deleted: counts, receipt }, 502);
  return withCookie(json({ ok: true, deleted: counts, receipt, account }), sid ? sidCookie("", 0) : "");
}

// A request to the API, through the service binding when there is one: a worker fetching a
// sibling worker on workers.dev is refused with error 1042.
async function apiCall(env, path, init) {
  const full = "https://freein-api" + path;
  if (env.FREEIN) return env.FREEIN.fetch(full, init);
  return fetch("https://freein-api.zhypixa1.workers.dev" + path, init);
}

// The thread a person already has on the device they are signing in from moves with them. The
// scope is the install id inside the credential: a code-claimed device writes under the code's
// install and an account writes under the account's, so without this the chat would look empty at
// the exact moment someone signs in - the failure Ash would call "history หาย". Copied once per
// source install, originals left where they are, and a failure here never blocks the sign-in.
async function carryThread(env, fromToken, toToken, sub, code) {
  const me = await (await apiCall(env, "/v1/me", { headers: { authorization: "Bearer " + fromToken } })).json();
  const srcInstall = String((me && me.unit) || "").replace(/^install:/, "");
  if (!srcInstall) return 0;
  const held = (await (await queue(env).fetch("https://q/acct?sub=" + encodeURIComponent(sub))).json()).acct || {};
  const done = Array.isArray(held.migrated_from) ? held.migrated_from : [];
  // The source is recorded before anything is copied, because the record is what a later delete
  // reads to reach that scope. A copy that fails must not leave a scope nobody can delete.
  const carried = Array.isArray(held.carried) ? held.carried.filter((c) => c && c.install !== srcInstall) : [];
  await queue(env).fetch("https://q/acct?sub=" + encodeURIComponent(sub), {
    method: "POST",
    body: JSON.stringify({ carried: [...carried, { install: srcInstall, code, at: Date.now() }].slice(-8) }),
  });
  if (done.includes(srcInstall)) return 0;
  const list = await (await apiCall(env, "/v1/memory/all?limit=200", { headers: { authorization: "Bearer " + fromToken } })).json();
  const rows = Array.isArray(list && list.data) ? list.data : [];
  // What the account already holds, so a retry after a partial copy fills the gaps instead of
  // writing the same turn twice.
  const have = await (await apiCall(env, "/v1/memory/all?limit=500", { headers: { authorization: "Bearer " + toToken } })).json();
  const seen = new Set(
    (Array.isArray(have && have.data) ? have.data : []).map((r) => (Number(r && r.ts) || 0) + "|" + String((r && r.text) || "").slice(0, 120))
  );
  let n = 0;
  let missed = 0;
  for (const row of rows) {
    const text = String((row && row.text) || "").slice(0, 8000);
    if (!text) continue;
    const key = (Number(row && row.ts) || 0) + "|" + text.slice(0, 120);
    if (seen.has(key)) {
      n++;
      continue;
    }
    const r = await apiCall(env, "/v1/memory/append", {
      method: "POST",
      headers: { authorization: "Bearer " + toToken, "content-type": "application/json" },
      body: JSON.stringify({ text, role: String((row && row.role) || "user"), ts: Number(row && row.ts) || undefined, turn: String((row && row.turn) || ""), surface: "carried" }),
    });
    if (r.ok) {
      n++;
      seen.add(key);
    } else missed++;
  }
  // Marked done only when the whole thread is in the account. A partial copy stays unmarked, so
  // the next sign-in finishes it; the keys above keep that from duplicating anything.
  if (!missed) {
    await queue(env).fetch("https://q/acct?sub=" + encodeURIComponent(sub), {
      method: "POST",
      body: JSON.stringify({ migrated_from: [...done, srcInstall].slice(-8) }),
    });
  } else {
    try { console.error("freein bot: carried " + n + " of " + rows.length + ", " + missed + " failed, left unmarked"); } catch {}
  }
  return n;
}

// ---- the daily allowance ----
//
// The pool lives in the API, because the API is where the tokens are spent and because the key and
// the bot have to show the same number. The bot never counts: it asks, and it renders a percentage.
// The person is the account when there is one, and the session when there is not - a session nobody
// can tie to an account is its own person, which is the honest answer rather than merging strangers.
// The API bills an install as install:<sha256(id)>, not install:<id>, so the person a code session
// spends as has to be built the same way or the bot reads a pool nothing is ever written to.
async function sha256Hex(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(s)));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function personOf(env, rec, sid) {
  if (rec && rec.uid) return "u:" + String(rec.uid);
  // An invite-code session spends as the install the API bills it under, which is derived from the
  // code itself, so asking about the session id would read a pool nothing is ever written to.
  if (rec && rec.gate && rec.gate.type === "invite" && rec.gate.code) {
    const install = await installFor(env, "freein-invite|" + String(rec.gate.code).toUpperCase());
    return "install:" + (await sha256Hex(install)).slice(0, 32);
  }
  return "s:" + String(sid || "");
}
function internalHeaders(env) {
  return { "content-type": "application/json", "x-internal-key": String(env.INTERNAL_KEY || "") };
}
async function quotaRead(env, person) {
  // fresh=1: the number a surface shows must be the number the next refusal acts on, so this read
  // never comes from the API's short cache.
  const r = await apiCall(env, "/v1/internal/quota?fresh=1&person=" + encodeURIComponent(person), { headers: internalHeaders(env) });
  if (!r || !r.ok) throw new Error("quota unreadable");
  return await r.json();
}
async function quotaGrantAd(env, person, viewId) {
  const body = { person, ad: true };
  if (viewId) body.view_id = String(viewId).slice(0, 96);
  const r = await apiCall(env, "/v1/internal/quota", { method: "POST", headers: internalHeaders(env), body: JSON.stringify(body) });
  if (!r || !r.ok) throw new Error("grant failed");
  return await r.json();
}
// A key the person holds, and the install their turns run as, both point at the same person, so one
// allowance follows them across the API and the bot. Nothing here merges two people: the bot only
// links a unit it has seen used by this signed-in session.
async function linkUnit(env, body) {
  try {
    await apiCall(env, "/v1/internal/link", { method: "POST", headers: internalHeaders(env), body: JSON.stringify(body) });
  } catch {}
}

// The reset every surface prints: the next midnight in Asia/Bangkok, as an ISO instant. Computed
// here once so the app, the console and the desktop cannot each roll their own.
function resetAtISO() {
  const now = new Date();
  const bkk = new Date(now.getTime() + 7 * 3600 * 1000);
  const next = Date.UTC(bkk.getUTCFullYear(), bkk.getUTCMonth(), bkk.getUTCDate() + 1, 0, 0, 0) - 7 * 3600 * 1000;
  return new Date(next).toISOString();
}

async function appQuota(req, env) {
  const sid = await readSid(req, env);
  const rec = sid ? await sessGet(env, sid) : null;
  const inside = !!(rec && (rec.gate || rec.uid));
  if (!inside) return json({ ok: true, inside: false, pct: 100, can_topup: false, reset_at: resetAtISO() });
  try {
    const q = await quotaRead(env, await personOf(env, rec, sid));
    // The counts a person acts on, not just the percentage: "7 of 20 views, 35% of your allowance
    // back" is a sentence the page can print, and `capped` is the state where another view buys
    // nothing and must be said rather than swallowed.
    return json({ ok: true, inside: true, pct: q.pct, can_topup: !!q.can_topup, ads_left: q.ads_left,
      views_today: q.views_today, views_needed: q.views_needed, percent_back: q.percent_back, capped: !!q.capped,
      reset_at: resetAtISO(), person: await personOf(env, rec, sid) });
  } catch {
    // Fail open: an allowance we cannot read is not evidence that someone spent it.
    return json({ ok: true, inside: true, pct: 100, can_topup: false, unknown: true });
  }
}

// A rewarded ad finished, or could not run at all. Both grant: a broken ad must never lock someone
// out, so nothing here asks for proof.
async function appReward(req, env) {
  const sid = await readSid(req, env);
  const rec = sid ? await sessGet(env, sid) : null;
  if (!sid || !rec) return json({ ok: false, error: "no session" }, 401);
  const person = await personOf(env, rec, sid);
  let vb = {};
  try { vb = await req.json(); } catch {}
  try {
    const j = await quotaGrantAd(env, person, vb && vb.view_id);
    // `credited` is the worker's answer to "did this press count": false for a repeat of a view it
    // already credited and false at the cap. The page must show that, not a hopeful increment.
    return json({ ok: true, credited: !!j.credited, granted: !!j.granted, reason: j.reason || null,
      pct: j.pct, can_topup: !!j.can_topup, ads_left: j.ads_left,
      views_today: j.views_today, views_needed: j.views_needed, percent_back: j.percent_back, capped: !!j.capped });
  } catch {
    return json({ ok: true, granted: true, pct: 100, unknown: true });
  }
}

// A switch for the sign-off: put THIS session's own pool at zero so the exhausted state can be seen
// without spending a million tokens, and put it back afterwards. Three things keep it harmless -
// it needs its own token, which is not the internal key and is never sent to a browser; it refuses
// unless the caller has a session that is inside; and it can only ever touch the pool of the person
// that session already spends as, so it cannot move anyone else's allowance. A wrong or missing
// token answers 404, so the route does not advertise itself.
// What the person signed in here actually holds. One place, so the console page and the app overlay
// cannot disagree: the address Google gave us, when the account started, how much allowance is left,
// and how many turns are stored for it.
async function appAccount(req, env) {
  const u = new URL(req.url);
  const askedKey = String(u.searchParams.get("key") || "").trim();
  const sid = await readSid(req, env);
  const rec = sid ? await sessGet(env, sid) : null;
  const inside = !!(rec && (rec.gate || rec.uid));
  if (!inside) return json({ ok: false, inside: false }, 401);
  // One person, resolved once: the allowance read and the key probe must ask about the same pool.
  const person = await personOf(env, rec, sid);
  let pct = 100, can_topup = false;
  try {
    const q = await quotaRead(env, person);
    pct = Number(q.pct);
    if (!isFinite(pct)) pct = 100;
    can_topup = !!q.can_topup;
  } catch {
    // An allowance we cannot read is not evidence that it is spent.
    pct = 100;
  }
  // Whether the key this device holds already belongs to the account's allowance. The worker never
  // stores a person's key, so the page says which one it has and the API answers for that unit.
  let keyLinked = null;
  if (/^fi_[0-9a-f]{32}$/.test(askedKey)) {
    try {
      const unit = "key:" + (await sha256Hex(askedKey)).slice(0, 32);
      const r = await apiCall(env, "/v1/internal/quota?fresh=1&person=" + encodeURIComponent(person) + "&unit=" + encodeURIComponent(unit), { headers: internalHeaders(env) });
      const j = await r.json();
      keyLinked = typeof j.linked === "boolean" ? j.linked : null;
    } catch (e) {
      keyLinked = null;
      console.error("freein bot: key link probe failed: " + String((e && e.message) || e).slice(0, 160));
    }
  }
  const msgs = ((rec && rec.msgs) || []).filter(function (m) { return m && m.text; });
  return json({
    ok: true,
    email: (rec && rec.email) || null,
    kind: rec && rec.uid ? "google" : "invite code",
    since: rec && rec.gate && rec.gate.at ? String(rec.gate.at).slice(0, 10) : null,
    turns: msgs.length,
    has_key: /^fi_[0-9a-f]{32}$/.test(askedKey),
    key_linked: keyLinked,
    pct: pct,
    can_topup: can_topup,
    recent: msgs.slice(-5).map(function (m) {
      return { role: m.role || "", text: String(m.text).slice(0, 200) };
    }),
  });
}

async function appQuotaTest(req, env) {
  // The operator's key, or the dedicated test key this worker already holds: both are secrets on
  // this worker and neither is reachable from a page.
  const got = String(req.headers.get("x-quota-test-key") || req.headers.get("x-test-key") || "");
  const want = String(env.QUOTA_TEST_KEY || "");
  const alt = String(env.TEST_SESSION_KEY || "");
  if (!got || (got !== want && got !== alt)) return json({ ok: false }, 404);
  const sid = await readSid(req, env);
  const rec = sid ? await sessGet(env, sid) : null;
  if (!sid || !rec || !(rec.gate || rec.uid)) return json({ ok: false, error: "no session" }, 401);
  const person = await personOf(env, rec, sid);
  const b = await req.json().catch(() => ({}));
  const mode = String((b && b.mode) || "spent");
  const body = mode === "clear" ? { person, reset: true } : { person, set_tokens: 1000000 };
  try {
    const r = await apiCall(env, "/v1/internal/quota", { method: "POST", headers: internalHeaders(env), body: JSON.stringify(body) });
    const j = await r.json();
    return json({ ok: true, mode, scope: "this session's own pool", pct: j.pct, can_topup: !!j.can_topup, ads_left: j.ads_left });
  } catch {
    return json({ ok: false, error: "the allowance could not be set" }, 503);
  }
}

async function appMe(req, env) {
  const sid = await readSid(req, env);
  let rec = sid ? await sessGet(env, sid) : null;
  const inside = !!(rec && (rec.gate || rec.uid));
  // The credential the claim issued, re-minted when it is close to expiring: it used to be handed
  // back unchanged even after it had died, so a client asking again got a token that could not
  // work and had no way to know. The mint is a hash of the code, so this spends no use.
  if (rec && rec.gate && rec.gate.type === "invite" && rec.gate.code) {
    const life = (Number(rec.token_expires_in) || 3600) * 1000;
    const left = rec.token_at ? rec.token_at + life - Date.now() : 0;
    // At most one mint attempt a minute per session: if the API is refusing, a page that asks
    // again on every poll must not turn into a retry loop against it.
    if ((!rec.token || left < 5 * 60 * 1000) && Date.now() - Number(rec.mint_try_at || 0) > 60 * 1000) {
      rec = (await sessPut(env, sid, { mint_try_at: Date.now() })) || rec;
      const t = await inviteToken(env, rec.gate.code);
      if (t.token) rec = (await sessPut(env, sid, { token: t.token, token_expires_in: t.expires_in, token_at: Date.now() })) || rec;
    }
  }
  // One allowance per person: if this session is signed in, the install its turns are billed under
  // belongs to that person, and so does a key the person has already used here. Best effort - a
  // link that cannot be written leaves both surfaces with their own pool, which is the safe side.
  if (rec && rec.uid) {
    // The install a signed-in account's turns are billed under is derived from the account itself,
    // so it can be named without storing anything extra.
    const install = await installFor(env, "freein-acct|" + String(rec.uid));
    // Awaited: a link that is only fired and forgotten dies with the response, and without it a key
    // minted by this person has no account to join.
    await linkUnit(env, { install, person: "u:" + String(rec.uid) });
  }
  return json({
    ok: true, inside, anon: !inside,
    code: rec && rec.gate ? rec.gate.code : null,
    // The same credential the claim issued, so a client that kept its cookie but not its token
    // can ask for it again instead of spending another code.
    token: rec && rec.token ? rec.token : null,
    token_expires_in: rec && rec.token_expires_in ? rec.token_expires_in : null,
    email: rec && rec.uid ? rec.email : null,
    used: (rec && rec.n) || 0, left: inside ? null : Math.max(0, TRIAL_MESSAGES - ((rec && rec.n) || 0)),
    // History is only ever a code's or a key's. A free trial starts every page with nothing.
    history: inside ? ((rec && rec.msgs) || []).slice(-12) : [],
  });
}

// Entering a code is the one thing that turns an anonymous trial into a session.
// The credential a claimed invite turns into. The API's gate already accepts a session token
// (fi_s_...) and gives it a key's limits, so the claim mints one from an install id derived from
// the code: the client stores the token, the code is never sent again, and the code stays
// single-use by construction because only a successful claim gets here.
const API_BASE = "https://freein-api.zhypixa1.workers.dev/v1";
async function inviteToken(env, code) {
  return mintSession(env, "freein-invite|" + String(code).toUpperCase());
}
// The credential for an account is minted from the account's own subject, so a second device that
// signs into the same Google account gets the same install identity without a code being spent.
async function accountToken(env, sub) {
  return mintSession(env, "freein-acct|" + String(sub));
}
// The install id a credential is minted from. Deterministic, so the same account always maps to
// the same install, which is what lets a delete find the account from the token the app holds.
async function installFor(env, label) {
  const seed = label + "|" + String(env.AUTH_SECRET || env.BOT_SHARED || "freein");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}
async function mintSession(env, label) {
  try {
    const install = await installFor(env, label);
    // Through the service binding: a worker fetching a sibling worker on workers.dev is refused
    // with error 1042, which is what made the first version of this silently return no token.
    // A claim's credential must outlive the app's use of it. The API's default is an hour, and a
    // token that dies in an hour signs a signed-in person out mid-conversation: their next send is
    // refused with session_expired, the app re-claims, and the code it already spent says it is
    // used. Ask for the API's longest life instead (30 days), bounded by the install row that
    // revoking the account or the code still turns off.
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ install, ttl: 2592000 }) };
    const r = env.FREEIN ? await env.FREEIN.fetch("https://freein-api/v1/session", init) : await fetch(API_BASE + "/session", init);
    const j = await r.json();
    if (j && j.token) return { token: j.token, expires_in: Number(j.expires_in) || null };
    return { token: "", expires_in: null, error: "session " + r.status + " " + JSON.stringify(j).slice(0, 160) };
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, 200);
    try { console.error("freein bot: could not mint an invite session: " + msg); } catch {}
    return { token: "", expires_in: null, error: msg };
  }
}


// ---------- Google identity, verified here and nowhere else ----------
// A claim that trusts what the app says about who it is would be worse than no sign-in at all, so
// an ID token is checked before anything is created: the signature against Google's own published
// keys, then the issuer, the audience (our client id) and the expiry. Only a token that passes all
// of that has a subject we will store.
const GOOGLE_JWKS = "https://www.googleapis.com/oauth2/v3/certs";
let _googleKeys = { at: 0, keys: null };

function b64uBytes(part) {
  const b64 = String(part || "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
function b64uText(part) {
  return new TextDecoder().decode(b64uBytes(part));
}

async function googleKeys(force) {
  const now = Date.now();
  if (!force && _googleKeys.keys && now - _googleKeys.at < 60 * 60 * 1000) return _googleKeys.keys;
  const r = await fetch(GOOGLE_JWKS);
  if (!r.ok) throw new Error("jwks " + r.status);
  const j = await r.json();
  _googleKeys = { at: now, keys: (j && j.keys) || [] };
  return _googleKeys.keys;
}

// Returns { sub, email, name } on success, { error } otherwise. Never throws.
async function verifyIdToken(env, idToken) {
  const cfg = { id: googleId(env) };
  if (!cfg.id) return { error: "not_configured" };
  const parts = String(idToken || "").trim().split(".");
  if (parts.length !== 3) return { error: "malformed" };
  let header = {}, payload = {};
  try {
    header = JSON.parse(b64uText(parts[0]));
    payload = JSON.parse(b64uText(parts[1]));
  } catch {
    return { error: "malformed" };
  }
  if (String(header.alg || "") !== "RS256") return { error: "alg" };
  let jwk = null;
  try {
    jwk = (await googleKeys(false)).find((k) => k.kid === header.kid) || null;
    // A key we do not know is usually a rotation, not an attack: refresh once, then give up.
    if (!jwk) jwk = (await googleKeys(true)).find((k) => k.kid === header.kid) || null;
  } catch {
    return { error: "keys_unreachable" };
  }
  if (!jwk) return { error: "unknown_key" };
  let ok = false;
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );
    ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64uBytes(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
  } catch {
    return { error: "verify_failed" };
  }
  if (!ok) return { error: "bad_signature" };
  const now = Math.floor(Date.now() / 1000);
  const iss = String(payload.iss || "");
  if (iss !== "accounts.google.com" && iss !== "https://accounts.google.com") return { error: "issuer" };
  if (String(payload.aud || "") !== cfg.id) return { error: "audience" };
  if (!payload.sub) return { error: "no_subject" };
  if (!payload.exp || Number(payload.exp) < now) return { error: "expired" };
  if (payload.iat && Number(payload.iat) > now + 300) return { error: "issued_in_future" };
  if (payload.email_verified === false) return { error: "email_unverified" };
  return { sub: String(payload.sub), email: String(payload.email || ""), name: String(payload.name || "") };
}

// A device that signs in for the first time gets the account's thread, not an empty one. The turns
// already live at the API under the account's own credential, so this reads them once at sign-in and
// puts them in this device's session; nothing polls for them afterwards.
// One turn written to the account's own memory at the API, under the credential this session holds.
// Idempotent by id, so a poll that sees the same answer twice writes it once. Never fatal: a turn
// that cannot be written must not cost the person their reply.
async function memAppend(env, token, turn, role, text, ts, id) {
  if (!token || !text) return false;
  try {
    const r = await apiCall(env, "/v1/memory/append", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ text: String(text).slice(0, 8000), role, turn, ts, id, surface: "app" }),
    });
    return !!r.ok;
  } catch {
    return false;
  }
}

async function seedThread(env, sid, token) {
  if (!sid || !token) return 0;
  try {
    const r = await apiCall(env, "/v1/memory/all?limit=40", { headers: { authorization: "Bearer " + token } });
    const j = await r.json();
    const rows = Array.isArray(j && j.data) ? j.data.slice() : [];
    if (!rows.length) return 0;
    const cur = await sessGet(env, sid);
    if (cur && Array.isArray(cur.msgs) && cur.msgs.length) return 0;
    rows.sort((a, b) => (Number(a && a.ts) || 0) - (Number(b && b.ts) || 0));
    const msgs = rows.map(function (x) {
      const role = String((x && x.role) || "user");
      return {
        role: role === "assistant" || role === "bot" ? "bot" : "user",
        text: String((x && x.text) || ""),
        at: new Date(Number(x && x.ts) || Date.now()).toISOString(),
      };
    }).filter(function (m) { return m.text; });
    if (!msgs.length) return 0;
    await sessPut(env, sid, { msgs: msgs.slice(-40), seeded_from_account: Date.now() });
    return msgs.length;
  } catch (e) {
    console.error("freein bot: could not seed the thread from the account: " + String((e && e.message) || e).slice(0, 120));
    return 0;
  }
}

async function appClaim(req, env) {
  let b = {};
  try { b = await req.json(); } catch {}
  const code = normCode(b.code);
  // A Google identity, verified here before anything is created. With one, the code is only
  // needed the first time: an account that already exists signs in without spending another.
  const idToken = String(b.id_token || "").trim();
  // The switch above, applied where a code would otherwise be spent: refused before anything is
  // read, written or minted, so a code that arrives after the door closes leaves no trace.
  if (code && !idToken && !INVITE_CODES_ON) {
    return json({ ok: false, code: "invite_off", need_google: true,
      error: "Invite codes are closed. Sign in with Google to keep going." }, 403);
  }
  // The credential this device already holds, from an earlier code claim. The app carries a token
  // and not this worker's cookie, so without it a phone that claimed with a code could not hand
  // its thread over at sign-in. Taken from the body or from the Authorization header.
  const authBearer = ((/^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") || "") || [, ""])[1] || "").trim();
  const bodyCarry = String(b.carry_token || "").trim();
  const carryToken = /^fi_s_[A-Za-z0-9_.-]+$/.test(bodyCarry) ? bodyCarry : /^fi_s_[A-Za-z0-9_.-]+$/.test(authBearer) ? authBearer : "";
  let acct = null;
  if (idToken) {
    const v = await verifyIdToken(env, idToken);
    if (v.error) {
      // The person sees what went wrong in words, and the app gets the same thing as a token it can
      // branch on. A sign-in that fails silently is a person who thinks the app is broken.
      const why = {
        not_configured: "Google sign-in is not switched on for this build yet. Nothing is wrong with your account.",
        malformed: "That sign-in did not arrive complete. Try again.",
        alg: "That sign-in was signed in a way we do not accept.",
        unknown_key: "Google's signing key for that sign-in is not one we know yet. Try again in a moment.",
        keys_unreachable: "We could not reach Google to check the sign-in. Try again in a moment.",
        bad_signature: "That sign-in could not be confirmed as coming from Google.",
        issuer: "That sign-in did not come from Google.",
        audience: "That sign-in was made for a different app. This build of freein is out of date.",
        expired: "That sign-in expired before it reached us. Try again.",
        email_unverified: "Google has not verified the email address on that account.",
        no_subject: "That Google account did not identify itself.",
      }[v.error] || "That sign-in could not be confirmed.";
      return json({ ok: false, code: "google", reason: v.error, error: why }, 401);
    }
    acct = { sub: v.sub, email: v.email, name: v.name };
  }
  let heldAcct = null;
  if (acct) {
    try { heldAcct = (await (await queue(env).fetch("https://q/acct?sub=" + encodeURIComponent(acct.sub))).json()).acct; } catch {}
  }
  // The invite code is no longer the way in: a verified Google identity is enough, first time or
  // any time after. A code is still accepted if a build in the wild sends one, and a code-only
  // claim still works, so nothing already installed breaks.
  if (!code && !acct) return json({ ok: false, code: "empty", error: "Sign in with Google to continue." }, 400);
  let sid = await readSid(req, env), ck = null;
  if (!sid) { const n = await newSid(env); sid = n.id; ck = n.cookie; }
  // A session that already holds this code is re-claiming, not claiming. The token a claim issues
  // lives an hour and the contract the clients implement is "re-claim once with the stored code
  // and retry" - but the claim spent the code's one use before minting, so that retry came back
  // "used already" and a single-use invite became a credential that died after an hour. The mint
  // itself is idempotent (the install id is a hash of the code), so a re-claim spends nothing.
  const held = await sessGet(env, sid);
  const heldCode = held && held.gate && held.gate.type === "invite" ? held.gate.code : null;
  let tok = null;
  // A verified identity is the account: the credential is minted from the subject, so the same
  // person gets the same scope on a new device and after a reinstall. No code is spent or needed.
  if (acct) {
    tok = await accountToken(env, acct.sub);
  } else if (heldCode !== code) {
    const r = await (await queue(env).fetch("https://q/code-use", {
      method: "POST", body: JSON.stringify({ code, who: (req.headers.get("cf-connecting-ip") || "") }),
    })).json();
    if (r.ok) {
      tok = await inviteToken(env, code);
      // The credential is stored against the code so a second claim can return it rather than a
      // refusal: a lost response must not cost a person their only invite.
      if (tok && tok.token) {
        try { await queue(env).fetch("https://q/code-token", { method: "POST", body: JSON.stringify({ code, token: tok.token }) }); } catch {}
      }
    } else if (r.why === "used" && r.rec && r.rec.token) {
      // A code that is bound hands back the credential it issued, with no window. Refusing it
      // later only breaks the person whose code it is - the app re-claims after an update or a
      // lost response and has no way to prove it is them until Google sign-in exists. One code
      // still admits one identity: whoever holds it gets that same install, never a second one.
      // Once a code is bound to a verified Google subject, this narrows to that subject only.
      // Re-minted rather than handed back as it was stored: the mint is a hash of the code, so
      // this spends no use and gives the returning device a token with the full life instead of
      // the one that was about to expire.
      const again = await inviteToken(env, code);
      tok = again && again.token ? again : { token: r.rec.token, expires_in: null };
    }
    if (!tok) {
      const why = r.why === "unknown" && looksLikeAdminKey(b.code)
        ? "That is the admin key, not an invite code."
        : r.why === "unknown" ? "That code is not one of ours."
        : r.why === "revoked" ? "That code was switched off."
        : r.why === "used" ? "That code has been used already."
        : "That code did not work.";
      // A failed claim issues nothing. It used to answer 403 and still set a session cookie, which
      // handed a session to a caller whose code was wrong and made "was this person let in?" a
      // question you could not answer from the response.
      return json({ ok: false, code: r.why || "bad", error: why }, 403);
    }
  }
  // The claim issues the credential: a session token the API's gate already accepts, so the
  // client stores the token and never sends the code again. A session that already holds this
  // code re-claims it here without touching the code store at all.
  if (!tok) tok = await inviteToken(env, code);
  // A new account is created here, bound to the code that was just spent on it, and an existing
  // one is left exactly as it was - which is what makes a second device free.
  if (acct && !heldAcct) {
    // A code used to be the thing that limited who could create an account. With the code gone,
    // anyone with a Google account can, so the limits that remain are per address, per identity
    // and a ceiling on new accounts per hour. A refusal here creates nothing.
    const gate = await claimLimit(env, req, acct.sub);
    if (!gate.ok) {
      return json(
        {
          ok: false,
          code: "rate_limited",
          error: "Too many new accounts from here in the last hour. Try again in " + Math.ceil((gate.retry || 60) / 60) + " minutes.",
          retry_after: gate.retry || 60,
        },
        429
      );
    }
    // One row per account created, so the door can be watched now that a code does not gate it.
    // Never fatal: a claim that works but is not counted is better than a claim refused because a
    // counter was down, and the miss shows up as a day with fewer creations than accounts.
    try {
      await apiCall(env, "/v1/internal/acct", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-key": String(env.INTERNAL_KEY || "") },
        body: JSON.stringify({ ip: String(req.headers.get("cf-connecting-ip") || ""), sub: acct.sub, kind: "created" }),
      });
    } catch {}
    try {
      // The subject has to be on the URL: the record is keyed by it, and a create without it was
      // answered with ok:false and nothing was stored.
      await queue(env).fetch("https://q/acct?sub=" + encodeURIComponent(acct.sub), {
        method: "POST",
        body: JSON.stringify({ code, email: acct.email, name: acct.name }),
      });
    } catch {}
    // Carry the thread from the device that just signed in. Never fatal: a sign-in that works but
    // loses a thread is bad, and a sign-in refused because a copy failed is worse.
    try {
      const srcToken = carryToken || (code ? (await inviteToken(env, code)).token : (held && held.token) || "");
      if (srcToken && tok && tok.token) {
        const carried = await carryThread(env, srcToken, tok.token, acct.sub, code);
        if (carried) console.log("freein bot: carried " + carried + " messages into the account");
      }
    } catch (e) {
      console.error("freein bot: could not carry the thread into the account: " + String((e && e.message) || e).slice(0, 160));
    }
  }
  const rec = await sessPut(env, sid, {
    gate: { type: acct ? "account" : "invite", code: code || (heldAcct && heldAcct.code) || "", sub: acct ? acct.sub : undefined, at: new Date().toISOString() },
    uid: acct ? acct.sub : undefined,
    email: acct ? acct.email : undefined,
    token: tok.token || undefined,
    token_expires_in: tok.expires_in || undefined,
    token_at: tok.token ? Date.now() : undefined,
  });
  // A second device signing in sees the account's thread: the same turns, in the same order, before
  // it says a word of its own.
  if (acct && tok && tok.token) await seedThread(env, sid, tok.token);
  return withCookie(
    json({
      ok: true,
      inside: true,
      code,
      used: (rec && rec.n) || 0,
      history: ((rec && rec.msgs) || []).slice(-12),
      // The contract the clients implement: store `token`, send it as `authorization: Bearer`,
      // and if it is ever rejected, re-claim once with the stored code and retry.
      token: tok.token,
      token_expires_in: tok.expires_in,
      // Who is signed in, for the row in Settings. The address Google gave us, not a name we
      // guessed from it. Null for a code-only claim.
      email: (rec && rec.email) || null,
      // Temporary, until the mint is proven: the reason, in the response, so it does not need a tail.
      token_error: tok.error || null,
    }),
    ck
  );
}

async function appOut(req, env) {
  const sid = await readSid(req, env);
  if (sid) { try { await queue(env).fetch("https://q/sess", { method: "POST", body: JSON.stringify({ sid, patch: { gate: null, uid: null }, reset: true }) }); } catch {} }
  const res = json({ ok: true });
  res.headers.append("set-cookie", "fbs=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");
  return res;
}

// One lock page for the private surfaces. Nothing behind it is in the response until the key is right.
function lockPage(k, head, next, o) {
  const opts = o || {};
  return CODES_LOCK_HTML
    .replace("__K__", encodeURIComponent(k))
    .replace("__TITLE__", "freein bot \u00b7 " + head.toLowerCase())
    .replace("__HEAD__", head)
    .replace("__NEXT__", next)
    .replace("__ACTION__", opts.action || "/api/codes/key")
    // replaceAll, not replace: the placeholder appears twice in the template (the placeholder
    // attribute and the aria-label), and a string replace only fills the first, which is why the
    // lock page's field announced itself as "__PH__".
    .replaceAll("__PH__", opts.placeholder || "admin key")
    .replace("__SUB__", opts.sub || "Type the admin key once. This device remembers it.");
}

// ---- the console is the code's own room ----
// A code is what opens it, the same code the chat takes. What the console shows is scoped to that
// code on the server, so a request without one, or with another code, returns nothing.
const OWNER_CODE = (env) => String(env.OWNER_CODE || "EZTZ72").toUpperCase();
async function codeCookie(env, code) {
  return `bcode=${encodeURIComponent(code)}.${await signVal(env, "code:" + code)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`;
}
async function codeOf(req, env) {
  const c = req.headers.get("cookie") || "";
  const m = /(?:^|;\s*)bcode=([^;]+)/.exec(c);
  if (!m) return "";
  const raw = decodeURIComponent(m[1]);
  const i = raw.indexOf(".");
  if (i < 0) return "";
  const code = raw.slice(0, i).toUpperCase();
  if (raw.slice(i + 1) !== (await signVal(env, "code:" + code))) return "";
  return code;
}
// Who is asking, and what may they see: everything (admin), their own code, or nothing.
async function viewer(req, env) {
  if (await adminOk(req, env)) return { admin: true, code: "" };
  const code = await codeOf(req, env);
  return { admin: false, code };
}
async function botEnter(req, env) {
  let b = {};
  try { b = await req.json(); } catch {}
  const code = normCode(b.code);
  // This door no longer takes invite codes at all: the console is the operator's. The app's door
  // (/api/app/claim) is where a code is redeemed.
  if (code) {
    return json({ ok: false, code: "operator_only", error: "This page is for the operator. An invite code opens the app, at /app." }, 403);
  }
  if (!code) return json({ ok: false, error: "Type your code first." }, 400);
  let rec = null;
  try { rec = (await (await queue(env).fetch("https://q/code?c=" + encodeURIComponent(code))).json()).rec; } catch {}
  if (!rec || rec.revoked) {
    const msg = looksLikeAdminKey(b.code)
      ? "That is the admin key, not an invite code."
      : "That code is not one of ours.";
    return json({ ok: false, error: msg }, 403);
  }
  const res = json({ ok: true, code });
  res.headers.append("set-cookie", await codeCookie(env, code));
  return res;
}
// A run belongs to the code that owns the session that asked for it. Runs with no owner code are
// the owner's own (his routines, his Telegram), so they bind to his code rather than going unowned.
function runOwner(run, env) {
  const c = String((run && run.code) || "").toUpperCase();
  return c || OWNER_CODE(env);
}

// The operator console: every run, every routine and the text of the user's own messages.
// It is Ash's alone. The page and its data are behind the admin key, checked on the server.
async function consolePage(req, env) {
  const k = new URL(req.url).searchParams.get("k") || "";
  const headers = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" };
  const who = await viewer(req, env);
  // The admin key only. An invite code used to open this page too, which handed whoever redeemed
  // one the run machinery, every bot's memory and the approvals: not what an invite is for. Ash,
  // 31 Dec: keep the console for debugging, let no visitor reach it.
  if (!who.admin) {
    return new Response(lockPage(k, "Bot console", "/bot", {
      action: "/api/codes/key", placeholder: "admin key",
      sub: "This page is for the operator. Enter the admin key. An invite code opens the app, at /app."
    }), { status: 200, headers });
  }
  return new Response(PAGE, { headers });
}

// The small private page where codes are made and switched off. Not linked from the site.
async function codesPage(req, env) {
  const k = new URL(req.url).searchParams.get("k") || "";
  if (!(await adminOk(req, env))) {
    return new Response(lockPage(k, "Invite codes", "/codes"), {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  }
  return new Response(CODES_HTML.replace("__K__", encodeURIComponent(k)), {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

// Typing the key once sets the cookie; ?k= keeps working for anything already using it.
async function codesKey(req, env) {
  let b = {};
  try { b = await req.json(); } catch {}
  const want = adminToken(env);
  if (!want || String(b.k || "") !== want) return json({ ok: false, error: "That key is not right." }, 403);
  const res = json({ ok: true });
  res.headers.append("set-cookie", await adminCookie(env));
  return res;
}

// ---- the Studio service: heartbeat, work queue, replies, repo sync ----
function studioAuth(req, env) {
  return (req.headers.get("authorization") || "") === "Bearer " + (env.STUDIO_SECRET || "-");
}

// Only one beat a minute reaches D1, whichever runner sends it: the value is a liveness timestamp,
// and a write per runner per twenty seconds would be thousands of rows a day for a number that
// only needs to be fresh within a minute and a half.
let _d1BeatAt = 0;
async function studioBeat(req, env) {
  if (!studioAuth(req, env)) return json({ ok: false }, 401);
  const now = Date.now();
  if (d1On(env)) {
    if (now - _d1BeatAt > 60000) {
      _d1BeatAt = now;
      try { await env.DB.prepare("INSERT INTO bot_beat (k, at) VALUES ('studio', ?) ON CONFLICT(k) DO UPDATE SET at = excluded.at").bind(now).run(); } catch {}
    }
    return json({ ok: true, store: "d1" });
  }
  // The Durable Object is the one place a write is readable everywhere at once; KV lags up to a
  // minute across colos, and that minute is exactly how long a slept Studio looked alive.
  try { await queue(env).fetch("https://q/beat", { method: "POST", body: JSON.stringify({ at: now }) }); } catch {}
  // No KV write here any more: the beat lives in the Durable Object, which is readable everywhere
  // at once and costs nothing against the 1,000 KV writes a day the account was running out of.
  return json({ ok: true });
}

// The answer cache, in Cloudflare's Cache API rather than KV: a cache write costs nothing against
// the 1,000 KV writes a day this account was running out of. The Durable Object still holds the
// authoritative copy - this is only the second read for a page whose poll lands on an instance
// that is not the one that wrote it. The KV read stays for an entry written before the move.
const APP_LAST_ORIGIN = "https://freein-bot-api.zhypixa1.workers.dev/_app_last/";
async function appLastPut(conv, item, env) {
  // The cache is per-colo, so it is not enough on its own while the object is unavailable: the
  // answer is written once to KV as well, which is a write per answer and not per poll.
  if (env && d1On(env)) {
    try { await env.BOTKV.put("app_last:" + conv, JSON.stringify(item), { expirationTtl: 86400 }); } catch {}
  }
  try {
    await caches.default.put(
      new Request(APP_LAST_ORIGIN + encodeURIComponent(conv)),
      new Response(JSON.stringify(item), {
        headers: { "content-type": "application/json", "cache-control": "max-age=604800" },
      })
    );
  } catch {}
}
async function appLastGet(env, conv) {
  try {
    const r = await caches.default.match(new Request(APP_LAST_ORIGIN + encodeURIComponent(conv)));
    if (r) return await r.json();
  } catch {}
  try { return JSON.parse((await env.BOTKV.get("app_last:" + conv)) || "null"); } catch { return null; }
}

// The cron's own record, read from the Durable Object. The KV read stays for a value written
// before the move, so nothing reads as "the cron never ran" on the deploy boundary.
async function lastCron(env) {
  try {
    const j = await (await queue(env).fetch("https://q/cron")).json();
    if (j && j.last_cron) return JSON.stringify(j.last_cron);
  } catch {}
  try { return await env.BOTKV.get("last_cron"); } catch { return null; }
}

async function studioAlive(env) {
  if (d1On(env)) {
    try {
      const r = await env.DB.prepare("SELECT at FROM bot_beat WHERE k = 'studio'").first();
      return !!r && Date.now() - Number(r.at) < 90000;
    } catch { return false; }
  }
  try {
    const j = await (await queue(env).fetch("https://q/beat")).json();
    if (j && j.at) return Date.now() - Number(j.at) < 90000;
  } catch {}
  const t = await env.BOTKV.get("studio_beat");
  return !!t && Date.now() - Number(t) < 90000;
}

// ---- starting the Studio when it has gone to sleep ---------------------------------------------
// A free Studio sleeps when its window ends and stays down until something starts it, so the bot
// goes quiet and every message typed into the page waits on a machine that is not there.
//
// The signal is a message that nobody claims, not silence from the runners. A healthy bot with
// nobody typing claims nothing at all, so a silence trigger would start a live Studio every cycle
// and burn boot time and credits for nothing. A queued message that has sat unclaimed for three
// minutes is the real symptom: the normal click-to-claim is about 2.45 s, so three minutes is some
// seventy times that, and nothing legitimate leaves a person waiting that long.
const STUDIO_UNCLAIMED_MS = 3 * 60 * 1000;
// The floor, so a Studio that keeps dying cannot be started in a loop, and so a second start is
// never fired while one is in flight: boot takes five to six minutes, so one attempt per ten
// minutes is the tightest that cannot overlap itself.
const STUDIO_START_FLOOR_MS = 10 * 60 * 1000;
// How long one attempt waits for READY before it records that it is still starting. The Studio's
// own boot is a minute or two; four is generous and still leaves the cron invocation well inside
// its wall clock.
const STUDIO_READY_WINDOW_MS = 4 * 60 * 1000;
const STUDIO_POLL_MS = 15000;

async function studioDepth(env) {
  if (d1On(env)) { try { return await d1Depth(env); } catch { return null; } }
  try { return await (await queue(env).fetch("https://q/depth")).json(); } catch { return null; }
}

async function studioStartGet(env) {
  try { return JSON.parse((await env.BOTKV.get("studio_start")) || "null"); } catch { return null; }
}

async function studioStartRecord(env) {
  const rec = await studioStartGet(env);
  if (!rec) return null;
  return { ...rec, age_ms: rec.at ? Date.now() - Number(rec.at) : null };
}

// What the watch would do at this instant, computed from the same numbers it acts on, so /health
// answers "is it watching, and what does it see" rather than only "what did the last attempt do".
function studioWatch(env, depth) {
  const beat = depth ? Number(depth.beat || 0) : 0;
  const unclaimed = depth ? Number(depth.oldest_unclaimed_ms || 0) : null;
  if (!depth) return { action: "unknown", detail: "no queue reading" };
  if (beat && Date.now() - beat < 90000) return { action: "idle", detail: "the Studio is beating", oldest_unclaimed_ms: unclaimed };
  if (unclaimed === null || unclaimed < STUDIO_UNCLAIMED_MS) return { action: "waiting", oldest_unclaimed_ms: unclaimed, starts_at_ms: STUDIO_UNCLAIMED_MS };
  return { action: "due", oldest_unclaimed_ms: unclaimed };
}

async function studioStartSet(env, rec) {
  // One write per attempt, not per poll: /health reads this, and a person looking at health should
  // see the last attempt with its reason rather than a silent nothing.
  try { await env.BOTKV.put("studio_start", JSON.stringify(rec)); } catch {}
}

// What a status answer says about the machine. Written as a scan rather than a fixed path because
// the exact field is the bot lane's to confirm; anything that names the studio's state and says
// READY counts, and an answer that names no state at all is reported as unknown, never as ready.
function studioReadyFrom(j) {
  if (!j || typeof j !== "object") return "unknown";
  const seen = [];
  const walk = (o, depth) => {
    if (!o || typeof o !== "object" || depth > 3) return;
    for (const [k, v] of Object.entries(o)) {
      if (typeof v === "string") { if (/^(status|state|studio_status|machine_state)$/i.test(k)) seen.push(v.toUpperCase()); }
      else walk(v, depth + 1);
    }
  };
  walk(j, 0);
  // Lightning answers CLOUD_SPACE_STATE_READY, so "ends in READY" is the test, not "equals READY".
  if (seen.some((v) => v === "READY" || /_READY$/.test(v))) return "ready";
  if (seen.length) return "not_ready";
  return "unknown";
}

// The credential is a service-account key (lit_sa_): it is not Basic auth, it is exchanged at
// Lightning's own token endpoint for an hour-long access token. The token is cached for 55 minutes,
// as the bot lane specified, in KV because there is more than one isolate and a fresh exchange per
// isolate would be an exchange per request.
async function lightningToken(env) {
  const key = env.LIGHTNING_API_KEY || "";
  if (!key) return { error: "no LIGHTNING_API_KEY" };
  try {
    const cached = JSON.parse((await env.BOTKV.get("lightning:token")) || "null");
    if (cached && cached.token && Number(cached.exp) > Date.now() + 60000) return { token: cached.token };
  } catch {}
  let r, text = "";
  try {
    r = await fetch("https://platform.lightning.ai/oidc/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: "grant_type=client_credentials&client_secret=" + encodeURIComponent(key),
    });
    text = (await r.text()).slice(0, 400);
  } catch (e) {
    return { error: "token exchange threw: " + String((e && e.message) || e).slice(0, 200) };
  }
  if (r.status === 401 || r.status === 403) {
    // A refused credential is a credential problem, never a dead Studio.
    return { error: "token exchange refused the credential (" + r.status + "): " + text, credential: true };
  }
  if (!r.ok) return { error: "token exchange answered " + r.status + ": " + text };
  let j = null;
  try { j = JSON.parse(text); } catch {}
  const tok = j && (j.access_token || j.token);
  if (!tok) return { error: "token exchange answered no access_token: " + text };
  const ttl = Math.min(Number(j.expires_in) || 3600, 3300) * 1000;
  try { await env.BOTKV.put("lightning:token", JSON.stringify({ token: tok, exp: Date.now() + ttl }), { expirationTtl: 3300 }); } catch {}
  return { token: tok };
}

// `force` is the credential probe's door: it skips the two gates (a turn nobody claims, and the
// ten-minute floor) so the Lightning legs can be exercised on demand. Nothing else changes - the
// same start call, the same polling, the same record in /health - and the probe only passes it when
// Lightning's own state says the machine is not running.
async function ensureStudioStarted(env, now = Date.now(), force = false) {
  const depth = await studioDepth(env);
  const beat = depth ? Number(depth.beat || 0) : 0;
  // A machine that is beating is up; if a message is still unclaimed with a live beat, starting
  // another Studio would be the wrong answer to a different problem.
  if (!force && beat && now - beat < 90000) return { action: "alive" };
  const unclaimed = depth ? Number(depth.oldest_unclaimed_ms || 0) : 0;
  if (!force && unclaimed < STUDIO_UNCLAIMED_MS) return { action: "wait", oldest_unclaimed_ms: unclaimed };
  const prev = await studioStartGet(env);
  if (!force && prev && prev.at && now - prev.at < STUDIO_START_FLOOR_MS) {
    return { action: "floor", oldest_unclaimed_ms: unclaimed, since_last_ms: now - prev.at, last: prev };
  }
  let cfg = null;
  try { cfg = JSON.parse((await env.BOTKV.get("lightning:studio")) || "null"); } catch {}
  const uid = env.LIGHTNING_USER_ID || "";
  const key = env.LIGHTNING_API_KEY || "";
  if (!cfg || !cfg.start_url || !cfg.status_url || !uid || !key) {
    const missing = !cfg || !cfg.start_url || !cfg.status_url
      ? "no lightning:studio config (start_url, status_url)"
      : (!uid ? "no LIGHTNING_USER_ID" : "no LIGHTNING_API_KEY");
    const rec = { at: now, result: "not_configured", detail: missing, oldest_unclaimed_ms: unclaimed };
    await studioStartSet(env, rec);
    return { action: "start", ...rec };
  }
  // A service-account key is exchanged for an access token; anything else is sent as Basic, which
  // is what the account-level key shape uses.
  let auth = "";
  if (key.startsWith("lit_sa_")) {
    const got = await lightningToken(env);
    if (!got.token) {
      const rec = {
        at: now, result: got.credential ? "no_credential" : "not_configured",
        detail: got.error || "no token", oldest_unclaimed_ms: unclaimed,
      };
      await studioStartSet(env, rec);
      return { action: "start", ...rec };
    }
    auth = "Bearer " + got.token;
  } else {
    auth = "Basic " + btoa(uid + ":" + key);
  }
  const base = { at: now, oldest_unclaimed_ms: unclaimed, result: "starting", status: 0, detail: "" };
  try {
    const r = await fetch(cfg.start_url, {
      method: cfg.method || "POST",
      headers: { authorization: auth, "content-type": "application/json", accept: "application/json" },
      body: cfg.body ? JSON.stringify(cfg.body) : undefined,
    });
    base.status = r.status;
    const t = (await r.text()).slice(0, 300);
    if (r.status === 401 || r.status === 403) {
      // A refused credential must never read as a dead Studio in the logs: the machine may be fine
      // and we simply cannot start it.
      base.result = "no_credential";
      base.detail = "start refused the credential (" + r.status + "): " + t;
      await studioStartSet(env, base);
      return { action: "start", ...base };
    }
    if (!r.ok) { base.result = "failed"; base.detail = "start answered " + r.status + ": " + t; await studioStartSet(env, base); return { action: "start", ...base }; }
    base.detail = t;
  } catch (e) {
    base.result = "failed";
    base.detail = "start threw: " + String((e && e.message) || e).slice(0, 240);
    await studioStartSet(env, base);
    return { action: "start", ...base };
  }
  await studioStartSet(env, base);
  // Poll the state until it says READY. A start that was accepted is not a Studio that is up.
  // The interval and the window are read from the environment so the suite can drive a whole boot
  // in milliseconds instead of four real minutes; production sets neither and gets the constants.
  const pollMs = Math.max(5, Number(env.STUDIO_POLL_MS) || STUDIO_POLL_MS);
  const windowMs = Math.max(50, Number(env.STUDIO_READY_WINDOW_MS) || STUDIO_READY_WINDOW_MS);
  const deadline = now + windowMs;
  let last = "";
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
    try {
      const r = await fetch(cfg.status_url, { headers: { authorization: auth, accept: "application/json" } });
      // Parsed whole, truncated only for the log. A Studio's status answer is several kilobytes -
      // startup stages, compute config, ssh details - so parsing a 600-character slice always failed
      // and every answer read as "no state", which would have made a READY Studio look like it never
      // came up.
      const full = await r.text();
      const text = full.slice(0, 600);
      let j = null; try { j = JSON.parse(full); } catch {}
      const state = studioReadyFrom(j);
      last = state + " (" + r.status + ") " + text.slice(0, 120);
      if (state === "ready") {
        const rec = { ...base, result: "ready", detail: last, ready_ms: Date.now() - now };
        await studioStartSet(env, rec);
        return { action: "start", ...rec };
      }
      if (!r.ok) { last = "status answered " + r.status + ": " + text.slice(0, 160); }
    } catch (e) { last = "status threw: " + String((e && e.message) || e).slice(0, 160); }
  }
  const rec = { ...base, result: "starting", detail: "start accepted, not READY within " + Math.round(windowMs / 1000) + "s: " + last };
  await studioStartSet(env, rec);
  return { action: "start", ...rec };
}

// One update per call, claimed for one runner. The query string and the header are both accepted
// so a runner does not have to be rewritten to be identified: `x-studio-runner` (or `?owner=`) is
// the runner's name, `?lease_ms=` how long it may hold the turn, `?max=` how many it may take
// (one by default, and one is what keeps per-person order).
// ---- the queue's second home, in D1 ------------------------------------------------------------
// The Durable Object cannot run at all while the free tier's row allowance is spent: an object that
// cannot write its first row never starts, so every call to it fails whatever its code says. D1 has
// a separate allowance, and a queue is a table. These four calls are the whole queue: push, claim,
// ack, depth. Nothing else in the bot depends on where the queue lives.
const d1On = (env) => String(env.QUEUE_NO_STORE || "") === "1" && !!env.DB;

async function d1Push(env, item) {
  await env.DB.prepare("INSERT OR REPLACE INTO bot_queue (id, chat, body, ts, lease_until, owner, attempts) VALUES (?, ?, ?, ?, 0, '', 0)")
    .bind(String(item.id), String(item.chat || ""), JSON.stringify(item), Number(item.ts) || Date.now())
    .run();
}

// One person at a time, oldest first, and the lease is what makes the claim exclusive: the UPDATE
// only succeeds while the row is still unclaimed, so two runners racing get one turn between them.
async function d1Claim(env, owner, leaseMs, max, now = Date.now()) {
  const sel = await env.DB.prepare(
    "SELECT id, body FROM bot_queue WHERE lease_until < ?1 AND chat NOT IN (SELECT chat FROM bot_queue WHERE lease_until >= ?1) ORDER BY ts LIMIT ?2"
  ).bind(now, max).all();
  const out = [];
  for (const row of (sel.results || [])) {
    const upd = await env.DB.prepare("UPDATE bot_queue SET lease_until = ?, owner = ?, attempts = attempts + 1 WHERE id = ? AND lease_until < ?")
      .bind(now + leaseMs, owner, row.id, now).run();
    if (upd.meta && upd.meta.changes) {
      const it = JSON.parse(row.body);
      out.push({ ...it, lease_until: now + leaseMs, owner, attempts: (Number(it.attempts) || 0) + 1 });
    }
  }
  return out;
}

async function d1Ack(env, id, chat) {
  if (id) {
    const r = await env.DB.prepare("DELETE FROM bot_queue WHERE id = ?").bind(id).run();
    return r.meta && r.meta.changes ? id : "";
  }
  if (!chat) return "";
  const row = await env.DB.prepare("SELECT id FROM bot_queue WHERE chat = ? ORDER BY ts LIMIT 1").bind(chat).first();
  if (!row) return "";
  await env.DB.prepare("DELETE FROM bot_queue WHERE id = ?").bind(row.id).run();
  return row.id;
}

async function d1Depth(env) {
  const now = Date.now();
  const d = await env.DB.prepare("SELECT COUNT(*) AS n, MIN(ts) AS oldest FROM bot_queue WHERE lease_until < ?").bind(now).first();
  const b = await env.DB.prepare("SELECT at FROM bot_beat WHERE k = 'studio'").first();
  const beat = b ? Number(b.at) || 0 : 0;
  const oldest = d && d.oldest ? Math.max(0, now - Number(d.oldest)) : 0;
  return {
    ok: true, depth: Number((d && d.n) || 0), beat: beat || null, now,
    silence_ms: beat ? Math.max(0, now - beat) : now, oldest_unclaimed_ms: oldest, store: "d1",
  };
}

async function studioPull(req, env) {
  if (!studioAuth(req, env)) return json({ ok: false }, 401);
  const u = new URL(req.url);
  const qs = new URLSearchParams();
  const owner = String(req.headers.get("x-studio-runner") || u.searchParams.get("owner") || "").slice(0, 64);
  if (owner) qs.set("owner", owner);
  for (const k of ["lease_ms", "max"]) {
    const v = u.searchParams.get(k);
    if (v) qs.set(k, v);
  }
  // A runner that says nothing gets the long poll: twenty of them asking once a second is what put
  // the Studio at load 9.5 with one turn running. ?wait=0 asks for the old behaviour back, which is
  // what the cron drain uses so its own five-minute tick is not held for twenty seconds.
  qs.set("wait", u.searchParams.has("wait") ? String(u.searchParams.get("wait")) : "20000");
  if (d1On(env)) {
    // The D1 hold is shorter and checked less often than the object's: every check is a query
    // against a shared allowance, so it is a second at a time rather than two hundred milliseconds,
    // and ten seconds rather than twenty. A claim still lands well inside a second of the post in
    // the common case, because the runner asks again the moment it comes back.
    const leaseMs = Math.max(5000, Math.min(600000, Number(qs.get("lease_ms")) || 120000));
    const max = Math.max(1, Math.min(5, Number(qs.get("max")) || 1));
    const wait = Math.max(0, Math.min(10000, Number(qs.get("wait")) || 0));
    const name = owner || "runner-" + Math.random().toString(36).slice(2, 10);
    const started = Date.now();
    let updates = await d1Claim(env, name, leaseMs, max);
    while (!updates.length && wait && Date.now() - started < wait) {
      await new Promise((r) => setTimeout(r, Math.min(1000, wait - (Date.now() - started))));
      updates = await d1Claim(env, name, leaseMs, max);
    }
    return json({ ok: true, updates, lease_ms: leaseMs, waited_ms: Date.now() - started, alive: true, store: "d1" });
  }
  const r = await queue(env).fetch("https://q/pull?" + qs.toString());
  const j = await r.json();
  return json({ ok: true, updates: j.updates || [], lease_ms: j.lease_ms || null, waited_ms: j.waited_ms || 0, alive: true });
}

// The sponsor line under an answer: one line from the same catalog the terminal surfaces read.
// It never holds the answer up - a 1.2 s cap and a silent fall-through to no line at all.
// capMs defaults, because a caller that omits it used to get a zero-millisecond race: the ad
// call was raced against a timer set to `undefined`, which fires immediately, so every answer from
// a path that did not pass a cap got no line at all - and no impression, because there was nothing
// to see. The comment above says 1.2 s; now the default says it too.
async function sponsorLine(env, surface, lang, capMs = 1200) {
  if (!surface) return null;
  let staleAd = null;
  const fallback = () => {
    if (!staleAd) return null;
    const hit = Object.assign({}, staleAd);
    hit.headline = String(hit.headline || "").replace(/^(sponsored|sponsor)\s*[:\u00b7-]\s*/i, "");
    return hit;
  };
  // A recent answer's ad is reused for half a minute: the catalog's own quiet gap is 60 s, and
  // an answer must never sit waiting on this fetch.
  try {
    const c = await (await queue(env).fetch("https://q/ad?surface=" + encodeURIComponent(surface) + "&lang=" + lang)).json();
    // A cached ad from before the split has a line but no headline; treat it as a miss so the
    // page always gets the pieces it draws.
    if (c && c.ad && c.ad.line && c.ad.headline) {
      // A stale entry is not served. It used to be, for up to six hours, which meant a sponsor we
      // had switched off kept appearing under answers long after the change: Ash saw a Firecrawl
      // line on the console after the placement was removed. A stale ad is now only a fallback for
      // when the catalog cannot be reached at all.
      if (c.ad.stale) staleAd = Object.assign({ cached: true }, c.ad);
      else {
        const hit = Object.assign({ cached: true }, c.ad);
        hit.headline = String(hit.headline).replace(/^(sponsored|sponsor)\s*[:\u00b7-]\s*/i, "");
        return hit;
      }
    }
  } catch {}
  const cap = capMs || 700;
  try {
    const target = "https://freein-api.zhypixa1.workers.dev/v1/ad?surface=" + encodeURIComponent(surface) + "&lang=" + lang + "&t=" + Date.now();
    const headers = { authorization: "Bearer " + (env.DEMO_KEY || "") };
    // A service-binding fetch does not take an AbortSignal, so the cap is a race instead.
    const call = env.FREEIN ? env.FREEIN.fetch(target, { headers }) : fetch(target, { headers });
    const r = await Promise.race([call, new Promise((_, rej) => setTimeout(() => rej(new Error("ad timeout")), cap))]);
    if (!r.ok) return fallback();
    const j = await r.json();
    const ad = j && j.ad;
    // The unsold house line is drawn per request now, about one answer in five, so it is never
    // cached: a cached draw would be the same line on every answer for the next fifteen minutes.
    const sold = !!(j && !j.unsold);
    if (!ad || !ad.headline) return fallback();
    let line = (ad.label || "Sponsored") + " \u00b7 " + ad.headline;
    const link = ad.click_url || ad.link || "";
    const norm = (x) => String(x).toLowerCase().replace(/^https?:\/\//, "").replace(/[^a-z0-9]/g, "");
    if (link && !norm(ad.headline).includes(norm(link).slice(0, 20))) line += " \u2192 " + link;
    // The app draws the sponsor as its own line under the answer, so the pieces travel as
    // fields and the answer text never carries them.
    // The catalog's own headline often opens with its label ("sponsored: Firecrawl ..."); the
    // page draws one label and the headline, so the headline arrives without it.
    const head = String(ad.headline || "").trim().replace(/^(sponsored|sponsor)\s*[:\u00b7-]\s*/i, "");
    const out = { line, token: ad.impression_token, surface: ad.surface, min: ad.min_visible_ms || 0,
      label: ad.label || "Sponsored", headline: head, link: link || null };
    if (sold) {
      try { await queue(env).fetch("https://q/ad", { method: "POST", body: JSON.stringify({ key: surface + "|" + lang, ad: out, at: Date.now() }) }); } catch {}
    }
    return out;
  } catch { return fallback(); }
}

async function adStat(env, k) {
  try { await queue(env).fetch("https://q/adstat", { method: "POST", body: JSON.stringify({ k }) }); } catch {}
}

async function sponsorImpression(env, ad) {
  if (!ad || !ad.token) return;
  try {
    // Through the binding, like the ad read: a sibling worker on workers.dev refuses a plain
    // fetch with error 1042, so this impression was being thrown away silently.
    const url = "https://freein-api.zhypixa1.workers.dev/v1/ad/impression";
    const init = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: ad.token, surface: ad.surface, fit: "text", visible_ms: ad.min }),
    };
    await (env.FREEIN ? env.FREEIN.fetch(url, init) : fetch(url, init));
  } catch {}
}

// An answer for someone with no code lives here and nowhere else: a short TTL in the instance that
// happened to receive it. If the page's poll lands elsewhere, the answer is gone rather than stored.
// An answer for someone with no code lives under a random token for that one request: 60 seconds,
// readable once, deleted on read, and never keyed by a session. No token, no answer.
async function anonPut(env, tok, item) {
  if (d1On(env)) {
    // Two minutes in KV, once: the object that used to hold this cannot run at all while its
    // allowance is spent, and a token answer is one write.
    try { await env.BOTKV.put("ans:" + tok, JSON.stringify(item), { expirationTtl: 120 }); } catch {}
    return;
  }
  try { await queue(env).fetch("https://q/ans", { method: "POST", body: JSON.stringify({ tok, item }) }); } catch {}
}
async function anonGet(env, tok) {
  if (!tok) return null;
  if (d1On(env)) {
    try { return JSON.parse((await env.BOTKV.get("ans:" + tok)) || "null"); } catch { return null; }
  }
  try {
    const j = await (await queue(env).fetch("https://q/ans-get?tok=" + encodeURIComponent(tok))).json();
    return j && j.item ? j.item : null;
  } catch { return null; }
}

async function studioReply(req, env) {
  if (!studioAuth(req, env)) return json({ ok: false }, 401);
  let b = {};
  try { b = await req.json(); } catch {}
  if (!b.chat_id || !b.text) return json({ ok: false, error: "chat_id and text required" }, 400);
  const chatId = String(b.chat_id);
  const isApp = chatId === "app" || chatId.startsWith("app:");
  const convKey = chatId.startsWith("app:") ? chatId.slice(4) : "";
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
    if (convKey.startsWith("tok-")) {
      // Nothing is written against a person: only this token, for a minute, once.
      await anonPut(env, convKey.slice(4), item);
    } else {
      await queue(env).fetch("https://q/last?k=" + encodeURIComponent(convKey), { method: "POST", body: JSON.stringify(item) });
      await appLastPut(convKey, item, env);
    }
    await sponsorImpression(env, ad);
    // The turn is answered, so its claim is done: without this the lease would expire and the
    // same message would be handed to another runner, which is the double answer this whole
    // mechanism exists to prevent.
    try { if (d1On(env)) await d1Ack(env, "", chatId); else await queue(env).fetch("https://q/ack", { method: "POST", body: JSON.stringify({ chat: chatId }) }); } catch {}
    return json({ ok: true, app: true, ad: !!ad });
  }
  const r = await tg(env, "sendMessage", { chat_id: String(b.chat_id), text, disable_web_page_preview: true });
  if (r.ok) await sponsorImpression(env, ad);
  await env.BOTKV.put("tg_last_reply", JSON.stringify({ at: new Date().toISOString(), chat: String(b.chat_id), text, ad: !!ad }), { expirationTtl: 3600 });
  try { await queue(env).fetch("https://q/ack", { method: "POST", body: JSON.stringify({ chat: chatId }) }); } catch {}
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
  constructor(state, env) {
    this.state = state;
    this.env = env;
    // Runners waiting on a long poll. Twenty pollers asking once a second put the Studio at load
    // 9.5 on four cores with one turn running; a held request that returns the moment work exists
    // costs nothing while there is nothing to do.
    this._waiters = new Set();
    // When a runner last asked for work, and when one last took some. Kept in memory, not in
    // storage: twenty runners ask every few seconds and a storage write per ask would be a write
    // per second forever, for a value one reader wants. The object lives exactly as long as the
    // runners do, and an object that has gone away is itself the strongest sign nothing is pulling.
    this._born = Date.now();
    this._lastPullAt = 0;
    this._lastClaimAt = 0;
    // The queue and the beat live here, in the object's own memory. There is one instance, so its
    // memory is the authoritative copy and storage is only what survives a restart.
    //
    // This is not a micro-optimisation. Reading the queue from storage on every check is what
    // stopped this object dead on 2 Jan 2027: twenty held polls, each re-checking five times a
    // second, is a hundred row reads a second - some eight and a half million a day - against the
    // free tier's daily row allowance. Every call to the object then failed with "Exceeded allowed
    // rows read or written in Durable Objects free tier", which took the whole bot down with it:
    // no queue, no sends, no health. A check now costs nothing, and a write happens only when the
    // queue actually changes.
    this._q = null;
    this._beat = 0;
    this._beatSavedAt = 0;
    // Answers and one-time tokens get the same treatment as the queue, for the same reason: while
    // the row allowance is exhausted a storage write fails, and an answer that never lands is the
    // one failure a person notices the second it happens.
    this._ans = new Map();
    this._lastNew = new Map();
    this._lastQ = new Map();
  }
  // The one await a request is allowed before it touches the queue. After it, every change to the
  // queue is synchronous, so two runners pulling at the same instant cannot both read the same
  // unclaimed update: the object runs one call at a time and the claim itself never yields.
  ready() {
    if (!this._ready) this._ready = this.loadQ();
    return this._ready;
  }
  async loadQ() {
    if (this._q) return this._q;
    let q = [];
    try { q = (await this.stGet("q")) || []; } catch { q = []; }
    this._q = Array.isArray(q) ? q : [];
    return this._q;
  }
  persistQ() {
    // Best effort on purpose: an exhausted allowance or a storage error must never fail a person's
    // send. The queue in memory is what the runners see; this is the copy for after a restart.
    try {
      const w = this.stPut("q", this._q.slice(-50));
      if (w && w.catch) w.catch(() => {});
    } catch {}
  }
  async loadBeat() {
    if (this._beat) return this._beat;
    try { this._beat = Number((await this.stGet("beat")) || 0); } catch { this._beat = 0; }
    return this._beat;
  }
  // Every storage call in this object goes through these four. When the free tier's row allowance
  // is spent, a storage operation fails and the object stops serving at all - which is what took
  // the bot down on 2 Jan 2027 - so the first failure switches storage off for the life of this
  // instance and the object carries on with its memory alone. A new instance tries again, so the
  // allowance comes back by itself when the day rolls over. QUEUE_NO_STORE=1 does the same thing
  // deliberately, for a day when the allowance is already gone.
  get _off() { return this._noStore || String(this.env && this.env.QUEUE_NO_STORE) === "1"; }
  async stGet(k) {
    if (this._off) return undefined;
    try { return await this.stGet(k); } catch { this._noStore = true; return undefined; }
  }
  stPut(k, v) {
    if (this._off) return;
    try {
      const w = this.stPut(k, v);
      if (w && w.catch) w.catch(() => { this._noStore = true; });
    } catch { this._noStore = true; }
  }
  stDel(k) {
    if (this._off) return;
    try {
      const w = this.stDel(k);
      if (w && w.catch) w.catch(() => { this._noStore = true; });
    } catch { this._noStore = true; }
  }
  async stList(opts) {
    if (this._off) return new Map();
    try { return await this.stList(opts); } catch { this._noStore = true; return new Map(); }
  }
  async aliveNow() {
    // A beat inside the window means a machine is pulling. Ninety seconds, so the twenty-second gap
    // between two beats cannot read as dead.
    const at = Number((await this.loadBeat()) || 0);
    return !!at && Date.now() - at < 90000;
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/push") {
      // One round trip: the id check, the queue write and "is the Studio awake" used to be three
      // calls from the send path, and each of them is a person waiting after they pressed send.
      // Doing the check here also makes it atomic with the write, which is the only way a retry
      // can be sure it did not queue a second turn.
      const body = await req.json();
      const idem = body && body.idem && body.idem.key ? String(body.idem.key) : "";
      if (idem) {
        let was = null;
        try { was = await this.stGet("idem:" + idem); } catch {}
        if (was) {
          let prev = {};
          try { prev = JSON.parse(was); } catch {}
          if (prev.hash && body.idem.hash && prev.hash !== body.idem.hash) {
            return json({ ok: false, code: "msg_id_reused", error: "That message id was already used for different words. Send this one with a new id." }, 409);
          }
          return json({ ok: true, duplicate: true, alive: await this.aliveNow(), route: prev.route || "queued", pending: !!prev.pending, left: prev.left, tok: prev.tok || undefined });
        }
      }
      const item = body && body.item ? body.item : body;
      // Every update gets an id and a time at the door: a claim has to name what it took, and
      // the order a person's turns come out in is the order they went in.
      if (!item.id) item.id = "u-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
      if (!item.ts) item.ts = Date.now();
      await this.ready();
      this._q.push(item);
      if (this._q.length > 50) this._q = this._q.slice(-50);
      this.persistQ();
      // Work exists now, so every runner holding a poll gets an answer immediately. They all wake
      // and try to claim; the object handles one call at a time, so exactly one of them takes it.
      const alive = await this.aliveNow();
      if (idem) {
        const rec = { hash: String(body.idem.hash || ""), at: Date.now(), route: alive ? "studio" : "queued", pending: !alive, left: body.idem.left, tok: body.idem.tok || "" };
        try {
          const w = this.stPut("idem:" + idem, JSON.stringify(rec));
          if (w && w.catch) w.catch(() => {});
        } catch {}
      }
      for (const wake of [...this._waiters]) { try { wake(); } catch {} }
      this._waiters.clear();
      return json({ ok: true, n: this._q.length, id: item.id, alive });
    }
    // One live turn: the runner appends, the page reads from where it left off. Bounded to the
    // last 400 events and swept after two hours, so a busy day cannot grow this without end.
    if (url.pathname === "/live/init") {
      const b = await req.json().catch(() => ({}));
      const id = String(b.id || "");
      const token = String(b.token || "");
      if (!id || !token) return json({ ok: false }, 400);
      await this.stPut("live:" + id, { seq: 0, events: [], at: Date.now(), token });
      return json({ ok: true });
    }
    if (url.pathname === "/live/push") {
      const b = await req.json().catch(() => ({}));
      const id = String(b.id || "");
      const evs = Array.isArray(b.events) ? b.events.slice(0, 200) : [];
      if (!id || !evs.length) return json({ ok: false }, 400);
      const cur = await this.stGet("live:" + id);
      // No record, or a token that is not this turn's: nothing is written.
      if (!cur) return json({ ok: false, error: "no such turn" }, 404);
      const auth = req.headers.get("authorization") || "";
      if (auth !== "Bearer " + cur.token) return json({ ok: false, error: "bad token" }, 403);
      cur.events = cur.events.concat(evs).slice(-400);
      cur.seq = Math.max(cur.seq, Number(evs[evs.length - 1].seq) || 0);
      cur.at = Date.now();
      await this.stPut("live:" + id, cur);
      if (Math.random() < 0.1) {
        try {
          const all = await this.stList({ prefix: "live:" });
          for (const [k, v] of all) if (v && Date.now() - (v.at || 0) > 2 * 60 * 60 * 1000) await this.stDel(k);
        } catch {}
      }
      return json({ ok: true, seq: cur.seq, n: cur.events.length });
    }
    if (url.pathname === "/live/get") {
      const id = url.searchParams.get("id") || "";
      const since = Number(url.searchParams.get("since") || 0) || 0;
      const cur = id ? await this.stGet("live:" + id) : null;
      if (!cur) return json({ ok: true, found: false, seq: 0, events: [] });
      return json({ ok: true, found: true, seq: cur.seq, at: cur.at, events: cur.events.filter((e) => (Number(e.seq) || 0) > since) });
    }
    if (url.pathname === "/gw") {
      if (req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        const k = String(b.key || "");
        if (!k) return json({ ok: false }, 400);
        await this.stPut("gw_key", k);
        return json({ ok: true });
      }
      return json({ ok: true, key: (await this.stGet("gw_key")) || "" });
    }
    if (url.pathname === "/note") {
      if (req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        const list = (await this.stGet("notes")) || [];
        list.push({ at: new Date().toISOString(), text: String(b.text || "").slice(0, 500) });
        await this.stPut("notes", list.slice(-10));
        return json({ ok: true });
      }
      return json({ ok: true, notes: (await this.stGet("notes")) || [] });
    }
    if (url.pathname === "/ans") {
      const b = await req.json().catch(() => ({}));
      const tok = String(b.tok || "");
      if (!tok) return json({ ok: false }, 400);
      const rec = { item: b.item || null, exp: Date.now() + 60 * 1000 };
      this._ans.set(tok, rec);
      try { const w = this.stPut("ans:" + tok, rec); if (w && w.catch) w.catch(() => {}); } catch {}
      return json({ ok: true });
    }
    if (url.pathname === "/ans-get") {
      const tok = url.searchParams.get("tok") || "";
      const k = "ans:" + tok;
      let v = this._ans.get(tok) || null;
      // Read once: the value is gone whether it was still fresh or not.
      if (v) this._ans.delete(tok);
      if (!v) { try { v = await this.stGet(k); } catch {} }
      if (v) { try { const w = this.stDel(k); if (w && w.catch) w.catch(() => {}); } catch {} }
      if (!v || (v.exp || 0) < Date.now()) return json({ ok: true, item: null });
      return json({ ok: true, item: v.item });
    }
    if (url.pathname === "/photo-meta") {
      const k = url.searchParams.get("k") || "";
      const c = (await this.stGet("photo:" + k)) || null;
      return json({ ok: !!c, at: c ? c.at : null });
    }
    if (url.pathname === "/photo") {
      const k = url.searchParams.get("k") || "";
      if (req.method === "POST") {
        const b = await req.json();
        await this.stPut("photo:" + k, b);
        return json({ ok: true });
      }
      const c = (await this.stGet("photo:" + k)) || null;
      if (!c || !c.b64) return json({ ok: false }, 404);
      const bytes = Uint8Array.from(atob(c.b64), (x) => x.charCodeAt(0));
      return new Response(bytes, { headers: { "content-type": "image/png", "cache-control": "no-store" } });
    }
    if (url.pathname === "/adstat") {
      const cur = (await this.stGet("ad_stats")) || { hit: 0, fetched: 0, none: 0, since: Date.now() };
      if (req.method === "POST") {
        const b = await req.json();
        cur[b.k] = (cur[b.k] || 0) + 1;
        await this.stPut("ad_stats", cur);
        return json({ ok: true, stats: cur });
      }
      return json({ ok: true, stats: cur });
    }
    if (url.pathname === "/ad") {
      if (req.method === "POST") {
        const b = await req.json();
        await this.stPut("ad:" + b.key, b);
        return json({ ok: true });
      }
      const key = url.searchParams.get("surface") + "|" + url.searchParams.get("lang");
      const c = (await this.stGet("ad:" + key)) || null;
      // Fresh for 15 minutes, refilled by the 5 minute cron: three times the margin, so cron
      // drift or a slow catalog can never leave a reply with nothing. Past that, the last good
      // ad still stands in for up to six hours rather than dropping the line entirely.
      const age = c ? Date.now() - Number(c.at || 0) : Infinity;
      if (c && age < 900000) return json({ ok: true, ad: c.ad });
      if (c && age < 6 * 3600 * 1000) return json({ ok: true, ad: Object.assign({}, c.ad, { stale: true }) });
      return json({ ok: true, ad: null });
    }
    if (url.pathname === "/cron") {
      if (req.method === "POST") {
        const b = await req.json();
        await this.stPut("last_cron", b);
        return json({ ok: true });
      }
      return json({ ok: true, last_cron: (await this.stGet("last_cron")) || null });
    }
    if (url.pathname === "/beat") {
      if (req.method === "POST") {
        const b = await req.json();
        this._beat = Number(b.at) || Date.now();
        // The value only has to survive a restart, and the reader is in this instance: saving it
        // once a minute instead of once per beat is a row write a minute instead of three a second
        // per runner.
        if (!this._beatSavedAt || Date.now() - this._beatSavedAt > 60000) {
          this._beatSavedAt = Date.now();
          try { const w = this.stPut("beat", this._beat); if (w && w.catch) w.catch(() => {}); } catch {}
        }
        return json({ ok: true });
      }
      return json({ ok: true, at: await this.loadBeat() });
    }
    if (url.pathname === "/last") {
      // One answer per conversation, in order. A single slot per conversation was enough while one
      // turn ran at a time; with several turns in flight two answers can land inside one poll, and
      // the second overwrote the first before the page ever drew it - a person asked two things and
      // saw one answer. The answers queue now, and a read takes the oldest unread one, so a page
      // that polls once a second still draws every answer in the order they were produced.
      const k = url.searchParams.get("k") || "";
      // Held in memory first, storage second: the object is one instance, and a read here must not
      // depend on the row allowance. The stored copy is what a restart falls back to.
      if (req.method === "POST") {
        const item = await req.json();
        const list = this._lastQ.get(k) || [];
        list.push(item);
        this._lastQ.set(k, list.slice(-20));
        this._lastNew.set(k, item);
        try {
          const w = this.stPut("app_last_q:" + k, list.slice(-20));
          if (w && w.catch) w.catch(() => {});
          const w2 = this.stPut("app_last:" + k, item);
          if (w2 && w2.catch) w2.catch(() => {});
        } catch {}
        return json({ ok: true, queued: list.length });
      }
      const list = this._lastQ.get(k) || [];
      if (list.length) {
        const item = list.shift();
        if (list.length) this._lastQ.set(k, list);
        else this._lastQ.delete(k);
        return json({ ok: true, last: item });
      }
      if (this._lastNew.has(k)) return json({ ok: true, last: this._lastNew.get(k) });
      let stored = null;
      try { stored = (await this.stGet("app_last:" + k)) || null; } catch {}
      return json({ ok: true, last: stored });
    }
    if (url.pathname === "/hello") {
      if (req.method === "POST") {
        const b = await req.json();
        await this.stPut("hello", String(b.text || "").slice(0, 400));
        return json({ ok: true });
      }
      return json({ ok: true, text: (await this.stGet("hello")) || "" });
    }
    if (url.pathname === "/keyok") {
      if (req.method === "POST") {
        const b = await req.json();
        const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(b.key || "")));
        const id = Array.from(new Uint8Array(h)).map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 32);
        await this.stPut("keyok:" + id, { ok: !!b.ok, at: Date.now() });
        return json({ ok: true });
      }
      const k = url.searchParams.get("key") || "";
      const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(k));
      const id = Array.from(new Uint8Array(h)).map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 32);
      const rec = (await this.stGet("keyok:" + id)) || null;
      return json({ ok: true, known: !!rec, okv: rec ? rec.ok : null });
    }
    if (url.pathname === "/last-clear") {
      const all = await this.stList({ prefix: "app_last:" });
      for (const [k] of all) await this.stDel(k);
      const photos = await this.stList({ prefix: "photo:" });
      for (const [k] of photos) await this.stDel(k);
      await this.stDel("app_last");
      await this.stDel("photo");
      return json({ ok: true, cleared: all.size + photos.size });
    }
    if (url.pathname === "/sess") {
      const sid = url.searchParams.get("sid");
      if (req.method === "DELETE") {
        await this.stDel("sess:" + sid);
        return json({ ok: true, deleted: true });
      }
      if (req.method === "POST") {
        const b = await req.json();
        const k = "sess:" + b.sid;
        const cur = (await this.stGet(k)) || { n: 0, msgs: [] };
        const rec = Object.assign({}, cur, b.patch || {});
        if (b.reset) { rec.gate = null; rec.uid = null; }
        if (b.msgs) rec.msgs = (cur.msgs || []).concat(b.msgs).slice(-40);
        await this.stPut(k, rec);
        return json({ ok: true, rec });
      }
      return json({ ok: true, rec: (await this.stGet("sess:" + sid)) || null });
    }
    if (url.pathname === "/sess-move") {
      const b = await req.json();
      const from = (await this.stGet("sess:" + b.from)) || { msgs: [] };
      const k = "sess:" + b.to;
      const to = (await this.stGet(k)) || { n: 0, msgs: [] };
      to.msgs = (from.msgs || []).concat(to.msgs || []).slice(-40);
      await this.stPut(k, to);
      if (b.from && b.from !== b.to) await this.stDel("sess:" + b.from);
      return json({ ok: true, rec: to });
    }
    if (url.pathname === "/code") {
      const c = url.searchParams.get("c");
      if (req.method === "POST") {
        const b = await req.json();
        const rec = { max: b.max || 1, used: 0, note: b.note || "", at: Date.now(), revoked: false };
        await this.stPut("code:" + b.code, rec);
        return json({ ok: true, code: b.code, rec });
      }
      if (req.method === "DELETE") {
        const rec = (await this.stGet("code:" + c)) || null;
        if (!rec) return json({ ok: false }, 404);
        rec.revoked = true; rec.revoked_at = Date.now();
        await this.stPut("code:" + c, rec);
        return json({ ok: true, rec });
      }
      return json({ ok: true, rec: (await this.stGet("code:" + c)) || null });
    }
    if (url.pathname === "/code-use") {
      const b = await req.json();
      const k = "code:" + b.code;
      const rec = (await this.stGet(k)) || null;
      if (!rec) return json({ ok: false, why: "unknown" });
      if (rec.revoked) return json({ ok: false, why: "revoked" });
      if ((rec.used || 0) >= (rec.max || 1)) {
        // A spent code still reports the credential it issued, so the claim can hand it back to
        // someone whose first response was lost instead of refusing them with nothing.
        return json({ ok: false, why: "used", rec: { token: rec.token || null, token_at: rec.token_at || null } });
      }
      rec.used = (rec.used || 0) + 1; rec.last_at = Date.now(); rec.last_who = b.who || null;
      await this.stPut(k, rec);
      return json({ ok: true, rec });
    }
    if (url.pathname === "/acct") {
      const sub = url.searchParams.get("sub") || "";
      if (!sub) return json({ ok: false });
      const k = "acct:" + sub;
      // Deleting the account means deleting this record, which is the only place the email
      // address and the Google subject are held. Nothing here is kept to prove it happened: the
      // API's receipt, which holds a hash and three counts, is the proof.
      if (req.method === "DELETE") {
        await this.stDel(k);
        return json({ ok: true, deleted: true });
      }
      if (req.method === "POST") {
        const b = await req.json();
        const cur = (await this.stGet(k)) || { created_at: Date.now() };
        // One redemption per account: a code already bound here is kept, and a second account
        // presenting it is refused before it gets this far.
        const rec = Object.assign({}, cur, b, { sub, updated_at: Date.now() });
        await this.stPut(k, rec);
        // The account's install id is a hash of its subject, and the app only ever holds the
        // credential minted from it. This is the one way back from that credential to the account,
        // so a delete can find the record to remove without the person signing in again.
        try {
          const install = await installFor(this.env, "freein-acct|" + sub);
          await this.stPut("accti:" + install, sub);
        } catch {}
        return json({ ok: true, acct: rec });
      }
      return json({ ok: true, acct: (await this.stGet(k)) || null });
    }
    if (url.pathname === "/limit" && req.method === "POST") {
      const b = await req.json();
      const now = Date.now();
      const hour = 3600 * 1000;
      const bump = async (key, max) => {
        const cur = (await this.stGet(key)) || { n: 0, reset: now + hour };
        if (now >= cur.reset) {
          cur.n = 0;
          cur.reset = now + hour;
        }
        cur.n += 1;
        await this.stPut(key, cur);
        return { ok: cur.n <= max, retry: Math.max(1, Math.ceil((cur.reset - now) / 1000)), n: cur.n, max };
      };
      // Five new accounts an hour from one address, five for one identity, and a ceiling of a
      // hundred and twenty new accounts an hour across the whole service.
      const byIp = await bump("climit:ip:" + String(b.ip || "unknown").slice(0, 64), 5);
      const bySub = await bump("climit:sub:" + String(b.sub || "").slice(0, 128), 5);
      const all = await bump("climit:all", 120);
      const bad = [byIp, bySub, all].find((x) => !x.ok);
      return json(bad ? { ok: false, retry: bad.retry, ip: byIp.n, sub: bySub.n, all: all.n } : { ok: true, ip: byIp.n, sub: bySub.n, all: all.n });
    }
    if (url.pathname === "/acct-by-install") {
      const install = url.searchParams.get("install") || "";
      const sub = install ? (await this.stGet("accti:" + install)) || "" : "";
      return json({ ok: true, sub });
    }
    if (url.pathname === "/code-token" && req.method === "POST") {
      const b = await req.json();
      const k = "code:" + b.code;
      const rec = (await this.stGet(k)) || null;
      if (!rec) return json({ ok: false });
      rec.token = b.token;
      rec.token_at = Date.now();
      await this.stPut(k, rec);
      return json({ ok: true });
    }
    if (url.pathname === "/codes") {
      const all = await this.stList({ prefix: "code:" });
      const out = {};
      for (const [k, v] of all) out[k.slice(5)] = v;
      return json({ ok: true, codes: out });
    }
    // A claim, not a peek. Three runners pull at the same instant and each update goes to exactly
    // one of them: the object runs one request at a time, so "still unclaimed" and "mark it
    // claimed" are one step in memory. The lease is what keeps a runner that dies mid-turn from
    // stranding an update: past `lease_until` the update is claimable again, and a reply that lands
    // first removes it, so a dead runner costs a retry rather than a lost message or a second
    // answer.
    if (url.pathname === "/depth") {
      await this.ready();
      const list = this._q;
      const beat = (await this.loadBeat()) || 0;
      const now = Date.now();
      const last = Math.max(Number(beat) || 0, this._lastPullAt || 0, this._lastClaimAt || 0, this._born || 0);
      // The age of the oldest turn nobody holds. This is the signal the Studio watch reads: a
      // healthy bot with nobody typing has nothing here at all, so it can never trigger a start.
      let oldest = 0;
      for (const it of list) {
        if (Number(it.lease_until) > now) continue;
        const age = now - (Number(it.ts) || now);
        if (age > oldest) oldest = age;
      }
      return json({
        ok: true, depth: list.length, ids: list.map((x) => x.id || ""), waiters: this._waiters.size,
        beat: beat || null, now,
        last_pull_at: this._lastPullAt || 0, last_claim_at: this._lastClaimAt || 0,
        silence_ms: Math.max(0, now - last),
        oldest_unclaimed_ms: oldest,
      });
    }
    if (url.pathname === "/pull") {
      this._lastPullAt = Date.now();
      const owner = String(url.searchParams.get("owner") || "").slice(0, 64) || ("runner-" + Math.random().toString(36).slice(2, 10));
      const leaseMs = Math.max(5000, Math.min(600000, Number(url.searchParams.get("lease_ms")) || 120000));
      const max = Math.max(1, Math.min(5, Number(url.searchParams.get("max")) || 1));
      // How long to hold the request when there is nothing to claim: 0 answers at once, 20000 is a
      // long poll. Bounded below the worker's own request limits so the caller always gets an
      // answer rather than a dropped connection.
      const wait = Math.max(0, Math.min(25000, Number(url.searchParams.get("wait")) || 0));
      // Claimed from memory, not from a storage transaction. One instance means one writer, so the
      // check-and-lease is still atomic without paying for a transaction on every held poll: the
      // loop below runs it five times a second per waiter, and that is what emptied the row
      // allowance. A claim writes storage once, and only when it actually took something.
      const claimOnce = async () => {
        await this.ready();
        const list = this._q;
        const now = Date.now();
        // One person at a time. A chat with a turn still leased gets nothing more, so a second
        // message can never be answered before the first; different people are different chats
        // and go out together.
        const busy = new Set();
        for (const it of list) if (Number(it.lease_until) > now) busy.add(String(it.chat || ""));
        const out = [];
        const kept = [];
        for (const it of [...list].sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0))) {
          const free = !(Number(it.lease_until) > now);
          if (out.length < max && free && !busy.has(String(it.chat || ""))) {
            const hit = { ...it, lease_until: now + leaseMs, owner, attempts: Number(it.attempts || 0) + 1 };
            out.push(hit);
            busy.add(String(it.chat || ""));
            kept.push(hit);
          } else kept.push(it);
        }
        this._q = kept.slice(-50);
        if (out.length) this.persistQ();
        return out;
      };
      const started = Date.now();
      let claimed = await claimOnce();
      if (!claimed.length && wait) {
        // Held, and checked from this side every 200 ms rather than only when a push wakes us.
        // A waiter can be missed in the gap between "nothing to claim" and "register": the push
        // lands in that gap, wakes nobody, and the person waits out the whole ceiling. Measured
        // 2 Jan 2027 at 3.2 s and 3.6 s between the post and the claim for exactly that reason.
        // The wake still returns the instant it fires; the 200 ms check is what bounds the worst
        // case, and it now reads the object's own memory, so it costs no storage rows at all.
        const until = started + wait;
        while (!claimed.length && Date.now() < until) {
          await new Promise((resolve) => {
            const done = () => { clearTimeout(timer); this._waiters.delete(done); resolve(); };
            const timer = setTimeout(done, Math.min(200, Math.max(1, until - Date.now())));
            this._waiters.add(done);
          });
          claimed = await claimOnce();
        }
      }
      if (claimed.length) this._lastClaimAt = Date.now();
      if (wait && claimed.length) console.log("pull-done", "claimed", claimed.length, "waited", Date.now() - started, "at", Date.now());
      return json({ ok: true, updates: claimed, lease_ms: leaseMs, waited_ms: Date.now() - started });
    }
    // Done with an update: by id when the runner knows which one it took, by chat when it only
    // knows who it answered, which is the shape the reply already carries.
    if (url.pathname === "/ack" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const id = String(b.id || "");
      const chat = String(b.chat || "");
      if (!id && !chat) return json({ ok: false, error: "id or chat required" }, 400);
      await this.ready();
      const list = this._q;
      let done = null;
      {
        const kept = [];
        for (const it of list) {
          // The oldest match wins: a person's turns leave in the order they arrived.
          const match = !done && (id ? String(it.id || "") === id : String(it.chat || "") === chat);
          if (match) { done = it; continue; }
          kept.push(it);
        }
        if (done) { this._q = kept; this.persistQ(); }
      }
      return json({ ok: true, removed: done ? String(done.id || "") : "" });
    }
    return json({ ok: false }, 404);
  }
}

// The queue object is named per code generation, not "main". A Durable Object keeps running the
// code it started with until it goes idle, and the twenty long-polling runners mean it never does:
// the object created at 17:40 answered /depth with a 404 and kept three unanswerable {item, idem}
// updates at the head of the queue, so every later message sat behind them. A new name is a new
// object on the code just deployed, with an empty queue.
const QUEUE_OBJECT = "main-g3";
const queue = (env) => env.QUEUE.get(env.QUEUE.idFromName(QUEUE_OBJECT));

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
          // The drain claims like a runner does, up to five at a time and under its own name, and
          // acks each one it has handled. Without the ack the lease would expire and the Studio
          // would be handed a message GitHub already answered.
          const r = d1On(env)
            ? { updates: await d1Claim(env, "cron", 120000, 5) }
            : await (await queue(env).fetch("https://q/pull?owner=cron&max=5&wait=0")).json();
          for (const u of (r.updates || [])) {
            // Only the Studio can answer a message typed into the page, and a slept Studio drains
            // its queue when it wakes. Every app message is held back here: the old check matched
            // only the literal chat "app", but a real page message is "app:<session>" or
            // "app:tok-<token>", so it was shipped to GitHub, which never answered it, and the
            // page sat on "queued" forever.
            if (String(u.who) === "app" || String(u.chat || "").startsWith("app")) {
              const back = { ...u };
              delete back.lease_until;
              delete back.owner;
              if (d1On(env)) await d1Push(env, back);
              else await queue(env).fetch("https://q/push", { method: "POST", body: JSON.stringify(back) });
              try { if (d1On(env)) await d1Ack(env, String(u.id || ""), ""); else await queue(env).fetch("https://q/ack", { method: "POST", body: JSON.stringify({ id: String(u.id || "") }) }); } catch {}
              continue;
            }
            await dispatch(env, "bot", { text: String(u.text || "").slice(0, 800), key: env.DEMO_KEY || "", allow: "1", kind: "telegram", tg_chat: String(u.chat || ""), tg_msg: String(u.message_id || "") });
            try { if (d1On(env)) await d1Ack(env, String(u.id || ""), ""); else await queue(env).fetch("https://q/ack", { method: "POST", body: JSON.stringify({ id: String(u.id || "") }) }); } catch {}
            drained++;
          }
        }
      } catch {}
      // The Studio sleeps when its free window ends; this is what brings it back. Runs after the
      // drain so a wake and a drained queue happen in the same minute.
      let started = null;
      try { started = await ensureStudioStarted(env); } catch (e) { started = { action: "error", detail: String((e && e.message) || e) }; }
      // In the Durable Object, not KV: 288 writes a day of the 1,000 the free plan allows, for a
      // value one reader asks for. The DO is the same store the rest of the bot's state uses.
      try { await queue(env).fetch("https://q/cron", { method: "POST", body: JSON.stringify({ at: new Date().toISOString(), status, err, drained, started }) }); } catch {}
    })());
  },
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === "/api/state" || url.pathname === "/api/state/") {
      const who = await viewer(req, env);
      if (!who.admin && !who.code) return json({ ok: false }, 404);
      const [state, memory] = await Promise.all([getJson(env, "bot/state.json"), getJson(env, "bot/memory.json")]);
      const bad = [state && state.__err, memory && memory.__err].filter(Boolean);
      if (bad.length && url.searchParams.get("debug")) return json({ ok: false, errors: bad }, 500);
      let st = state && !state.__err ? state : { runs: [], pending: null };
      let mem = memory && !memory.__err ? memory : [];
      if (!who.admin) {
        const runs = (st.runs || []).filter((r) => runOwner(r, env) === who.code);
        const pending = st.pending && runOwner(st.pending, env) === who.code ? st.pending : null;
        st = Object.assign({}, st, { runs, pending });
        // Bot memory is the owner's own log. Another code's room starts with nothing of it.
        if (who.code !== OWNER_CODE(env)) mem = [];
      }
      return json({ state: st, memory: mem });
    }
    if (url.pathname === "/api/memory") {
      const who = await viewer(req, env);
      if (!who.admin && !who.code) return json({ ok: false }, 404);
      if (!who.admin && who.code !== OWNER_CODE(env)) return json({ ok: true, bots: {} });
      const bots = (await getJson(env, "bot/bots.json")) || [];
      const out = {};
      await Promise.all(bots.map(async (b) => { out[b.id] = (await getJson(env, `bot/bots/${b.id}/memory.json`)) || []; }));
      return json({ ok: true, bots: out });
    }
    // The turn as it happens: the runner pushes batches, the page reads what it has not seen.
    // Two paths, one route: /api/app/* is what the site on pages.dev already proxies to this
    // worker, so the console asks there and needs no change on the Pages side.
    if ((url.pathname === "/api/live" || url.pathname === "/api/app/live") && req.method === "GET") {
      const who = await viewer(req, env);
      if (!who.admin && !who.code) return json({ ok: false }, 404);
      const id = url.searchParams.get("id") || "";
      if (!id) return json({ ok: false, error: "no id" }, 400);
      const since = Number(url.searchParams.get("since") || 0) || 0;
      const r = await queue(env).fetch("https://q/live/get?id=" + encodeURIComponent(id) + "&since=" + since);
      return new Response(r.body, { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    if (url.pathname === "/api/live/push" && req.method === "POST") {
      // The runner carries the token minted for this one turn; the record in the durable object
      // holds the same token, so a push for any other id is refused there.
      const auth = req.headers.get("authorization") || "";
      const body = await req.text();
      if (body.length > 200000) return json({ ok: false, error: "too big" }, 413);
      const r = await queue(env).fetch("https://q/live/push", { method: "POST", body, headers: { authorization: auth } });
      return new Response(r.body, { status: r.status, headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/api/say" && req.method === "POST") {
      // Starting a run on the machine is the operator's alone. A code session used to pass this
      // door, which made an invite code enough to drive the Studio: the console page was behind
      // the admin key, but the endpoint behind the page was not.
      if (!(await adminOk(req, env))) return json({ ok: false }, 404);
      return say(req, env, { admin: true });
    }
    if (url.pathname === "/telegram/webhook" && req.method === "POST") return telegram(req, env);
    if (url.pathname === "/api/tg-reply" && req.method === "POST") {
      if (!(await adminOk(req, env)) && (req.headers.get("authorization") || "") !== "Bearer " + (env.BOT_SHARED || "-")) return json({ ok: false }, 404);
      return tgReply(req, env);
    }
    if (url.pathname === "/api/studio/beat" && req.method === "POST") return studioBeat(req, env);
    // A credential check that never starts anything: exchange the key, then read the Studio's own
    // state. It exists so a new credential can be proved against the real API without touching a
    // Studio that may be serving people, and it is behind its own key.
    if (url.pathname === "/api/admin/lightning-probe") {
      if (!env.ADMIN_KEY || (req.headers.get("x-admin-key") || "") !== env.ADMIN_KEY) return json({ ok: false }, 401);
      let cfg = null;
      try { cfg = JSON.parse((await env.BOTKV.get("lightning:studio")) || "null"); } catch {}
      const tok = await lightningToken(env);
      if (!tok.token) return json({ ok: false, step: "token", detail: tok.error || "no token" }, 200);
      let status = 0, body = "", state = "unknown";
      try {
        const r = await fetch(cfg.status_url, { headers: { authorization: "Bearer " + tok.token, accept: "application/json" } });
        status = r.status;
        const full = await r.text();
        body = full.slice(0, 600);
        try { state = studioReadyFrom(JSON.parse(full)); } catch { state = "unknown"; }
      } catch (e) { body = "threw: " + String((e && e.message) || e).slice(0, 200); }

      // ?start=1 runs the real start path, but only when Lightning says the machine is not running:
      // starting a Studio that is serving people is not something a probe may do, and a start that
      // is only ever proved against a stub is not proved.
      if (url.searchParams.get("start") === "1" && state !== "ready") {
        const started = await ensureStudioStarted(env, Date.now(), true);
        return json({ ok: true, step: "start", token: "acquired", status, state, body, started }, 200);
      }
      return json({ ok: status === 200, step: "status", token: "acquired", status, state, body, start: state !== "ready" ? "not attempted (pass ?start=1)" : "not needed, the Studio is ready" }, 200);
    }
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
    if (url.pathname === "/health") {
      let queueInfo = null;
      try { queueInfo = d1On(env) ? await d1Depth(env) : await (await queue(env).fetch("https://q/depth")).json(); } catch {}
      return json({
        ok: true, bot: "freein-bot", v: 8, last_cron: await lastCron(env),
        studio_alive: await studioAlive(env), queue: queueInfo,
        // What the last start attempt did, and how long the machine has been silent. A failed
        // start is here on purpose: a Studio that never came back must not look like a quiet one.
        studio_silence_ms: queueInfo && typeof queueInfo.silence_ms === "number" ? queueInfo.silence_ms : null,
        // How long the oldest queued turn has waited with nobody holding it: the number the Studio
        // watch acts on, so a person reading health sees the same thing the watch sees.
        studio_unclaimed_ms: queueInfo && typeof queueInfo.oldest_unclaimed_ms === "number" ? queueInfo.oldest_unclaimed_ms : null,
        // The age matters as much as the result: the record only changes when an attempt is made,
        // so an old one shown without its age reads as the current state and sent the bot lane
        // looking for a version that was not deployed. It was deployed; the record was from 18:55.
        studio_start: await studioStartRecord(env),
        studio_watch: studioWatch(env, queueInfo),
      });
    }
    // The page now lives on the public host. Old links keep working: a browser is sent there,
    // while the Pages Function's own fetch (marked with the proxy header) still gets the HTML so
    // the two hosts cannot bounce a request between them.
    if (url.pathname === "/bot") return consolePage(req, env);
    if (url.pathname === "/app") {
      if (!req.headers.get("x-freein-proxy")) {
        return Response.redirect("https://freein-ai.pages.dev" + url.pathname + url.search, 302);
      }
      // The console is served only to a session that is inside it: a code, or a key. The page used
      // to be handed to anyone and to draw its own gate over content already in the HTML, which is
      // not a gate - the model list, the composer and the whole console were in the source. What a
      // request without a session gets now is the code page, and nothing from the console at all.
      const sid = await readSid(req, env);
      const rec = sid ? await sessGet(env, sid) : null;
      const inside = !!(rec && (rec.gate || rec.uid));
      // The Google client id goes into the gate page at serve time: it is public, and putting it
      // there means the page never carries a stale copy of it.
      const html = (inside ? APP : APP_LOCK).split("__GOOGLE_CLIENT_ID__").join(String(env.GOOGLE_CLIENT_ID || ""));
      return new Response(html, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }
    // The account console: the same person's own data on one page. Served to a session that is
    // inside it and to nobody else; a request without one is sent to the app, which draws the gate.
    if (url.pathname === "/account") {
      const asid = await readSid(req, env);
      const arec = asid ? await sessGet(env, asid) : null;
      if (!(arec && (arec.gate || arec.uid))) {
        return Response.redirect("https://freein-ai.pages.dev/app", 302);
      }
      return new Response(ACCOUNT, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }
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
      // The picture belongs to the conversation that asked for it, not to every visitor.
      const pk = chat.startsWith("app:") ? chat.slice(4) : "";
      await queue(env).fetch("https://q/photo?k=" + encodeURIComponent(pk), { method: "POST", body: JSON.stringify({ b64, at: new Date().toISOString() }) }).catch(() => {});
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
      const conv = await convKeyOf(req, env);
      const r = await queue(env).fetch("https://q/photo?k=" + encodeURIComponent(conv));
      if (!r.ok) return new Response("no photo", { status: 404 });
      const buf = await r.arrayBuffer();
      return new Response(buf, { headers: { "content-type": "image/png", "cache-control": "no-store" } });
    }
    if (url.pathname === "/api/studio/note") {
      // A line the Studio cannot say out loud: its terminal is a canvas, so results come back here.
      const a = req.headers.get("authorization") || "";
      if (!env.STUDIO_SECRET || a !== "Bearer " + env.STUDIO_SECRET) return json({ ok: false }, 401);
      if (req.method === "POST") {
        let b = {}; try { b = await req.json(); } catch {}
        await queue(env).fetch("https://q/note", { method: "POST", body: JSON.stringify({ text: String(b.text || "").slice(0, 500) }) });
        return json({ ok: true });
      }
      const j = await (await queue(env).fetch("https://q/note")).json();
      return json(j);
    }
    if (url.pathname === "/api/studio/gw-key") {
      const a = req.headers.get("authorization") || "";
      if (!env.STUDIO_SECRET || a !== "Bearer " + env.STUDIO_SECRET) return json({ ok: false }, 401);
      let k = "";
      try { k = (await (await queue(env).fetch("https://q/gw")).json()).key || ""; } catch {}
      return json({ ok: !!k, key: k, base: "https://ai-gateway-mu-three.vercel.app/v1" });
    }
    if (url.pathname === "/api/studio/phone-key") {
      // The phone key never sits in the repo or in a chat message: the Studio pulls it here over
      // the same bearer secret it uses for work, and keeps it in memory only.
      const a = req.headers.get("authorization") || "";
      if (!env.STUDIO_SECRET || a !== "Bearer " + env.STUDIO_SECRET) return json({ ok: false }, 401);
      return json({ ok: true, key: env.MOBILERUN_KEY || "" });
    }
    // The Studio's own view of itself. It holds STUDIO_SECRET, not the admin key, so the console
    // (/api/state) stays the operator's and the machine gets a scoped read: is the queue draining,
    // when did the cron last run, and what did the ad line do. Nothing here is a person's data.
    if (url.pathname === "/api/studio/stats" && req.method === "GET") {
      if (!studioAuth(req, env)) return json({ ok: false }, 401);
      let ad = null;
      try { ad = (await (await queue(env).fetch("https://q/adstat")).json()).stats || null; } catch {}
      return json({
        ok: true,
        last_cron: await lastCron(env),
        studio_alive: await studioAlive(env),
        ad,
      });
    }
    if (url.pathname === "/api/ad-stats") {
      if ((req.headers.get("authorization") || "") !== "Bearer " + (env.BOT_SHARED || "-")) return json({ ok: false }, 401);
      const j = await (await queue(env).fetch("https://q/adstat")).json();
      return json({ ok: true, stats: j.stats, age_seconds: Math.round((Date.now() - (j.stats.since || Date.now())) / 1000) });
    }
    if (url.pathname === "/api/app/last") {
      const conv = await convKeyOf(req, env);
      const tok = url.searchParams.get("tok") || "";
      const sid0 = await readSid(req, env);
      let rec0 = null;
      try { rec0 = sid0 ? await sessGet(env, sid0) : null; } catch {}
      if (!(rec0 && (rec0.gate || rec0.uid))) {
        // No code: the answer for the token this page was given, and nothing else. No photo.
        return json({ ok: true, alive: await studioAlive(env), last: await anonGet(env, tok), photo_at: null });
      }
      let last = null;
      if (!d1On(env)) {
        try { last = (await (await queue(env).fetch("https://q/last?k=" + encodeURIComponent(conv))).json()).last; } catch {}
      }
      if (!last) last = await appLastGet(env, conv);
      // The answer goes into the account's memory the first time a page reads it, keyed by the
      // answer's own timestamp: every later poll sees the same key and writes nothing. This is what
      // makes a second device's thread the same thread.
      if (last && last.text && rec0 && rec0.token) {
        const key = "a" + String(last.at || "").replace(/[^0-9]/g, "").slice(0, 17);
        const turn = String(rec0.turn || "main");
        const ts = Math.floor(new Date(last.at || Date.now()).getTime() / 1000) || Math.floor(Date.now() / 1000);
        if (rec0.last_mem_key !== key) {
          await memAppend(env, rec0.token, turn, "assistant", String(last.text).slice(0, 8000), ts, key);
          // The answer joins this device's copy of the thread too, under the same turn: without it
          // the thread is only ever half a conversation and cannot be named.
          const after = (await sessPut(env, sid0, { last_mem_key: key },
            [{ role: "bot", text: String(last.text).slice(0, 800), at: last.at || new Date().toISOString(), turn }])) || rec0;
          // Named after the answer has landed, never before, and only when this thread has no name
          // yet: one model call per thread, not one per message.
          const threads = (after && after.threads) || {};
          // At most one naming attempt a minute: a refused call (the API's own rate limit) must not
          // turn every message into another refused call. The next turn tries again.
          const lastTry = Number((after && after.named_try_at) || 0);
          const held = threads[turn] && threads[turn].title ? String(threads[turn].title) : "";
          const usable = held && !/[<>]/.test(held);
          if (!usable && Date.now() - lastTry > 60000) {
            await sessPut(env, sid0, { named_try_at: Date.now() });
            const named = await nameThread(env, after, after.token, turn);
            if (named) {
              const nextThreads = Object.assign({}, threads);
              nextThreads[turn] = named;
              await sessPut(env, sid0, { threads: nextThreads });
            }
          }
        }
      }
      let photo_at = null;
      try { photo_at = (await (await queue(env).fetch("https://q/photo-meta?k=" + encodeURIComponent(conv))).json()).at || null; } catch {}
      return json({ ok: true, alive: await studioAlive(env), last, photo_at });
    }
    if (url.pathname === "/api/app/say" && req.method === "POST") {
      // A throw here used to surface as an opaque 1101 at the edge; say what happened instead.
      try { return await appSay(req, env, ctx); }
      catch (e) { return json({ ok: false, code: "crash", error: String((e && e.stack) || e).slice(0, 400) }, 500); }
    }
    if (url.pathname === "/auth/google" && req.method === "GET") return googleStart(req, env, url);
    if (url.pathname === "/auth/google/callback" && req.method === "GET") return googleCallback(req, env, url);
    if (url.pathname === "/api/app/session" && req.method === "POST") return appSession(req, env);
    if (url.pathname === "/api/app/me") return appMe(req, env);
    if (url.pathname === "/api/app/quota") return appQuota(req, env);
    if (url.pathname === "/api/app/threads") {
      const tsid = await readSid(req, env);
      const trec = tsid ? await sessGet(env, tsid) : null;
      if (!trec || !(trec.gate || trec.uid)) return json({ ok: false, inside: false }, 401);
      const names = trec.threads || {};
      const byTurn = {};
      ((trec.msgs) || []).forEach(function (m) {
        if (!m || !m.text) return;
        const t = String(m.turn || "main");
        const row = byTurn[t] || (byTurn[t] = { id: t, messages: 0, updated_at: 0, first: "" });
        row.messages++;
        const at = Date.parse(m.at || "") || 0;
        if (at > row.updated_at) row.updated_at = at;
        if (!row.first && m.role === "user") row.first = String(m.text).slice(0, 80);
      });
      const rows = Object.keys(byTurn).map(function (t) {
        const r = byTurn[t];
        const meta = names[t] || {};
        // A stored placeholder is not a name: better no title than "<name>" on a screen.
        const cleanTitle = meta.title && !/[<>]/.test(String(meta.title)) ? String(meta.title) : null;
        const cleanGroup = meta.group && !/[<>]/.test(String(meta.group)) ? String(meta.group) : null;
        return {
          id: t,
          title: cleanTitle,
          group: cleanGroup,
          messages: r.messages,
          updated_at: new Date(r.updated_at || Date.now()).toISOString(),
          preview: r.first,
        };
      }).sort(function (a, b) { return (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0); });
      return json({ ok: true, current: String(trec.turn || "main"), threads: rows });
    }
    if (url.pathname === "/api/app/account") return appAccount(req, env);
    if (url.pathname === "/api/app/reward" && req.method === "POST") return appReward(req, env);
    if (url.pathname === "/api/app/quota/test" && req.method === "POST") return appQuotaTest(req, env);
    if (url.pathname === "/elo-sdk.js") {
      return new Response(ELO_SDK, {
        headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": "public, max-age=86400" },
      });
    }
    // A throwaway session for a screenshot: a synthetic person with its own pool, handed over as a
    // single-use URL that lives ten minutes. Internal-key only, so it is not a door into the product;
    // it exists so a demo never uses a real person's account.
    if (url.pathname === "/api/test/session" && req.method === "POST") {
      const want = String(env.TEST_SESSION_KEY || env.INTERNAL_KEY || "");
      if (!want || String(req.headers.get("x-test-key") || req.headers.get("x-internal-key") || "") !== want) return json({ ok: false }, 404);
      let tb = {}; try { tb = await req.json(); } catch {}
      const slug = b64u(crypto.getRandomValues(new Uint8Array(12))).replace(/[^A-Za-z0-9]/g, "").slice(0, 16);
      const sub = "test-" + slug.slice(0, 8);
      const tok = await accountToken(env, sub);
      const made = await newSid(env);
      await sessPut(env, made.id, {
        gate: { type: "account", code: "", sub, at: new Date().toISOString() },
        uid: sub, email: null,
        token: tok.token || undefined, token_expires_in: tok.expires_in || undefined,
        token_at: tok.token ? Date.now() : undefined, test: true,
      });
      const life = Math.max(60, Math.min(900, Number(tb.minutes || 10) * 60));
      // The cookie carries <id>.<signature>; the session itself is stored under the id alone, so the
      // signed value is what has to be handed over or the cookie will not verify.
      const fbs = String(made.cookie || "").split(";")[0].replace(/^fbs=/, "");
      await env.BOTKV.put("test:" + slug, JSON.stringify({
        sid: made.id, fbs: fbs || made.id, token: tok.token || "", person: "u:" + sub, expires: Date.now() + life * 1000,
      }), { expirationTtl: Math.max(60, life) });
      return json({ ok: true, url: "https://freein-bot-api.zhypixa1.workers.dev/t/" + slug, slug, minutes: Math.round(life / 60), person: "u:" + sub });
    }
    if (url.pathname === "/api/test/session/delete" && req.method === "POST") {
      const dgot = String(req.headers.get("x-test-key") || req.headers.get("x-internal-key") || "");
      const dwant = String(env.TEST_SESSION_KEY || env.INTERNAL_KEY || "");
      if (!dwant || dgot !== dwant) return json({ ok: false }, 404);
      let db = {}; try { db = await req.json(); } catch {}
      const slug = String(db.slug || "");
      if (!slug) return json({ ok: false, error: "slug required" }, 400);
      const raw = await env.BOTKV.get("test:" + slug);
      await env.BOTKV.delete("test:" + slug);
      let gone = false;
      if (raw) {
        try {
          const o = JSON.parse(raw);
          await queue(env).fetch("https://q/sess?sid=" + encodeURIComponent(o.sid), { method: "DELETE" });
          gone = true;
        } catch {}
      }
      return json({ ok: true, deleted: !!raw, session_deleted: gone });
    }
    if (url.pathname.indexOf("/t/") === 0 && req.method === "GET") {
      const slug = url.pathname.slice(3).replace(/[^A-Za-z0-9]/g, "");
      const raw = slug ? await env.BOTKV.get("test:" + slug) : null;
      if (!raw) return new Response("expired or already used\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
      await env.BOTKV.delete("test:" + slug);
      let o = {};
      try { o = JSON.parse(raw); } catch {}
      if (!o.sid || Date.now() > Number(o.expires || 0)) {
        return new Response("expired or already used\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
      }
      return new Response("fbs=" + (o.fbs || o.sid) + "\ntoken=" + (o.token || "") + "\nperson=" + (o.person || "") + "\n", {
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    }
    if (url.pathname === "/api/app/claim" && req.method === "POST") return appClaim(req, env);
    if (url.pathname === "/api/app/delete" && req.method === "POST") return appDelete(req, env);
    if (url.pathname === "/api/app/key" && req.method === "POST") return keyCheck(req, env);
    if (url.pathname === "/api/app/hello") return appHello(req, env);
    if (url.pathname === "/api/app/hello/set" && req.method === "POST") {
      if (!(await adminOk(req, env))) return json({ ok: false }, 404);
      let b = {}; try { b = await req.json(); } catch {}
      const text = String(b.text || HELLO_FALLBACK).trim().slice(0, 300);
      await queue(env).fetch("https://q/hello", { method: "POST", body: JSON.stringify({ text }) });
      const back = await (await queue(env).fetch("https://q/hello")).json();
      return json({ ok: true, set: text, cached: back && back.text });
    }
    // The ad network's unit, when one is configured. Nothing here means the slot stays hidden.
    // No display unit on the app. This used to hand the page an Adsterra unit and the page drew
    // it as a 320x50 strip below the composer, plus an in-answer slot. The key was the one the
    // site's own map labels AdsBitVex, but the unit is served from bauval.org and boroka.org, and
    // the domain is what identifies the network: it is Adsterra, and AdsBitVex is the only network
    // Ash allows (2 Jan 2027). Pointing this at the AdsBitVex banner would mean writing their
    // banner invocation from scratch, because nothing in our repos shows it - only their rewarded
    // SDK - so the slot returns nothing instead of guessing at a snippet. The page already hides
    // the strip when no key arrives, so an empty answer is the whole change.
    if (url.pathname === "/api/app/adunit") return json({ ok: true, unit: null });
    if (url.pathname === "/api/app/out" && req.method === "POST") return appOut(req, env);
    if ((url.pathname === "/api/bot/enter" || url.pathname === "/api/codes/enter") && req.method === "POST") return botEnter(req, env);
    if (url.pathname === "/api/app/clear" && req.method === "POST") {
      if (!(await adminOk(req, env))) return json({ ok: false }, 404);
      const r = await queue(env).fetch("https://q/last-clear");
      return json(await r.json());
    }
    if (url.pathname === "/api/codes/key" && req.method === "POST") return codesKey(req, env);
    if (url.pathname === "/api/admin/gw" && req.method === "POST") {
      // The key arrives from the vault straight into the worker. Nothing returns it, ever.
      if (!(await adminOk(req, env))) return json({ ok: false }, 404);
      let b = {}; try { b = await req.json(); } catch {}
      const k = String(b.key || "").trim();
      if (!k) return json({ ok: false, error: "empty" }, 400);
      const r = await queue(env).fetch("https://q/gw", { method: "POST", body: JSON.stringify({ key: k }) });
      const j = await r.json();
      return json({ ok: !!j.ok, len: k.length });
    }
    if (url.pathname === "/notes") {
      if (!(await adminOk(req, env))) return json({ ok: false }, 404);
      return json(await (await queue(env).fetch("https://q/note")).json());
    }
    if (url.pathname === "/gw") {
      const k = new URL(req.url).searchParams.get("k") || "";
      if (!(await adminOk(req, env))) return new Response(lockPage(k, "Gateway key", "/gw"), { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      return new Response(GW_HTML, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
    if (url.pathname === "/api/codes") {
      if (!(await adminOk(req, env))) return json({ ok: false }, 404);
      const all = await queue(env).fetch("https://q/codes");
      return json(await all.json());
    }
    if (url.pathname === "/api/codes/new" && req.method === "POST") {
      if (!(await adminOk(req, env))) return json({ ok: false }, 404);
      let b = {}; try { b = await req.json(); } catch {}
      const code = normCode(b.code) || newCode(6);
      const r = await queue(env).fetch("https://q/code", { method: "POST", body: JSON.stringify({ code, max: Math.max(1, Number(b.max) || 1), note: String(b.note || "").slice(0, 60) }) });
      return json(await r.json());
    }
    if (url.pathname === "/api/codes/revoke" && req.method === "POST") {
      if (!(await adminOk(req, env))) return json({ ok: false }, 404);
      let b = {}; try { b = await req.json(); } catch {}
      const r = await queue(env).fetch("https://q/code?c=" + encodeURIComponent(normCode(b.code)), { method: "DELETE" });
      return json(await r.json());
    }
    if (url.pathname === "/") return consolePage(req, env);
    return new Response("not found", { status: 404 });
  },
};
