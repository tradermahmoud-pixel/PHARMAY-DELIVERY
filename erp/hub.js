'use strict';
/* مؤشرات «برامجي» — لوحة اللينكات (my-apps) بتسحب من هنا أرقام النهارده عشان تعرضها في كارت البرنامج.
   الرابط مقفول بمفتاح سري (متغيّر HUB_KEY في Render)، ومن غيره بيرجع 404. قراءة بس، مفيش أي كتابة.
   الرد: { ok, at, hero:{label,value,fmt,sub}, stats:[{label,value,fmt,unit,sub,tone}], spark:{label,values} } */
const crypto = require('crypto');

const ORIGINS = (process.env.HUB_ORIGIN || 'https://my-apps-kbcg.onrender.com').split(',').map((s) => s.trim()).filter(Boolean);
const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();

function keyState(req) {
  const key = process.env.HUB_KEY || '';
  if (key.length < 16) return 'off';
  const got = String(req.headers['x-hub-key'] || '');
  return got && crypto.timingSafeEqual(digest(got), digest(key)) ? 'ok' : 'bad';
}

function cors(req, res) {
  const o = req.headers.origin;
  if (!o || !ORIGINS.includes(o)) return;
  res.setHeader('Access-Control-Allow-Origin', o);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'X-Hub-Key');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Max-Age', '600');
}

// شغّال مع Express ومع http العادي. compute = دالة async بترجع { hero, stats, spark } (وممكن at لو الأرقام محسوبة قبل كده)
async function handle(req, res, compute) {
  const send = (status, obj) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(obj));
  };
  cors(req, res);
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  if (req.method !== 'GET') return send(405, { error: 'method' });
  const k = keyState(req);
  if (k === 'off') return send(404, { error: 'off' });
  if (k === 'bad') { await new Promise((r) => setTimeout(r, 400)); return send(401, { error: 'key' }); }
  try {
    send(200, Object.assign({ ok: true, at: new Date().toISOString() }, await compute()));
  } catch (e) {
    console.error('[hub-kpi]', e && e.message);
    send(500, { error: 'kpi' });
  }
}

const n0 = (v) => Math.round(+v || 0).toLocaleString('en-US');

module.exports = { handle, n0 };
