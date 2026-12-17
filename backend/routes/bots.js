// routes/bots.js — จัดการบอทโต้ตอบ (OpenAI Realtime / Google Gemini Live / Xiaozhi): Super admin (บอทส่วนกลาง/ทุกองค์กร) และแอดมินองค์กร (บอทขององค์กรตัวเอง)
const express = require('express');
const { db, audit } = require('../db');
const A = require('../access');
const rt = require('../realtime');
const H = require('../http');
const B = require('../bots');

const router = express.Router();

// จัดการบอทตัวนี้ได้ไหม
const canManageBot = (user, bot) => A.isSuper(user) || (!!bot.org_id && A.isOrgAdmin(user, bot.org_id));

function loadBot(req, res) {
  const bot = B.getBot(Number(req.params.id));
  if (!bot || !canManageBot(req.user, bot)) {
    res.status(404).json({ error: 'ไม่พบบอท' });
    return null;
  }
  return bot;
}

// ค่าตั้งของบอท OpenAI จาก body — คืน { error } ถ้าไม่ถูกต้อง
const validKey = (k) => typeof k === 'string' && /^[\w-]{20,300}$/.test(k.trim());
function openAiFields(b, { requireKey }) {
  const out = {};
  if (b.apiKey !== undefined || requireKey) {
    if (!validKey(b.apiKey)) return { error: 'API key ไม่ถูกต้อง (คัดลอกจาก platform.openai.com → API keys)' };
    out.api_key = b.apiKey.trim();
  }
  if (b.model !== undefined) {
    const model = H.cleanText(b.model, 60);
    if (!/^[\w.-]+$/.test(model)) return { error: 'ชื่อรุ่นไม่ถูกต้อง' };
    out.model = model;
  }
  if (b.voice !== undefined) {
    if (!B.OPENAI_VOICES.includes(b.voice)) return { error: 'เสียงไม่ถูกต้อง' };
    out.voice = b.voice;
  }
  if (b.instructions !== undefined) out.instructions = H.cleanText(b.instructions, 4000) || null;
  return out;
}
// ค่าตั้งของบอท Google จาก body — credentials = เนื้อหาไฟล์ service account .json
function googleFields(b, { requireKey }) {
  const out = {};
  if (b.credentials !== undefined || requireKey) {
    try {
      out.credentials = JSON.stringify(B.parseServiceAccount(b.credentials));
    } catch (e) {
      return { error: e.message };
    }
  }
  if (b.location !== undefined) {
    const location = H.cleanText(b.location, 40);
    if (!/^[a-z]+(-[a-z]+\d+)?$/.test(location)) return { error: 'location ไม่ถูกต้อง (เช่น us-central1)' }; // ใช้ประกอบชื่อโฮสต์ จึงรับเฉพาะรูปแบบ region
    out.location = location;
  }
  if (b.model !== undefined) {
    const model = H.cleanText(b.model, 60);
    if (!/^[\w.-]+$/.test(model)) return { error: 'ชื่อรุ่นไม่ถูกต้อง' };
    out.model = model;
  }
  if (b.voice !== undefined) {
    if (!B.GOOGLE_VOICES.includes(b.voice)) return { error: 'เสียงไม่ถูกต้อง' };
    out.voice = b.voice;
  }
  if (b.search !== undefined) out.search = b.search ? 1 : 0;
  if (b.instructions !== undefined) out.instructions = H.cleanText(b.instructions, 4000) || null;
  return out;
}
// ไม่บันทึก API key / ไฟล์ .json ลง audit log
const safeBody = ({ apiKey, credentials, ...rest }) => ({ ...rest, ...(apiKey === undefined ? {} : { apiKey: '(เปลี่ยน)' }), ...(credentials === undefined ? {} : { credentials: '(เปลี่ยน)' }) });

function refresh(userId) {
  rt.broadcastUser(userId);
  rt.broadcastPresence();
  rt.scheduleChannels();
}

