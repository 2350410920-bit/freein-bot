// Sign-in without an invite code. The code used to be the way in; it is not any more, so a first
// claim that carries a verified Google identity and nothing else has to create the account, mint
// the credential and answer the email. A code claim still works for builds in the wild, and a
// phone that claimed with a code still carries its thread over when it signs in.
//
// The ID token here is real: a real RSA key, a real RS256 signature over the real header and
// payload, and only the fetch to Google's certificate endpoint is answered locally. Everything
// after the signature - the issuer, the audience, the expiry, the account record, the limiter -
// runs as it does in production.
import crypto from "node:crypto";
import worker, { Queue } from "../src/index.js";

const CLIENT_ID = "688320787677-399sqs2g621e2t6g5vmi3i6p3v2sesjp.apps.googleusercontent.com";

const results = [];
const check = (n, c, x) => results.push([c ? "PASS" : "FAIL", n, x === undefined ? "" : String(x).slice(0, 220)]);

// ---- a real signing key ----
const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-kid-1", alg: "RS256", use: "sig" };

const b64u = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function idToken(payload, kid = "test-kid-1") {
  const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
  const body = b64u(JSON.stringify(payload));
  const sig = crypto.sign("sha256", Buffer.from(head + "." + body), privateKey);
  return head + "." + body + "." + b64u(sig);
}
const now = Math.floor(Date.now() / 1000);
const goodClaims = (sub, email) => ({ iss: "https://accounts.google.com", aud: CLIENT_ID, sub, email, email_verified: true, iat: now, exp: now + 600 });

