'use strict';
/* صيدلية الجزار — ERP mounted as a sub-app under /erp of the delivery server.
   Shares the same Postgres database but lives entirely in its own schema (default "saydaliya"),
   so the delivery app's tables and data are never touched. Any failure here is contained and
   must NOT bring down the parent (delivery) service. */
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { Pool } = require('pg');

const DATABASE_URL = process.env.DATABASE_URL;
const SCHEMA = (process.env.ERP_SCHEMA || 'saydaliya').replace(/[^a-zA-Z0-9_]/g, '') || 'saydaliya';
// اسم الصيدلية — بييجي من إعداد واحد عشان نفس الكود يشتغل لأكتر من صيدلية. الافتراضي «الجزار».
const PHARM = (process.env.PHARMACY_NAME || 'الجزار').trim() || 'الجزار';

/* توحيد عربي موسّع للبحث: يشيل التشكيل، ويوحّد الألف/الياء/التاء المربوطة/الهمزات،
   والكاف والياء الفارسية، والأرقام العربية↔اللاتينية (٥٠٠ = 500). */
const NORM_FROM = 'أإآىئؤةکی٠١٢٣٤٥٦٧٨٩';
const NORM_TO = 'اااييوهكي0123456789';
// يشيل التشكيل والهمزة، ثم علامات الترقيم (شرطة/نقطة/قوس/شرطة سفلية…) لتوحيد مثل URI-VIN = URIVIN، ثم يوحّد الحروف/الأرقام
function normSql(expr) { return `lower(translate(regexp_replace(regexp_replace(${expr}, '[ًٌٍَُِّْـء]', '', 'g'), '[-./()+_'',*&]', '', 'g'), '${NORM_FROM}', '${NORM_TO}'))`; }
const SEARCH_VER = '4'; // ابعته كل ما يتغيّر تعبير normSql عشان الأعمدة المخزّنة تتبني من جديد
let SCOLS = false; // هل أعمدة البحث المخزّنة (sname/sall) متاحة؟ بتتحدد في migrate

const app = express();
app.set('trust proxy', 1);

// If there is no database, mount a friendly notice instead of crashing the parent.
if (!DATABASE_URL) {
  app.use((_req, res) => res.status(503).send('صيدلية: قاعدة البيانات غير مهيأة (DATABASE_URL).'));
  module.exports = app;
  return;
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: /localhost|127\.0\.0\.1|\/tmp|host=\//.test(DATABASE_URL) || process.env.PGSSL === 'off' ? false : { rejectUnauthorized: false },
  max: 6,
});
pool.on('error', e => console.error('[erp] pool error', e.message));
pool.on('connect', c => { c.query(`SET search_path TO "${SCHEMA}"`).catch(() => {}); });

const SESSION_DAYS = 30;
const COOKIE = 'sd_s';
const now = () => Date.now();
const uidGen = (p = 'u_') => p + crypto.randomBytes(16).toString('base64url').slice(0, 22);

function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(String(pw), salt, 64, { N: 16384, r: 8, p: 1 });
  return 'scrypt$' + salt.toString('base64') + '$' + h.toString('base64');
}
function checkPw(pw, stored) {
  try {
    const [, s, h] = String(stored).split('$');
    const want = Buffer.from(h, 'base64');
    const got = crypto.scryptSync(String(pw), Buffer.from(s, 'base64'), want.length, { N: 16384, r: 8, p: 1 });
    return crypto.timingSafeEqual(want, got);
  } catch (e) { return false; }
}
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
function mergeDoc(cur, patch) {
  const out = isObj(cur) ? { ...cur } : {};
  for (const k of Object.keys(patch)) {
    const v = patch[k];
    if (isObj(v) && isObj(out[k])) out[k] = { ...out[k], ...v };
    else out[k] = v;
  }
  return out;
}
function cookies(req) {
  const o = {};
  (req.headers.cookie || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return o;
}

let ready = false, migrateErr = null;
async function migrate() {
  await pool.query(`CREATE SCHEMA IF NOT EXISTS "${SCHEMA}"`);
  await pool.query(`
    CREATE SEQUENCE IF NOT EXISTS doc_seq;
    CREATE TABLE IF NOT EXISTS docs (
      col text NOT NULL, id text NOT NULL, data jsonb, deleted boolean NOT NULL DEFAULT false,
      seq bigint NOT NULL DEFAULT nextval('doc_seq'), updated_at bigint NOT NULL DEFAULT 0, updated_by text,
      PRIMARY KEY (col, id));
    CREATE INDEX IF NOT EXISTS docs_seq_idx ON docs (seq);
    CREATE TABLE IF NOT EXISTS users (
      id text PRIMARY KEY, username text UNIQUE NOT NULL, name text NOT NULL, pass text NOT NULL,
      role text NOT NULL DEFAULT 'cashier', owner boolean NOT NULL DEFAULT false,
      disabled boolean NOT NULL DEFAULT false, created_at bigint NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS sessions (
      token text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at bigint NOT NULL, last_seen bigint NOT NULL);
    ALTER TABLE users ADD COLUMN IF NOT EXISTS perms jsonb;
    CREATE TABLE IF NOT EXISTS audit (
      id bigserial PRIMARY KEY, user_id text, user_name text, action text, detail text, at bigint NOT NULL);
    CREATE INDEX IF NOT EXISTS audit_at_idx ON audit (at DESC);
  `);
  // أعمدة بحث مطبّعة مخزّنة (Postgres يحافظ عليها تلقائيًا) — بدل حساب التطبيع لكل صنف في كل استعلام
  // sname = الاسم مطبّع، sall = اسم+باركود+مسلسل مطبّع. تتبني مرة واحدة، وتتعاد لو اتغيّر تعبير التطبيع (SEARCH_VER).
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS erp_meta(k text PRIMARY KEY, v text)`);
    const cur = (await pool.query(`SELECT v FROM erp_meta WHERE k='search_cols_ver'`)).rows[0];
    if (!cur || cur.v !== SEARCH_VER) {
      await pool.query(`ALTER TABLE docs DROP COLUMN IF EXISTS sname`);
      await pool.query(`ALTER TABLE docs DROP COLUMN IF EXISTS sall`);
      await pool.query(`ALTER TABLE docs ADD COLUMN sname text GENERATED ALWAYS AS (${normSql("COALESCE(data->>'name','')")}) STORED`);
      await pool.query(`ALTER TABLE docs ADD COLUMN sall text GENERATED ALWAYS AS (${normSql("COALESCE(data->>'name','')||' '||COALESCE(data->>'name_ar','')||' '||COALESCE(data->>'barcode','')||' '||COALESCE(data->>'serial','')")}) STORED`);
      await pool.query(`INSERT INTO erp_meta(k,v) VALUES('search_cols_ver',$1) ON CONFLICT(k) DO UPDATE SET v=$1`, [SEARCH_VER]);
      console.log('[erp] search columns rebuilt to ver', SEARCH_VER);
    }
    SCOLS = true; console.log('[erp] search columns ready');
  } catch (e) { SCOLS = false; console.warn('[erp] search columns unavailable (fallback to expressions):', (e.message || '').split('\n')[0]); }
  // فهارس الأداء (best-effort — أي فشل ما يوقفش الإقلاع) — تسرّع البحث والتجميعات مع كبر البيانات
  const perfIdx = [
    `CREATE EXTENSION IF NOT EXISTS pg_trgm`,
    // فهارس قديمة (تعابير) — تتشال، البحث بقى على الأعمدة المخزّنة
    `DROP INDEX IF EXISTS docs_items_trgm`, `DROP INDEX IF EXISTS docs_cust_trgm`,
    `DROP INDEX IF EXISTS docs_items_nall`, `DROP INDEX IF EXISTS docs_items_nname`,
    // بحث الأصناف على الأعمدة المخزّنة: btree للبادئة (سريع جدًا للحروف الأولى) + trigram للـ«أي مكان» والتقارب
    `CREATE INDEX IF NOT EXISTS docs_sname_pat ON docs (sname text_pattern_ops) WHERE col='items' AND NOT deleted`,
    `CREATE INDEX IF NOT EXISTS docs_sall_pat ON docs (sall text_pattern_ops) WHERE col='items' AND NOT deleted`,
    `CREATE INDEX IF NOT EXISTS docs_sname_trgm ON docs USING gin (sname gin_trgm_ops) WHERE col='items' AND NOT deleted`,
    `CREATE INDEX IF NOT EXISTS docs_sall_trgm ON docs USING gin (sall gin_trgm_ops) WHERE col='items' AND NOT deleted`,
    // مطابقة الباركود بالظبط (القارئ/الكاميرا) والباركودات المربوطة يدويًا
    `CREATE INDEX IF NOT EXISTS docs_items_bc ON docs ((data->>'barcode')) WHERE col='items' AND NOT deleted`,
    `CREATE INDEX IF NOT EXISTS docs_items_serial ON docs ((data->>'serial')) WHERE col='items' AND NOT deleted`,
    `CREATE INDEX IF NOT EXISTS docs_bcmap_item ON docs ((data->>'item')) WHERE col='bcmap' AND NOT deleted`,
    // بحث العملاء (اسم/هاتف)
    `CREATE INDEX IF NOT EXISTS docs_cust_n ON docs USING gin ((${normSql("COALESCE(data->>'name','')||' '||COALESCE(data->>'phone','')")}) gin_trgm_ops) WHERE col='customers' AND NOT deleted`,
    // الفواتير/المبيعات بالتاريخ (ملخّص لوحة التحكم + شاشة الفواتير)
    `CREATE INDEX IF NOT EXISTS docs_sales_date ON docs ((data->>'date')) WHERE col='sales' AND NOT deleted`,
    `CREATE INDEX IF NOT EXISTS docs_sales_ts ON docs (((data->>'ts')::bigint)) WHERE col='sales' AND NOT deleted`,
  ];
  // بناء الفهارس في الخلفية — ما يأخّرش إقلاع السيرفر ولا يفشّله
  (async () => { for (const sql of perfIdx) { try { await pool.query(sql); } catch (e) { console.warn('[erp] idx skip:', (e.message || '').split('\n')[0]); } } console.log('[erp] perf indexes ready'); })();
  const { rows } = await pool.query('SELECT count(*)::int n FROM users');
  if (rows[0].n === 0) {
    const u = (process.env.ERP_ADMIN_USER || 'owner').trim().toLowerCase();
    const p = process.env.ERP_ADMIN_PASSWORD;
    if (p && p.length >= 6) {
      await pool.query('INSERT INTO users(id,username,name,pass,role,owner,created_at) VALUES($1,$2,$3,$4,$5,true,$6)',
        [uidGen(), u, process.env.ERP_ADMIN_NAME || 'المالك', hashPw(p), 'owner', now()]);
      console.log('[erp] owner account created:', u);
    } else {
      console.warn('[erp] no ERP_ADMIN_PASSWORD set — owner not created yet');
    }
  }
  // إعادة تعيين كلمة مرور المالك عند الحاجة (متغيّر بيئة لمرة واحدة — يُحذف بعد الاستخدام)
  const rp = process.env.ERP_RESET_PW;
  if (rp && rp.length >= 6) {
    const ru = (process.env.ERP_ADMIN_USER || 'owner').trim().toLowerCase();
    const r = await pool.query('UPDATE users SET pass=$1, disabled=false WHERE lower(username)=$2',
      [hashPw(rp), ru]);
    console.log('[erp] owner password reset:', ru, 'rows:', r.rowCount);
  }
  // لو الأدوار ماتعملتش لأي سبب، البرنامج يفضل شغال والمستخدمين على شاشاتهم القديمة (access بيرجع للـ perms)
  try { await migrateRoles(); } catch (e) { console.error('[erp] roles migration failed (users keep their old screens):', e.message); }
  ready = true;
}
const migrating = migrate().catch(e => { migrateErr = e; console.error('[erp] migrate failed (ERP disabled, delivery unaffected):', e.message); });

app.use(express.json({ limit: '2mb' }));

async function userByToken(tok) {
  if (!tok) return null;
  const { rows } = await pool.query(
    `SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=$1 AND u.disabled=false`, [tok]);
  if (!rows[0]) return null;
  pool.query('UPDATE sessions SET last_seen=$1 WHERE token=$2', [now(), tok]).catch(() => {});
  return rows[0];
}
async function auth(req, res, next) {
  let u;
  try { u = await userByToken(cookies(req)[COOKIE]); } catch (e) { return res.status(503).json({ error: 'db' }); }
  if (!u) return res.status(401).json({ error: 'unauthenticated' });
  req.user = u;
  // صلاحية الشاشة بتتشيك هنا في السيرفر نفسه، مش بس بإخفاء الزرار (ROUTE_PERMS تحت)
  const path = req.route && req.route.path, need = path && ROUTE_PERMS[path];
  if (need && !can(u, need)) return res.status(403).json({ error: 'مش مسموح لك بالشاشة دي', code: 'forbidden' });
  // الأدوار اللي مش بتشوف التكلفة: نشيل التكلفة والربح من أي رد
  if (!access(u).cost && !NO_STRIP.has(path)) { const j = res.json.bind(res); res.json = body => j(stripCost(body)); }
  next();
}
const base = req => req.baseUrl || '/erp';

app.get('/healthz', (_req, res) => res.type('text').send(ready ? 'ok' : (migrateErr ? 'db-error' : 'starting')));

// مؤشرات «برامجي» (لوحة اللينكات): نفس أرقام لوحة التحكم، بمفتاح HUB_KEY — انظر hub.js
const hub = require('./hub');
const cairoDay = (off = 0) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date(Date.now() - off * 864e5));
async function hubCash() {
  const dr = await pool.query(`SELECT COALESCE(SUM(COALESCE(NULLIF(data->>'balance',''),'0')::numeric) FILTER (WHERE COALESCE(data->>'active','true') <> 'false'),0) AS b, count(*)::int AS n
                               FROM docs WHERE col='gdrawers' AND NOT deleted`);
  if (dr.rows[0].n) return Math.round(+dr.rows[0].b * 100) / 100;
  const m = await pool.query(`SELECT count(*)::int AS n, COALESCE(SUM(CASE WHEN data->>'type'='out' THEN -1 ELSE 1 END * COALESCE(NULLIF(data->>'amount','')::numeric,0)),0) AS b
                              FROM docs WHERE col='cash' AND NOT deleted`);
  return m.rows[0].n ? +m.rows[0].b : null;
}
async function hubAttendance() {
  const ARR = "replace(COALESCE(data->>'arrive',''),'T',' ')";
  const { rows } = await pool.query(`
    WITH c AS (SELECT now() AT TIME ZONE 'Africa/Cairo' AS t),
    a AS (SELECT data FROM docs, c WHERE col='attendance' AND NOT deleted
            AND ((data->>'day') = to_char(c.t,'YYYY-MM-DD') OR ${ARR} >= to_char(c.t - interval '24 hours','YYYY-MM-DD HH24:MI')))
    SELECT
      (SELECT count(DISTINCT data->>'emp_id') FROM a, c WHERE (data->>'day') = to_char(c.t,'YYYY-MM-DD'))::int AS today,
      (SELECT count(DISTINCT data->>'emp_id') FROM a, c WHERE COALESCE(NULLIF(data->>'leave',''), NULLIF(data->>'leave_ts','')) IS NULL
          AND ${ARR} >= to_char(c.t - interval '24 hours','YYYY-MM-DD HH24:MI'))::int AS present`);
  return rows[0] || { today: 0, present: 0 };
}
async function hubKpi() {
  const [S, ST, P, cash, att, vend] = await Promise.all([
    memo('sales', 60000, salesSummaryData), memo('stock', 60000, stockSummaryData), memo('parties', 60000, partiesSummaryData),
    memo('hub_cash', 60000, hubCash), memo('hub_att', 60000, hubAttendance),
    memo('hub_vend', 60000, async () => +(await pool.query(`SELECT COALESCE(SUM(GREATEST(COALESCE(NULLIF(data->>'balance','')::numeric,0),0)),0) AS v
                                                              FROM docs WHERE col='vendors' AND NOT deleted`)).rows[0].v),
  ]);
  const by = {}; (S.daily || []).forEach((r) => { by[r.day] = { sales: +r.sales || 0, profit: +r.profit || 0, n: +r.n || 0 }; });
  const z = { sales: 0, profit: 0, n: 0 };
  const t = by[cairoDay(0)] || z, y = by[cairoDay(1)] || z;
  let mS = 0, mP = 0; const m0 = cairoDay(29);
  for (const d in by) if (d >= m0) { mS += by[d].sales; mP += by[d].profit; }
  const spark = []; for (let i = 13; i >= 0; i--) spark.push(Math.round((by[cairoDay(i)] || z).sales));
  return {
    hero: { label: 'مبيعات اليوم', value: t.sales, fmt: 'money', sub: `${t.n} فاتورة · أمس ${hub.n0(y.sales)}` },
    stats: [
      { label: 'ربح اليوم', value: t.profit, fmt: 'money', sub: `هامش ${t.sales ? Math.round(t.profit / t.sales * 100) : 0}%` },
      { label: 'الحضور دلوقتي', value: att.present, fmt: 'int', unit: 'موظف', sub: `حضروا النهاردة ${att.today}` },
      { label: 'رصيد الخزنة', value: cash, fmt: 'money', sub: cash === null ? 'شغّل مزامنة الخزنة' : 'صافي النقدية (Genius)' },
      { label: 'قيمة المخزون', value: +ST.stock_value || 0, fmt: 'money', sub: `${hub.n0(ST.items)} صنف` },
      { label: 'أصناف تحت الحد', value: +ST.low_count || 0, fmt: 'int', tone: +ST.low_count ? 'bad' : '', sub: 'تحتاج إعادة طلب' },
      { label: 'ديون العملاء', value: +P.cust_debt || 0, fmt: 'money', sub: 'مستحق لنا' },
      { label: 'مديونية الموردين', value: vend, fmt: 'money', sub: 'مستحق علينا' },
      { label: 'مبيعات الشهر', value: mS, fmt: 'money', sub: `ربح ${hub.n0(mP)}` },
    ],
    spark: { label: 'المبيعات — آخر ١٤ يوم', values: spark },
  };
}
app.all('/hub-kpi', (req, res) => hub.handle(req, res, hubKpi));

app.post('/api/login', async (req, res) => {
  try {
    const u = String(req.body.username || '').trim().toLowerCase();
    const p = String(req.body.password || '');
    const { rows } = await pool.query('SELECT * FROM users WHERE username=$1 AND disabled=false', [u]);
    if (!rows[0] || !checkPw(p, rows[0].pass)) return res.status(401).json({ error: 'بيانات الدخول غلط' });
    const tok = crypto.randomBytes(32).toString('base64url');
    await pool.query('INSERT INTO sessions(token,user_id,created_at,last_seen) VALUES($1,$2,$3,$3)', [tok, rows[0].id, now()]);
    res.setHeader('Set-Cookie', `${COOKIE}=${tok}; Path=${base(req)}; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${req.secure ? '; Secure' : ''}`);
    logAudit(rows[0], 'login', 'تسجيل دخول');
    res.json({ ok: true });
  } catch (e) { res.status(503).json({ error: 'server' }); }
});
app.post('/api/logout', async (req, res) => {
  const tok = cookies(req)[COOKIE];
  if (tok) await pool.query('DELETE FROM sessions WHERE token=$1', [tok]).catch(() => {});
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=${base(req)}; HttpOnly; Max-Age=0`);
  res.json({ ok: true });
});

app.get('/api/me', auth, (req, res) => {
  const a = access(req.user);
  res.json({ id: req.user.id, name: req.user.name, username: req.user.username, role: a.role, roleName: a.name, owner: req.user.owner, perms: a.perms, cost: a.cost, pv: permVer(req.user) });
});

app.get('/api/users', auth, async (req, res) => {
  if (!req.user.owner) return res.status(403).json({ error: 'للمالك فقط' });
  const { rows } = await pool.query('SELECT id,name,username,role,owner,disabled,perms,created_at FROM users ORDER BY created_at');
  res.json(rows.map(r => { const a = access(r); return { id: r.id, name: r.name, username: r.username, role: a.role, roleName: a.name, owner: r.owner, disabled: r.disabled, perms: a.perms, cost: a.cost, created_at: Number(r.created_at) || 0 }; }));
});