// บอทที่ฉันจัดการได้
router.get('/bots', H.auth, (req, res) => {
  const orgId = A.activeOrgId(req.user);
  if (!A.isSuper(req.user) && !(orgId && A.isOrgAdmin(req.user, orgId))) return res.status(403).json({ error: 'สำหรับผู้ดูแลเท่านั้น' });
  const rows = A.isSuper(req.user)
    ? db.prepare('SELECT * FROM bots ORDER BY created_at').all()
    : db.prepare('SELECT * FROM bots WHERE org_id = ? ORDER BY created_at').all(orgId);
  res.json({ bots: rows.map(B.botDto), openai: { models: B.OPENAI_MODELS, voices: B.OPENAI_VOICES, defaultInstructions: B.DEFAULT_INSTRUCTIONS },
    google: { models: B.GOOGLE_MODELS, voices: B.GOOGLE_VOICES, locations: B.GOOGLE_LOCATIONS },
  });
});

// บอทที่เพิ่มเข้าช่องนี้ได้ (ยังไม่ได้เป็นสมาชิก) — ใช้ในหน้าข้อมูลช่อง
router.get('/channels/:id/bots', H.auth, (req, res) => {
  const ch = H.loadChannel(req, res);
  if (!ch) return;
  if (!A.canManage(req.user, ch)) return res.json({ bots: [] });
  const rows = db.prepare(`SELECT u.* FROM bots b JOIN users u ON u.id = b.user_id
    WHERE u.disabled = 0 AND (b.org_id IS NULL OR b.org_id = ?)
      AND b.user_id NOT IN (SELECT user_id FROM channel_members WHERE channel_id = ?)
    ORDER BY COALESCE(u.display_name, u.username) COLLATE NOCASE`).all(ch.org_id || -1, ch.id);
  res.json({ bots: rows.map(A.publicUser) });
});

// ---------- สมาร์ทโฮม (Smart Life / Tuya) ของบอท ----------
const tuya = require('../tuya');
const SH = require('../smarthome');
const validTuya = (v) => typeof v === 'string' && /^[\w-]{8,80}$/.test(v.trim());
function homeBot(req, res) {
  const bot = loadBot(req, res);
  if (!bot) return null;
  if (bot.provider === 'xiaozhi') { res.status(400).json({ error: 'บอท Xiaozhi เชื่อมสมาร์ทโฮมจากระบบนี้ไม่ได้' }); return null; }
  return bot;
}
function saveHome(bot, cfg) {
  db.prepare('UPDATE bots SET smarthome = ? WHERE user_id = ?').run(cfg ? JSON.stringify(cfg) : null, bot.user_id);
  B.dropSession(bot.user_id); // รายการอุปกรณ์อยู่ในคำสั่งของบอท จึงต้องเริ่มการเชื่อมต่อใหม่
}
const homeReply = (bot, all) => {
  const fresh = B.getBot(bot.user_id);
  const c = SH.config(fresh);
  const allowed = new Set(c ? c.devices.map((d) => d.id) : []);
  return { bot: B.botDto(fresh), regions: Object.entries(tuya.REGIONS).map(([id, r]) => ({ id, label: r.label })), devices: all ? all.map((d) => ({ ...d, allowed: allowed.has(d.id) })) : undefined };
};

