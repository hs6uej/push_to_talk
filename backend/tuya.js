// tuya.js — สั่งอุปกรณ์สมาร์ทโฮมในแอป Smart Life / Tuya ผ่าน Tuya IoT Cloud OpenAPI
// ผู้ใช้สร้าง Cloud Project ที่ platform.tuya.com แล้วผูกบัญชีแอป (Link App Account) — ระบบใช้ Access ID / Access Secret ของโปรเจกต์นั้น
const crypto = require('crypto');

const REGIONS = {
  sg: { label: 'สิงคโปร์ (บัญชีไทยส่วนใหญ่)', url: 'https://openapi-sg.iotbing.com' },
  us: { label: 'อเมริกาตะวันตก', url: 'https://openapi.tuyaus.com' },
  'us-e': { label: 'อเมริกาตะวันออก', url: 'https://openapi-ueaz.tuyaus.com' },
  eu: { label: 'ยุโรปกลาง', url: 'https://openapi.tuyaeu.com' },
  'eu-w': { label: 'ยุโรปตะวันตก', url: 'https://openapi-weaz.tuyaeu.com' },
  in: { label: 'อินเดีย', url: 'https://openapi.tuyain.com' },
  cn: { label: 'จีน', url: 'https://openapi.tuyacn.com' },
};
const baseUrl = (region) => process.env.TUYA_API_URL || (REGIONS[region] || REGIONS.sg).url;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// ลายเซ็นตามเอกสาร Tuya (โปรเจกต์ที่สร้างหลัง 30 มิ.ย. 2021)
// str = client_id + [access_token] + t + nonce + (METHOD \n SHA256(body) \n headers \n url)
function sign({ accessId, secret, token = '', t, nonce = '', method, url, body = '', headers = '' }) {
  const stringToSign = [method.toUpperCase(), sha256(body), headers, url].join('\n');
  return crypto.createHmac('sha256', secret).update(accessId + token + t + nonce + stringToSign).digest('hex').toUpperCase();
}

const ERRORS = {
  1004: 'ลายเซ็นไม่ถูกต้อง — ตรวจ Access Secret',
  1005: 'Access ID ไม่ถูกต้อง',
  1001: 'Access Secret ไม่ถูกต้อง',
  1106: 'ไม่มีสิทธิ์ — อุปกรณ์ยังไม่ได้ผูกกับโปรเจกต์ หรือโปรเจกต์ยังไม่ได้รับอนุญาตให้ใช้ API นี้',
  1114: 'IP ของเซิร์ฟเวอร์ไม่อยู่ในรายการที่โปรเจกต์อนุญาต (IP allowlist)',
  2001: 'อุปกรณ์ออฟไลน์',
  2007: 'เลือก data center ไม่ตรงกับโปรเจกต์',
  2008: 'อุปกรณ์ไม่รองรับคำสั่งหรือค่านี้',
  40000801: 'อุปกรณ์ออฟไลน์',
  28841001: 'โปรเจกต์ยังไม่ได้สมัครบริการ IoT Core',
  28841004: 'โควตาทดลองใช้ของเดือนนี้หมดแล้ว',
  28841101: 'โปรเจกต์ยังไม่ได้สมัครบริการ API นี้ (IoT Core / Smart Home Basic Service)',
  28841104: 'โควตา API หมดแล้ว',
  28841105: 'โปรเจกต์ยังไม่ได้รับอนุญาตให้ใช้ API นี้ — เปิดที่ Service API ของโปรเจกต์',
};

class TuyaError extends Error {
  constructor(code, msg) {
    super(ERRORS[code] ? `${ERRORS[code]} (Tuya ${code})` : `Tuya ${code || ''}: ${msg || 'ไม่ทราบสาเหตุ'}`);
    this.code = code;
  }
}

async function call(cfg, { method, url, body, token }) {
  const t = String(Date.now());
  const nonce = crypto.randomBytes(16).toString('hex');
  const raw = body ? JSON.stringify(body) : '';
  const headers = {
    client_id: cfg.accessId, t, nonce, sign_method: 'HMAC-SHA256',
    sign: sign({ accessId: cfg.accessId, secret: cfg.secret, token: token || '', t, nonce, method, url, body: raw }),
  };
  if (token) headers.access_token = token;
  if (raw) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(baseUrl(cfg.region) + url, { method, headers, body: raw || undefined, signal: AbortSignal.timeout(12000) });
  } catch (e) {
    throw new Error(`ติดต่อ Tuya ไม่ได้: ${e.message}`);
  }
  const j = await res.json().catch(() => null);
  if (!j) throw new Error(`Tuya ตอบ HTTP ${res.status}`);
  if (j.success === false) throw new TuyaError(j.code, j.msg);
  return j.result !== undefined ? j.result : j;
}