app.get('/api/sync', auth, async (req, res) => {
  const since = parseInt(req.query.since, 10) || 0;
  // الفواتير والأصناف مش بتتزامن للعميل (كتير جدًا) — بتتقرى من endpoints مخصصة عشان الأداء
  const { rows } = await pool.query(
    "SELECT col,id,data,deleted,seq FROM docs WHERE seq>$1 AND col NOT IN ('sales','items','customers','istats','attendance','gpur','fin_daily','sret','pret','vled','cled','cheques','gcash','gdrawers','gacct','gshifts','po','vital','gtreasury','gexpcats','gsalaries','gcashout','bcmap') ORDER BY seq LIMIT 20000", [since]);
  let seq = since;
  const okCol = c => !READ_PERMS[c] || can(req.user, READ_PERMS[c]); // المجموعات اللي مش من شاشاته مابتوصلّوش
  const docs = [];
  for (const r of rows) { if (r.seq > seq) seq = Number(r.seq); if (okCol(r.col)) docs.push(r.deleted ? { c: r.col, i: r.id, x: true } : { c: r.col, i: r.id, d: r.data }); }
  // تقديم المؤشر لتخطّي مستندات الفواتير المستبعَدة (طالما مفيش صفحة ممتلئة)
  if (rows.length < 20000) {
    const mx = await pool.query('SELECT COALESCE(MAX(seq),$1) m FROM docs WHERE seq>$1', [since]);
    const m = Number(mx.rows[0].m); if (m > seq) seq = m;
  }
  res.json({ full: since === 0, docs, seq });
});

/* ---------- الأدوار والصلاحيات ----------
   كل مستخدم (غير المالك) على دور. الدور = الشاشات المسموحة + هل يشوف التكلفة والربح.
   الأدوار الجاهزة بتتعمل مرة واحدة، والمالك يقدر يعدّلها أو يزوّد أدوار من شاشة «الأدوار».
   «مخصص» = مستخدم قديم من قبل الأدوار: بيفضل على شاشاته اللي كانت متحددة له لحد ما المالك يختار له دور. */
const PERM_KEYS = ['dash', 'pos', 'invoices', 'delivery', 'items', 'stockcard', 'purch', 'returns', 'fin', 'accounts', 'reports', 'report', 'statements', 'cheques', 'cust', 'vend', 'cash', 'shifts', 'finance', 'emp', 'usr', 'audit'];
const OWNER_KEYS = ['usr', 'audit'];                       // للمالك بس، مش بتتدي لأي دور
const SCREEN_KEYS = PERM_KEYS.filter(k => !OWNER_KEYS.includes(k));
const LEGACY_PERMS = ['dash', 'pos', 'items', 'invoices']; // اللي كان الكاشير القديم بيشوفه لو ماتحددلوش شاشات
const ROLE_PRESETS = [
  { id: 'manager', name: 'مدير', cost: true, perms: SCREEN_KEYS },
  { id: 'accountant', name: 'محاسب', cost: true, perms: ['dash', 'invoices', 'purch', 'returns', 'fin', 'accounts', 'reports', 'report', 'statements', 'cheques', 'cust', 'vend', 'cash', 'shifts', 'finance'] },
  { id: 'pharmacist', name: 'صيدلي', cost: false, perms: ['pos', 'invoices', 'delivery', 'items', 'stockcard', 'purch', 'returns', 'cust'] },
  { id: 'cashier', name: 'كاشير', cost: false, perms: ['pos', 'invoices', 'delivery', 'items', 'cust'] },
  { id: 'storekeeper', name: 'أمين مخزن', cost: false, perms: ['items', 'stockcard', 'purch', 'returns'] },
  { id: 'purchasing', name: 'مسؤول مشتريات', cost: true, perms: ['items', 'stockcard', 'purch', 'returns', 'vend', 'statements'] },
  { id: 'supervisor', name: 'مشرف وردية', cost: false, perms: ['dash', 'pos', 'invoices', 'delivery', 'items', 'cust', 'cash', 'shifts', 'emp'] },
];
const cleanKeys = p => Array.isArray(p) ? [...new Set(p.map(String).filter(k => SCREEN_KEYS.includes(k)))] : [];
let ROLES = new Map();
async function loadRoles() {
  const { rows } = await pool.query(`SELECT id,name,perms,cost,builtin,sort FROM "${SCHEMA}".roles ORDER BY sort, name`);
  ROLES = new Map(rows.map(r => [r.id, { id: r.id, name: r.name, perms: cleanKeys(r.perms), cost: !!r.cost, builtin: !!r.builtin, sort: r.sort }]));
}
async function migrateRoles() {
  await pool.query(`CREATE TABLE IF NOT EXISTS "${SCHEMA}".erp_meta(k text PRIMARY KEY, v text);
    CREATE TABLE IF NOT EXISTS "${SCHEMA}".roles (id text PRIMARY KEY, name text NOT NULL, perms jsonb NOT NULL DEFAULT '[]', cost boolean NOT NULL DEFAULT false,
      builtin boolean NOT NULL DEFAULT false, sort int NOT NULL DEFAULT 100, updated_at bigint NOT NULL DEFAULT 0);`);
  const done = (await pool.query(`SELECT 1 FROM "${SCHEMA}".erp_meta WHERE k='roles_v1'`)).rows[0];
  if (!done) { // مرة واحدة بس: الأدوار الجاهزة + المستخدمين الحاليين يفضلوا على نفس شاشاتهم بالظبط
    const c = await pool.connect();
    try {
      await c.query(`SET search_path TO "${SCHEMA}"`);
      await c.query('BEGIN');
      for (const [i, r] of ROLE_PRESETS.entries())
        await c.query(`INSERT INTO "${SCHEMA}".roles(id,name,perms,cost,builtin,sort,updated_at) VALUES($1,$2,$3,$4,true,$5,$6) ON CONFLICT (id) DO NOTHING`,
          [r.id, r.name, JSON.stringify(r.perms), r.cost, i + 1, now()]);
      await c.query(`UPDATE "${SCHEMA}".users SET perms=$1 WHERE NOT owner AND perms IS NULL`, [JSON.stringify(LEGACY_PERMS)]);
      const m = await c.query(`UPDATE "${SCHEMA}".users SET role='custom' WHERE NOT owner`);
      await c.query(`INSERT INTO "${SCHEMA}".erp_meta(k,v) VALUES('roles_v1',$1)`, [String(now())]);
      await c.query('COMMIT');
      console.log('[erp] roles created; existing users kept as custom:', m.rowCount);
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  }
  await loadRoles();
}
/* صلاحيات المستخدم الفعلية: { role, name, perms, cost } */
function access(u) {
  if (!u) return { role: '', name: '', perms: [], cost: false };
  if (u.owner) return { role: 'owner', name: 'المالك', perms: PERM_KEYS.slice(), cost: true };
  const r = ROLES.get(u.role);
  if (r) return { role: r.id, name: r.name, perms: r.perms.slice(), cost: r.cost };
  return { role: 'custom', name: 'مخصص', perms: cleanKeys(Array.isArray(u.perms) ? u.perms : LEGACY_PERMS), cost: true };
}
function userPerms(u) { return access(u).perms; }
const can = (u, keys) => { const p = access(u).perms; return keys.some(k => p.includes(k)); };
// بصمة الصلاحيات: لو اتغيّرت، المتصفح بيرمي الكاش القديم ويحمّل من الأول
const permVer = u => { const a = access(u); return crypto.createHash('sha1').update(JSON.stringify([a.role, a.perms, a.cost])).digest('hex').slice(0, 12); };

/* كل API ← الشاشات اللي تكفي واحدة منها عشان يتفتح. أي API مش هنا = لأي حد داخل (زي /api/me). */
const ROUTE_PERMS = {
  '/api/sales-summary': ['dash'],
  '/api/invoices': ['invoices'],
  '/api/delivery-clients': ['delivery', 'cust'],
  '/api/delivery-orders': ['delivery'], '/api/delivery-status': ['delivery'], '/api/drivers': ['delivery'], '/api/delivery-assign': ['delivery'],
  '/api/items-search': ['pos', 'items', 'stockcard', 'purch', 'returns', 'invoices'],
  '/api/items': ['items'],
  '/api/barcode': ['pos', 'items', 'stockcard', 'purch', 'returns', 'invoices'],
  '/api/items-sell': ['purch'], '/api/purchase-suggest': ['purch'], '/api/match-invoice': ['purch'], '/api/vital': ['purch'],
  '/api/po': ['purch'], '/api/po/:id': ['purch'], '/api/purchases': ['purch'],
  '/api/consumption': ['purch', 'items'], '/api/dead-stock': ['purch', 'items'],
  '/api/financials': ['fin'],
  '/api/report': ['report'],
  '/api/cash-genius': ['cash', 'dash'],
  '/api/expense-cats': ['finance'], '/api/cashout': ['finance'], '/api/salaries': ['finance'],
  '/api/chart-of-accounts': ['accounts'], '/api/accounts': ['accounts'],
  '/api/shifts': ['shifts'],
  '/api/stock-card': ['stockcard', 'items'],
  '/api/attendance': ['emp'], '/api/attendance-report': ['emp'], '/api/attendance-today': ['emp'],
  '/api/returns': ['returns'],
  '/api/statements': ['statements'],
  '/api/cheques': ['cheques'],
  '/api/stock-summary': ['items', 'dash'],
  '/api/parties-summary': ['dash', 'cust', 'vend'],
  '/api/customers': ['cust', 'pos', 'delivery', 'statements'],
  '/api/customer-credit': ['pos'],
  '/api/customer-report': ['cust', 'reports', 'statements'],
  '/api/employee-report': ['emp', 'reports'],
  '/api/rep/employees': ['reports', 'emp'], '/api/rep/customers': ['reports', 'cust'], '/api/rep/vendors': ['reports', 'vend'],
  '/api/rep/expenses': ['reports', 'finance'], '/api/rep/treasury': ['reports', 'cash'],
};
/* الكتابة من الشاشات (/api/write): كل مجموعة ← الشاشات اللي بتكتب فيها. أي مجموعة تانية للمالك بس. */
const WRITE_PERMS = {
  sales: ['pos'], items: ['items', 'pos', 'purch'], purchases: ['purch'], vendors: ['vend', 'purch'], customers: ['cust', 'pos'],
  cash: ['cash', 'pos', 'purch', 'cust', 'vend', 'statements'], employees: ['emp'], attendance: ['emp'],
};
/* القراءة من /api/sync: المجموعات دي بتوصل بس للي معاه شاشة من شاشاتها (الباقي زي الإعدادات لأي حد). */
const READ_PERMS = { purchases: ['purch'], vendors: ['vend', 'purch', 'statements', 'dash'], cash: ['cash', 'dash', 'pos', 'statements'], employees: ['emp', 'shifts', 'finance'] };
/* التكلفة والربح: بتتشال من الردود للأدوار اللي مابتشوفهاش */
const COST_KEYS = new Set(['cost', 'avg_cost', 'buy', 'cost_value', 'last_cost', 'costval', 'profit', 'net_profit', 'gross', 'cogs', 'margin', 'inventory_cost', 'stock_value', 'equity', 'assets', 'hasProfit']);
const NO_STRIP = new Set(['/api/me', '/api/users', '/api/users/:id', '/api/roles', '/api/roles/:id']);
function stripCost(v) {
  if (Array.isArray(v)) return v.map(stripCost);
  if (v && typeof v === 'object' && v.constructor === Object) { const o = {}; for (const k of Object.keys(v)) if (!COST_KEYS.has(k)) o[k] = stripCost(v[k]); return o; }
  return v;
}
async function logAudit(user, action, detail) {
  try {
    await pool.query('INSERT INTO audit(user_id,user_name,action,detail,at) VALUES($1,$2,$3,$4,$5)',
      [user && user.id || null, user && user.name || '', String(action).slice(0, 80), String(detail || '').slice(0, 400), now()]);
  } catch (e) {}
}

/* كاش بسيط للملخّصات — يخفّف المسح المتكرر على السيرفر المجاني (يتصفّر عند أي كتابة) */
const _sum = new Map();
async function memo(key, ttl, fn) { const c = _sum.get(key); if (c && Date.now() - c.t < ttl) return c.v; const v = await fn(); _sum.set(key, { t: Date.now(), v }); return v; }
function bustSummaries() { _sum.clear(); }

// ملخّص المبيعات للوحة التحكم (محسوب في السيرفر — رد صغير وسريع، بكاش ٦٠ث)
app.get('/api/sales-summary', auth, async (_req, res) => {
  try {
    const out = await memo('sales', 60000, salesSummaryData);
    res.json(out);
  } catch (e) { res.status(500).json({ error: 'summary', detail: e.message }); }
});

// الفواتير عند الطلب (صفحة بصفحة) — بدل مزامنتها كلها
app.get('/api/invoices', auth, async (req, res) => {
  try {
    const days = Math.min(400, Math.max(1, parseInt(req.query.days, 10) || 30));
    const lim = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 300));
    const off = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const qraw = String(req.query.q || '').trim();
    const qlike = '%' + qraw.replace(/[%_]/g, '') + '%';
    const { rows } = await pool.query(
      `SELECT id, data FROM docs
       WHERE col='sales' AND NOT deleted
         AND data->>'date' >= to_char((now() AT TIME ZONE 'Africa/Cairo')::date - $1::int, 'YYYY-MM-DD')
         AND ($2='' OR data->>'customer' ILIKE $3 OR data->>'no' ILIKE $3)
       ORDER BY (data->>'ts')::bigint DESC NULLS LAST
       LIMIT $4 OFFSET $5`, [days, qraw, qlike, lim, off]);
    res.json(rows.map(r => Object.assign({ id: r.id }, r.data)));
  } catch (e) { res.status(500).json({ error: 'invoices', detail: e.message }); }
});

app.post('/api/write', auth, async (req, res) => {
  const ops = Array.isArray(req.body.ops) ? req.body.ops : [];
  if (!ops.length) return res.json({ docs: [] });
  if (!req.user.owner) { // كل مجموعة ليها الشاشات اللي بتكتب فيها
    const bad = ops.find(o => { const w = WRITE_PERMS[String(o.c || '')]; return !w || !can(req.user, w); });
    if (bad) return res.status(403).json({ error: 'مش مسموح لك تعدّل في دي', code: 'forbidden', col: String(bad.c || '') });
  }
  const noCost = !access(req.user).cost;
  const client = await pool.connect();
  const out = [];
  try {
    await client.query(`SET search_path TO "${SCHEMA}"`);
    await client.query('BEGIN');
    for (let op of ops) {
      const c = String(op.c || ''), i = String(op.i || '');
      if (!c || !i) continue;
      if (op.op === 'delete') {
        await client.query(`UPDATE docs SET deleted=true, seq=nextval('doc_seq'), updated_at=$3, updated_by=$4 WHERE col=$1 AND id=$2`,
          [c, i, now(), req.user.id]);
        out.push({ c, i, x: true });
      } else {
        let data = op.d || {};
        // اللي مابيشوفش التكلفة مابيعدّلهاش: سعر الشرا بيفضل زي ما هو، وتكلفة سطور البيع من الصنف نفسه
        if (noCost && c === 'items') { data = { ...data }; for (const k of COST_KEYS) delete data[k]; if (op.op !== 'update') op = { ...op, op: 'update' }; }
        if (noCost && c === 'sales' && Array.isArray(data.lines)) {
          const ids = [...new Set(data.lines.map(l => l && l.item).filter(Boolean).map(String))];
          const bm = {}; if (ids.length) (await client.query(`SELECT id, data->>'buy' AS buy FROM docs WHERE col='items' AND id = ANY($1)`, [ids])).rows.forEach(r => { bm[r.id] = +r.buy || 0; });
          data = { ...data, lines: data.lines.map(l => (l && l.item ? { ...l, cost: bm[String(l.item)] || 0 } : l)) };
        }
        if (op.op === 'update') {
          const cur = await client.query('SELECT data FROM docs WHERE col=$1 AND id=$2', [c, i]);
          data = mergeDoc(cur.rows[0] ? cur.rows[0].data : {}, data);
        }
        await client.query(
          `INSERT INTO docs(col,id,data,deleted,seq,updated_at,updated_by) VALUES($1,$2,$3,false,nextval('doc_seq'),$4,$5)
           ON CONFLICT (col,id) DO UPDATE SET data=EXCLUDED.data, deleted=false, seq=nextval('doc_seq'), updated_at=$4, updated_by=$5`,
          [c, i, data, now(), req.user.id]);
        out.push({ c, i, d: data });
      }
    }
    await client.query('COMMIT');
    bustSummaries();
    // سجل التعديلات — ملخّص مختصر لكل كتابة (نتجاهل تحديثات الحالة كتيرة التكرار)
    try {
      const names = { sales: 'فاتورة', customers: 'عميل', vendors: 'مورد', cash: 'حركة خزنة', settings: 'إعدادات', users: 'مستخدم' };
      const g = {};
      for (const o of out) { const c = o.c; if (!names[c]) continue; (g[c] = g[c] || { add: 0, del: 0 }); if (o.x) g[c].del++; else g[c].add++; }
      const parts = Object.keys(g).map(c => `${names[c]}: ${g[c].add ? 'حفظ ' + g[c].add : ''}${g[c].del ? ' حذف ' + g[c].del : ''}`.trim());
      if (parts.length) logAudit(req.user, 'write', parts.join('، '));
    } catch (e) {}
    res.json({ docs: out });
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); res.status(500).json({ error: 'write' }); }
  finally { client.release(); }
});

function cleanPerms(p) { return Array.isArray(p) ? cleanKeys(p) : null; }
const validRole = r => r === 'owner' || r === 'custom' || ROLES.has(r);

app.post('/api/users', auth, async (req, res) => {
  if (!req.user.owner) return res.status(403).json({ error: 'للمالك فقط' });
  const { username, name, password, role, perms } = req.body || {};
  const u = String(username || '').trim().toLowerCase();
  if (!/^[a-z0-9_.-]{2,32}$/.test(u)) return res.status(400).json({ error: 'اسم مستخدم غير صالح' });
  if (!password || password.length < 6) return res.status(400).json({ error: 'كلمة المرور 6 أحرف على الأقل' });
  const r = String(role || 'cashier');
  if (!validRole(r)) return res.status(400).json({ error: 'الدور ده مش موجود' });
  const isOwner = r === 'owner';
  const pj = r === 'custom' ? cleanPerms(perms) : null;
  try {
    await pool.query('INSERT INTO users(id,username,name,pass,role,owner,perms,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [uidGen(), u, String(name || u), hashPw(password), r, isOwner, pj ? JSON.stringify(pj) : null, now()]);
    logAudit(req.user, 'user.add', `إضافة مستخدم: ${name || u} (${u})`);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: 'الاسم مستخدم بالفعل' }); }
});

app.patch('/api/users/:id', auth, async (req, res) => {
  if (!req.user.owner) return res.status(403).json({ error: 'للمالك فقط' });
  const id = String(req.params.id);
  try {
    const cur = await pool.query('SELECT * FROM users WHERE id=$1', [id]);
    const t = cur.rows[0];
    if (!t) return res.status(404).json({ error: 'غير موجود' });
    const b = req.body || {};
    const sets = [], vals = []; let n = 1;
    const log = [];
    if (b.name != null && String(b.name).trim()) { sets.push(`name=$${n++}`); vals.push(String(b.name).trim()); log.push('الاسم'); }
    if (b.role != null && !t.owner) {
      const r = String(b.role || 'cashier');
      if (!validRole(r)) return res.status(400).json({ error: 'الدور ده مش موجود' });
      if (r !== t.role) { sets.push(`role=$${n++}`); vals.push(r); sets.push(`owner=$${n++}`); vals.push(r === 'owner'); log.push('الدور: ' + (r === 'owner' ? 'المالك' : r === 'custom' ? 'مخصص' : ROLES.get(r).name)); }
    }
    if (b.perms != null && !t.owner) { const pj = cleanPerms(b.perms); sets.push(`perms=$${n++}`); vals.push(pj ? JSON.stringify(pj) : null); log.push('الصلاحيات'); }
    if (b.disabled != null) {
      if (t.owner && b.disabled) return res.status(400).json({ error: 'لا يمكن تعطيل المالك' });
      sets.push(`disabled=$${n++}`); vals.push(!!b.disabled); log.push(b.disabled ? 'تعطيل' : 'تفعيل');
    }
    if (b.password != null && String(b.password)) {
      if (String(b.password).length < 6) return res.status(400).json({ error: 'كلمة المرور 6 أحرف على الأقل' });
      sets.push(`pass=$${n++}`); vals.push(hashPw(String(b.password))); log.push('كلمة المرور');
      await pool.query('DELETE FROM sessions WHERE user_id=$1', [id]).catch(() => {});
    }
    if (!sets.length) return res.json({ ok: true });
    vals.push(id);
    await pool.query(`UPDATE users SET ${sets.join(',')} WHERE id=$${n}`, vals);
    logAudit(req.user, 'user.edit', `تعديل ${t.name || t.username}: ${log.join('، ')}`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'تعذّر الحفظ' }); }
});

