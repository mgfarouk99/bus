/* ERC Transportation — استقبال مكان الباص من Traccar Client والشاشة مقفولة (Cloudflare Worker)
   محتاج KV binding اسمه KV. مفيش كلمات سر هنا.
   السواق بيربط موبايله من التطبيق، فبيتعمل له كود عشوائي، والمكان بيتكتب بصلاحيته هو وبنفس قواعد Firestore.
   المكان بيتسجل بس والرحلة شغالة النهاردة، ومن 5:30 الصبح لحد 7 بالليل بتوقيت القاهرة، والجمعة والسبت إجازة؛ غير كده بيترمي. */
const ORIGIN = "https://mgfarouk99.github.io";
const PROJECT = "bus-lines-bf737";
const API_KEY = "AIzaSyC5BqSWH0HB2nt_qHjp_0TARR8OopJYKJE"; /* مفتاح الويب العام، نفس اللي في التطبيق */
const FS = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const EVERY = 28000, FRESH = 120000, RECHECK = 180000;
const FROM = 5 * 60 + 30, TO = 19 * 60; /* بالدقايق */
const cairoMin = ms => { const [h, m] = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Cairo", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms).split(":"); return h * 60 + Number(m); };
const weekend = ms => ["Fri", "Sat"].includes(new Intl.DateTimeFormat("en-US", { timeZone: "Africa/Cairo", weekday: "short" }).format(ms));
const mem = new Map(); /* code -> { rt, uid, token, exp, line, open, checked, last } */

class Err extends Error { constructor(status, code) { super(code); this.status = status; } }
const str = v => (v && v.stringValue) || "";
async function fsGet(path, token) {
  const r = await fetch(`${FS}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Err(502, "firestore-" + r.status);
  return (await r.json()).fields || {};
}
async function exchange(rt) {
  const r = await fetch(`https://securetoken.googleapis.com/v1/token?key=${API_KEY}`, { method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: rt }) });
  if (r.status === 400 || r.status === 401 || r.status === 403) throw new Err(403, "pair-again");
  if (!r.ok) throw new Err(502, "auth-" + r.status);
  const j = await r.json();
  return { token: j.id_token, uid: j.user_id, exp: Date.now() + (Number(j.expires_in) - 120) * 1000 };
}
async function driver(uid, token) {
  const u = await fsGet(`users/${uid}`, token);
  if (!u || str(u.role) !== "driver" || !str(u.line) || (u.active && u.active.booleanValue === false)) throw new Err(403, "drivers-only");
  return str(u.line);
}
function newCode() {
  const c = "abcdefghjkmnpqrstuvwxyz23456789";
  let s = "";
  while (s.length < 16) for (const b of crypto.getRandomValues(new Uint8Array(24))) if (b < 248 && s.length < 16) s += c[b % 31];
  return s;
}
async function pair(b, env) {
  if (typeof b.r !== "string" || b.r.length < 20 || b.r.length > 4096) throw new Err(400, "bad-request");
  const a = await exchange(b.r);
  await driver(a.uid, a.token);
  const old = await env.KV.get("uid:" + a.uid), code = newCode();
  await env.KV.put("dev:" + code, JSON.stringify({ rt: b.r, uid: a.uid }));
  await env.KV.put("uid:" + a.uid, code);
  if (old) { await env.KV.delete("dev:" + old); mem.delete(old); }
  return { code };
}
const num = v => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v))) ? null : Number(v);
async function readPoint(req, url) {
  const q = Object.fromEntries(url.searchParams);
  let b = {};
  if (req.method === "POST") {
    const t = (await req.text()).slice(0, 20000);
    if (t.trim().startsWith("{")) { try { b = JSON.parse(t); } catch (e) { throw new Err(400, "bad-json"); } }
    else b = Object.fromEntries(new URLSearchParams(t));
  }
  const loc = Array.isArray(b.location) ? b.location[b.location.length - 1] : b.location;
  if (loc && loc.coords) { /* النسخ الجديدة: السرعة متر/ثانية */
    const c = loc.coords;
    return { id: b.device_id || q.id, lat: num(c.latitude), lng: num(c.longitude), acc: num(c.accuracy), spd: num(c.speed), at: when(loc.timestamp) };
  }
  const p = { ...q, ...b }, kn = num(p.speed); /* الشكل القديم: السرعة عقدة */
  return { id: p.id || p.deviceid, lat: num(p.lat), lng: num(p.lon), acc: num(p.accuracy), spd: kn === null ? null : kn * 0.514444, at: when(p.timestamp) };
}
function when(t) {
  if (t === undefined || t === null || t === "") return Date.now();
  const n = Number(t);
  return Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : Date.parse(t);
}
async function point(req, url, env) {
  const p = await readPoint(req, url), now = Date.now();
  if (typeof p.id !== "string" || !/^[a-z0-9]{16}$/.test(p.id)) throw new Err(400, "bad-id");
  const mins = cairoMin(now);
  if (weekend(now) || mins < FROM || mins >= TO) return "off-hours";
  if (p.lat === null || p.lng === null) return "no-location";
  if (Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180) throw new Err(400, "bad-location");
  if (!(Math.abs(now - p.at) < FRESH)) return "old";            /* نقط متخزنة من وقت ما النت كان قاطع */
  let d = mem.get(p.id);
  if (d && now - d.last < EVERY) return "too-soon";
  if (!d) {
    const s = await env.KV.get("dev:" + p.id, "json");
    if (!s) throw new Err(404, "unknown-device");
    d = { ...s, token: "", exp: 0, line: "", open: false, checked: 0, last: 0 };
    mem.set(p.id, d);
  }
  if (now > d.exp) { const a = await exchange(d.rt); d.token = a.token; d.exp = a.exp; }
  if (now - d.checked > RECHECK) {
    d.line = await driver(d.uid, d.token);
    const t = await fsGet(`trips/${d.line}`, d.token);
    d.open = !!t && str(t.day) === new Date().toISOString().slice(0, 10) && str(t.phase) !== "done";
    d.checked = now;
  }
  d.last = now;
  if (!d.open) return "no-trip";
  const f = v => ({ doubleValue: v });
  const r = await fetch(`${FS}/trips/${d.line}?updateMask.fieldPaths=gps&updateMask.fieldPaths=ts&currentDocument.exists=true`, { method: "PATCH",
    headers: { Authorization: `Bearer ${d.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields: { ts: { integerValue: String(now) }, gps: { mapValue: { fields: { lat: f(p.lat), lng: f(p.lng), acc: f(p.acc ?? 0), spd: f(Math.max(0, p.spd ?? 0)) } } } } }) });
  if (!r.ok) { d.checked = 0; throw new Err(502, "firestore-" + r.status); }
  return "saved";
}

export default {
  async fetch(req, env) {
    const h = { "Access-Control-Allow-Origin": ORIGIN, "Access-Control-Allow-Headers": "Content-Type", "Content-Type": "application/json", "Cache-Control": "no-store" };
    const out = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: h });
    if (req.method === "OPTIONS") return new Response(null, { headers: h });
    const url = new URL(req.url);
    try {
      if (req.method === "GET" && url.pathname === "/" && !url.search) return out({ app: "bus-gps", version: 2, kv: !!env.KV });
      if (!env.KV) throw new Err(503, "no-kv");
      if (req.method === "POST" && url.pathname === "/pair") return out(await pair(await req.json().catch(() => ({})), env));
      if (url.pathname === "/") return out({ result: await point(req, url, env) });
      return out({ error: "not-found" }, 404);
    } catch (e) { return out({ error: e.status ? e.message : "server-error" }, e.status || 500); }
  }
};
