// smarthome.js — ให้บอทสั่งอุปกรณ์สมาร์ทโฮม (Smart Life / Tuya) ผ่าน "คำสั่ง" (function calling) ของรุ่นเสียง
// ค่าตั้งเก็บต่อบอทในคอลัมน์ bots.smarthome (JSON): { accessId, secret, region, enabled, devices: [{id,name,category}] }
// บอทสั่งได้เฉพาะอุปกรณ์ในรายการ devices ที่ผู้ดูแลติ๊กอนุญาตไว้เท่านั้น
const tuya = require('./tuya');

function config(bot) {
  if (!bot || !bot.smarthome) return null;
  try {
    const c = JSON.parse(bot.smarthome);
    return c && c.accessId && c.secret ? { devices: [], enabled: true, region: 'sg', ...c } : null;
  } catch {
    return null;
  }
}
// ใช้งานได้จริงเมื่อเปิดอยู่และมีอุปกรณ์ที่อนุญาตอย่างน้อย 1 ตัว
const active = (bot) => {
  const c = config(bot);
  return c && c.enabled && c.devices.length ? c : null;
};

// ข้อความต่อท้ายคำสั่งของบอท: บอกว่ามีอุปกรณ์อะไรให้สั่ง และกติกาการสั่ง
function note(bot) {
  const c = active(bot);
  if (!c) return '';
  return `[สมาร์ทโฮม] คุณสั่งอุปกรณ์เหล่านี้ได้ด้วยคำสั่ง smart_home_control และดูสถานะด้วย smart_home_status: ${c.devices.map((d) => d.name).join(', ')}. `
    + 'สั่งเฉพาะเมื่อผู้พูดขอชัดเจน ใช้ชื่ออุปกรณ์ตามรายการนี้ ถ้าไม่แน่ใจว่าหมายถึงตัวไหนให้ถามก่อน หลังสั่งแล้วบอกผลสั้นๆ ตามผลลัพธ์จริง ถ้าไม่สำเร็จให้บอกสาเหตุ ห้ามบอกว่าทำแล้วถ้ายังไม่ได้เรียกคำสั่ง';
}

// นิยามคำสั่งแบบ JSON Schema (OpenAI ใช้ตรงๆ, Google แปลงชนิดเป็นตัวพิมพ์ใหญ่)
const TOOLS = [
  {
    name: 'smart_home_control',
    description: 'เปิด/ปิด หรือปรับค่าอุปกรณ์สมาร์ทโฮม ระบุ power เพื่อเปิดปิด หรือระบุ setting กับ value เพื่อปรับค่าอื่น (ดูชื่อ setting ได้จาก smart_home_status)',
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'ชื่ออุปกรณ์ตามรายการ หรือ "ทั้งหมด" เพื่อสั่งทุกตัว (เฉพาะเปิด/ปิด)' },
        power: { type: 'string', enum: ['on', 'off'], description: 'on = เปิด, off = ปิด' },
        channel: { type: 'integer', description: 'ช่องของสวิตช์หลายช่อง เช่น 1, 2, 3 (ไม่ระบุ = ทุกช่อง)' },
        setting: { type: 'string', description: 'รหัสค่าที่จะปรับ เช่น bright_value_v2, temp_set, mode' },
        value: { type: 'string', description: 'ค่าที่จะตั้งให้ setting' },
      },
      required: ['device'],
    },
  },
  {
    name: 'smart_home_status',
    description: 'ดูสถานะปัจจุบันของอุปกรณ์สมาร์ทโฮม (เปิด/ปิด ออนไลน์ และค่าที่ปรับได้) ไม่ระบุ device = ดูทุกตัว',
    parameters: { type: 'object', properties: { device: { type: 'string', description: 'ชื่ออุปกรณ์ตามรายการ' } } },
  },
];
const openAiTools = () => TOOLS.map((t) => ({ type: 'function', ...t }));
const upper = (s) => {
  const o = { ...s, type: String(s.type).toUpperCase() };
  if (s.properties) o.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, upper(v)]));
  return o;
};
const googleTools = () => [{ functionDeclarations: TOOLS.map((t) => ({ name: t.name, description: t.description, parameters: upper(t.parameters) })) }];

