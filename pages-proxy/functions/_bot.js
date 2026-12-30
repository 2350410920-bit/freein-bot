// One proxy for the bot's own paths on the public host. The page and its API then share an
// origin, so the session cookie is first-party and there is no CORS at all.
export const BOT_ORIGIN = "https://freein-bot-api.zhypixa1.workers.dev";

export async function proxy(request, path) {
  const url = new URL(request.url);
  const target = BOT_ORIGIN + (path || url.pathname) + url.search;
  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.delete("cf-connecting-ip");
  const init = { method: request.method, headers, redirect: "manual" };
  if (request.method !== "GET" && request.method !== "HEAD") init.body = await request.arrayBuffer();
  const res = await fetch(target, init);
  // A cookie the worker set must belong to this host: strip any Domain so the browser keeps it
  // for freein-ai.pages.dev, and keep HttpOnly/Secure/SameSite exactly as the worker sent them.
  const out = new Headers(res.headers);
  const cookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  if (cookies.length) {
    out.delete("set-cookie");
    for (const c of cookies) out.append("set-cookie", c.replace(/;\s*Domain=[^;]*/i, ""));
  }
  out.delete("content-encoding");
  out.delete("content-length");
  return new Response(res.body, { status: res.status, headers: out });
}
