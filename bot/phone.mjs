// The bot's own cloud Android phone (mobilerun). One device at a time, stopped when the turn ends.
// Free plan is 60 Android minutes a month, so every function here is written to cost as little as
// possible: nothing starts unless a tool asks for it, and the turn's end always stops the device.
import fs from "node:fs";
import path from "node:path";

export const MR_API = "https://api.mobilerun.ai/v1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function phoneCfg(root) {
  let c = {};
  try { c = JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8")); } catch {}
  return {
    key: c.mobilerun_key || process.env.MOBILERUN_API_KEY || "",
    monthly: Number(c.mobilerun_monthly_minutes || 60),
  };
}

export const ledgerPath = (root) => path.join(root, "bot", "phone.json");

export function ledger(root) {
  const month = new Date().toISOString().slice(0, 7);
  let l = {};
  try { l = JSON.parse(fs.readFileSync(ledgerPath(root), "utf8")); } catch {}
  if (l.month !== month) l = { month, minutes: 0, sessions: 0, last: l.last || null };
  l.sessions = l.sessions || 0;
  return l;
}

function saveLedger(root, l) {
  fs.mkdirSync(path.dirname(ledgerPath(root)), { recursive: true });
  fs.writeFileSync(ledgerPath(root), JSON.stringify(l, null, 2) + "\n");
}

export function usage(root) {
  const c = phoneCfg(root);
  const l = ledger(root);
  return { month: l.month, used: Math.round(l.minutes * 10) / 10, remaining: Math.max(0, Math.round((c.monthly - l.minutes) * 10) / 10), sessions: l.sessions };
}

async function api(root, method, p, body, timeoutMs = 25000) {
  const c = phoneCfg(root);
  if (!c.key) throw new Error("ยังไม่ได้ตั้งค่า mobilerun_key ใน config.json");
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(MR_API + p, {
      method,
      headers: Object.assign({ authorization: "Bearer " + c.key }, body ? { "content-type": "application/json" } : {}),
      body: body ? JSON.stringify(body) : undefined,
      signal: ac.signal,
    });
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch {}
    if (!r.ok) throw new Error("mobilerun " + r.status + ": " + String(text).slice(0, 220));
    return j === null ? text : j;
  } finally { clearTimeout(t); }
}

export async function listDevices(root) {
  const j = await api(root, "GET", "/devices");
  return (j && j.items) || [];
}

async function runningDevice(root) {
  try {
    const d = await listDevices(root);
    return d.find((x) => x && ["running", "starting", "awake", "ready", "stopping"].includes(x.state)) || null;
  } catch { return null; }
}

// Starts one device and waits for it to be usable. Refuses when any device is already awake:
// the free plan is 60 minutes a month and two phones at once would burn it twice as fast.
export async function start(root, opts = {}) {
  const u = usage(root);
  if (u.remaining <= 0) return { ok: false, text: `โควต้ามือถือเดือน ${u.month} หมดแล้ว (ใช้ไป ${u.used} จาก ${phoneCfg(root).monthly} นาที) ไม่เปิดเครื่องใหม่` };
  const busy = await runningDevice(root);
  if (busy) return { ok: false, text: `มีมือถือเปิดอยู่แล้ว (${busy.name || busy.id}, สถานะ ${busy.state}) ต้องหยุดตัวเดิมก่อน ถึงจะเปิดตัวใหม่ได้` };

  let j;
  try {
    j = await api(root, "POST", "/devices?deviceType=android_cloud_phone&billing=minute", opts.name ? { name: opts.name } : undefined, 40000);
  } catch (e) {
    const m = String(e.message || e);
    if (/plan_device_slots_exhausted|RESOURCE_EXHAUSTED/.test(m)) return { ok: false, text: "เครื่องยังไม่ว่าง (แผนฟรีมีช่องเดียว) เครื่องเดิมกำลังปิดอยู่ รอสักครู่แล้วลองใหม่" };
    return { ok: false, text: "เปิดเครื่องไม่สำเร็จ: " + m.slice(0, 160) };
  }
  const id = (j && (j.id || (j.device && j.device.id))) || "";
  if (!id) return { ok: false, text: "เปิดเครื่องแล้วแต่ไม่ได้ id กลับมา: " + JSON.stringify(j).slice(0, 200) };

  const l = ledger(root);
  l.device = { id, name: (j && j.name) || opts.name || "freein", started_at: new Date().toISOString() };
  saveLedger(root, l);

  const t0 = Date.now();
  let dev = j;
  while (Date.now() - t0 < 60000) {
    await sleep(2500);
    try { dev = await api(root, "GET", "/devices/" + id); } catch { continue; }
    if (dev && (dev.state === "running" || dev.state === "awake" || dev.state === "ready")) break;
    if (dev && (dev.state === "error" || dev.state === "failed")) return { ok: false, text: "เครื่องเปิดไม่สำเร็จ: " + (dev.stateMessage || dev.state) };
  }
  const ready = dev && (dev.state === "running" || dev.state === "awake" || dev.state === "ready");
  const secs = Math.round((Date.now() - t0) / 1000);
  const u2 = usage(root);
  return {
    ok: !!ready,
    text: (ready ? `เปิดมือถือแล้ว (${id}) ใช้เวลา ${secs} วิ` : `เครื่องยังไม่พร้อมหลัง ${secs} วิ (สถานะ ${dev && dev.state})`)
      + `\nโควต้าเดือน ${u2.month}: ใช้ไป ${u2.used} นาที เหลือ ${u2.remaining} นาที`,
    id,
  };
}

