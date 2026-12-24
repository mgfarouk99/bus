/* ERC Transportation — إشعار «الباص قرب» (Cloudflare Worker)
   مفيش أي مفتاح سري بيتكتب هنا: مفتاح الإشعارات بيتولد لوحده ويتحفظ في KV،
   وقراية بيانات Firebase بتتم بدخول السواق/المهندس نفسه وبنفس قواعد Firestore.
   المطلوب: KV binding اسمه KV ، ومتغير LINE = كود الخط أو اسمه (خط التجربة). */
const ORIGIN = "https://mgfarouk99.github.io";
const PROJECT = "bus-lines-bf737";
const API_KEY = "AIzaSyC5BqSWH0HB2nt_qHjp_0TARR8OopJYKJE"; /* مفتاح الويب العام، نفس اللي في التطبيق */
const FS = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const PUSH_HOSTS = /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*notify\.windows\.com)$/;

const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const txt = s => new TextEncoder().encode(s);
class Err extends Error { constructor(status, code) { super(code); this.status = status; } }

function val(v) {
  if (!v) return null;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("mapValue" in v) return obj(v.mapValue.fields);
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(val);
  if ("nullValue" in v) return null;
  return Object.values(v)[0];
}
const obj = f => Object.fromEntries(Object.entries(f || {}).map(([k, v]) => [k, val(v)]));

async function fsGet(path, token) {
  const r = await fetch(`${FS}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Err(502, "firestore-" + r.status);
  return obj((await r.json()).fields);
}
async function whoIs(token) {
  if (typeof token !== "string" || token.length > 4096) throw new Err(401, "bad-token");
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${API_KEY}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) });
  if (!r.ok) throw new Err(401, "bad-token");
  const uid = ((await r.json()).users || [])[0]?.localId;
  if (!uid) throw new Err(401, "bad-token");
  const me = await fsGet(`users/${uid}`, token);
  if (!me || me.active === false) throw new Err(403, "no-profile");
  return { uid, ...me };
}
async function keys(env) {
  let k = await env.KV.get("vapid", "json");
  if (!k) {
    const p = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    k = { pub: b64u(await crypto.subtle.exportKey("raw", p.publicKey)), priv: await crypto.subtle.exportKey("jwk", p.privateKey) };
    await env.KV.put("vapid", JSON.stringify(k));
  }
  return k;
}
async function push(endpoint, k) {
  const head = b64u(txt(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const body = b64u(txt(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 3600, sub: ORIGIN + "/bus/" })));
  const key = await crypto.subtle.importKey("jwk", k.priv, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = b64u(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, txt(`${head}.${body}`)));
  const r = await fetch(endpoint, { method: "POST", headers: { TTL: "300", Urgency: "high", Authorization: `vapid t=${head}.${body}.${sig}, k=${k.pub}` } });
  return r.status;
}
async function isTrial(lineId, env, token) {
  const L = await fsGet(`lines/${lineId}`, token);
  const want = String(env.LINE || "").trim();
  if (!L || !want || (lineId !== want && String(L.name || "").trim() !== want)) throw new Err(403, "line-not-in-trial");
  return L;
}

async function subscribe(b, env) {
  const me = await whoIs(b.t);
  if (me.role !== "eng" || !me.line) throw new Err(403, "engineers-only");
  let host = "";
  try { const u = new URL(b.endpoint); if (u.protocol === "https:") host = u.hostname; } catch (e) {}
  if (!PUSH_HOSTS.test(host) || b.endpoint.length > 1024) throw new Err(400, "bad-endpoint");
  await isTrial(me.line, env, b.t);
  await env.KV.put("sub:" + me.uid, b.endpoint, { expirationTtl: 90 * 86400 });
  return { ok: true };
}
async function near(b, env) {
  const me = await whoIs(b.t);
  if (me.role !== "driver" || !me.line) throw new Err(403, "drivers-only");
  const L = await isTrial(me.line, env, b.t);
  const t = await fsGet(`trips/${me.line}`, b.t);
  if (!t || t.day !== new Date().toISOString().slice(0, 10) || !["near", "waiting"].includes(t.phase)) throw new Err(409, "not-near");
  if (t.dir === "back") return { sent: 0, skip: "return-trip" };
  const stop = (L.stops || [])[t.idx || 0];
  if (!stop) throw new Err(409, "no-stop");
  const once = `sent:${me.line}:${stop.id}`;
  if (await env.KV.get(once)) return { sent: 0, skip: "already-sent" };
  await env.KV.put(once, "1", { expirationTtl: 600 });
  const eq = (f, v) => ({ fieldFilter: { field: { fieldPath: f }, op: "EQUAL", value: { stringValue: v } } });
  const q = await fetch(`${FS}:runQuery`, { method: "POST", headers: { Authorization: `Bearer ${b.t}`, "Content-Type": "application/json" },
    body: JSON.stringify({ structuredQuery: { from: [{ collectionId: "users" }], where: { compositeFilter: { op: "AND", filters: [eq("line", me.line), eq("role", "eng")] } } } }) });
  if (!q.ok) throw new Err(502, "firestore-" + q.status);
  const eng = (await q.json()).filter(x => x.document).map(x => ({ uid: x.document.name.split("/").pop(), ...obj(x.document.fields) }))
    .filter(u => u.stop === stop.id && u.active !== false);
  const k = await keys(env);
  let sent = 0, subs = 0;
  await Promise.all(eng.map(async u => {
    const ep = await env.KV.get("sub:" + u.uid);
    if (!ep) return;
    const e = await fsGet(`lines/${me.line}/eng/${u.uid}`, b.t);
    if (e && e.day === t.day && e.abs) return;            /* قال مش جاي النهاردة */
    subs++;
    const st = await push(ep, k).catch(() => 0);
    if (st >= 200 && st < 300) sent++;
    else if (st === 404 || st === 410) await env.KV.delete("sub:" + u.uid);
  }));
  return { sent, subs, engineers: eng.length };
}

export default {
  async fetch(req, env) {
    const h = { "Access-Control-Allow-Origin": ORIGIN, "Access-Control-Allow-Headers": "Content-Type", "Content-Type": "application/json", "Cache-Control": "no-store" };
    const out = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: h });
    if (req.method === "OPTIONS") return new Response(null, { headers: h });
    const p = new URL(req.url).pathname;
    try {
      if (req.method === "GET" && p === "/key") return out({ key: (await keys(env)).pub });
      if (req.method === "POST" && (p === "/sub" || p === "/near")) {
        const b = await req.json().catch(() => { throw new Err(400, "bad-json"); });
        return out(await (p === "/sub" ? subscribe : near)(b || {}, env));
      }
      return out({ error: "not-found" }, 404);
    } catch (e) { return out({ error: e.status ? e.message : "server-error" }, e.status || 500); }
  }
};