app.delete('/api/users/:id', auth, async (req, res) => {
  if (!req.user.owner) return res.status(403).json({ error: 'للمالك فقط' });
  const id = String(req.params.id);
  if (id === req.user.id) return res.status(400).json({ error: 'لا يمكن حذف نفسك' });
  try {
    const cur = await pool.query('SELECT name,username,owner FROM users WHERE id=$1', [id]);
    const t = cur.rows[0];
    if (!t) return res.status(404).json({ error: 'غير موجود' });
    if (t.owner) {
      const oc = await pool.query('SELECT count(*)::int c FROM users WHERE owner=true AND disabled=false');
      if (oc.rows[0].c <= 1) return res.status(400).json({ error: 'لا يمكن حذف آخر مالك' });
    }
    await pool.query('DELETE FROM sessions WHERE user_id=$1', [id]).catch(() => {});
    await pool.query('DELETE FROM users WHERE id=$1', [id]);
    logAudit(req.user, 'user.del', `حذف مستخدم: ${t.name || t.username}`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'تعذّر الحذف' }); }
});

/* ---- الأدوار (للمالك بس) ---- */
function roleBody(b, cur) {
  const name = b.name != null ? String(b.name).trim().slice(0, 40) : cur && cur.name;
  if (!name) return { err: 'اكتب اسم الدور' };
  const perms = b.perms != null ? cleanKeys(b.perms) : cur ? cur.perms : [];
  if (!perms.length) return { err: 'اختار شاشة واحدة على الأقل' };
  return { name, perms, cost: b.cost != null ? !!b.cost : !!(cur && cur.cost) };
}
app.get('/api/roles', auth, async (req, res) => {
  if (!req.user.owner) return res.status(403).json({ error: 'للمالك فقط' });
  try {
    const cnt = {}; (await pool.query('SELECT role, count(*)::int n FROM users WHERE NOT owner GROUP BY role')).rows.forEach(r => { cnt[r.role] = r.n; });
    res.json({ screens: SCREEN_KEYS, roles: [...ROLES.values()].map(r => ({ ...r, users: cnt[r.id] || 0 })), custom: cnt.custom || 0 });
  } catch (e) { res.status(500).json({ error: 'roles' }); }
});
app.post('/api/roles', auth, async (req, res) => {
  if (!req.user.owner) return res.status(403).json({ error: 'للمالك فقط' });
  const r = roleBody(req.body || {}); if (r.err) return res.status(400).json({ error: r.err });
  if ([...ROLES.values()].some(x => x.name === r.name)) return res.status(400).json({ error: 'فيه دور بنفس الاسم' });
  try {
    const id = uidGen('r_').toLowerCase().replace(/[^a-z0-9_]/g, '');
    await pool.query('INSERT INTO roles(id,name,perms,cost,builtin,sort,updated_at) VALUES($1,$2,$3,$4,false,100,$5)', [id, r.name, JSON.stringify(r.perms), r.cost, now()]);
    await loadRoles(); logAudit(req.user, 'role.add', `دور جديد: ${r.name}`);
    res.json({ ok: true, id });
  } catch (e) { res.status(500).json({ error: 'تعذّر الحفظ' }); }
});
app.patch('/api/roles/:id', auth, async (req, res) => {
  if (!req.user.owner) return res.status(403).json({ error: 'للمالك فقط' });
  const cur = ROLES.get(String(req.params.id)); if (!cur) return res.status(404).json({ error: 'الدور مش موجود' });
  const r = roleBody(req.body || {}, cur); if (r.err) return res.status(400).json({ error: r.err });
  if ([...ROLES.values()].some(x => x.id !== cur.id && x.name === r.name)) return res.status(400).json({ error: 'فيه دور بنفس الاسم' });
  try {
    await pool.query('UPDATE roles SET name=$2, perms=$3, cost=$4, updated_at=$5 WHERE id=$1', [cur.id, r.name, JSON.stringify(r.perms), r.cost, now()]);
    await loadRoles(); logAudit(req.user, 'role.edit', `تعديل دور: ${r.name}`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'تعذّر الحفظ' }); }
});
app.delete('/api/roles/:id', auth, async (req, res) => {
  if (!req.user.owner) return res.status(403).json({ error: 'للمالك فقط' });
  const cur = ROLES.get(String(req.params.id)); if (!cur) return res.status(404).json({ error: 'الدور مش موجود' });
  try {
    const n = (await pool.query('SELECT count(*)::int n FROM users WHERE role=$1 AND NOT owner', [cur.id])).rows[0].n;
    if (n) return res.status(400).json({ error: `فيه ${n} مستخدم على الدور ده. انقلهم لدور تاني الأول.` });
    await pool.query('DELETE FROM roles WHERE id=$1', [cur.id]);
    await loadRoles(); logAudit(req.user, 'role.del', `حذف دور: ${cur.name}`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'تعذّر الحذف' }); }
});

app.get('/api/audit', auth, async (req, res) => {
  if (!req.user.owner) return res.status(403).json({ error: 'للمالك فقط' });
  try {
    const lim = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 200));
    const off = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const { rows } = await pool.query('SELECT user_name,action,detail,at FROM audit ORDER BY at DESC LIMIT $1 OFFSET $2', [lim, off]);
    res.json(rows.map(r => ({ user: r.user_name, action: r.action, detail: r.detail, at: Number(r.at) })));
  } catch (e) { res.status(500).json({ error: 'audit', detail: e.message }); }
});

/* ---- Genius mirror ingest (token-protected bulk upsert; no DB exposure) ---- */
app.post('/api/ingest', async (req, res) => {
  const tok = process.env.ERP_SYNC_TOKEN;
  if (!tok || req.get('X-Sync-Token') !== tok) return res.status(403).json({ error: 'forbidden' });
  const col = String((req.body && req.body.collection) || '');
  if (!col) return res.status(400).json({ error: 'collection required' });
  const docs = Array.isArray(req.body.docs) ? req.body.docs : [];
  const client = await pool.connect();
  let changed = 0, deleted = 0;
  try {
    await client.query(`SET search_path TO "${SCHEMA}"`);
    await client.query('BEGIN');
    for (const d of docs) {
      const id = String((d && d.id) || '');
      if (!id) continue;
      const r = await client.query(
        `INSERT INTO docs(col,id,data,deleted,seq,updated_at,updated_by)
           VALUES($1,$2,$3,false,nextval('doc_seq'),$4,'genius')
         ON CONFLICT (col,id) DO UPDATE SET data=EXCLUDED.data, deleted=false,
           seq=nextval('doc_seq'), updated_at=$4, updated_by='genius'
         WHERE docs.data IS DISTINCT FROM EXCLUDED.data OR docs.deleted`,
        [col, id, d.data || {}, now()]);
      if (r.rowCount > 0) changed++;
    }
    // optional: soft-delete Genius-sourced docs in this collection that are no longer present
    if (req.body.purge && Array.isArray(req.body.keepIds)) {
      const keep = req.body.keepIds.map(String);
      const r = await client.query(
        `UPDATE docs SET deleted=true, seq=nextval('doc_seq'), updated_at=$2, updated_by='genius'
         WHERE col=$1 AND updated_by='genius' AND NOT deleted AND id <> ALL($3::text[])`,
        [col, now(), keep]);
      deleted = r.rowCount;
    }
    await client.query('COMMIT');
    if (changed || deleted) bustSummaries();
    res.json({ ok: true, collection: col, received: docs.length, changed, deleted });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: 'ingest', detail: e.message });
  } finally { client.release(); }
});