// เชื่อม/รีเฟรช: ส่ง accessId + secret (ครั้งแรกหรือเปลี่ยน) หรือไม่ส่งเพื่อดึงรายการอุปกรณ์ใหม่ — ระบบหา data center ให้เอง
router.post('/bots/:id/smarthome', H.auth, async (req, res) => {
  const bot = homeBot(req, res);
  if (!bot) return;
  const b = req.body || {};
  const old = SH.config(bot);
  const creds = b.accessId !== undefined || b.secret !== undefined;
  if (creds && (!validTuya(b.accessId) || !validTuya(b.secret))) return res.status(400).json({ error: 'Access ID / Access Secret ไม่ถูกต้อง (คัดลอกจากหน้า Overview ของ Cloud Project ที่ platform.tuya.com)' });
  if (!creds && !old) return res.status(400).json({ error: 'ยังไม่ได้ใส่ Access ID / Access Secret' });
  const accessId = creds ? b.accessId.trim() : old.accessId;
  const secret = creds ? b.secret.trim() : old.secret;
  const region = tuya.REGIONS[b.region] ? b.region : old ? old.region : 'sg';
  try {
    const found = await tuya.detect(accessId, secret, region);
    const names = new Map(found.devices.map((d) => [d.id, d]));
    // คงรายการที่เคยอนุญาตไว้ (เฉพาะตัวที่ยังอยู่ในบัญชี) และอัปเดตชื่อ
    const keep = old && old.accessId === accessId ? old.devices.filter((d) => names.has(d.id)).map((d) => ({ id: d.id, name: names.get(d.id).name, category: names.get(d.id).category })) : [];
    saveHome(bot, { accessId, secret, region: found.region, enabled: old ? old.enabled : true, devices: keep });
    if (creds) audit(req.user, 'bot-update', { id: bot.user_id, smarthome: 'เชื่อม Smart Life', region: found.region, found: found.devices.length }, req.ip, bot.org_id);
    res.json(homeReply(bot, found.devices));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// เลือกอุปกรณ์ที่บอทสั่งได้ / เปิด-ปิดการสั่งงาน
router.patch('/bots/:id/smarthome', H.auth, async (req, res) => {
  const bot = homeBot(req, res);
  if (!bot) return;
  const c = SH.config(bot);
  if (!c) return res.status(400).json({ error: 'ยังไม่ได้เชื่อม Smart Life' });
  const b = req.body || {};
  let all;
  try {
    if (Array.isArray(b.allowed)) {
      const want = new Set(b.allowed.map(String).slice(0, 50));
      all = await tuya.listDevices(c);
      c.devices = all.filter((d) => want.has(d.id)).map((d) => ({ id: d.id, name: d.name, category: d.category }));
    }
    if (b.enabled !== undefined) c.enabled = !!b.enabled;
    saveHome(bot, c);
    audit(req.user, 'bot-update', { id: bot.user_id, smarthome: { enabled: c.enabled, devices: c.devices.map((d) => d.name) } }, req.ip, bot.org_id);
    res.json(homeReply(bot, all));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ทดสอบเปิด/ปิดอุปกรณ์จากหน้าเว็บ (ไม่ผ่านบอท)
router.post('/bots/:id/smarthome/test', H.auth, async (req, res) => {
  const bot = homeBot(req, res);
  if (!bot) return;
  const c = SH.config(bot);
  const b = req.body || {};
  if (!c) return res.status(400).json({ error: 'ยังไม่ได้เชื่อม Smart Life' });
  if (!/^[\w-]{6,64}$/.test(String(b.deviceId || '')) || !['on', 'off'].includes(b.power)) return res.status(400).json({ error: 'คำสั่งไม่ถูกต้อง' });
  const r = await SH.control({ ...c, devices: [{ id: String(b.deviceId), name: 'x' }] }, { device: 'x', power: b.power });
  if (!r.ok) return res.status(400).json({ error: (r.results && r.results[0] && r.results[0].error) || r.error || 'สั่งไม่สำเร็จ' });
  res.json({ ok: true });
});

router.delete('/bots/:id/smarthome', H.auth, (req, res) => {
  const bot = homeBot(req, res);
  if (!bot) return;
  saveHome(bot, null);
  audit(req.user, 'bot-update', { id: bot.user_id, smarthome: 'ยกเลิกการเชื่อม' }, req.ip, bot.org_id);
  res.json(homeReply(bot));
});

// Google: ลองทุกคู่ รุ่น × location ว่าโปรเจกต์ของบอทนี้ใช้ได้จริงคู่ไหน
const scanning = new Set();
router.post('/bots/:id/google-models', H.auth, async (req, res) => {
  const bot = B.getBot(Number(req.params.id));
  if (!bot || !canManageBot(req.user, bot) || bot.provider !== 'google') return res.status(404).json({ error: 'ไม่พบบอท' });
  if (scanning.has(bot.user_id)) return res.status(409).json({ error: 'กำลังตรวจอยู่ รอสักครู่' });
  scanning.add(bot.user_id);
  try {
    res.json(await B.listGoogleModels(bot));
  } catch (e) {
    res.status(400).json({ error: e.message });
  } finally {
    scanning.delete(bot.user_id);
  }
});

// รุ่นเสียงที่ API key ใช้ได้ — ส่ง apiKey (ก่อนสร้างบอท) หรือ id ของบอทที่มีอยู่
router.post('/bots/models', H.auth, async (req, res) => {
  const b = req.body || {};
  let key;
  if (b.id) {
    const bot = B.getBot(Number(b.id));
    if (!bot || !canManageBot(req.user, bot) || bot.provider !== 'openai') return res.status(404).json({ error: 'ไม่พบบอท' });
    key = bot.api_key;
  } else {
    const orgId = A.activeOrgId(req.user);
    if (!A.isSuper(req.user) && !(orgId && A.isOrgAdmin(req.user, orgId))) return res.status(403).json({ error: 'สำหรับผู้ดูแลเท่านั้น' });
    if (!validKey(b.apiKey)) return res.status(400).json({ error: 'API key ไม่ถูกต้อง (คัดลอกจาก platform.openai.com → API keys)' });
    key = b.apiKey.trim();
  }
  if (!key) return res.status(400).json({ error: 'ยังไม่ได้ใส่ API key' });
  try {
    res.json(await B.listOpenAiModels(key));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ทดสอบเสียง: ให้บอทตอบจริง 1 ประโยค แล้วส่งเสียงกลับมาเล่นในหน้าเว็บ
const testing = new Set();
router.post('/bots/:id/test', H.auth, async (req, res) => {
  const bot = loadBot(req, res);
  if (!bot) return;
  if (testing.has(bot.user_id)) return res.status(429).json({ error: 'กำลังทดสอบบอทตัวนี้อยู่' });
  testing.add(bot.user_id);
  try {
    const r = await B.testBot(bot.user_id);
    res.json({ audio: r.wav.toString('base64'), transcript: r.transcript, connectMs: r.connectMs, firstAudioMs: r.firstAudioMs, durationMs: r.durationMs, model: r.model, voice: r.voice });
  } catch (e) {
    res.status(502).json({ error: `ทดสอบไม่ผ่าน: ${e.message}` });
  } finally {
    testing.delete(bot.user_id);
  }
});

router.post('/bots', H.auth, async (req, res) => {
  const b = req.body || {};
  const name = H.cleanText(b.name, 40);
  if (!name) return res.status(400).json({ error: 'กรุณาตั้งชื่อบอท' });
  let orgId;
  if (A.isSuper(req.user)) {
    orgId = b.orgId ? Number(b.orgId) : null;
    if (orgId && !A.getOrg(orgId)) return res.status(400).json({ error: 'ไม่พบองค์กร' });
  } else {
    orgId = A.activeOrgId(req.user);
    if (!orgId || !A.isOrgAdmin(req.user, orgId)) return res.status(403).json({ error: 'สำหรับผู้ดูแลเท่านั้น' });
  }
  const provider = ['openai', 'google'].includes(b.provider) ? b.provider : 'xiaozhi';
  let extra = {};
  if (provider === 'openai') {
    const f = openAiFields({ model: B.OPENAI_MODELS[0], voice: B.OPENAI_VOICES[0], ...b }, { requireKey: true });
    if (f.error) return res.status(400).json({ error: f.error });
    extra = { apiKey: f.api_key, model: f.model, voice: f.voice, instructions: f.instructions || null };
  } else if (provider === 'google') {
    const f = googleFields({ model: B.GOOGLE_MODELS[0], voice: B.GOOGLE_VOICES[0], location: B.GOOGLE_LOCATIONS[0], ...b }, { requireKey: true });
    if (f.error) return res.status(400).json({ error: f.error });
    extra = { credentials: f.credentials, location: f.location, model: f.model, voice: f.voice, instructions: f.instructions || null };
  }
  const id = B.createBot({ name, orgId, createdBy: req.user.id, provider, ...extra });
  audit(req.user, 'bot-create', { id, name, orgId, provider }, req.ip, orgId);
  await B.checkActivation(id); // Xiaozhi: ขอรหัสเปิดใช้งาน, OpenAI: ตรวจ API key
  res.json({ bot: B.botDto(B.getBot(id)) });
});

router.patch('/bots/:id', H.auth, async (req, res) => {
  const bot = loadBot(req, res);
  if (!bot) return;
  const b = req.body || {};
  if (b.name !== undefined) {
    const name = H.cleanText(b.name, 40);
    if (!name) return res.status(400).json({ error: 'กรุณาตั้งชื่อบอท' });
    db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(name, bot.user_id);
  }
  if (b.enabled !== undefined) {
    db.prepare('UPDATE bots SET enabled = ? WHERE user_id = ?').run(b.enabled ? 1 : 0, bot.user_id);
    if (!b.enabled) B.dropSession(bot.user_id);
  }
  if (b.replyText !== undefined) db.prepare('UPDATE bots SET reply_text = ? WHERE user_id = ?').run(b.replyText ? 1 : 0, bot.user_id);
  if (b.radio !== undefined && bot.provider !== 'xiaozhi') {
    db.prepare('UPDATE bots SET radio = ? WHERE user_id = ?').run(b.radio ? 1 : 0, bot.user_id);
    B.dropSession(bot.user_id); // คำสั่งวิทยุอยู่ในค่าตั้งของการเชื่อมต่อ
  }
  if (bot.provider === 'openai' || bot.provider === 'google') {
    const f = bot.provider === 'openai' ? openAiFields(b, { requireKey: false }) : googleFields(b, { requireKey: false });
    if (f.error) return res.status(400).json({ error: f.error });
    for (const [col, val] of Object.entries(f)) db.prepare(`UPDATE bots SET ${col} = ? WHERE user_id = ?`).run(val, bot.user_id);
    if (Object.keys(f).length) B.dropSession(bot.user_id); // ค่าตั้งใหม่มีผลกับการเชื่อมต่อครั้งถัดไป (บอทเริ่มบทสนทนาใหม่)
    if (f.api_key || f.credentials) await B.checkActivation(bot.user_id);
  }
  audit(req.user, 'bot-update', { id: bot.user_id, ...safeBody(b) }, req.ip, bot.org_id);
  refresh(bot.user_id);
  res.json({ bot: B.botDto(B.getBot(bot.user_id)) });
});

// ตรวจกับ Xiaozhi ว่ากรอกรหัสเปิดใช้งานแล้วหรือยัง
router.post('/bots/:id/check', H.auth, async (req, res) => {
  const bot = loadBot(req, res);
  if (!bot) return;
  res.json({ bot: B.botDto(await B.checkActivation(bot.user_id)) });
});

// ออกรหัสอุปกรณ์ใหม่เพื่อผูกกับ agent ตัวอื่น
router.post('/bots/:id/reset', H.auth, async (req, res) => {
  const bot = loadBot(req, res);
  if (!bot) return;
  if (bot.provider !== 'xiaozhi') return res.status(400).json({ error: 'ใช้ได้เฉพาะบอท Xiaozhi' });
  B.resetIdentity(bot.user_id);
  audit(req.user, 'bot-reset', { id: bot.user_id }, req.ip, bot.org_id);
  const fresh = await B.checkActivation(bot.user_id);
  refresh(bot.user_id);
  res.json({ bot: B.botDto(fresh) });
});

router.post('/bots/:id/avatar', H.auth, H.avatarBody, (req, res) => {
  const bot = loadBot(req, res);
  if (!bot) return;
  const file = H.saveAvatar(req, res, `u${bot.user_id}`);
  if (!file) return;
  H.removeAvatar(A.getUser(bot.user_id).avatar);
  db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run(file, bot.user_id);
  refresh(bot.user_id);
  res.json({ ok: true });
});

router.delete('/bots/:id/avatar', H.auth, (req, res) => {
  const bot = loadBot(req, res);
  if (!bot) return;
  H.removeAvatar(A.getUser(bot.user_id).avatar);
  db.prepare('UPDATE users SET avatar = NULL WHERE id = ?').run(bot.user_id);
  refresh(bot.user_id);
  res.json({ ok: true });
});

router.delete('/bots/:id', H.auth, (req, res) => {
  const bot = loadBot(req, res);
  if (!bot) return;
  const u = A.getUser(bot.user_id);
  B.dropSession(bot.user_id);
  db.prepare('DELETE FROM users WHERE id = ?').run(bot.user_id); // bots + สมาชิกภาพช่องถูกลบตาม (cascade)
  db.prepare("DELETE FROM channels WHERE type = 'direct' AND (SELECT COUNT(*) FROM channel_members WHERE channel_id = channels.id) < 2 AND NOT EXISTS (SELECT 1 FROM messages WHERE channel_id = channels.id)").run();
  H.removeAvatar(u.avatar);
  audit(req.user, 'bot-delete', { id: bot.user_id, name: u.display_name }, req.ip, bot.org_id);
  rt.broadcastPresence();
  rt.scheduleChannels();
  res.json({ ok: true });
});

module.exports = { router };