const txt = (e) => String(e.text || e.contentDescription || e.label || "").replace(/\s+/g, " ").trim();

function flat(node, out, depth = 0) {
  if (!node || out.length > 90) return out;
  const b = node.boundsInScreen || node.bounds || null;
  const t = txt(node);
  const clickable = node.isClickable || node.clickable;
  const editable = node.isEditable || node.editable || /EditText|TextField|AutoComplete/i.test(String(node.className || ""));
  if (t || clickable || editable) {
    const cx = b ? Math.round((Number(b.left) + Number(b.right)) / 2) : null;
    const cy = b ? Math.round((Number(b.top) + Number(b.bottom)) / 2) : null;
    out.push(`${out.length + 1}. ${t ? '"' + t.slice(0, 70) + '"' : "(" + (node.className || node.type || "element") + ")"}`
      + (cx !== null ? ` @${cx},${cy}` : "") + (clickable ? " [แตะได้]" : "") + (editable ? " [พิมพ์ได้]" : ""));
  }
  const kids = node.children || node.nodes || [];
  for (const k of kids) flat(k, out, depth + 1);
  return out;
}

export async function state(root) {
  const id = await currentId(root);
  if (!id) return { ok: false, text: "ยังไม่มีมือถือที่เปิดอยู่ ใช้ phone_start ก่อน" };
  const j = await api(root, "GET", `/devices/${id}/ui-state`);
  const tree = (j && (j.a11y_tree || j.a11yTree)) || null;
  const lines = [];
  if (Array.isArray(tree)) { for (const n of tree) flat(n, lines); }
  else if (tree && typeof tree === "object") { flat(tree, lines); }
  const dm = j && j.device_context && j.device_context.display_metrics;
  const head = "จอ " + (dm ? dm.widthPixels + "x" + dm.heightPixels : "?")
    + (tree && tree.packageName ? " · " + tree.packageName : "");
  const focused = j && (j.focusedElement || j.focused_element);
  const kb = j && (j.keyboardVisible !== undefined ? j.keyboardVisible : j.keyboard_visible);
  return {
    ok: true,
    text: head + (focused ? " · ช่องที่โฟกัส: " + String(txt(focused)).slice(0, 40) : "") + (kb ? " · คีย์บอร์ดเปิด" : "")
      + "\n" + (lines.length ? lines.slice(0, 45).join("\n") : "(หน้าจอว่างหรืออ่านไม่ได้ ไม่มี element)"),
  };
}

export async function currentId(root) {
  const l = ledger(root);
  if (l.device && l.device.id) {
    try {
      const d = await api(root, "GET", "/devices/" + l.device.id);
      if (d && d.state && d.state !== "stopped") return l.device.id;
    } catch {}
  }
  const r = await runningDevice(root);
  return r ? r.id : null;
}