/* ---- تكامل: قراءة عملاء التوصيل (نفس القاعدة، سكيمة public) ---- */
app.get('/api/delivery-clients', auth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT c.id, c.name, c.area, c.orders_count,
         COALESCE(array_agg(DISTINCT p.phone) FILTER (WHERE p.phone IS NOT NULL), '{}') AS phones
       FROM public.clients c LEFT JOIN public.client_phones p ON p.client_id = c.id
       GROUP BY c.id ORDER BY c.orders_count DESC NULLS LAST LIMIT 5000`);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: 'clients', detail: e.message }); }
});

/* ---- تكامل: قراءة طلبات التوصيل من قاعدة الدليفري (نفس القاعدة، سكيمة public) ---- */
app.get('/api/delivery-orders', auth, async (req, res) => {
  try {
    const date = String(req.query.date || '').trim();
    let where, params = [];
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) { where = 'o.day = $1'; params = [date]; }
    else { const days = Math.min(120, Math.max(1, parseInt(req.query.days, 10) || 3)); where = 'o.day >= (CURRENT_DATE - $1::int)'; params = [days]; }
    const { rows } = await pool.query(
      `SELECT o.id, o.no, o.day, o.customer, o.phone, o.address, o.area, o.items, o.amount, o.payment,
              o.status, o.source, o.promise_min, o.created_at, o.out_at, o.delivered_at, o.driver_id, d.name AS driver
       FROM public.orders o LEFT JOIN public.users d ON d.id = o.driver_id
       WHERE ${where} ORDER BY o.created_at DESC LIMIT 800`, params);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: 'delivery', detail: e.message }); }
});

// تغيير حالة طلب توصيل من الصيدلية (جاهز للتوصيل / تم / إلغاء) — متوافق مع منطق الدليفري
app.post('/api/delivery-status', auth, async (req, res) => {
  try {
    const orderId = parseInt(req.body && req.body.orderId, 10);
    const status = String(req.body && req.body.status || '');
    const driverId = (req.body && req.body.driverId) ? parseInt(req.body.driverId, 10) : null;
    if (!orderId) return res.status(400).json({ error: 'طلب غير صحيح' });
    const cur = await pool.query(`SELECT driver_id, status FROM public.orders WHERE id=$1`, [orderId]);
    if (!cur.rows[0]) return res.status(404).json({ error: 'الأوردر مش موجود' });
    let sql, params, note;
    if (status === 'out') {
      const drv = driverId || cur.rows[0].driver_id;
      if (!drv) return res.status(400).json({ error: 'اختار المندوب الأول' });
      const d = await pool.query(`SELECT id FROM public.users WHERE id=$1 AND role='driver' AND active`, [drv]);
      if (!d.rows[0]) return res.status(400).json({ error: 'الطيار مش موجود' });
      sql = `UPDATE public.orders SET driver_id=$2, status='out', out_at=COALESCE(out_at,now()), updated_at=now() WHERE id=$1`; params = [orderId, drv]; note = 'خروج للتوصيل من الصيدلية';
    } else if (status === 'ready') { sql = `UPDATE public.orders SET status='ready', ready_at=now(), updated_at=now() WHERE id=$1`; params = [orderId]; note = 'تجهيز من الصيدلية';
    } else if (status === 'done') { sql = `UPDATE public.orders SET status='done', delivered_at=now(), updated_at=now() WHERE id=$1`; params = [orderId]; note = 'تم التوصيل من الصيدلية';
    } else if (status === 'cancel') { sql = `UPDATE public.orders SET status='cancel', updated_at=now() WHERE id=$1`; params = [orderId]; note = 'إلغاء من الصيدلية';
    } else return res.status(400).json({ error: 'حالة غير معروفة' });
    await pool.query(sql, params);
    await pool.query(`INSERT INTO public.order_changes(order_id,user_id,kind,fields,note) VALUES ($1,NULL,'status',$2,$3)`,
      [orderId, JSON.stringify({ status: [cur.rows[0].status, status === 'out' ? 'out' : status] }), note]).catch(() => {});
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'status', detail: e.message }); }
});

// قائمة المندوبين (من قاعدة الدليفري)
app.get('/api/drivers', auth, async (_req, res) => {
  try {
    const { rows } = await pool.query(`SELECT id, name FROM public.users WHERE role='driver' AND active ORDER BY name`);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: 'drivers', detail: e.message }); }
});

// تعيين مندوب لطلب توصيل (متوافق مع منطق الدليفري + تسجيل في order_changes)
app.post('/api/delivery-assign', auth, async (req, res) => {
  try {
    const orderId = parseInt(req.body && req.body.orderId, 10);
    const driverId = (req.body && req.body.driverId) ? parseInt(req.body.driverId, 10) : null;
    if (!orderId) return res.status(400).json({ error: 'طلب غير صحيح' });
    if (driverId) {
      const d = await pool.query(`SELECT id FROM public.users WHERE id=$1 AND role='driver' AND active`, [driverId]);
      if (!d.rows[0]) return res.status(400).json({ error: 'الطيار مش موجود' });
    }
    const cur = await pool.query(`SELECT driver_id, status FROM public.orders WHERE id=$1`, [orderId]);
    if (!cur.rows[0]) return res.status(404).json({ error: 'الأوردر مش موجود' });
    if (['done', 'cancel'].includes(cur.rows[0].status)) return res.status(400).json({ error: 'الأوردر خلص' });
    await pool.query(`UPDATE public.orders SET driver_id=$2, updated_at=now() WHERE id=$1`, [orderId, driverId]);
    await pool.query(
      `INSERT INTO public.order_changes(order_id,user_id,kind,fields,note) VALUES ($1,NULL,'edit',$2,'تعيين مندوب من الصيدلية')`,
      [orderId, JSON.stringify({ driver_id: [cur.rows[0].driver_id, driverId] })]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'assign', detail: e.message }); }
});

/* ---- بحث الأصناف الذكي (خادمي، على كل الأصناف) + قائمة + ملخّص مخزون ---- */
// توحيد عربي: إزالة التشكيل والهمزات وتوحيد الألف/الياء/التاء المربوطة — في SQL وفي Node بنفس الطريقة
const AR_NORM_SQL = normSql("COALESCE(data->>'name','')||' '||COALESCE(data->>'name_ar','')||' '||COALESCE(data->>'barcode','')||' '||COALESCE(data->>'serial','')");
const NAME_NORM_SQL = normSql("COALESCE(data->>'name','')");
function arNorm(s){ return String(s||'').toLowerCase().replace(/[ًٌٍَُِّْـء]/g,'').replace(/[-./()+_'*&,]/g,'').replace(/[أإآ]/g,'ا').replace(/[ىئی]/g,'ي').replace(/ؤ/g,'و').replace(/ة/g,'ه').replace(/ک/g,'ك').replace(/[٠-٩]/g,d=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).trim(); }

/* بحث الأصناف الموحّد (نقطة البيع + المخزون) — دقيق ومتوقّع:
   الأساس: كل كلمة لازم تكون *جزء فعلي (substring)* من النص (اسم+باركود+مسلسل) — مفيش تقارب يجيب حاجة غلط.
   الترتيب: يبدأ بالبحث ← الاسم فيه البحث كبداية كلمة ← كل الكلمات بداية كلمات ← الاسم.
   التقارب (أخطاء الكتابة) بيشتغل *بس* لو كلمة واحدة ومفيش ولا نتيجة substring — كملاذ أخير زي «هل تقصد؟». */
// فلاتر مشتركة على بيانات الصنف (تُبنى بـ data->> غير مُسمّى، أو i.data->> عند التسمية)
function itemFilters(o, base, pre) {
  const S = e => pre ? e.replace(/data->>/g, pre + 'data->>') : e;
  const STOCK = S(`COALESCE(NULLIF(data->>'stock','')::numeric,0)`);
  const SELL = S(`COALESCE(NULLIF(data->>'sell','')::numeric,0)`);
  if (o.instock) base.push(`${STOCK} > 0`);
  if (o.outstock) base.push(`${STOCK} <= 0`);
  if (o.minp != null) base.push(`${SELL} >= ${base._p(o.minp)}`);
  if (o.maxp != null) base.push(`${SELL} <= ${base._p(o.maxp)}`);
  if (o.cat) base.push(`${S("data->>'category'")} = ${base._p(o.cat)}`);
}
const ITEM_SORTS = {
  name: `{SN} ASC`, name_desc: `{SN} DESC`,
  sell_desc: `{SELL} DESC`, sell_asc: `{SELL} ASC`,
  stock_desc: `{STOCK} DESC`, stock_asc: `{STOCK} ASC`,
  sellval_desc: `({STOCK}*{SELL}) DESC`,
  serial: `COALESCE(NULLIF(data->>'serial','')::numeric,0) ASC`,
};
/* ---- الباركود: مطابقة بالظبط + باركودات مربوطة يدويًا ----
   المزامنة مع Genius بتستبدل بيانات الصنف كلها، فالباركود اللي بيتربط من هنا بيتحفظ في مجموعة لوحده
   (col='bcmap'، id=الباركود، data={item,name,by,at}) والمزامنة مابتلمسهاش. */
function bcClean(v) { return String(v == null ? '' : v).replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[\s\u200e\u200f]/g, ''); }
const bcValid = c => /^[\x21-\x7e]{4,64}$/.test(c);
// نفس الباركود ممكن يتقري UPC-A (١٢ رقم) أو EAN-13 بصفر في الأول
function bcVariants(c) { const out = [c]; if (/^\d{12}$/.test(c)) out.push('0' + c); else if (/^0\d{12}$/.test(c)) out.push(c.slice(1)); return out; }
async function linkedItemIds(raw) {
  const c = bcClean(raw); if (!bcValid(c)) return [];
  return (await pool.query(`SELECT DISTINCT data->>'item' AS item FROM docs WHERE col='bcmap' AND NOT deleted AND id = ANY($1)`, [bcVariants(c)])).rows.map(r => r.item);
}
// الأصناف اللي الباركود ده بتاعها بالظبط (من Genius أو مربوط يدويًا)
async function itemsByBarcode(code, q = pool) {
  const v = bcVariants(code);
  return (await q.query(`SELECT id, data FROM docs WHERE col='items' AND NOT deleted AND (data->>'barcode' = ANY($1)
      OR id IN (SELECT data->>'item' FROM docs WHERE col='bcmap' AND NOT deleted AND id = ANY($1))) ORDER BY data->>'name' LIMIT 20`, [v])).rows;
}
app.get('/api/barcode', auth, async (req, res) => {
  try {
    if (req.query.item) { // الباركودات المربوطة يدويًا على صنف
      const { rows } = await pool.query(`SELECT id FROM docs WHERE col='bcmap' AND NOT deleted AND data->>'item'=$1 ORDER BY id`, [String(req.query.item)]);
      return res.json({ codes: rows.map(r => r.id) });
    }
    const code = bcClean(req.query.code);
    if (!code) return res.status(400).json({ error: 'الباركود فاضي' });
    let rows = await itemsByBarcode(code), by = 'barcode';
    if (!rows.length) { rows = (await pool.query(`SELECT id, data FROM docs WHERE col='items' AND NOT deleted AND data->>'serial'=$1 LIMIT 5`, [code])).rows; by = 'serial'; }
    res.json({ code, by: rows.length ? by : '', items: rows.map(r => Object.assign({ id: r.id }, r.data)) });
  } catch (e) { res.status(500).json({ error: 'barcode', detail: e.message }); }
});
const canLinkBarcode = u => can(u, ['pos', 'items', 'purch']);
app.post('/api/barcode', auth, async (req, res) => {
  if (!canLinkBarcode(req.user)) return res.status(403).json({ error: 'مش مسموح لك تربط باركود', code: 'forbidden' });
  const code = bcClean(req.body && req.body.code), item = String((req.body && req.body.item) || '');
  if (!bcValid(code) || !item) return res.status(400).json({ error: 'الباركود مش صحيح' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // جهازين بيربطوا نفس الباركود في نفس اللحظة: واحد بس يعدّي
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['bcmap:' + bcVariants(code).sort()[0]]);
    const it = (await client.query(`SELECT id, data FROM docs WHERE col='items' AND NOT deleted AND id=$1`, [item])).rows[0];
    if (!it) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'الصنف مش موجود' }); }
    const have = await itemsByBarcode(code, client);
    const other = have.find(r => r.id !== item);
    if (other) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'الباركود ده متسجّل على: ' + (other.data.name || other.id) }); }
    if (!have.length) {
      await client.query(
        `INSERT INTO docs(col,id,data,deleted,seq,updated_at,updated_by) VALUES('bcmap',$1,$2,false,nextval('doc_seq'),$3,$4)
         ON CONFLICT (col,id) DO UPDATE SET data=EXCLUDED.data, deleted=false, seq=nextval('doc_seq'), updated_at=$3, updated_by=$4`,
        [code, { item, name: it.data.name || '', by: req.user.name || '', at: now() }, now(), req.user.id]);
    }
    await client.query('COMMIT');
    if (!have.length) logAudit(req.user, 'write', `ربط باركود ${code} بالصنف: ${it.data.name || item}`);
    res.json({ ok: true, code, item: Object.assign({ id: it.id }, it.data) });
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); res.status(500).json({ error: 'مقدرتش أحفظ الباركود', detail: e.message }); }
  finally { client.release(); }
});
app.delete('/api/barcode', auth, async (req, res) => {
  if (!canLinkBarcode(req.user)) return res.status(403).json({ error: 'مش مسموح لك تفك باركود', code: 'forbidden' });
  try {
    const code = bcClean(req.query.code);
    const r = await pool.query(`UPDATE docs SET deleted=true, seq=nextval('doc_seq'), updated_at=$2, updated_by=$3 WHERE col='bcmap' AND id=$1 AND NOT deleted RETURNING data->>'name' AS name`, [code, now(), req.user.id]);
    if (r.rowCount) logAudit(req.user, 'write', `فك باركود ${code} من الصنف: ${r.rows[0].name || ''}`);
    res.json({ ok: true, removed: r.rowCount });
  } catch (e) { res.status(500).json({ error: 'barcode', detail: e.message }); }
});
async function searchItems(raw, o) {
  const lim = o.lim, off = o.off || 0;
  const SN = SCOLS ? 'sname' : NAME_NORM_SQL, SA = SCOLS ? 'sall' : AR_NORM_SQL;
  const STOCK = `COALESCE(NULLIF(data->>'stock','')::numeric,0)`, SELL = `COALESCE(NULLIF(data->>'sell','')::numeric,0)`;
  const toks = String(raw || '').trim().split(/\s+/).filter(Boolean).slice(0, 6).map(arNorm).filter(Boolean);
  const qf = arNorm(raw || '');
  const P = []; const p = v => { P.push(v); return '$' + P.length; };
  const base = ["col='items'", 'NOT deleted']; base._p = p;
  if (o.low) base.push(`(
    (COALESCE(NULLIF(data->>'min','')::numeric,0)>0 AND COALESCE(NULLIF(data->>'stock','')::numeric,0)<=COALESCE(NULLIF(data->>'min','')::numeric,0))
    OR EXISTS (SELECT 1 FROM docs st WHERE st.col='istats' AND st.id=docs.id
      AND COALESCE(NULLIF(st.data->>'q30','')::numeric,0) > 0
      AND COALESCE(NULLIF(docs.data->>'stock','')::numeric,0) <= COALESCE(NULLIF(st.data->>'q30','')::numeric,0)*0.5)
  )`);
  itemFilters(o, base);
  let matchCond = '', rank = null;
  // ترتيب «الاسم» مع كلمة بحث = الأقرب للبحث الأول (زي نقطة البيع). أي ترتيب تاني بيتطبّق زي ما هو.
  const explicit = !!(o.sort && ITEM_SORTS[o.sort]) && !(o.sort === 'name' && toks.length);
  if (toks.length) {
    matchCond = toks.map(t => `${SA} LIKE ${p('%' + t + '%')}`).join(' AND ');
    const linked = await linkedItemIds(raw); // باركود مربوط يدويًا
    matchCond = linked.length ? ` AND ((${matchCond}) OR id = ANY(${p(linked)}))` : ' AND ' + matchCond;
    // متغيرات الترتيب بتتضاف بس لو هتستخدم، وإلا Postgres بيرفض الاستعلام (could not determine data type of parameter)
    if (!explicit) {
      const wstart = toks.map(t => `(${SN} LIKE ${p(t + '%')} OR ${SN} LIKE ${p('% ' + t + '%')})`).join(' AND ');
      rank = `CASE WHEN ${SN} LIKE ${p(qf + '%')} THEN 0 WHEN ${SN} LIKE ${p('% ' + qf + '%')} THEN 1 WHEN ${wstart} THEN 2 ELSE 3 END`;
    }
  }
  let orderBy;
  if (explicit) orderBy = ITEM_SORTS[o.sort].replace(/\{SN\}/g, SN).replace(/\{SELL\}/g, SELL).replace(/\{STOCK\}/g, STOCK) + `, ${SN}`;
  else if (rank) orderBy = `${rank}, ${SN}`;
  else orderBy = SN;
  const lp = p(lim), op = p(off);
  return (await pool.query(`SELECT id,data FROM docs WHERE ${base.filter(x => typeof x === 'string').join(' AND ')}${matchCond} ORDER BY ${orderBy} LIMIT ${lp} OFFSET ${op}`, P)).rows;
}
// فرز حسب بيانات الاستهلاك (الأكثر مبيعًا / قيمة التكلفة / آخر بيع) — JOIN مع istats
async function itemsByStats(raw, o) {
  const SA = SCOLS ? 'i.sall' : AR_NORM_SQL.replace(/data->>/g, 'i.data->>');
  const SNi = SCOLS ? 'i.sname' : NAME_NORM_SQL.replace(/data->>/g, 'i.data->>');
  const STOCK = `COALESCE(NULLIF(i.data->>'stock','')::numeric,0)`, SELL = `COALESCE(NULLIF(i.data->>'sell','')::numeric,0)`;
  const Q30 = `COALESCE(NULLIF(s.data->>'q30','')::numeric,0)`, AVG = `COALESCE(NULLIF(s.data->>'avg_cost','')::numeric,0)`;
  const P = []; const p = v => { P.push(v); return '$' + P.length; };
  const w = [`i.col='items'`, 'NOT i.deleted']; w._p = p;
  itemFilters(o, w, 'i.');
  const tk = String(raw || '').trim().split(/\s+/).filter(Boolean).slice(0, 6).map(arNorm).filter(Boolean).map(t => `${SA} LIKE ${p('%' + t + '%')}`);
  const linked = tk.length ? await linkedItemIds(raw) : [];
  if (tk.length) w.push(linked.length ? `((${tk.join(' AND ')}) OR i.id = ANY(${p(linked)}))` : tk.join(' AND '));
  const ORD = o.sort === 'sold' ? `${Q30} DESC` : o.sort === 'costval' ? `(${STOCK}*${AVG}) DESC` : `s.data->>'last_sold' DESC`;
  const lp = p(o.lim), op = p(o.off || 0);
  return (await pool.query(`SELECT i.id, i.data FROM docs i JOIN docs s ON s.col='istats' AND s.id=i.id
    WHERE ${w.filter(x => typeof x === 'string').join(' AND ')} ORDER BY ${ORD} NULLS LAST, ${SNi} LIMIT ${lp} OFFSET ${op}`, P)).rows;
}

app.get('/api/items-search', auth, async (req, res) => {
  try {
    const lim = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 40));
    if (!String(req.query.q || '').trim()) return res.json([]);
    const rows = await searchItems(req.query.q, { lim });
    // معدل البيع الشهري (المباع في ٣٠ يوم) لكل صنف — بيظهر جنب السعر في نقطة البيع
    const q30 = {}, ids = rows.map(r => r.id);
    if (ids.length) (await pool.query(`SELECT id, data->>'q30' AS q30 FROM docs WHERE col='istats' AND id = ANY($1)`, [ids])).rows.forEach(r => { q30[r.id] = +r.q30 || 0; });
    res.json(rows.map(r => Object.assign({ id: r.id }, r.data, { q30: q30[r.id] || 0 })));
  } catch (e) { res.status(500).json({ error: 'search', detail: e.message }); }
});

app.get('/api/items', auth, async (req, res) => {
  try {
    const lim = Math.min(300, Math.max(1, parseInt(req.query.limit, 10) || 100));
    const off = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const numq = k => { const v = req.query[k]; return (v != null && v !== '' && !isNaN(+v)) ? +v : null; };
    let sort = String(req.query.sort || '');
    if (sort === 'costval' && !access(req.user).cost) sort = 'sellval_desc'; // الترتيب بالتكلفة بيكشفها
    const o = { lim, off, low: req.query.low === '1', instock: req.query.instock === '1', outstock: req.query.outstock === '1',
      minp: numq('minp'), maxp: numq('maxp'), cat: req.query.cat || null, sort };
    const rows = ['sold', 'lastsold', 'costval'].includes(sort) ? await itemsByStats(req.query.q, o) : await searchItems(req.query.q, o);
    // إثراء ببيانات الاستهلاك (التكلفة/مبيعات ٣٠ي/آخر بيع) لصفحة النتائج
    const ids = rows.map(r => r.id); const SM = {};
    if (ids.length) {
      const st = await pool.query(`SELECT id,data FROM docs WHERE col='istats' AND id = ANY($1)`, [ids]);
      st.rows.forEach(r => SM[r.id] = r.data);
    }
    res.json(rows.map(r => {
      const d = r.data, s = SM[r.id] || {}, stock = +(d.stock) || 0, cost = +(s.avg_cost) || 0, sell = +(d.sell) || 0;
      return Object.assign({ id: r.id }, d, { avg_cost: cost, q30: +(s.q30) || 0, last_sold: s.last_sold || '',
        cost_value: Math.round(stock * cost * 100) / 100, sell_value: Math.round(stock * sell * 100) / 100 });
    }));
  } catch (e) { res.status(500).json({ error: 'items', detail: e.message }); }
});

// أسعار البيع لأصناف بالأرقام (لشاشة مراجعة أمر الشراء) → { itm: sell }
app.get('/api/items-sell', auth, async (req, res) => {
  try {
    const ids = String(req.query.ids || '').split(',').map(x => parseInt(x, 10)).filter(n => n > 0).slice(0, 500).map(n => 'gen_' + n);
    if (!ids.length) return res.json({});
    const { rows } = await pool.query(`SELECT id, data->>'sell' AS sell FROM docs WHERE col='items' AND NOT deleted AND id = ANY($1)`, [ids]);
    const out = {}; rows.forEach(r => { out[r.id.replace('gen_', '')] = +r.sell || 0; });
    res.json(out);
  } catch (e) { res.status(500).json({ error: 'items-sell', detail: e.message }); }
});

// النواقص وأمر الشراء — يجمع المخزون الحالي مع معدلات البيع (istats) ويقترح كميات الطلب
app.get('/api/purchase-suggest', auth, async (req, res) => {
  try {
    const cover = Math.min(120, Math.max(1, parseInt(req.query.cover, 10) || 14)); // أيام التغطية المستهدفة
    // من غير سقف ٣٠٠: بيرجّع كل النواقص (لحد ١٠٠٠٠) — العرض والتقسيم في الواجهة
    const lim = Math.min(10000, Math.max(1, parseInt(req.query.limit, 10) || 10000));
    const toks = String(req.query.q || '').trim().split(/\s+/).filter(Boolean).slice(0, 6).map(arNorm).filter(Boolean);
    const SA = SCOLS ? 'i.sall' : AR_NORM_SQL.replace(/data->>/g, "i.data->>");
    const P = [cover]; const p = v => { P.push(v); return '$' + P.length; };
    let where = `i.col='items' AND NOT i.deleted AND COALESCE(NULLIF(s.data->>'q90','')::numeric,0) > 0`;
    toks.forEach(t => { where += ` AND ${SA} LIKE ${p('%' + t + '%')}`; });
    const onlyShort = req.query.all !== '1';
    const vitalOnly = req.query.vital === '1';
    const stockE = `COALESCE(NULLIF(i.data->>'stock','')::numeric,0)`;
    const avgE = `(COALESCE(NULLIF(s.data->>'q90','')::numeric,0)/90.0)`;
    const needE = `($1::numeric*${avgE} - ${stockE})`;
    if (onlyShort) where += ` AND ${needE} > 0`;
    // عتبة «حيوي تلقائي»: الصنف ضمن أعلى 20% استهلاكًا (q90)
    const thr = Number((await pool.query(
      `SELECT COALESCE(percentile_cont(0.8) WITHIN GROUP (ORDER BY (data->>'q90')::numeric),0) t
       FROM docs WHERE col='istats' AND NOT deleted AND COALESCE(NULLIF(data->>'q90','')::numeric,0) > 0`)).rows[0].t) || 0;
    const q90E = `COALESCE(NULLIF(s.data->>'q90','')::numeric,0)`;
    const vitalE = `(v.id IS NOT NULL OR ${q90E} >= ${thr})`;
    if (vitalOnly) where += ` AND ${vitalE}`;
    P.push(lim);
    const LINES = d => `jsonb_array_elements(CASE WHEN jsonb_typeof(${d}.data->'lines')='array' THEN ${d}.data->'lines' ELSE '[]'::jsonb END)`;
    const sql = `WITH
      -- بيع آخر ٧ أيام (بتوقيت القاهرة) من فواتير البيع المتزامنة
      w AS (SELECT x->>'item' AS item, SUM(COALESCE(NULLIF(x->>'qty','')::numeric,0)) AS q7
            FROM docs d, ${LINES('d')} x
            WHERE d.col='sales' AND NOT d.deleted
              AND (d.data->>'date') >= to_char((now() AT TIME ZONE 'Africa/Cairo') - interval '6 days','YYYY-MM-DD')
            GROUP BY 1),
      -- آخر شراء لكل صنف (بالاسم زي كارت الصنف): المورد + التكلفة + التاريخ
      lp AS (SELECT DISTINCT ON (x->>'name') x->>'name' AS name, d.data->>'vendor' AS vendor,
                    NULLIF(x->>'cost','')::numeric AS cost, d.data->>'date' AS pdate
             FROM docs d, ${LINES('d')} x
             WHERE d.col='gpur' AND NOT d.deleted
             ORDER BY x->>'name', COALESCE(NULLIF(d.data->>'ts','')::bigint,0) DESC)
      SELECT i.data->>'name' AS name, i.data->>'name_ar' AS name_ar, i.data->>'barcode' AS barcode,
        i.id, ${stockE} AS stock,
        COALESCE(NULLIF(s.data->>'q30','')::numeric,0) AS q30,
        COALESCE(w.q7,0) AS q7,
        lp.cost AS last_cost, lp.vendor AS last_vendor, lp.pdate AS last_pur,
        ${q90E} AS q90,
        s.data->>'last_sold' AS last_sold,
        ROUND(${avgE},2) AS avg_daily,
        CASE WHEN ${avgE} > 0 THEN ROUND(${stockE}/${avgE},0) ELSE NULL END AS days_cover,
        GREATEST(0, CEIL(${needE})) AS suggest,
        (v.id IS NOT NULL) AS vital_manual,
        ${vitalE} AS vital,
        COALESCE(NULLIF(s.data->>'avg_cost','')::numeric,0) AS avg_cost,
        COALESCE(NULLIF(i.data->>'sell','')::numeric,0) AS sell,
        COALESCE(NULLIF(i.data->>'min','')::numeric,0) AS min
      FROM docs i LEFT JOIN docs s ON s.col='istats' AND s.id=i.id
        LEFT JOIN docs v ON v.col='vital' AND v.id=i.id AND NOT v.deleted
        LEFT JOIN w ON w.item = i.id
        LEFT JOIN lp ON lp.name = i.data->>'name'
      WHERE ${where}
      ORDER BY ${vitalE} DESC, CASE WHEN ${avgE}>0 THEN ${stockE}/${avgE} ELSE 999999 END ASC, q90 DESC
      LIMIT $${P.length}`;
    const rows = (await pool.query(sql, P)).rows;
    res.json(rows.map(r => ({ ...r, vital_src: r.vital_manual ? 'manual' : (r.vital ? 'auto' : '') })));
  } catch (e) { res.status(500).json({ error: 'purchase', detail: e.message }); }
});

/* ===== مطابقة فاتورة المورد بالأصناف (استيراد إكسيل/صورة) =====
   الإشارات: سعر الجمهور (الجبري) الأقوى + التركيز + عدد الأقراص/الشرايط + اسم الصنف.
   أسماء المورد ممكن تكون عربي/إنجليزي/هربي، فبنعتمد على السعر الثابت كمفتاح أساسي. */
const UNIT_MAP = { gm: 'g', 'جم': 'g', 'مجم': 'mg', 'ملجم': 'mg', 'مل': 'ml', 'وحده': 'iu', 'وحدة': 'iu' };
function parseMed(name) {
  const s = ' ' + String(name || '').toLowerCase().replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)) + ' ';
  const strengths = [];
  const reS = /(\d+(?:\.\d+)?)\s*(mcg|mg|ml|gm|g|iu|%|مجم|ملجم|مل|جم|وحده|وحدة)/gi;
  let m; while ((m = reS.exec(s))) { let u = m[2].toLowerCase(); u = UNIT_MAP[u] || u; strengths.push((m[1].replace(/\.0+$/, '')) + u); }
  let pack = 0;
  const mp = /(\d+)\s*(tablets?|tabs?|capsules?|caps?|اقراص|أقراص|اقرا|قرص|شرايط|شريط|strips?|ampoules?|amps?|vials?|فيال|امبولات|امبول|كبسولات|كبسوله|كبسول|حبه|حبات)/i.exec(s);
  if (mp) pack = parseInt(mp[1], 10) || 0;
  return { strengths: [...new Set(strengths)], pack };
}
function medTokens(name) {
  return arNorm(name).split(/\s+/).filter(t => t && t.length >= 2 && !/^\d+(\.\d+)?$/.test(t));
}
async function matchIndex() {
  return memo('match_idx', 300000, async () => {
    const r = await pool.query(`SELECT id, data->>'name' AS name, data->>'name_ar' AS name_ar,
      COALESCE(NULLIF(data->>'sell','')::numeric,0) AS sell FROM docs WHERE col='items' AND NOT deleted`);
    const byPrice = new Map();
    for (const row of r.rows) {
      const full = (row.name || '') + ' ' + (row.name_ar || '');
      const pm = parseMed(full);
      const rec = { id: row.id, name: row.name || row.name_ar || '', sell: +row.sell || 0,
        strengths: pm.strengths, pack: pm.pack, toks: medTokens(full) };
      const key = Math.round((+row.sell || 0) * 100);
      if (!byPrice.has(key)) byPrice.set(key, []);
      byPrice.get(key).push(rec);
    }
    return { byPrice };
  });
}
function scoreInvoiceLine(line, idx) {
  const pub = +line.pub_price || 0;
  const pm = parseMed(line.name);
  const ltoks = new Set(medTokens(line.name));
  let cands = [];
  if (pub > 0) {
    const key = Math.round(pub * 100), band = Math.max(1, Math.round(pub * 100 * 0.01));
    for (let k = key - band; k <= key + band; k++) { const a = idx.byPrice.get(k); if (a) cands = cands.concat(a); }
  }
  const best = [];
  for (const c of cands) {
    let sc = 0;
    if (pub > 0 && c.sell > 0) { const d = Math.abs(c.sell - pub) / pub; sc += d < 0.001 ? 50 : d < 0.01 ? 40 : d < 0.03 ? 22 : 0; }
    let shared = 0; for (const t of c.toks) if (ltoks.has(t)) shared++;
    const nameScore = ltoks.size ? shared / ltoks.size : 0; sc += nameScore * 30;
    if (pm.strengths.length && c.strengths.length) { const inter = c.strengths.filter(x => pm.strengths.includes(x)).length; sc += inter > 0 ? 15 : -22; }
    if (pm.pack && c.pack) sc += pm.pack === c.pack ? 10 : -16;
    if (sc > 5) best.push({ id: c.id, name: c.name, sell: c.sell, score: Math.round(sc) });
  }
  best.sort((a, b) => b.score - a.score);
  const top3 = best.slice(0, 3), top = top3[0];
  let confidence = 'none';
  if (top) confidence = top.score >= 72 ? 'high' : top.score >= 46 ? 'medium' : 'low';
  return { name: line.name, qty: +line.qty || 0, pub_price: pub, pur_price: +line.pur_price || 0,
    disc: +line.disc || 0, exp: line.exp || null, parsed: { strengths: pm.strengths, pack: pm.pack },
    candidates: top3, matched: top ? top.id : null, confidence };
}
app.post('/api/match-invoice', auth, async (req, res) => {
  try {
    const lines = Array.isArray(req.body && req.body.lines) ? req.body.lines.slice(0, 600) : [];
    if (!lines.length) return res.json({ items: [] });
    const idx = await matchIndex();
    res.json({ items: lines.map(l => scoreInvoiceLine(l, idx)) });
  } catch (e) { res.status(500).json({ error: 'match-invoice', detail: e.message }); }
});

/* ===== الأصناف الحيوية + أوامر الشراء (تتحوّل لـ Genius كفاتورة عبر الأجنت) ===== */
// تعليم/إلغاء صنف حيوي يدويًا
app.post('/api/vital', auth, async (req, res) => {
  try {
    const id = String(req.body && req.body.id || '').trim();
    if (!id) return res.status(400).json({ error: 'id required' });
    const on = !!(req.body && req.body.vital);
    if (on) {
      await pool.query(`INSERT INTO docs(col,id,data,deleted,seq,updated_at,updated_by)
        VALUES('vital',$1,$2,false,nextval('doc_seq'),$3,$4)
        ON CONFLICT (col,id) DO UPDATE SET data=EXCLUDED.data, deleted=false, seq=nextval('doc_seq'), updated_at=$3`,
        [id, { vital: true, by: req.user.name, at: now() }, now(), req.user.id]);
    } else {
      await pool.query(`UPDATE docs SET deleted=true, seq=nextval('doc_seq'), updated_at=$2 WHERE col='vital' AND id=$1`, [id, now()]);
    }
    bustSummaries();
    res.json({ ok: true, id, vital: on });
  } catch (e) { res.status(500).json({ error: 'vital', detail: e.message }); }
});

app.get('/api/po', auth, async (_req, res) => {
  try {
    const { rows } = await pool.query(`SELECT id,data FROM docs WHERE col='po' AND NOT deleted ORDER BY COALESCE((data->>'at')::bigint,0) DESC LIMIT 300`);
    res.json(rows.map(r => ({ id: r.id, ...r.data })));
  } catch (e) { res.status(500).json({ error: 'po', detail: e.message }); }
});

// إنشاء/تعديل أمر شراء (status: draft | pending)
/* آخر تكلفة شرا لكل صنف (من فواتير الشرا المتزامنة، ولو مفيش: متوسط التكلفة) → { itm: cost } */
async function lastCosts(itms) {
  const ids = [...new Set(itms.map(n => parseInt(n, 10)).filter(n => n > 0))].map(n => 'gen_' + n);
  if (!ids.length) return {};
  const { rows } = await pool.query(`
    WITH it AS (SELECT id, data->>'name' AS name FROM docs WHERE col='items' AND id = ANY($1)),
    lp AS (SELECT DISTINCT ON (x->>'name') x->>'name' AS name, NULLIF(x->>'cost','')::numeric AS cost
           FROM docs d, jsonb_array_elements(CASE WHEN jsonb_typeof(d.data->'lines')='array' THEN d.data->'lines' ELSE '[]'::jsonb END) x
           WHERE d.col='gpur' AND NOT d.deleted AND x->>'name' IN (SELECT name FROM it)
           ORDER BY x->>'name', COALESCE(NULLIF(d.data->>'ts','')::bigint,0) DESC)
    SELECT it.id, COALESCE(lp.cost, NULLIF(s.data->>'avg_cost','')::numeric, 0) AS cost
    FROM it LEFT JOIN lp ON lp.name = it.name LEFT JOIN docs s ON s.col='istats' AND s.id = it.id`, [ids]);
  const o = {}; rows.forEach(r => { o[r.id.replace('gen_', '')] = +r.cost || 0; }); return o;
}
app.post('/api/po', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const id = String(b.id || ('po_' + Date.now()));
    const lines = Array.isArray(b.lines) ? b.lines.filter(l => l && l.itm && (+l.qty) > 0).map(l => ({
      itm: parseInt(l.itm, 10), name: String(l.name || ''), qty: +l.qty, price: +l.price || 0, sell: +l.sell || 0,
      disc: +l.disc || 0, exp: /^\d{4}-\d{2}-\d{2}$/.test(l.exp || '') ? l.exp : null,
    })) : [];
    if (!lines.length) return res.status(400).json({ error: 'لا توجد أصناف' });
    if (!b.vendor_id) return res.status(400).json({ error: 'اختر المورد' });
    // اللي مابيشوفش التكلفة: أي صنف من غير سعر شرا بياخد آخر تكلفة له، عشان أمر الشراء مايروحش Genius بأسعار صفر
    if (!access(req.user).cost && lines.some(l => !(l.price > 0))) {
      const lc = await lastCosts(lines.filter(l => !(l.price > 0)).map(l => l.itm));
      lines.forEach(l => { if (!(l.price > 0)) l.price = Math.round((lc[l.itm] || 0) * 100) / 100; });
    }
    const status = b.status === 'pending' ? 'pending' : 'draft';
    const total = lines.reduce((s, l) => s + l.qty * l.price, 0);
    const data = {
      no: String(b.no || id.replace('po_', '')),
      vendor_id: parseInt(b.vendor_id, 10) || null, vendor_name: String(b.vendor_name || ''), vendor_code: String(b.vendor_code || ''),
      lines, total: Math.round(total * 100) / 100, notes: String(b.notes || ''),
      status, by: req.user.name, at: now(), genius_pth: b.genius_pth || null, error: null,
    };
    await pool.query(`INSERT INTO docs(col,id,data,deleted,seq,updated_at,updated_by)
       VALUES('po',$1,$2,false,nextval('doc_seq'),$3,$4)
       ON CONFLICT (col,id) DO UPDATE SET data=EXCLUDED.data, deleted=false, seq=nextval('doc_seq'), updated_at=$3`,
      [id, data, now(), req.user.id]);
    if (status === 'pending') logAudit(req.user, 'po.send', `أمر شراء ${data.no} ← ${data.vendor_name} (${lines.length} صنف)`);
    bustSummaries();
    res.json({ ok: true, id, ...data });
  } catch (e) { res.status(500).json({ error: 'po-save', detail: e.message }); }
});

app.delete('/api/po/:id', auth, async (req, res) => {
  try {
    await pool.query(`UPDATE docs SET deleted=true, seq=nextval('doc_seq'), updated_at=$2 WHERE col='po' AND id=$1`, [String(req.params.id), now()]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'po-del', detail: e.message }); }
});

// (أجنت) سحب أوامر الشراء المعلّقة للكتابة في Genius
app.get('/api/po-pull', async (req, res) => {
  const tok = process.env.ERP_SYNC_TOKEN;
  if (!tok || req.get('X-Sync-Token') !== tok) return res.status(403).json({ error: 'forbidden' });
  try {
    const { rows } = await pool.query(`SELECT id,data FROM docs WHERE col='po' AND NOT deleted AND data->>'status'='pending' ORDER BY COALESCE((data->>'at')::bigint,0) ASC LIMIT 50`);
    res.json(rows.map(r => ({ id: r.id, ...r.data })));
  } catch (e) { res.status(500).json({ error: 'po-pull', detail: e.message }); }
});

// (أجنت) تأكيد كتابة أمر الشراء في Genius
app.post('/api/po-confirm', async (req, res) => {
  const tok = process.env.ERP_SYNC_TOKEN;
  if (!tok || req.get('X-Sync-Token') !== tok) return res.status(403).json({ error: 'forbidden' });
  try {
    const id = String(req.body && req.body.id || '');
    if (!id) return res.status(400).json({ error: 'id required' });
    const cur = await pool.query(`SELECT data FROM docs WHERE col='po' AND id=$1`, [id]);
    if (!cur.rows.length) return res.status(404).json({ error: 'not found' });
    const data = cur.rows[0].data;
    if (req.body.ok) { data.status = 'done'; data.genius_pth = req.body.pth || null; data.error = null; data.done_at = now(); }
    else { data.status = 'failed'; data.error = String(req.body.error || 'خطأ غير معروف'); }
    await pool.query(`UPDATE docs SET data=$2, seq=nextval('doc_seq'), updated_at=$3 WHERE col='po' AND id=$1`, [id, data, now()]);
    bustSummaries();
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'po-confirm', detail: e.message }); }
});

// المحاسبة والأرباح — قائمة دخل من الملخّص المالي اليومي (fin_daily)
app.get('/api/financials', auth, async (req, res) => {
  try {
    const re = /^\d{4}-\d{2}-\d{2}$/;
    const to = re.test(req.query.to || '') ? req.query.to : new Date().toISOString().slice(0, 10);
    let from = req.query.from;
    if (!re.test(from || '')) { const d = new Date(to + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - 29); from = d.toISOString().slice(0, 10); }
    // يُحسب مباشرة من الفواتير المتزامنة (sales) — مفيش انتظار لمجموعة منفصلة
    const { rows } = await pool.query(
      `SELECT d.data->>'date' AS date,
         COALESCE(SUM(li.rev),0) AS revenue,
         COALESCE(SUM(li.cogs),0) AS cogs,
         SUM(COALESCE((d.data->>'discount')::numeric,0)) AS discount,
         count(*) AS invoices
       FROM docs d LEFT JOIN LATERAL (
         SELECT SUM((l->>'price')::numeric*(l->>'qty')::numeric) AS rev,
                SUM(COALESCE((l->>'cost')::numeric,0)*(l->>'qty')::numeric) AS cogs
         FROM jsonb_array_elements(CASE WHEN jsonb_typeof(d.data->'lines')='array' THEN d.data->'lines' ELSE '[]'::jsonb END) l
       ) li ON true
       WHERE d.col='sales' AND NOT d.deleted AND (d.data->>'date') BETWEEN $1 AND $2
       GROUP BY d.data->>'date' ORDER BY d.data->>'date'`, [from, to]);
    let revenue = 0, cogs = 0, discount = 0, invoices = 0;
    const series = rows.map(r => {
      revenue += +r.revenue; cogs += +r.cogs; discount += +r.discount; invoices += +r.invoices;
      return { date: r.date, revenue: +r.revenue, cogs: +r.cogs, gross: Math.round((+r.revenue - +r.discount - +r.cogs) * 100) / 100 };
    });
    const net_sales = revenue - discount, gross = net_sales - cogs;
    const rnd = x => Math.round(x * 100) / 100;
    res.json({
      from, to, revenue: rnd(revenue), discount: rnd(discount), net_sales: rnd(net_sales),
      cogs: rnd(cogs), gross: rnd(gross), margin: net_sales ? Math.round(gross / net_sales * 1000) / 10 : 0,
      invoices, avg_invoice: invoices ? rnd(net_sales / invoices) : 0, series,
    });
  } catch (e) { res.status(500).json({ error: 'financials', detail: e.message }); }
});

// محرّك التقارير المرن — مصدر (مبيعات/مشتريات) × تجميع (يوم/شهر/صنف/عميل/مورد)
app.get('/api/report', auth, async (req, res) => {
  try {
    const re = /^\d{4}-\d{2}-\d{2}$/;
    const to = re.test(req.query.to || '') ? req.query.to : new Date().toISOString().slice(0, 10);
    let from = req.query.from;
    if (!re.test(from || '')) { const d = new Date(to + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - 29); from = d.toISOString().slice(0, 10); }
    const source = req.query.source === 'purch' ? 'purch' : 'sales';
    let group = String(req.query.group || 'day');
    const okGroups = source === 'sales' ? ['day', 'month', 'item', 'customer'] : ['day', 'month', 'vendor', 'item'];
    if (!okGroups.includes(group)) group = 'day';
    const lim = Math.min(1000, Math.max(1, parseInt(req.query.limit, 10) || 200));
    const LINES = "jsonb_array_elements(CASE WHEN jsonb_typeof(d.data->'lines')='array' THEN d.data->'lines' ELSE '[]'::jsonb END)";
    let rows;
    if (source === 'sales') {
      const where = `d.col='sales' AND NOT d.deleted AND (d.data->>'date') BETWEEN $1 AND $2`;
      if (group === 'item') {
        ({ rows } = await pool.query(
          `SELECT l->>'name' AS label,
             SUM((l->>'qty')::numeric) AS qty,
             SUM((l->>'price')::numeric*(l->>'qty')::numeric) AS amount,
             SUM(((l->>'price')::numeric-COALESCE((l->>'cost')::numeric,0))*(l->>'qty')::numeric) AS profit,
             COUNT(DISTINCT d.id) AS cnt
           FROM docs d, ${LINES} l
           WHERE ${where} GROUP BY label ORDER BY amount DESC NULLS LAST LIMIT $3`, [from, to, lim]));
      } else if (group === 'customer') {
        ({ rows } = await pool.query(
          `SELECT COALESCE(NULLIF(d.data->>'customer',''),'— بدون عميل') AS label,
             SUM(COALESCE((d.data->>'total')::numeric,0)) AS amount,
             COALESCE(SUM(li.profit),0) - SUM(COALESCE((d.data->>'discount')::numeric,0)) AS profit,
             NULL AS qty, COUNT(*) AS cnt
           FROM docs d LEFT JOIN LATERAL (
             SELECT SUM(((l->>'price')::numeric-COALESCE((l->>'cost')::numeric,0))*(l->>'qty')::numeric) AS profit
             FROM ${LINES} l) li ON true
           WHERE ${where} GROUP BY label ORDER BY amount DESC NULLS LAST LIMIT $3`, [from, to, lim]));
      } else {
        const key = group === 'month' ? "substring(d.data->>'date',1,7)" : "d.data->>'date'";
        ({ rows } = await pool.query(
          `SELECT ${key} AS label,
             SUM(COALESCE((d.data->>'total')::numeric,0)) AS amount,
             COALESCE(SUM(li.profit),0) - SUM(COALESCE((d.data->>'discount')::numeric,0)) AS profit,
             NULL AS qty, COUNT(*) AS cnt
           FROM docs d LEFT JOIN LATERAL (
             SELECT SUM(((l->>'price')::numeric-COALESCE((l->>'cost')::numeric,0))*(l->>'qty')::numeric) AS profit
             FROM ${LINES} l) li ON true
           WHERE ${where} GROUP BY label ORDER BY label`, [from, to]));
      }
    } else {
      const where = `d.col='gpur' AND NOT d.deleted AND (d.data->>'date') BETWEEN $1 AND $2`;
      if (group === 'item') {
        ({ rows } = await pool.query(
          `SELECT l->>'name' AS label,
             SUM((l->>'qty')::numeric) AS qty,
             SUM((l->>'qty')::numeric*COALESCE((l->>'cost')::numeric,0)) AS amount,
             NULL AS profit, COUNT(DISTINCT d.id) AS cnt
           FROM docs d, ${LINES} l
           WHERE ${where} GROUP BY label ORDER BY amount DESC NULLS LAST LIMIT $3`, [from, to, lim]));
      } else if (group === 'vendor') {
        ({ rows } = await pool.query(
          `SELECT COALESCE(NULLIF(d.data->>'vendor',''),'— بدون مورد') AS label,
             SUM(COALESCE((d.data->>'total')::numeric,0)) AS amount,
             NULL AS profit, NULL AS qty, COUNT(*) AS cnt
           FROM docs d WHERE ${where} GROUP BY label ORDER BY amount DESC NULLS LAST LIMIT $3`, [from, to, lim]));
      } else {
        const key = group === 'month' ? "substring(d.data->>'date',1,7)" : "d.data->>'date'";
        ({ rows } = await pool.query(
          `SELECT ${key} AS label,
             SUM(COALESCE((d.data->>'total')::numeric,0)) AS amount,
             NULL AS profit, NULL AS qty, COUNT(*) AS cnt
           FROM docs d WHERE ${where} GROUP BY label ORDER BY label`, [from, to]));
      }
    }
    const rnd = x => Math.round((+x || 0) * 100) / 100;
    const out = rows.map(r => ({ label: r.label || '—', amount: rnd(r.amount), profit: r.profit == null ? null : rnd(r.profit), qty: r.qty == null ? null : rnd(r.qty), count: Number(r.cnt) || 0 }));
    const totals = out.reduce((a, r) => ({ amount: a.amount + r.amount, profit: a.profit + (r.profit || 0), qty: a.qty + (r.qty || 0), count: a.count + r.count }), { amount: 0, profit: 0, qty: 0, count: 0 });
    totals.amount = rnd(totals.amount); totals.profit = rnd(totals.profit); totals.qty = rnd(totals.qty);
    res.json({ from, to, source, group, hasProfit: source === 'sales', hasQty: group === 'item', totals, rows: out });
  } catch (e) { res.status(500).json({ error: 'report', detail: e.message }); }
});

// رصيد الخزنة الفعلي من Genius (أرصدة الأدراج من F_Cash_Store + حركات لو متاحة)
app.get('/api/cash-genius', auth, async (req, res) => {
  try {
    const days = Math.min(400, Math.max(1, parseInt(req.query.days, 10) || 60));
    const dr = await pool.query(`SELECT id,data FROM docs WHERE col='gdrawers' AND NOT deleted ORDER BY (data->>'balance')::numeric DESC`);
    if (!dr.rows.length) return res.json({ available: false, balance: 0, drawers: [], movements: [] });
    const drawers = dr.rows.map(r => ({ name: r.data.name, balance: +r.data.balance || 0, type: r.data.type || '', active: r.data.active !== false }));
    const balance = drawers.filter(d => d.active).reduce((s, d) => s + d.balance, 0);
    // حركات لو موجودة (قد يكون سجل التغيّر فاضي في بعض النسخ)
    const mv = await pool.query(
      `SELECT data FROM docs WHERE col='gcash' AND NOT deleted
         AND (data->>'date') >= to_char(now() - ($1::int * interval '1 day'),'YYYY-MM-DD')
       ORDER BY COALESCE((data->>'ts')::bigint,0) DESC LIMIT 500`, [days]);
    // حركة الخزينة اليومية (F_daily_Transaction_h): إيداعات/سحب بقيم وتواريخ
    const tr = await pool.query(
      `SELECT data FROM docs WHERE col='gtreasury' AND NOT deleted
       ORDER BY COALESCE((data->>'ts')::bigint,0) DESC LIMIT 300`);
    res.json({ available: true, balance: Math.round(balance * 100) / 100, drawers, movements: mv.rows.map(r => r.data), treasury: tr.rows.map(r => r.data) });
  } catch (e) { res.status(500).json({ error: 'cash-genius', detail: e.message }); }
});

// بنود المصروفات من Genius (Other_Expenses) — قائمة البنود
app.get('/api/expense-cats', auth, async (_req, res) => {
  try {
    const { rows } = await pool.query(`SELECT data FROM docs WHERE col='gexpcats' AND NOT deleted ORDER BY (data->>'name')`);
    res.json(rows.map(r => r.data));
  } catch (e) { res.status(500).json({ error: 'expense-cats', detail: e.message }); }
});

// صرف النقدية من Genius (F_Transaction_Header, fh_from_type=3) — مسحوبات/مدفوعات/مصروفات
app.get('/api/cashout', auth, async (req, res) => {
  try {
    const days = Math.min(730, Math.max(1, parseInt(req.query.days, 10) || 90));
    const kind = ['emp', 'ven', 'exp', 'other'].includes(req.query.kind) ? req.query.kind : '';
    const grouped = req.query.group === '1';
    const params = [days];
    let where = `col='gcashout' AND NOT deleted AND left(data->>'date',10) >= to_char(now() - ($1::int * interval '1 day'),'YYYY-MM-DD')`;
    if (kind) { params.push(kind); where += ` AND data->>'kind' = $${params.length}`; }
    const q = String(req.query.q || '').trim();
    if (q) { params.push('%' + q + '%'); where += ` AND (COALESCE(data->>'name','') ILIKE $${params.length} OR COALESCE(data->>'notes','') ILIKE $${params.length})`; }
    const tot = await pool.query(
      `SELECT count(*)::int n, COALESCE(SUM(COALESCE((data->>'value')::numeric,0)),0) v,
        COALESCE(SUM(CASE WHEN data->>'kind'='emp' THEN (data->>'value')::numeric ELSE 0 END),0) emp,
        COALESCE(SUM(CASE WHEN data->>'kind'='ven' THEN (data->>'value')::numeric ELSE 0 END),0) ven,
        COALESCE(SUM(CASE WHEN data->>'kind'='exp' THEN (data->>'value')::numeric ELSE 0 END),0) exp
       FROM docs WHERE ${where}`, params);
    const t = tot.rows[0];
    if (grouped) {
      const { rows } = await pool.query(
        `SELECT data->>'kind' AS kind, COALESCE(NULLIF(data->>'name',''),'غير محدّد') AS name,
                COUNT(*)::int AS cnt, COALESCE(SUM(COALESCE((data->>'value')::numeric,0)),0) AS total
         FROM docs WHERE ${where}
         GROUP BY data->>'kind', COALESCE(NULLIF(data->>'name',''),'غير محدّد')
         ORDER BY total DESC LIMIT 500`, params);
      return res.json({ grouped: true, count: t.n, total: Number(t.v), emp: Number(t.emp), ven: Number(t.ven), exp: Number(t.exp),
        rows: rows.map(r => ({ kind: r.kind, name: r.name, count: r.cnt, total: Number(r.total) })) });
    }
    params.push(500);
    const { rows } = await pool.query(`SELECT data FROM docs WHERE ${where} ORDER BY COALESCE((data->>'ts')::bigint,0) DESC LIMIT $${params.length}`, params);
    res.json({ grouped: false, count: t.n, total: Number(t.v), emp: Number(t.emp), ven: Number(t.ven), exp: Number(t.exp), rows: rows.map(r => r.data) });
  } catch (e) { res.status(500).json({ error: 'cashout', detail: e.message }); }
});

// المرتبات من Genius (Emp_Salary) — بفترة
app.get('/api/salaries', auth, async (req, res) => {
  try {
    const days = Math.min(1095, Math.max(1, parseInt(req.query.days, 10) || 365));
    const params = [days];
    let where = `col='gsalaries' AND NOT deleted AND left(data->>'date',10) >= to_char(now() - ($1::int * interval '1 day'),'YYYY-MM-DD')`;
    const q = String(req.query.q || '').trim();
    if (q) { params.push('%' + q + '%'); where += ` AND COALESCE(data->>'emp_name','') ILIKE $${params.length}`; }
    const tot = await pool.query(
      `SELECT count(*)::int n,
        COALESCE(SUM(COALESCE((data->>'value')::numeric,0)),0) base,
        COALESCE(SUM(COALESCE((data->>'overtime')::numeric,0)),0) ot,
        COALESCE(SUM(COALESCE((data->>'net')::numeric,0)),0) net
       FROM docs WHERE ${where}`, params);
    const { rows } = await pool.query(`SELECT data FROM docs WHERE ${where} ORDER BY COALESCE((data->>'ts')::bigint,0) DESC LIMIT 500`, params);
    const t = tot.rows[0];
    res.json({ count: t.n, base: Number(t.base), overtime: Number(t.ot), net: Number(t.net), rows: rows.map(r => r.data) });
  } catch (e) { res.status(500).json({ error: 'salaries', detail: e.message }); }
});

// شجرة الحسابات الحقيقية من Genius (F_Account_Chart) — مع تجميع الأرصدة على الآباء
app.get('/api/chart-of-accounts', auth, async (_req, res) => {
  try {
    const full = await pool.query(`SELECT id,data FROM docs WHERE col='gacct' AND NOT deleted`);
    if (!full.rows.length) return res.json({ available: false, tree: [] });
    const M = {};
    full.rows.forEach(r => { M[r.id] = { id: r.id, code: r.data.code || '', name: r.data.name || '', parent: r.data.parent || '', order: +r.data.order || 0, own: +r.data.balance || 0, children: [] }; });
    const roots = [];
    Object.values(M).forEach(n => { if (n.parent && M[n.parent]) M[n.parent].children.push(n); else roots.push(n); });
    function rollup(n) { let s = n.own; n.children.sort((a, b) => a.order - b.order || String(a.code).localeCompare(String(b.code))); n.children.forEach(c => { s += rollup(c); }); n.total = Math.round(s * 100) / 100; return n.total; }
    roots.sort((a, b) => a.order - b.order || String(a.code).localeCompare(String(b.code)));
    roots.forEach(rollup);
    res.json({ available: true, tree: roots });
  } catch (e) { res.status(500).json({ error: 'chart', detail: e.message }); }
});

// المناوبات (تقفيل الورديات) من Genius
app.get('/api/shifts', auth, async (req, res) => {
  try {
    const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 30));
    const lim = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 300));
    const params = [days];
    let where = `col='gshifts' AND NOT deleted AND left(data->>'date',10) >= to_char(now() - ($1::int * interval '1 day'),'YYYY-MM-DD')`;
    const q = String(req.query.q || '').trim();
    if (q) { params.push('%' + q + '%'); where += ` AND (COALESCE(data->>'cashier','') ILIKE $${params.length} OR data->>'no' ILIKE $${params.length})`; }
    const tot = await pool.query(
      `SELECT count(*)::int n,
        COALESCE(SUM(COALESCE((data->>'sales')::numeric,0)),0) sales,
        COALESCE(SUM(COALESCE((data->>'visa')::numeric,0)),0) visa,
        COALESCE(SUM(COALESCE((data->>'diff')::numeric,0)),0) diff
       FROM docs WHERE ${where}`, params);
    params.push(lim);
    const { rows } = await pool.query(`SELECT data FROM docs WHERE ${where} ORDER BY COALESCE((data->>'ts')::bigint,0) DESC LIMIT $${params.length}`, params);
    res.json({ count: tot.rows[0].n, sales: Number(tot.rows[0].sales), visa: Number(tot.rows[0].visa), diff: Number(tot.rows[0].diff), rows: rows.map(r => r.data) });
  } catch (e) { res.status(500).json({ error: 'shifts', detail: e.message }); }
});

// معدل السحب بالعلبة: الرصيد في Genius بالعلبة، لكن سطر البيع ممكن يكون بالوحدة الصغرى (أمبول/شريط) بسعرها.
// groups = [{ unit: سعر السطر, qty, last: آخر تاريخ }] — بنستنتج عدد الوحدات في العلبة من سعر العلبة ÷ سعر السطر في أحدث البيع،
// (recent = أسعار بيع آخر ٩٠ يوم، عشان الفترات القديمة ماتتقاسش على سعر النهاردة)، وكل سطر بيتحسب بأقرب وحدة لسعره (فالأسعار القديمة قبل الزيادة تتحسب صح برضه). تقريبي.
function packQty(groups, sell, recent) {
  const tot = groups.reduce((a, g) => a + g.qty, 0);
  if (!(sell > 0)) return { qty: tot, mixed: false };
  const src = recent && recent.length ? recent : groups;
  const newest = src.reduce((a, g) => (g.last > a ? g.last : a), '');
  const cut = newest ? new Date(Date.parse(newest) - 45 * 864e5).toISOString().slice(0, 10) : '';
  const F = [1];
  for (const g of src) {
    if (!(g.unit > 0) || g.last < cut) continue;
    const x = sell / g.unit, n = Math.round(x);
    if (n >= 2 && n <= 1000 && Math.abs(x - n) / n < 0.015 && !F.includes(n)) F.push(n);
  }
  let qty = 0;
  for (const g of groups) {
    let f = 1;
    if (g.unit > 0) { const d = n => Math.abs(Math.log(sell / n / g.unit)); for (const n of F) if (d(n) < d(f)) f = n; }
    qty += g.qty / f;
  }
  return { qty, mixed: F.length > 1 };
}

// كارت الصنف — حركة صنف واحد (وارد من الشرا + منصرف من البيع) لأي فترة: from/to أو آخر days يوم + معدلات السحب في الفترة
app.get('/api/stock-card', auth, async (req, res) => {
  try {
    const name = String(req.query.name || '').trim();
    if (!name) return res.json({ movements: [], summary: {} });
    const isDay = x => /^\d{4}-\d{2}-\d{2}$/.test(x) && !isNaN(Date.parse(x)) && new Date(x).toISOString().slice(0, 10) === x;
    const shift = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
    const days = Math.min(1095, Math.max(1, parseInt(req.query.days, 10) || 180));
    let to = isDay(String(req.query.to || '')) ? String(req.query.to) : today;
    let from = isDay(String(req.query.from || '')) ? String(req.query.from) : shift(to, -(days - 1));
    if (from > to) [from, to] = [to, from];
    if (to > today) to = today;
    if (from > to) from = to;
    const LINES = c => `jsonb_array_elements(CASE WHEN jsonb_typeof(${c}.data->'lines')='array' THEN ${c}.data->'lines' ELSE '[]'::jsonb END)`;
    const IN_RANGE = `(d.data->>'date') >= $2 AND (d.data->>'date') < $3`; // $3 = اليوم اللي بعد النهاية
    const MOVES = `
         SELECT COALESCE((d.data->>'ts')::bigint,0) AS ts, d.data->>'date' AS date, d.data->>'no' AS no,
                COALESCE(d.data->>'customer','') AS party, 'out' AS typ,
                (l->>'qty')::numeric AS qty, COALESCE((l->>'price')::numeric,0) AS unit
         FROM docs d, ${LINES('d')} l
         WHERE d.col='sales' AND NOT d.deleted AND l->>'name'=$1 AND ${IN_RANGE}
         UNION ALL
         SELECT COALESCE((d.data->>'ts')::bigint,0) AS ts, d.data->>'date' AS date, d.data->>'no' AS no,
                COALESCE(d.data->>'vendor','') AS party, 'in' AS typ,
                (l->>'qty')::numeric AS qty, COALESCE((l->>'cost')::numeric,0) AS unit
         FROM docs d, ${LINES('d')} l
         WHERE d.col='gpur' AND NOT d.deleted AND l->>'name'=$1 AND ${IN_RANGE}
`;
    const args = [name, from, shift(to, 1)];
    // القايمة بتعرض آخر ١٠٠٠ حركة، لكن الإجماليات والمعدلات بتتحسب من كل حركات الفترة
    const [list, agg, it, first, rec] = await Promise.all([
      pool.query(`SELECT * FROM (${MOVES}) m ORDER BY ts DESC LIMIT 1000`, args),
      pool.query(`SELECT typ, unit, SUM(COALESCE(qty,0)) qty, count(*)::int n, left(max(date),10) AS last FROM (${MOVES}) m GROUP BY typ, unit`, args),
      pool.query(`SELECT data->>'stock' stock, data->>'sell' sell FROM docs WHERE col='items' AND NOT deleted AND data->>'name'=$1 LIMIT 1`, [name]),
      memo('sales_first_day', 600000, async () => (await pool.query(`SELECT left(min(data->>'date'),10) d FROM docs WHERE col='sales' AND NOT deleted AND data->>'date' > '2000'`)).rows[0].d || ''),
      pool.query(`SELECT unit, left(max(date),10) AS last FROM (${MOVES}) m WHERE typ='out' GROUP BY unit`, [name, shift(today, -90), shift(today, 1)]),
    ]);
    const rows = list.rows, item = it.rows[0] || null;
    let inQ = 0, outQ = 0, inV = 0, outV = 0, total = 0; const outG = [];
    agg.rows.forEach(r => {
      const q = +r.qty || 0, u = +r.unit || 0; total += r.n;
      if (r.typ === 'in') { inQ += q; inV += q * u; } else { outQ += q; outV += q * u; outG.push({ unit: u, qty: q, last: r.last || '' }); }
    });
    const rnd = x => Math.round(x * 100) / 100, rnd3 = x => Math.round(x * 1000) / 1000;
    // لو الفترة بتبدأ قبل أول فاتورة متزامنة، المعدل يتقسم على الأيام اللي فيها بيانات بس
    const dataFrom = first && first > from && first <= to ? first : from;
    const nDays = Math.round((Date.parse(to) - Date.parse(dataFrom)) / 864e5) + 1;
    const stock = item ? (+item.stock || 0) : null, sell = item ? (+item.sell || 0) : null;
    const pk = packQty(outG, sell, rec.rows.map(r => ({ unit: +r.unit || 0, last: r.last || '' }))), daily = pk.qty / nDays;
    res.json({
      name, from, to, total, movements: rows.map(r => ({ ts: Number(r.ts), date: r.date, no: r.no, party: r.party, typ: r.typ, qty: +r.qty || 0, unit: +r.unit || 0, value: rnd((+r.qty || 0) * (+r.unit || 0)) })),
      summary: { in_qty: rnd(inQ), out_qty: rnd(outQ), in_value: rnd(inV), out_value: rnd(outV), stock, sell },
      rate: { days: nDays, data_from: dataFrom, qty: rnd(pk.qty), mixed: pk.mixed, daily: rnd3(daily), weekly: rnd(daily * 7), monthly: rnd(daily * 30),
        cover: daily > 0 && stock != null ? Math.max(0, Math.round(stock / daily)) : null },
    });
  } catch (e) { res.status(500).json({ error: 'stock-card', detail: e.message }); }
});

// الحسابات الختامية — قائمة الدخل + المركز المالي + شجرة الحسابات (كلها من بيانات Genius)
app.get('/api/accounts', auth, async (req, res) => {
  try {
    const re = /^\d{4}-\d{2}-\d{2}$/;
    const to = re.test(req.query.to || '') ? req.query.to : new Date().toISOString().slice(0, 10);
    let from = req.query.from;
    if (!re.test(from || '')) { const d = new Date(to + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - 29); from = d.toISOString().slice(0, 10); }
    const LINES = "jsonb_array_elements(CASE WHEN jsonb_typeof(d.data->'lines')='array' THEN d.data->'lines' ELSE '[]'::jsonb END)";
    const sales = await pool.query(
      `SELECT COALESCE(SUM(li.rev),0) revenue, COALESCE(SUM(li.cogs),0) cogs,
              SUM(COALESCE((d.data->>'discount')::numeric,0)) discount, count(*) invoices
       FROM docs d LEFT JOIN LATERAL (
         SELECT SUM((l->>'price')::numeric*(l->>'qty')::numeric) rev,
                SUM(COALESCE((l->>'cost')::numeric,0)*(l->>'qty')::numeric) cogs
         FROM ${LINES} l) li ON true
       WHERE d.col='sales' AND NOT d.deleted AND (d.data->>'date') BETWEEN $1 AND $2`, [from, to]);
    const sret = await pool.query(`SELECT COALESCE(SUM(COALESCE((data->>'ret_value')::numeric,0)),0) v FROM docs WHERE col='sret' AND NOT deleted AND (data->>'date') BETWEEN $1 AND $2`, [from, to]);
    const pret = await pool.query(`SELECT COALESCE(SUM(COALESCE((data->>'total')::numeric,0)),0) v FROM docs WHERE col='pret' AND NOT deleted AND (data->>'date') BETWEEN $1 AND $2`, [from, to]);
    const inv = await pool.query(
      `SELECT COALESCE(SUM((i.data->>'stock')::numeric * COALESCE(NULLIF(s.data->>'avg_cost','')::numeric,0)),0) cost,
              COALESCE(SUM((i.data->>'stock')::numeric * COALESCE(NULLIF(i.data->>'sell','')::numeric,0)),0) sell
       FROM docs i LEFT JOIN docs s ON s.col='istats' AND s.id=i.id
       WHERE i.col='items' AND NOT i.deleted`);
    const recv = await pool.query(`SELECT COALESCE(SUM(GREATEST(COALESCE(NULLIF(data->>'balance','')::numeric,0),0)),0) v FROM docs WHERE col='customers' AND NOT deleted`);
    const pay = await pool.query(`SELECT COALESCE(SUM(GREATEST(COALESCE(NULLIF(data->>'balance','')::numeric,0),0)),0) v FROM docs WHERE col='vendors' AND NOT deleted`);
    const rnd = x => Math.round((+x || 0) * 100) / 100;
    const revenue = +sales.rows[0].revenue, cogs = +sales.rows[0].cogs, discount = +sales.rows[0].discount, invoices = Number(sales.rows[0].invoices) || 0;
    const net_sales = revenue - discount, gross = net_sales - cogs;
    const sales_returns = +sret.rows[0].v, net_profit = gross - sales_returns;
    const inventory_cost = +inv.rows[0].cost, inventory_sell = +inv.rows[0].sell;
    const receivables = +recv.rows[0].v, payables = +pay.rows[0].v;
    const assets = inventory_cost + receivables, equity = assets - payables;
    res.json({
      from, to,
      pl: { revenue: rnd(revenue), discount: rnd(discount), net_sales: rnd(net_sales), cogs: rnd(cogs), gross: rnd(gross), margin: net_sales ? Math.round(gross / net_sales * 1000) / 10 : 0, sales_returns: rnd(sales_returns), purch_returns: rnd(+pret.rows[0].v), net_profit: rnd(net_profit), invoices },
      bs: { inventory_cost: rnd(inventory_cost), inventory_sell: rnd(inventory_sell), receivables: rnd(receivables), payables: rnd(payables), assets: rnd(assets), equity: rnd(equity) },
    });
  } catch (e) { res.status(500).json({ error: 'accounts', detail: e.message }); }
});

// الحضور والانصراف (من Genius) — خادمي
app.get('/api/attendance', auth, async (req, res) => {
  try {
    const days = Math.min(120, Math.max(1, parseInt(req.query.days, 10) || 14));
    const emp = String(req.query.emp || '').trim();
    const params = [days]; let where = `col='attendance' AND NOT deleted AND (data->>'day') >= to_char(now() - ($1::int * interval '1 day'),'YYYY-MM-DD')`;
    if (emp) { params.push(emp); where += ` AND data->>'emp_id' = $${params.length}`; }
    const { rows } = await pool.query(`SELECT id,data FROM docs WHERE ${where} ORDER BY data->>'arrive' DESC NULLS LAST LIMIT 2000`, params);
    res.json(rows.map(r => Object.assign({ id: r.id }, r.data)));
  } catch (e) { res.status(500).json({ error: 'attendance', detail: e.message }); }
});

// تقرير ساعات عمل الموظفين — فترة مرنة (من/إلى) + تجميع لكل موظف
app.get('/api/attendance-report', auth, async (req, res) => {
  try {
    const re = /^\d{4}-\d{2}-\d{2}$/;
    const to = re.test(req.query.to || '') ? req.query.to : new Date().toISOString().slice(0, 10);
    let from = req.query.from;
    if (!re.test(from || '')) { const d = new Date(to + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - 29); from = d.toISOString().slice(0, 10); }
    const emp = String(req.query.emp || '').trim();
    const params = [from, to]; let empCond = '';
    if (emp) { params.push(emp); empCond = ` AND data->>'emp_id' = $${params.length}`; }
    const sql = `
      WITH t AS (
        SELECT data->>'emp_id' AS emp_id, data->>'emp_name' AS emp_name, data->>'day' AS day,
               NULLIF(data->>'arrive_ts','')::bigint AS a, NULLIF(data->>'leave_ts','')::bigint AS l
        FROM docs WHERE col='attendance' AND NOT deleted
          AND (data->>'day') BETWEEN $1 AND $2${empCond})
      SELECT emp_id, max(emp_name) AS emp_name,
             count(DISTINCT day) AS days, count(*) AS records,
             COALESCE(SUM(CASE WHEN a IS NOT NULL AND l IS NOT NULL AND l>a AND (l-a)<86400000 THEN (l-a)/3600000.0 ELSE 0 END),0) AS hours,
             count(*) FILTER (WHERE l IS NULL) AS open_sessions,
             min(day) AS first_day, max(day) AS last_day
      FROM t GROUP BY emp_id
      HAVING count(*) > 0
      ORDER BY hours DESC`;
    const { rows } = await pool.query(sql, params);
    const out = rows.map(r => ({
      emp_id: r.emp_id, emp_name: r.emp_name,
      days: +r.days, records: +r.records,
      hours: Math.round((+r.hours) * 10) / 10,
      avg: +r.days ? Math.round((+r.hours / +r.days) * 10) / 10 : 0,
      open_sessions: +r.open_sessions, first_day: r.first_day, last_day: r.last_day,
    }));
    res.json({ from, to, rows: out });
  } catch (e) { res.status(500).json({ error: 'att-report', detail: e.message }); }
});

// فواتير الشرا (من Genius) — خادمي
app.get('/api/purchases', auth, async (req, res) => {
  try {
    const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 30));
    const lim = Math.min(300, Math.max(1, parseInt(req.query.limit, 10) || 100));
    const params = [days]; let where = `col='gpur' AND NOT deleted AND (data->>'date') >= to_char(now() - ($1::int * interval '1 day'),'YYYY-MM-DD')`;
    const q = String(req.query.q || '').trim();
    if (q) { params.push('%' + q + '%'); where += ` AND (COALESCE(data->>'vendor','') ILIKE $${params.length} OR COALESCE(data->>'items','') ILIKE $${params.length} OR data->>'no' = ${q.match(/^\d+$/) ? "'" + q + "'" : 'NULL'})`; }
    params.push(lim);
    const { rows } = await pool.query(`SELECT id,data FROM docs WHERE ${where} ORDER BY COALESCE(NULLIF(data->>'ts','')::bigint,0) DESC LIMIT $${params.length}`, params);
    res.json(rows.map(r => Object.assign({ id: r.id }, r.data)));
  } catch (e) { res.status(500).json({ error: 'purchases', detail: e.message }); }
});

// المرتجعات — مبيعات (sret) أو مشتريات (pret) مع إجماليات الفترة
app.get('/api/returns', auth, async (req, res) => {
  try {
    const kind = req.query.type === 'purch' ? 'pret' : 'sret';
    const days = Math.min(730, Math.max(1, parseInt(req.query.days, 10) || 30));
    const lim = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 300));
    const params = [days];
    let where = `col='${kind}' AND NOT deleted AND (data->>'date') >= to_char(now() - ($1::int * interval '1 day'),'YYYY-MM-DD')`;
    const q = String(req.query.q || '').trim();
    if (q) {
      params.push('%' + q + '%');
      where += kind === 'sret'
        ? ` AND (COALESCE(data->>'customer','') ILIKE $${params.length} OR data->>'bill' ILIKE $${params.length} OR data->>'no' ILIKE $${params.length})`
        : ` AND (COALESCE(data->>'vendor','') ILIKE $${params.length} OR COALESCE(data->>'items','') ILIKE $${params.length} OR data->>'no' ILIKE $${params.length})`;
    }
    const valExpr = kind === 'sret' ? "COALESCE((data->>'ret_value')::numeric,0)" : "COALESCE((data->>'total')::numeric,0)";
    const tot = await pool.query(`SELECT count(*)::int n, COALESCE(SUM(${valExpr}),0) v FROM docs WHERE ${where}`, params);
    params.push(lim);
    const { rows } = await pool.query(`SELECT id,data FROM docs WHERE ${where} ORDER BY COALESCE(NULLIF(data->>'ts','')::bigint,0) DESC LIMIT $${params.length}`, params);
    res.json({ count: tot.rows[0].n, total: Number(tot.rows[0].v), rows: rows.map(r => Object.assign({ id: r.id }, r.data)) });
  } catch (e) { res.status(500).json({ error: 'returns', detail: e.message }); }
});

// كشوف الحساب — قائمة الأطراف بأرصدتها، أو كشف طرف واحد (حركات الرصيد)
app.get('/api/statements', auth, async (req, res) => {
  try {
    const led = req.query.kind === 'vend' ? 'vled' : 'cled';
    const party = String(req.query.party || '').trim();
    if (!party) {
      // قائمة الأطراف: آخر رصيد لكل طرف + عدد الحركات (من آخر حركة)
      const { rows } = await pool.query(
        `SELECT DISTINCT ON (data->>'party') data->>'party' AS party,
                (data->>'new')::numeric AS bal, (data->>'ts')::bigint AS ts
         FROM docs WHERE col='${led}' AND NOT deleted AND data->>'party' IS NOT NULL
         ORDER BY data->>'party', COALESCE((data->>'ts')::bigint,0) DESC`);
      // أسماء الأطراف من مجموعة العملاء/الموردين
      const pcol = led === 'vled' ? 'vendors' : 'customers';
      const nm = await pool.query(`SELECT id, data->>'name' name, data->>'phone' phone FROM docs WHERE col='${pcol}' AND NOT deleted`);
      const names = {}; nm.rows.forEach(r => names[r.id] = { name: r.name, phone: r.phone });
      res.json(rows.map(r => ({ party: r.party, name: (names[r.party] || {}).name || r.party, phone: (names[r.party] || {}).phone || '', balance: Number(r.bal) || 0, ts: Number(r.ts) || 0 }))
        .sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance)));
    } else {
      const { rows } = await pool.query(
        `SELECT data FROM docs WHERE col='${led}' AND NOT deleted AND data->>'party'=$1
         ORDER BY COALESCE((data->>'ts')::bigint,0) ASC`, [party]);
      res.json({ party, rows: rows.map(r => r.data) });
    }
  } catch (e) { res.status(500).json({ error: 'statements', detail: e.message }); }
});

// الشيكات — واردة (من العملاء)
app.get('/api/cheques', auth, async (req, res) => {
  try {
    const days = Math.min(730, Math.max(1, parseInt(req.query.days, 10) || 90));
    const params = [days];
    let where = `col='cheques' AND NOT deleted AND (data->>'date') >= to_char(now() - ($1::int * interval '1 day'),'YYYY-MM-DD')`;
    const q = String(req.query.q || '').trim();
    if (q) { params.push('%' + q + '%'); where += ` AND (COALESCE(data->>'party','') ILIKE $${params.length} OR data->>'bill' ILIKE $${params.length})`; }
    const tot = await pool.query(`SELECT count(*)::int n, COALESCE(SUM(COALESCE((data->>'value')::numeric,0)),0) v FROM docs WHERE ${where}`, params);
    const { rows } = await pool.query(`SELECT id,data FROM docs WHERE ${where} ORDER BY COALESCE(NULLIF(data->>'ts','')::bigint,0) DESC LIMIT 500`, params);
    res.json({ count: tot.rows[0].n, total: Number(tot.rows[0].v), rows: rows.map(r => Object.assign({ id: r.id }, r.data)) });
  } catch (e) { res.status(500).json({ error: 'cheques', detail: e.message }); }
});

// ملخّص الحضور اليوم + عدد الموظفين (كارت لوحة التحكم)
// «موجود دلوقتي» = حضور من غير انصراف، والحضور في آخر ٢٤ ساعة (بتوقيت القاهرة) — عشان انصراف منسي من زمان ما يتحسبش
app.get('/api/attendance-today', auth, async (req, res) => {
  try {
    const re = /^\d{4}-\d{2}-\d{2}$/;
    const day = re.test(req.query.day || '') ? req.query.day : null;
    const ARR = "replace(COALESCE(data->>'arrive',''),'T',' ')";
    const { rows } = await pool.query(`
      WITH c AS (SELECT now() AT TIME ZONE 'Africa/Cairo' AS t),
      a AS (SELECT data FROM docs, c WHERE col='attendance' AND NOT deleted
              AND ((data->>'day') = COALESCE($1, to_char(c.t,'YYYY-MM-DD'))
                   OR ${ARR} >= to_char(c.t - interval '24 hours','YYYY-MM-DD HH24:MI')))
      SELECT
        (SELECT count(DISTINCT data->>'emp_id') FROM a, c WHERE (data->>'day') = COALESCE($1, to_char(c.t,'YYYY-MM-DD')))::int AS today,
        (SELECT count(DISTINCT data->>'emp_id') FROM a, c WHERE COALESCE(NULLIF(data->>'leave',''), NULLIF(data->>'leave_ts','')) IS NULL
            AND ${ARR} >= to_char(c.t - interval '24 hours','YYYY-MM-DD HH24:MI'))::int AS present,
        (SELECT max(${ARR}) FROM a) AS last_arrive`, [day]);
    const r = rows[0] || {};
    res.json({ day: day || '', today: r.today || 0, present: r.present || 0, last_arrive: r.last_arrive || '' });
  } catch (e) { res.status(500).json({ error: 'att-today', detail: e.message }); }
});
// تقرير معدلات الاستهلاك — كل الأصناف اللي بتتحرك، بفترة (٣٠/٩٠ يوم)
app.get('/api/consumption', auth, async (req, res) => {
  try {
    const win = req.query.days === '90' ? 90 : 30;
    const qcol = win === 90 ? 'q90' : 'q30';
    const lim = Math.min(1000, Math.max(1, parseInt(req.query.limit, 10) || 300));
    const sortCover = req.query.sort === 'cover';
    const toks = String(req.query.q || '').trim().split(/\s+/).filter(Boolean).slice(0, 6).map(arNorm).filter(Boolean);
    const SA = SCOLS ? 'i.sall' : AR_NORM_SQL.replace(/data->>/g, "i.data->>");
    const consE = `COALESCE(NULLIF(s.data->>'${qcol}','')::numeric,0)`;
    const stockE = `COALESCE(NULLIF(i.data->>'stock','')::numeric,0)`;
    const avgE = `(${consE}/${win}.0)`;
    const P = []; const p = v => { P.push(v); return '$' + P.length; };
    let where = `i.col='items' AND NOT i.deleted AND ${consE} > 0`;
    toks.forEach(t => { where += ` AND ${SA} LIKE ${p('%' + t + '%')}`; });
    P.push(lim);
    const sql = `SELECT i.data->>'name' AS name, i.data->>'name_ar' AS name_ar, i.data->>'barcode' AS barcode,
        ${stockE} AS stock,
        COALESCE(NULLIF(s.data->>'q30','')::numeric,0) AS q30,
        COALESCE(NULLIF(s.data->>'q90','')::numeric,0) AS q90,
        ${consE} AS cons, ROUND(${avgE},2) AS avg_daily, ROUND(${avgE}*30,1) AS monthly,
        CASE WHEN ${avgE}>0 THEN ROUND(${stockE}/${avgE},0) ELSE NULL END AS days_cover,
        s.data->>'last_sold' AS last_sold
      FROM docs i LEFT JOIN docs s ON s.col='istats' AND s.id=i.id
      WHERE ${where}
      ORDER BY ${sortCover ? `CASE WHEN ${avgE}>0 THEN ${stockE}/${avgE} ELSE 999999 END ASC` : `${consE} DESC`}
      LIMIT $${P.length}`;
    const rows = (await pool.query(sql, P)).rows;
    res.json({ win, rows });
  } catch (e) { res.status(500).json({ error: 'consumption', detail: e.message }); }
});

// تقرير الأصناف الراكدة — رصيد موجود بدون بيع (فلوس واقفة) أو بطيء الحركة (متخزّن أكتر من اللازم)
app.get('/api/dead-stock', auth, async (req, res) => {
  try {
    const mode = req.query.mode === 'slow' ? 'slow' : 'dead';
    const lim = Math.min(1000, Math.max(1, parseInt(req.query.limit, 10) || 300));
    const toks = String(req.query.q || '').trim().split(/\s+/).filter(Boolean).slice(0, 6).map(arNorm).filter(Boolean);
    const SA = SCOLS ? 'i.sall' : AR_NORM_SQL.replace(/data->>/g, "i.data->>");
    const stockE = `COALESCE(NULLIF(i.data->>'stock','')::numeric,0)`;
    const sellE = `COALESCE(NULLIF(i.data->>'sell','')::numeric,0)`;
    const q90E = `COALESCE(NULLIF(s.data->>'q90','')::numeric,0)`;
    const avgE = `(${q90E}/90.0)`;
    const P = []; const p = v => { P.push(v); return '$' + P.length; };
    let where = `i.col='items' AND NOT i.deleted AND ${stockE} > 0 AND `;
    where += mode === 'slow' ? `${q90E} > 0 AND ${stockE}/${avgE} > 120` : `${q90E} = 0`;
    toks.forEach(t => { where += ` AND ${SA} LIKE ${p('%' + t + '%')}`; });
    P.push(lim);
    const coverExpr = mode === 'slow' ? `ROUND(${stockE}/${avgE},0)` : 'NULL';
    const sql = `SELECT i.data->>'name' AS name, i.data->>'name_ar' AS name_ar, i.data->>'barcode' AS barcode,
        ${stockE} AS stock, ${sellE} AS sell, ROUND(${stockE}*${sellE},2) AS value,
        ${q90E} AS q90, s.data->>'last_sold' AS last_sold, ${coverExpr} AS days_cover
      FROM docs i LEFT JOIN docs s ON s.col='istats' AND s.id=i.id
      WHERE ${where}
      ORDER BY ${stockE}*${sellE} DESC
      LIMIT $${P.length}`;
    const rows = (await pool.query(sql, P)).rows;
    const total = rows.reduce((s, r) => s + (+r.value || 0), 0);
    res.json({ mode, total: Math.round(total * 100) / 100, count: rows.length, rows });
  } catch (e) { res.status(500).json({ error: 'dead-stock', detail: e.message }); }
});

app.get('/api/stock-summary', auth, async (_req, res) => {
  try {
    const out = await memo('stock', 60000, stockSummaryData);
    res.json(out);
  } catch (e) { res.status(500).json({ error: 'stock', detail: e.message }); }
});

/* ---- العملاء (خادمي، على كل العملاء) — عشان الأداء مش بيتزامنوا للموبايل ---- */
// توحيد عربي للاسم + الهاتف (نفس منطق الأصناف)
const CUST_NORM_SQL = normSql("COALESCE(data->>'name','')||' '||COALESCE(data->>'phone','')");

// ملخّص الحسابات للوحة التحكم (عدد العملاء + إجمالي ديونهم) بدون تحميل الكل
app.get('/api/parties-summary', auth, async (_req, res) => {
  try {
    const out = await memo('parties', 60000, partiesSummaryData);
    res.json(out);
  } catch (e) { res.status(500).json({ error: 'parties', detail: e.message }); }
});

/* دوال الملخّصات — نفس الحسبة للوحة التحكم ولمؤشرات «برامجي» (hub-kpi) */
async function salesSummaryData() {
    const daily = await pool.query(
      `SELECT d.data->>'date' AS day,
              SUM((d.data->>'total')::numeric) AS sales,
              SUM(COALESCE(li.p,0)) - SUM(COALESCE((d.data->>'discount')::numeric,0)) AS profit,
              count(*) AS n
       FROM docs d
       LEFT JOIN LATERAL (
         SELECT SUM(((l->>'price')::numeric - COALESCE((l->>'cost')::numeric,0)) * (l->>'qty')::numeric) AS p
         FROM jsonb_array_elements(CASE WHEN jsonb_typeof(d.data->'lines')='array' THEN d.data->'lines' ELSE '[]'::jsonb END) l
       ) li ON true
       WHERE d.col='sales' AND NOT d.deleted
         AND d.data->>'date' >= to_char((now() AT TIME ZONE 'Africa/Cairo')::date - 34, 'YYYY-MM-DD')
       GROUP BY day`);
    const top = await pool.query(
      `SELECT l->>'name' AS name,
              SUM((l->>'qty')::numeric) AS qty,
              SUM((l->>'price')::numeric*(l->>'qty')::numeric) AS val
       FROM docs d, jsonb_array_elements(CASE WHEN jsonb_typeof(d.data->'lines')='array' THEN d.data->'lines' ELSE '[]'::jsonb END) l
       WHERE d.col='sales' AND NOT d.deleted
         AND d.data->>'date' >= to_char((now() AT TIME ZONE 'Africa/Cairo')::date - 30, 'YYYY-MM-DD')
       GROUP BY name ORDER BY val DESC NULLS LAST LIMIT 6`);
    return { daily: daily.rows, top: top.rows };
}

async function stockSummaryData() {
    // حد الطلب في Genius غالبًا صفر لكل الأصناف، فنحسب "تحت الحد" من معدل الاستهلاك الفعلي:
    // صنف يُعتبر ناقص لو بيتباع (مبيعات ٣٠ يوم > 0) ورصيده أقل من تغطية ~١٥ يوم (q30*0.5)،
    // أو لو له حد طلب يدوي محدد ورصيده وصله. COVER=0.5 يعني نصف مبيعات الشهر = ١٥ يوم.
    const LOW = `(
      (COALESCE(NULLIF(i.data->>'min','')::numeric,0)>0
        AND COALESCE(NULLIF(i.data->>'stock','')::numeric,0) <= COALESCE(NULLIF(i.data->>'min','')::numeric,0))
      OR (COALESCE(NULLIF(st.data->>'q30','')::numeric,0) > 0
        AND COALESCE(NULLIF(i.data->>'stock','')::numeric,0) <= COALESCE(NULLIF(st.data->>'q30','')::numeric,0)*0.5)
    )`;
    const s = await pool.query(
      `SELECT count(*)::int AS items,
        COUNT(*) FILTER (WHERE COALESCE(NULLIF(i.data->>'stock','')::numeric,0) > 0)::int AS in_stock,
        COUNT(*) FILTER (WHERE COALESCE(NULLIF(i.data->>'stock','')::numeric,0) <= 0)::int AS out_stock,
        COALESCE(SUM(COALESCE(NULLIF(i.data->>'stock','')::numeric,0) * COALESCE(NULLIF(st.data->>'avg_cost','')::numeric,0)),0) AS stock_value,
        COALESCE(SUM(COALESCE(NULLIF(i.data->>'stock','')::numeric,0) * COALESCE(NULLIF(i.data->>'sell','')::numeric,0)),0) AS stock_sell,
        COUNT(*) FILTER (WHERE ${LOW})::int AS low_count
       FROM docs i LEFT JOIN docs st ON st.col='istats' AND st.id=i.id
       WHERE i.col='items' AND NOT i.deleted`);
    const low = await pool.query(
      `SELECT i.id,
         i.data->>'name' AS name, i.data->>'name_ar' AS name_ar, i.data->>'vendor' AS vendor,
         COALESCE(NULLIF(i.data->>'stock','')::numeric,0) AS stock,
         GREATEST(COALESCE(NULLIF(i.data->>'min','')::numeric,0),
                  CEIL(COALESCE(NULLIF(st.data->>'q30','')::numeric,0)*0.5)) AS min,
         COALESCE(NULLIF(st.data->>'q30','')::numeric,0) AS q30
       FROM docs i LEFT JOIN docs st ON st.col='istats' AND st.id=i.id
       WHERE i.col='items' AND NOT i.deleted AND ${LOW}
       ORDER BY (COALESCE(NULLIF(i.data->>'stock','')::numeric,0)
                 / NULLIF(COALESCE(NULLIF(st.data->>'q30','')::numeric,0),0)) ASC NULLS LAST,
                COALESCE(NULLIF(i.data->>'stock','')::numeric,0) ASC
       LIMIT 12`);
    return Object.assign({}, s.rows[0], { low: low.rows.map(r => ({
      id: r.id, name: r.name, name_ar: r.name_ar, vendor: r.vendor,
      stock: +r.stock || 0, min: +r.min || 0, q30: +r.q30 || 0,
    })) });
}

async function partiesSummaryData() {
      const { rows } = await pool.query(
        `SELECT count(*)::int AS cust_count,
                COALESCE(SUM(GREATEST(COALESCE(NULLIF(data->>'balance','')::numeric,0),0)),0) AS cust_debt
         FROM docs WHERE col='customers' AND NOT deleted`);
      return rows[0];
}

// بحث/قائمة العملاء — بحث عربي ذكي بالاسم أو الهاتف، الأعلى ديونًا أولًا
app.get('/api/customers', auth, async (req, res) => {
  try {
    const toks = String(req.query.q || '').trim().split(/\s+/).filter(Boolean).slice(0, 6);
    const lim = Math.min(400, Math.max(1, parseInt(req.query.limit, 10) || 200));
    const params = []; let where = "col='customers' AND NOT deleted";
    toks.forEach(t => { params.push('%' + arNorm(t) + '%'); where += ` AND ${CUST_NORM_SQL} LIKE $${params.length}`; });
    params.push(lim);
    const { rows } = await pool.query(
      `SELECT id,data FROM docs WHERE ${where}
       ORDER BY GREATEST(COALESCE(NULLIF(data->>'balance','')::numeric,0),0) DESC, data->>'name' ASC
       LIMIT $${params.length}`, params);
    res.json(rows.map(r => Object.assign({ id: r.id }, r.data)));
  } catch (e) { res.status(500).json({ error: 'customers', detail: e.message }); }
});

// بيع آجل: زوّد رصيد عميل بالاسم (أو أنشئه) — ذرّي، بصيغة docs + seq
app.post('/api/customer-credit', auth, async (req, res) => {
  const name = String(req.body && req.body.name || '').trim();
  const amount = +(req.body && req.body.amount) || 0;
  if (!name || amount <= 0) return res.status(400).json({ error: 'بيانات غير صحيحة' });
  const client = await pool.connect();
  try {
    await client.query(`SET search_path TO "${SCHEMA}"`);
    await client.query('BEGIN');
    const ex = await client.query(
      `SELECT id,data FROM docs WHERE col='customers' AND NOT deleted
         AND ${NAME_NORM_SQL} = $1
       ORDER BY seq LIMIT 1`, [arNorm(name)]);
    let out;
    if (ex.rows[0]) {
      const d = Object.assign({}, ex.rows[0].data); d.balance = (+d.balance || 0) + amount;
      await client.query(`UPDATE docs SET data=$2, deleted=false, seq=nextval('doc_seq'), updated_at=$3, updated_by=$4 WHERE col='customers' AND id=$1`,
        [ex.rows[0].id, d, now(), req.user.id]);
      out = Object.assign({ id: ex.rows[0].id }, d);
    } else {
      const id = 'cu_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const d = { name, phone: '', balance: amount, note: '' };
      await client.query(`INSERT INTO docs(col,id,data,deleted,seq,updated_at,updated_by) VALUES('customers',$1,$2,false,nextval('doc_seq'),$3,$4)`,
        [id, d, now(), req.user.id]);
      out = Object.assign({ id }, d);
    }
    await client.query('COMMIT');
    bustSummaries();
    res.json({ ok: true, customer: out });
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); res.status(500).json({ error: 'credit', detail: e.message }); }
  finally { client.release(); }
});

/* فلتر فترة اختياري على حقل تاريخ (YYYY-MM-DD في أول 10 خانات) */
function dateClause(field, from, to) {
  const ok = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
  if (ok(from) && ok(to)) return ` AND left(data->>'${field}',10) BETWEEN '${from}' AND '${to}'`;
  return '';
}
/* ===== تقرير العميل: الملف + حركة الحساب (cled) + المبيعات/المرتجعات بالاسم ===== */
app.get('/api/customer-report', auth, async (req, res) => {
  try {
    const id = String(req.query.id || '').trim();
    if (!id) return res.status(400).json({ error: 'id required' });
    const from = req.query.from, to = req.query.to;
    const c = await pool.query(`SELECT id,data FROM docs WHERE col='customers' AND id=$1 AND NOT deleted`, [id]);
    if (!c.rows.length) return res.status(404).json({ error: 'not found' });
    const cust = Object.assign({ id: c.rows[0].id }, c.rows[0].data);
    const nm = arNorm(cust.name || '');
    const NAMEMATCH = normSql("split_part(data->>'customer','*',1)");
    const [led, sal, ret] = await Promise.all([
      pool.query(`SELECT data FROM docs WHERE col='cled' AND NOT deleted AND data->>'party'=$1${dateClause('date', from, to)} ORDER BY (data->>'ts')::bigint DESC LIMIT 2000`, [id]),
      pool.query(`SELECT data FROM docs WHERE col='sales' AND NOT deleted AND ${NAMEMATCH}=$1${dateClause('date', from, to)} ORDER BY (data->>'ts')::bigint DESC LIMIT 2000`, [nm]),
      pool.query(`SELECT data FROM docs WHERE col='sret' AND NOT deleted AND ${NAMEMATCH}=$1${dateClause('date', from, to)} ORDER BY (data->>'ts')::bigint DESC LIMIT 500`, [nm]),
    ]);
    const ledger = led.rows.map(r => r.data);
    let charges = 0, payments = 0; const dates = [];
    ledger.forEach(m => { const d = +m.delta || 0; if (d > 0) charges += d; else payments += -d; if (m.date) dates.push(m.date); });
    const sales = sal.rows.map(r => r.data);
    const salesTotal = sales.reduce((s, x) => s + (+x.total || 0), 0);
    const salesItems = sales.reduce((s, x) => s + ((x.lines || []).length), 0);
    const rets = ret.rows.map(r => r.data);
    const retTotal = rets.reduce((s, x) => s + (+x.ret_value || 0), 0);
    // أكثر الأصناف شراءً (من المبيعات المطابقة بالاسم)
    const itemMap = {};
    sales.forEach(s => (s.lines || []).forEach(l => { const k = l.name || l.item; if (!k) return; const o = itemMap[k] || (itemMap[k] = { name: l.name || k, qty: 0, val: 0 }); o.qty += +l.qty || 0; o.val += (+l.price || 0) * (+l.qty || 0); }));
    const topItems = Object.values(itemMap).sort((a, b) => b.val - a.val).slice(0, 10);
    res.json({
      customer: { id: cust.id, name: cust.name || '', phone: cust.phone || '', note: cust.note || '', balance: +cust.balance || 0 },
      period: { from: from || '', to: to || '' },
      ledger: ledger.slice(0, 250),
      ledger_totals: { charges: Math.round(charges * 100) / 100, payments: Math.round(payments * 100) / 100, net: Math.round((charges - payments) * 100) / 100, count: ledger.length, first: dates.length ? dates[dates.length - 1] : '', last: dates.length ? dates[0] : '' },
      sales_totals: { count: sales.length, total: Math.round(salesTotal * 100) / 100, items: salesItems, avg: sales.length ? Math.round(salesTotal / sales.length * 100) / 100 : 0, last: sales[0] ? sales[0].date : '' },
      returns_totals: { count: rets.length, total: Math.round(retTotal * 100) / 100 },
      recent_sales: sales.slice(0, 60).map(s => ({ no: s.no, date: s.date, total: +s.total || 0, pay: s.pay || '', items: (s.lines || []).length })),
      top_items: topItems,
    });
  } catch (e) { res.status(500).json({ error: 'customer-report', detail: e.message }); }
});

/* ===== تقرير الموظف: الملف + الحضور + المسحوبات + المرتبات + الورديات ===== */
app.get('/api/employee-report', auth, async (req, res) => {
  try {
    const id = String(req.query.id || '').trim();
    if (!id) return res.status(400).json({ error: 'id required' });
    const e = await pool.query(`SELECT id,data FROM docs WHERE col='employees' AND id=$1 AND NOT deleted`, [id]);
    if (!e.rows.length) return res.status(404).json({ error: 'not found' });
    const emp = Object.assign({ id: e.rows[0].id }, e.rows[0].data);
    const eid = id.replace('emp_', '');
    const nm = arNorm(emp.name || '');
    const from = req.query.from, to = req.query.to;
    const CASHIER = normSql("data->>'cashier'");
    const WDNAME = normSql("data->>'name'");
    const [att, wd, sal, sh] = await Promise.all([
      pool.query(`SELECT data FROM docs WHERE col='attendance' AND NOT deleted AND data->>'emp_id'=$1${dateClause('day', from, to)} ORDER BY (data->>'arrive_ts')::bigint DESC LIMIT 2000`, [id]),
      pool.query(`SELECT data FROM docs WHERE col='gcashout' AND NOT deleted AND data->>'kind'='emp' AND (data->>'to_id'=$1 OR ${WDNAME}=$2)${dateClause('date', from, to)} ORDER BY (data->>'ts')::bigint DESC LIMIT 1000`, [eid, nm]),
      pool.query(`SELECT data FROM docs WHERE col='gsalaries' AND NOT deleted AND data->>'emp_id'=$1${dateClause('date', from, to)} ORDER BY (data->>'ts')::bigint DESC LIMIT 300`, [eid]),
      pool.query(`SELECT data FROM docs WHERE col='gshifts' AND NOT deleted AND ${CASHIER}=$1${dateClause('date', from, to)} ORDER BY (data->>'ts')::bigint DESC LIMIT 500`, [nm]),
    ]);
    const attendance = att.rows.map(r => r.data);
    let hours = 0, open = 0; const days = new Set();
    attendance.forEach(a => { if (a.day) days.add(a.day); if (a.arrive_ts && a.leave_ts) { const h = (a.leave_ts - a.arrive_ts) / 3600000; if (h > 0 && h < 24) hours += h; } else if (a.arrive_ts && !a.leave_ts) open++; });
    const withdrawals = wd.rows.map(r => r.data);
    const wdTotal = withdrawals.reduce((s, x) => s + (+x.value || 0), 0);
    const salaries = sal.rows.map(r => r.data);
    const salTotal = salaries.reduce((s, x) => s + (+x.net || 0), 0);
    const shifts = sh.rows.map(r => r.data);
    const shSales = shifts.reduce((s, x) => s + (+x.sales || 0), 0);
    const shDiff = shifts.reduce((s, x) => s + (+x.diff || 0), 0);
    res.json({
      employee: { id: emp.id, name: emp.name || '', code: emp.code || '', phone: emp.phone || '', active: emp.active !== false },
      period: { from: from || '', to: to || '' },
      attendance_totals: { days: days.size, hours: Math.round(hours * 10) / 10, avg: days.size ? Math.round(hours / days.size * 10) / 10 : 0, open_sessions: open, records: attendance.length, first: attendance.length ? attendance[attendance.length - 1].day : '', last: attendance.length ? attendance[0].day : '' },
      recent_attendance: attendance.slice(0, 1000).map(a => ({ day: a.day, arrive: a.arrive, leave: a.leave, hours: (a.arrive_ts && a.leave_ts) ? Math.round((a.leave_ts - a.arrive_ts) / 3600000 * 10) / 10 : null })),
      withdrawals_totals: { count: withdrawals.length, total: Math.round(wdTotal * 100) / 100 },
      recent_withdrawals: withdrawals.slice(0, 50).map(w => ({ no: w.no, date: w.date, value: +w.value || 0, notes: w.notes || '' })),
      salaries_totals: { count: salaries.length, total: Math.round(salTotal * 100) / 100 },
      shifts_totals: { count: shifts.length, sales: Math.round(shSales * 100) / 100, diff: Math.round(shDiff * 100) / 100 },
      recent_shifts: shifts.slice(0, 40).map(s => ({ no: s.no, date: s.date, sales: +s.sales || 0, diff: +s.diff || 0, actual: +s.actual || 0 })),
    });
  } catch (e) { res.status(500).json({ error: 'employee-report', detail: e.message }); }
});

/* ===================== مركز التقارير (ملخّصات مجمّعة) ===================== */
const NUMV = e => `COALESCE(NULLIF(${e},'')::numeric,0)`;

// (1) ملخّص الموظفين: حضور + مسحوبات + مرتبات + ورديات لكل موظف
app.get('/api/rep/employees', auth, async (req, res) => {
  try {
    const from = req.query.from, to = req.query.to;
    const [emps, att, wd, sal, sh] = await Promise.all([
      pool.query(`SELECT id,data FROM docs WHERE col='employees' AND NOT deleted`),
      pool.query(`SELECT data->>'emp_id' id, count(distinct data->>'day')::int days,
         COALESCE(sum(CASE WHEN NULLIF(data->>'arrive_ts','') IS NOT NULL AND NULLIF(data->>'leave_ts','') IS NOT NULL
           THEN GREATEST(0,LEAST(24,((data->>'leave_ts')::bigint-(data->>'arrive_ts')::bigint)/3600000.0)) ELSE 0 END),0) hours
         FROM docs WHERE col='attendance' AND NOT deleted${dateClause('day', from, to)} GROUP BY 1`),
      pool.query(`SELECT data->>'to_id' id, sum(${NUMV("data->>'value'")}) total, count(*)::int n
         FROM docs WHERE col='gcashout' AND NOT deleted AND data->>'kind'='emp'${dateClause('date', from, to)} GROUP BY 1`),
      pool.query(`SELECT data->>'emp_id' id, sum(${NUMV("data->>'net'")}) total
         FROM docs WHERE col='gsalaries' AND NOT deleted${dateClause('date', from, to)} GROUP BY 1`),
      pool.query(`SELECT ${normSql("data->>'cashier'")} nm, count(*)::int n, sum(${NUMV("data->>'sales'")}) sales
         FROM docs WHERE col='gshifts' AND NOT deleted${dateClause('date', from, to)} GROUP BY 1`),
    ]);
    const A = {}, W = {}, S = {}, H = {};
    att.rows.forEach(r => A[r.id] = r);
    wd.rows.forEach(r => W[r.id] = r);
    sal.rows.forEach(r => S[r.id] = r);
    sh.rows.forEach(r => H[r.nm] = r);
    const rows = emps.rows.map(e => {
      const d = e.data, eid = e.id.replace('emp_', ''), nm = arNorm(d.name || '');
      const a = A[e.id] || {}, w = W[eid] || {}, s = S[eid] || {}, h = H[nm] || {};
      return { id: e.id, name: d.name || '', code: d.code || '', active: d.active !== false,
        days: +a.days || 0, hours: Math.round((+a.hours || 0) * 10) / 10,
        withdrawals: Math.round((+w.total || 0) * 100) / 100, wd_count: +w.n || 0,
        salary: Math.round((+s.total || 0) * 100) / 100,
        shifts: +h.n || 0, shift_sales: Math.round((+h.sales || 0) * 100) / 100 };
    }).filter(r => r.active || r.days || r.withdrawals || r.shifts)
      .sort((a, b) => b.withdrawals - a.withdrawals || b.hours - a.hours);
    const tot = rows.reduce((t, r) => { t.hours += r.hours; t.withdrawals += r.withdrawals; t.salary += r.salary; t.shift_sales += r.shift_sales; return t; }, { hours: 0, withdrawals: 0, salary: 0, shift_sales: 0 });
    res.json({ period: { from: from || '', to: to || '' }, count: rows.length, totals: { hours: Math.round(tot.hours * 10) / 10, withdrawals: Math.round(tot.withdrawals * 100) / 100, salary: Math.round(tot.salary * 100) / 100, shift_sales: Math.round(tot.shift_sales * 100) / 100 }, rows });
  } catch (e) { res.status(500).json({ error: 'rep-employees', detail: e.message }); }
});

// (2) ملخّص العملاء: أعلى مديونية + أعلى شراءً (بالاسم) + إجماليات
app.get('/api/rep/customers', auth, async (req, res) => {
  try {
    const from = req.query.from, to = req.query.to;
    const NAME = normSql("split_part(data->>'customer','*',1)");
    const [debt, buyers, tot] = await Promise.all([
      pool.query(`SELECT data->>'name' name, data->>'phone' phone, ${NUMV("data->>'balance'")} bal
         FROM docs WHERE col='customers' AND NOT deleted AND ${NUMV("data->>'balance'")}>0 ORDER BY bal DESC LIMIT 60`),
      pool.query(`SELECT ${NAME} nm, max(split_part(data->>'customer','*',1)) name, count(*)::int cnt, sum(${NUMV("data->>'total'")}) total
         FROM docs WHERE col='sales' AND NOT deleted AND coalesce(data->>'customer','')<>''${dateClause('date', from, to)} GROUP BY 1 ORDER BY total DESC LIMIT 60`),
      pool.query(`SELECT count(*) FILTER (WHERE ${NUMV("data->>'balance'")}>0)::int debtors,
         COALESCE(sum(${NUMV("data->>'balance'")}) FILTER (WHERE ${NUMV("data->>'balance'")}>0),0) debt_total,
         COALESCE(-sum(${NUMV("data->>'balance'")}) FILTER (WHERE ${NUMV("data->>'balance'")}<0),0) advance_total,
         count(*)::int all_count FROM docs WHERE col='customers' AND NOT deleted`),
    ]);
    const salesTot = await pool.query(`SELECT count(*)::int cnt, COALESCE(sum(${NUMV("data->>'total'")}),0) total FROM docs WHERE col='sales' AND NOT deleted${dateClause('date', from, to)}`);
    res.json({
      period: { from: from || '', to: to || '' },
      totals: { debtors: tot.rows[0].debtors, debt_total: +tot.rows[0].debt_total, advance_total: +tot.rows[0].advance_total, all_count: tot.rows[0].all_count, sales_count: salesTot.rows[0].cnt, sales_total: +salesTot.rows[0].total },
      top_debtors: debt.rows.map(r => ({ name: r.name, phone: r.phone || '', balance: +r.bal })),
      top_buyers: buyers.rows.map(r => ({ name: r.name || r.nm, count: r.cnt, total: +r.total })),
    });
  } catch (e) { res.status(500).json({ error: 'rep-customers', detail: e.message }); }
});

// (3) ملخّص الموردين: أعلى مديونية علينا + مشتريات + مدفوعات
app.get('/api/rep/vendors', auth, async (req, res) => {
  try {
    const from = req.query.from, to = req.query.to;
    const [pay, pur, paid, tot] = await Promise.all([
      pool.query(`SELECT data->>'name' name, data->>'phone' phone, ${NUMV("data->>'balance'")} bal
         FROM docs WHERE col='vendors' AND NOT deleted AND ${NUMV("data->>'balance'")}>0 ORDER BY bal DESC LIMIT 60`),
      pool.query(`SELECT ${normSql("data->>'vendor'")} nm, max(data->>'vendor') name, count(*)::int cnt, sum(${NUMV("data->>'total'")}) total
         FROM docs WHERE col='gpur' AND NOT deleted${dateClause('date', from, to)} GROUP BY 1 ORDER BY total DESC LIMIT 60`),
      pool.query(`SELECT ${normSql("data->>'name'")} nm, max(data->>'name') name, sum(${NUMV("data->>'value'")}) total, count(*)::int n
         FROM docs WHERE col='gcashout' AND NOT deleted AND data->>'kind'='ven'${dateClause('date', from, to)} GROUP BY 1 ORDER BY total DESC LIMIT 60`),
      pool.query(`SELECT count(*) FILTER (WHERE ${NUMV("data->>'balance'")}>0)::int owed,
         COALESCE(sum(${NUMV("data->>'balance'")}) FILTER (WHERE ${NUMV("data->>'balance'")}>0),0) owed_total,
         count(*)::int all_count FROM docs WHERE col='vendors' AND NOT deleted`),
    ]);
    const purTot = pur.rows.reduce((s, r) => s + (+r.total || 0), 0);
    const paidTot = paid.rows.reduce((s, r) => s + (+r.total || 0), 0);
    res.json({
      period: { from: from || '', to: to || '' },
      totals: { owed: tot.rows[0].owed, owed_total: +tot.rows[0].owed_total, all_count: tot.rows[0].all_count, purchases: Math.round(purTot * 100) / 100, payments: Math.round(paidTot * 100) / 100 },
      top_payable: pay.rows.map(r => ({ name: r.name, phone: r.phone || '', balance: +r.bal })),
      top_purchases: pur.rows.map(r => ({ name: r.name || r.nm, count: r.cnt, total: +r.total })),
      top_payments: paid.rows.map(r => ({ name: r.name || r.nm, count: r.n, total: +r.total })),
    });
  } catch (e) { res.status(500).json({ error: 'rep-vendors', detail: e.message }); }
});

// (4) المصروفات/التدفّق النقدي الخارج: تفصيل الصرف حسب النوع والمستلم
app.get('/api/rep/expenses', auth, async (req, res) => {
  try {
    const from = req.query.from, to = req.query.to;
    const [bykind, top, cats] = await Promise.all([
      pool.query(`SELECT data->>'kind' kind, count(*)::int n, sum(${NUMV("data->>'value'")}) total
         FROM docs WHERE col='gcashout' AND NOT deleted${dateClause('date', from, to)} GROUP BY 1`),
      pool.query(`SELECT data->>'kind' kind, ${normSql("data->>'name'")} nm, max(data->>'name') name, count(*)::int n, sum(${NUMV("data->>'value'")}) total
         FROM docs WHERE col='gcashout' AND NOT deleted AND data->>'name' NOT LIKE 'مرتجع%'${dateClause('date', from, to)} GROUP BY 1,2 ORDER BY total DESC LIMIT 80`),
      pool.query(`SELECT data->>'name' name FROM docs WHERE col='gexpcats' AND NOT deleted AND data->>'active'='true' ORDER BY data->>'name'`),
    ]);
    const KIND = { emp: 'مسحوبات موظفين', ven: 'مدفوعات موردين', exp: 'مصروفات', other: 'أخرى/مرتجعات' };
    let grand = 0; bykind.rows.forEach(r => grand += +r.total || 0);
    res.json({
      period: { from: from || '', to: to || '' },
      grand_total: Math.round(grand * 100) / 100,
      by_kind: bykind.rows.map(r => ({ kind: r.kind, label: KIND[r.kind] || r.kind, count: r.n, total: +r.total })).sort((a, b) => b.total - a.total),
      top_recipients: top.rows.map(r => ({ name: r.name || r.nm, kind: KIND[r.kind] || r.kind, count: r.n, total: +r.total })),
      categories: cats.rows.map(r => r.name),
    });
  } catch (e) { res.status(500).json({ error: 'rep-expenses', detail: e.message }); }
});

// (5) الخزينة: أرصدة الخزائن + تدفّق داخل/خارج + صافي
app.get('/api/rep/treasury', auth, async (req, res) => {
  try {
    const from = req.query.from, to = req.query.to;
    const [dr, inc, out] = await Promise.all([
      pool.query(`SELECT data->>'name' name, data->>'type' type, data->>'active' active, ${NUMV("data->>'balance'")} bal FROM docs WHERE col='gdrawers' AND NOT deleted ORDER BY bal DESC`),
      pool.query(`SELECT count(*)::int n, COALESCE(sum(${NUMV("data->>'value'")}),0) total FROM docs WHERE col='gtreasury' AND NOT deleted${dateClause('date', from, to)}`),
      pool.query(`SELECT data->>'kind' kind, count(*)::int n, sum(${NUMV("data->>'value'")}) total FROM docs WHERE col='gcashout' AND NOT deleted${dateClause('date', from, to)} GROUP BY 1`),
    ]);
    const drawers = dr.rows.map(r => ({ name: r.name, type: r.type, active: r.active === 'true' || r.active === 't' || r.active === true, balance: +r.bal }));
    const balance = drawers.filter(d => d.active).reduce((s, d) => s + d.balance, 0);
    const KIND = { emp: 'مسحوبات موظفين', ven: 'مدفوعات موردين', exp: 'مصروفات', other: 'أخرى/مرتجعات' };
    let outTot = 0; out.rows.forEach(r => outTot += +r.total || 0);
    res.json({
      period: { from: from || '', to: to || '' },
      balance: Math.round(balance * 100) / 100,
      drawers,
      cash_in: { count: inc.rows[0].n, total: +inc.rows[0].total },
      cash_out: { total: Math.round(outTot * 100) / 100, by_kind: out.rows.map(r => ({ kind: r.kind, label: KIND[r.kind] || r.kind, count: r.n, total: +r.total })).sort((a, b) => b.total - a.total) },
      net: Math.round((+inc.rows[0].total - outTot) * 100) / 100,
    });
  } catch (e) { res.status(500).json({ error: 'rep-treasury', detail: e.message }); }
});

/* static + pages (served under the mount, e.g. /erp/...) */
const pub = path.join(__dirname, 'public');
// بنحقن اسم الصيدلية ({{PHARM}}) في صفحات الـ HTML والـ manifest لحظة ما بنخدمها.
// بنقرا الملف مع كل طلب (زي sendFile) عشان أي تحديث للكود يوصل فورًا من غير إعادة تشغيل.
function sendInjected(res, file, type) {
  try {
    const html = fs.readFileSync(path.join(pub, file), 'utf8').replace(/\{\{PHARM\}\}/g, PHARM);
    res.set('Cache-Control', 'no-cache').type(type).send(html);
  } catch (e) { res.status(500).send('error'); }
}
// الـ manifest لازم يتخدم بالاسم المحقون قبل static
app.get('/manifest.json', (_req, res) => sendInjected(res, 'manifest.json', 'application/manifest+json'));
app.use(express.static(pub, { index: false, maxAge: '1h' }));
app.get('/login', (_req, res) => sendInjected(res, 'login.html', 'html'));
app.get('*', async (req, res) => {
  try {
    const u = await userByToken(cookies(req)[COOKIE]);
    if (!u) return res.redirect(base(req) + '/login');
    sendInjected(res, 'app.html', 'html'); // دايمًا آخر نسخة عشان التحديثات توصل فورًا
  } catch (e) { res.redirect(base(req) + '/login'); }
});

module.exports = app;