// ---- the world ----
const calls = [];
globalThis.fetch = async (url, init) => {
  const u = String(url);
  calls.push({ url: u, body: init && init.body });
  if (u === "https://www.googleapis.com/oauth2/v3/certs") {
    return new Response(JSON.stringify({ keys: [jwk] }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
};

// The API, as far as the bot uses it: minting a session, and the memory calls the carry makes.
const api = {
  minted: 0,
  memory: new Map(),
  async fetch(input, init) {
    const u = String(input);
    const method = (init && init.method) || "GET";
    const auth = ((init && init.headers && (init.headers.authorization || init.headers.Authorization)) || "").replace(/^Bearer\s+/i, "");
    if (/\/v1\/session$/.test(u)) {
      api.minted++;
      return new Response(JSON.stringify({ token: "fi_s_" + "a".repeat(32) + "." + (1700000000 + api.minted) + "." + "b".repeat(32), expires_in: 2592000 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (/\/v1\/me$/.test(u)) {
      return new Response(JSON.stringify({ object: "me", kind: "session", unit: "install:" + "c".repeat(32) }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (/\/v1\/memory\/all/.test(u)) {
      const rows = api.memory.get(auth) || [];
      return new Response(JSON.stringify({ object: "list", data: rows }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (/\/v1\/memory\/append$/.test(u)) {
      const b = JSON.parse(init.body || "{}");
      const rows = api.memory.get(auth) || [];
      rows.push({ id: "m_x", ts: b.ts || now, role: b.role, text: b.text, surface: b.surface });
      api.memory.set(auth, rows);
      return new Response(JSON.stringify({ object: "msg", id: "m_x", created: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (/\/v1\/memory\/delete$/.test(u)) {
      api.memory.delete(auth);
      return new Response(JSON.stringify({ object: "deleted", msg_rows: 0, fact_rows: 0, hist_rows: 0, sub_hash: "h" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("{}", { status: 404 });
  },
};

// The Durable Object, the real class with a Map behind the storage API.
function memStorage() {
  const m = new Map();
  return {
    async get(k) { return m.get(k); },
    async put(k, v) { m.set(k, v); },
    async delete(k) { return m.delete(k); },
    async list({ prefix } = {}) {
      const out = new Map();
      for (const [k, v] of m) if (!prefix || k.startsWith(prefix)) out.set(k, v);
      return out;
    },
    _map: m,
  };
}
function makeEnv() {
  const storage = memStorage();
  const env = {
    GOOGLE_CLIENT_ID: CLIENT_ID,
    AUTH_SECRET: "test-secret",
    BOTKV: { async get() { return null; }, async put() {}, async delete() {} },
    FREEIN: api,
  };
  const queue = new Queue({ storage }, env);
  env.QUEUE = { idFromName: () => "main", get: () => ({ fetch: (url, init) => queue.fetch(new Request(url, init)) }) };
  env._storage = storage;
  return env;
}

const ctx = { waitUntil: () => {} };
const claim = (env, body, headers = {}) =>
  worker.fetch(
    new Request("https://bot.test/api/app/claim", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7", ...headers },
      body: JSON.stringify(body),
    }),
    env,
    ctx
  );

// 1. A first sign-in: an ID token and nothing else.
let env = makeEnv();
let r = await claim(env, { id_token: idToken(goodClaims("google-sub-1", "someone@example.com")) });
let j = await r.json();
check("a first claim with only an ID token is accepted", r.status === 200 && j.ok === true, r.status + " " + JSON.stringify(j).slice(0, 160));
check("it answers a credential", typeof j.token === "string" && j.token.startsWith("fi_s_"), String(j.token).slice(0, 16));
check("it answers the email Google gave us", j.email === "someone@example.com", String(j.email));
check("it spends no code and asks for none", j.code === "" || j.code === undefined || j.code === null, JSON.stringify(j.code));

const acctKey = [...env._storage._map.keys()].find((k) => k.startsWith("acct:"));
check("an account record was created for the subject", !!acctKey && acctKey === "acct:google-sub-1", acctKey || "none");
const acctRec = acctKey && env._storage._map.get(acctKey);
check("the record holds the email and no code", !!acctRec && acctRec.email === "someone@example.com" && !acctRec.code, JSON.stringify(acctRec || {}).slice(0, 160));

// 2. The same person again: still no code, same account, no second record.
const before = [...env._storage._map.keys()].filter((k) => k.startsWith("acct:")).length;
r = await claim(env, { id_token: idToken(goodClaims("google-sub-1", "someone@example.com")) });
j = await r.json();
const after = [...env._storage._map.keys()].filter((k) => k.startsWith("acct:")).length;
check("a second sign-in works with no code", r.status === 200 && j.ok === true, r.status);
check("and creates no second account", after === before, before + " -> " + after);

// 3. Nothing at all is still refused, in words that say what to do.
r = await claim(env, {});
j = await r.json();
check("no token and no code is refused", r.status === 400 && j.code === "empty", r.status + " " + JSON.stringify(j).slice(0, 120));
check("the refusal tells the person to sign in", /Sign in with Google/.test(String(j.error)), j.error);

// 4. A code claim with no ID token still works, for builds already out there.
const env2 = makeEnv();
await env2.QUEUE.get().fetch("https://q/code", { method: "POST", body: JSON.stringify({ code: "OLD123", max: 1 }) });
r = await claim(env2, { code: "OLD123" });
j = await r.json();
check("a code-only claim still works", r.status === 200 && j.ok === true && String(j.token).startsWith("fi_s_"), r.status + " " + JSON.stringify(j).slice(0, 140));

// 5. A code presented beside a Google identity is not spent.
const env3 = makeEnv();
await env3.QUEUE.get().fetch("https://q/code", { method: "POST", body: JSON.stringify({ code: "BESIDE", max: 1 }) });
r = await claim(env3, { code: "BESIDE", id_token: idToken(goodClaims("google-sub-2", "two@example.com")) });
j = await r.json();
const codeRec = env3._storage._map.get("code:BESIDE");
check("a code sent with a token is ignored, not spent", r.status === 200 && codeRec && (codeRec.used || 0) === 0, "used=" + (codeRec && codeRec.used));

// 6. A phone that claimed with a code hands its thread over on first sign-in.
const env4 = makeEnv();
const oldToken = "fi_s_" + "d".repeat(32) + ".1700000000." + "e".repeat(32);
api.memory.set(oldToken, [
  { id: "m_1", ts: 1700000001, role: "user", text: "before signing in", turn: "t1" },
  { id: "m_2", ts: 1700000002, role: "assistant", text: "answered before signing in", turn: "t1" },
]);
r = await claim(env4, { id_token: idToken(goodClaims("google-sub-3", "three@example.com")), carry_token: oldToken });
j = await r.json();
const carriedTo = [...api.memory.entries()].find(([k]) => k !== oldToken && k.startsWith("fi_s_"));
check("a first sign-in carries the device's thread", r.status === 200 && !!carriedTo && carriedTo[1].length === 2, carriedTo ? "rows=" + carriedTo[1].length : "no target");
check("the carried rows keep their text", carriedTo && carriedTo[1].map((x) => x.text).join("|") === "before signing in|answered before signing in", carriedTo ? carriedTo[1].map((x) => x.text).join("|") : "");

// 7. The limits on creating accounts, now that a code does not gate it.
const env5 = makeEnv();
const statuses = [];
for (let i = 0; i < 7; i++) {
  const rr = await claim(env5, { id_token: idToken(goodClaims("limit-sub-" + i, "n" + i + "@example.com")) });
  statuses.push(rr.status);
  if (rr.status === 429) {
    const jj = await rr.json();
    check("a refusal says how long to wait", Number(jj.retry_after) > 0 && /minutes/.test(String(jj.error)), JSON.stringify(jj).slice(0, 160));
    break;
  }
}
check("one address cannot create unlimited accounts", statuses.includes(429), statuses.join(","));
check("the first five from one address are allowed", statuses.slice(0, 5).every((s) => s === 200), statuses.join(","));

let fails = 0;
for (const [s, n, x] of results) {
  if (s === "FAIL") fails++;
  console.log(s, "|", n, "|", x);
}
console.log(results.length - fails + "/" + results.length + " passed");
process.exit(fails ? 1 : 0);