export async function tap(root, x, y) {
  const id = await currentId(root);
  if (!id) return { ok: false, text: "ยังไม่มีมือถือที่เปิดอยู่ ใช้ phone_start ก่อน" };
  await api(root, "POST", `/devices/${id}/tap`, { x: Math.round(x), y: Math.round(y) });
  await sleep(1200);
  return { ok: true, text: `แตะที่ ${Math.round(x)},${Math.round(y)} แล้ว` };
}

export async function swipe(root, a) {
  const id = await currentId(root);
  if (!id) return { ok: false, text: "ยังไม่มีมือถือที่เปิดอยู่ ใช้ phone_start ก่อน" };
  await api(root, "POST", `/devices/${id}/swipe`, {
    startX: Math.round(a.x1), startY: Math.round(a.y1), endX: Math.round(a.x2), endY: Math.round(a.y2),
    duration: Math.round(a.duration || 300),
  });
  await sleep(1200);
  return { ok: true, text: `ปัดจาก ${a.x1},${a.y1} ไป ${a.x2},${a.y2} แล้ว` };
}

export async function typeText(root, text, clear) {
  const id = await currentId(root);
  if (!id) return { ok: false, text: "ยังไม่มีมือถือที่เปิดอยู่ ใช้ phone_start ก่อน" };
  await api(root, "POST", `/devices/${id}/keyboard`, { text: String(text), clear: !!clear, completionMode: "committed" });
  await sleep(800);
  return { ok: true, text: `พิมพ์ "${String(text).slice(0, 60)}" แล้ว` };
}

// Saves the PNG under bot/work and hands back the path so the service can put it in the chat.
export async function screenshot(root, work) {
  const id = await currentId(root);
  if (!id) return { ok: false, text: "ยังไม่มีมือถือที่เปิดอยู่ ใช้ phone_start ก่อน" };
  const c = phoneCfg(root);
  const r = await fetch(MR_API + `/devices/${id}/screenshots`, { method: "POST", headers: { authorization: "Bearer " + c.key, "content-type": "application/json" }, body: "{}" });
  if (!r.ok) return { ok: false, text: "จับภาพไม่สำเร็จ: mobilerun " + r.status };
  const buf = Buffer.from(await r.arrayBuffer());
  const file = path.join(work, `phone-${Date.now()}.png`);
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(file, buf);
  return { ok: true, text: `จับภาพหน้าจอแล้ว (${Math.round(buf.length / 1024)} KB) ส่งเข้าแชทให้ดู`, photo: file };
}

export async function stop(root) {
  const id = await currentId(root);
  const l = ledger(root);
  if (!id) {
    if (l.device) { l.device = null; saveLedger(root, l); }
    return { ok: true, text: "ไม่มีมือถือที่เปิดอยู่", already: true };
  }
  await api(root, "POST", `/devices/${id}/stop`, {}, 30000).catch(() => {});
  // The free plan has one device slot: a device that is still "stopping" blocks the next start,
  // so wait for it to be gone before reporting the session finished.
  const t0 = Date.now();
  while (Date.now() - t0 < 40000) {
    try {
      const d = await api(root, "GET", "/devices/" + id);
      if (!d || d.state === "stopped" || d.state === "error") break;
    } catch { break; }
    await sleep(2000);
  }
  const mins = l.device && l.device.started_at ? Math.max(1, Math.ceil((Date.now() - Date.parse(l.device.started_at)) / 60000)) : 1;
  l.minutes = Math.round((l.minutes + mins) * 10) / 10;
  l.sessions = (l.sessions || 0) + 1;
  l.last = { id, started_at: l.device && l.device.started_at, stopped_at: new Date().toISOString(), minutes: mins };
  l.device = null;
  saveLedger(root, l);
  const u = usage(root);
  return { ok: true, text: `ปิดมือถือแล้ว ใช้รอบนี้ ${mins} นาที · เดือน ${u.month} ใช้ไป ${u.used} เหลือ ${u.remaining} นาที`, minutes: mins, used: u.used, remaining: u.remaining };
}

export const isPhoneTool = (name) => name === "phone_start" || name === "phone_state" || name === "phone_tap"
  || name === "phone_swipe" || name === "phone_type" || name === "phone_screenshot" || name === "phone_stop";
