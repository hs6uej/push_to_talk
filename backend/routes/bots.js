// routes/bots.js — จัดการบอท Xiaozhi: Super admin (บอทส่วนกลาง/ทุกองค์กร) และแอดมินองค์กร (บอทขององค์กรตัวเอง)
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
  res.json({ bots: rows.map(B.botDto) });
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
  const id = B.createBot({ name, orgId, createdBy: req.user.id });
  audit(req.user, 'bot-create', { id, name, orgId }, req.ip, orgId);
  await B.checkActivation(id); // ขอรหัสเปิดใช้งานจาก Xiaozhi
  res.json({ bot: B.botDto(B.getBot(id)) });
});

router.patch('/bots/:id', H.auth, (req, res) => {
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
  audit(req.user, 'bot-update', { id: bot.user_id, ...b }, req.ip, bot.org_id);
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