const tokens = new Map(); // accessId|region -> { token, exp }
async function getToken(cfg, fresh) {
  const key = `${cfg.accessId}|${cfg.region}`;
  const c = tokens.get(key);
  if (!fresh && c && c.exp > Date.now() + 60000) return c.token;
  const r = await call(cfg, { method: 'GET', url: '/v1.0/token?grant_type=1' });
  if (!r.access_token) throw new Error('Tuya ไม่ออก token ให้');
  tokens.set(key, { token: r.access_token, exp: Date.now() + (r.expire_time || 7200) * 1000 });
  return r.access_token;
}

// เรียก API พร้อม token; token หมดอายุให้ขอใหม่ 1 ครั้ง
async function api(cfg, method, url, body) {
  try {
    return await call(cfg, { method, url, body, token: await getToken(cfg) });
  } catch (e) {
    if (![1010, 1011, 1012, 1400].includes(e.code)) throw e;
    return call(cfg, { method, url, body, token: await getToken(cfg, true) });
  }
}

// ลองหลายเส้นทาง (API รุ่นใหม่/เก่า) — ใช้อันแรกที่ผ่าน
async function firstOk(cfg, attempts) {
  let last;
  for (const [method, url, body] of attempts) {
    try { return await api(cfg, method, url, body); } catch (e) { last = e; if ([1004, 1005, 1001, 1114, 2007].includes(e.code)) break; }
  }
  throw last;
}

const normDevice = (d) => ({
  id: String(d.id),
  name: String(d.customName || d.custom_name || d.name || d.id),
  category: d.category || '',
  product: d.product_name || d.productName || '',
  online: d.online !== undefined ? !!d.online : !!d.isOnline,
});

// อุปกรณ์ทั้งหมดของบัญชีแอปที่ผูกกับโปรเจกต์
async function listDevices(cfg) {
  const out = [];
  try {
    let key = '';
    for (let i = 0; i < 10; i++) {
      const r = await api(cfg, 'GET', `/v1.0/iot-01/associated-users/devices?${key ? `last_row_key=${encodeURIComponent(key)}&` : ''}size=50`);
      out.push(...(r.devices || []).map(normDevice));
      if (!r.has_more || !r.last_row_key) break;
      key = r.last_row_key;
    }
    return out;
  } catch (e) {
    if ([1004, 1005, 1001, 1114, 2007].includes(e.code)) throw e;
    // API รุ่นใหม่
    let last = '';
    for (let i = 0; i < 10; i++) {
      const r = await api(cfg, 'GET', `/v2.0/cloud/thing/device?${last ? `last_id=${encodeURIComponent(last)}&` : ''}page_size=20`);
      const list = Array.isArray(r) ? r : r.list || r.devices || [];
      out.push(...list.map(normDevice));
      if (list.length < 20) break;
      last = list[list.length - 1].id;
    }
    return out;
  }
}

const getStatus = (cfg, id) => firstOk(cfg, [['GET', `/v1.0/iot-03/devices/${id}/status`], ['GET', `/v1.0/devices/${id}/status`]]);
async function getFunctions(cfg, id) {
  const r = await firstOk(cfg, [['GET', `/v1.0/iot-03/devices/${id}/functions`], ['GET', `/v1.0/devices/${id}/functions`]]);
  return (r.functions || []).map((f) => {
    let values = {};
    try { values = typeof f.values === 'string' ? JSON.parse(f.values || '{}') : f.values || {}; } catch { /* ไม่มีช่วงค่า */ }
    return { code: f.code, type: f.type, name: f.name || f.desc || '', values };
  });
}
const sendCommands = (cfg, id, commands) => firstOk(cfg, [['POST', `/v1.0/iot-03/devices/${id}/commands`, { commands }], ['POST', `/v1.0/devices/${id}/commands`, { commands }]]);

// ลองทุก data center แล้วเลือกอันที่เห็นอุปกรณ์ (ผู้ใช้ไม่ต้องรู้ว่าบัญชีตัวเองอยู่ที่ไหน)
async function detect(accessId, secret, preferred) {
  const order = [...new Set([preferred, ...Object.keys(REGIONS)].filter((r) => REGIONS[r]))];
  if (process.env.TUYA_API_URL) order.length = 1;
  let firstErr = null;
  let empty = null;
  for (const region of order) {
    const cfg = { accessId, secret, region };
    try {
      const devices = await listDevices(cfg);
      if (devices.length) return { region, devices };
      empty = empty || { region, devices };
    } catch (e) {
      firstErr = firstErr || e;
      if ([1005, 1001].includes(e.code) && region === order[order.length - 1]) break;
    }
  }
  if (empty) return empty;
  throw firstErr || new Error('เชื่อมต่อ Tuya ไม่ได้');
}

module.exports = { REGIONS, sign, listDevices, getStatus, getFunctions, sendCommands, detect, TuyaError };