const norm = (s) => String(s || '').toLowerCase().replace(/[\s"'“”.,_-]+/g, '');
const ALL = ['ทั้งหมด', 'ทุกตัว', 'ทุกอัน', 'all', 'everything'];

function findDevices(c, name) {
  const q = norm(name);
  if (!q) return { error: 'ไม่ได้ระบุอุปกรณ์' };
  if (ALL.includes(q)) return { list: c.devices, all: true };
  const exact = c.devices.filter((d) => norm(d.name) === q);
  if (exact.length) return { list: exact };
  const part = c.devices.filter((d) => norm(d.name).includes(q) || q.includes(norm(d.name)));
  if (part.length === 1) return { list: part };
  return { error: part.length ? `มีหลายตัวที่ชื่อใกล้เคียง: ${part.map((d) => d.name).join(', ')} — ถามผู้พูดว่าหมายถึงตัวไหน` : `ไม่พบอุปกรณ์ชื่อ "${name}" — อุปกรณ์ที่สั่งได้: ${c.devices.map((d) => d.name).join(', ')}` };
}

const isPower = (code) => /^(switch(_led|_\d+)?|power|switch_fan)$/.test(code);
// รหัสเปิด/ปิดของอุปกรณ์ จากสถานะปัจจุบัน
function powerCodes(status, channel) {
  const codes = status.filter((s) => typeof s.value === 'boolean' && isPower(s.code)).map((s) => s.code);
  if (channel) return codes.includes(`switch_${channel}`) ? [`switch_${channel}`] : [];
  const main = ['switch', 'switch_led', 'power', 'switch_fan'].find((k) => codes.includes(k));
  return main ? [main] : codes;
}
const summary = (status) => {
  const p = status.filter((s) => typeof s.value === 'boolean' && isPower(s.code));
  if (!p.length) return 'ไม่ทราบ';
  return p.length === 1 ? (p[0].value ? 'เปิดอยู่' : 'ปิดอยู่') : p.map((s) => `${s.code.replace('switch_', 'ช่อง ')} ${s.value ? 'เปิด' : 'ปิด'}`).join(', ');
};

const fnCache = new Map(); // deviceId -> { at, list }
async function functions(c, id) {
  const hit = fnCache.get(id);
  if (hit && Date.now() - hit.at < 600000) return hit.list;
  const list = await tuya.getFunctions(c, id);
  fnCache.set(id, { at: Date.now(), list });
  return list;
}

function coerce(fn, value) {
  const v = String(value).trim();
  if (fn.type === 'Boolean') return { value: /^(true|on|1|เปิด|ใช่)$/i.test(v) };
  if (fn.type === 'Integer') {
    let n = Number(v.replace(/[^\d.-]/g, ''));
    if (!Number.isFinite(n)) return { error: `ค่า ${fn.code} ต้องเป็นตัวเลข` };
    const { min, max, scale } = fn.values;
    if (scale) n = Math.round(n * 10 ** scale); // ผู้พูดบอกค่าจริง (เช่น 25.5 องศา) → ค่าดิบของอุปกรณ์
    if (min !== undefined && n < min) n = min;
    if (max !== undefined && n > max) n = max;
    return { value: Math.round(n) };
  }
  if (fn.type === 'Enum') {
    const range = fn.values.range || [];
    const hit = range.find((r) => norm(r) === norm(v));
    return hit !== undefined ? { value: hit } : { error: `ค่า ${fn.code} ต้องเป็นหนึ่งใน: ${range.join(', ')}` };
  }
  return { value: v };
}

async function control(c, args) {
  const found = findDevices(c, args.device);
  if (found.error) return { ok: false, error: found.error };
  const power = args.power === 'on' || args.power === 'off' ? args.power : null;
  if (!power && !args.setting) return { ok: false, error: 'ต้องระบุ power (on/off) หรือ setting กับ value' };
  if (found.all && !power) return { ok: false, error: 'สั่ง "ทั้งหมด" ได้เฉพาะเปิด/ปิด' };
  const results = await Promise.all(found.list.map(async (d) => {
    try {
      const commands = [];
      if (power) {
        const codes = powerCodes(await tuya.getStatus(c, d.id), Number(args.channel) || 0);
        if (!codes.length) return { device: d.name, ok: false, error: args.channel ? `ไม่มีช่อง ${args.channel}` : 'อุปกรณ์นี้เปิด/ปิดด้วยคำสั่งนี้ไม่ได้' };
        commands.push(...codes.map((code) => ({ code, value: power === 'on' })));
      }
      if (args.setting) {
        const fn = (await functions(c, d.id)).find((f) => f.code === args.setting);
        if (!fn) return { device: d.name, ok: false, error: `ไม่มีค่าตั้ง ${args.setting} — ใช้ smart_home_status ดูรายการก่อน` };
        if (args.value === undefined || args.value === null || args.value === '') return { device: d.name, ok: false, error: 'ไม่ได้ระบุ value' };
        const v = coerce(fn, args.value);
        if (v.error) return { device: d.name, ok: false, error: v.error };
        commands.push({ code: fn.code, value: v.value });
      }
      await tuya.sendCommands(c, d.id, commands);
      return { device: d.name, ok: true, done: commands.map((x) => `${x.code}=${x.value}`).join(', ') };
    } catch (e) {
      return { device: d.name, ok: false, error: e.message };
    }
  }));
  return { ok: results.every((r) => r.ok), results };
}

async function status(c, args) {
  const one = args.device ? findDevices(c, args.device) : { list: c.devices, all: true };
  if (one.error) return { ok: false, error: one.error };
  const detail = !one.all && one.list.length === 1;
  const devices = await Promise.all(one.list.map(async (d) => {
    try {
      const st = await tuya.getStatus(c, d.id);
      const out = { device: d.name, state: summary(st) };
      if (detail) {
        out.values = Object.fromEntries(st.slice(0, 25).map((s) => [s.code, s.value]));
        out.settings = (await functions(c, d.id)).slice(0, 25).map((f) => ({ setting: f.code, type: f.type, ...(f.values.range ? { options: f.values.range } : {}), ...(f.values.min !== undefined ? { min: f.values.min, max: f.values.max } : {}) }));
      }
      return out;
    } catch (e) {
      return { device: d.name, error: e.message };
    }
  }));
  return { ok: true, devices };
}

// เรียกจาก session ของบอทเมื่อรุ่นเสียงขอใช้คำสั่ง — คืน object ผลลัพธ์เสมอ (ไม่ throw)
async function run(bot, name, args) {
  const c = active(bot);
  if (!c) return { ok: false, error: 'บอทนี้ยังไม่ได้เชื่อมสมาร์ทโฮม' };
  let a = args || {};
  if (typeof a === 'string') { try { a = JSON.parse(a || '{}'); } catch { a = {}; } }
  try {
    const r = name === 'smart_home_control' ? await control(c, a) : name === 'smart_home_status' ? await status(c, a) : { ok: false, error: `ไม่รู้จักคำสั่ง ${name}` };
    console.log(`[smarthome] bot ${bot.user_id} ${name} ${JSON.stringify(a)} → ${JSON.stringify(r).slice(0, 300)}`);
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

module.exports = { config, active, note, openAiTools, googleTools, run, control, TOOLS };
