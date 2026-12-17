// bots.js — บอทโต้ตอบด้วยเสียงผ่าน Xiaozhi (xiaozhi.me)
// บอทแต่ละตัว = "อุปกรณ์จำลอง" 1 เครื่องที่ผูกกับ agent ใน Xiaozhi Console ด้วยรหัสเปิดใช้งาน 6 หลัก
// เมื่อมีคนพูด/พิมพ์ในช่องที่บอทเป็นสมาชิก: ส่งเสียง (Opus) ไปให้ Xiaozhi → รับเสียงตอบกลับมาพูดในช่อง
const crypto = require('crypto');
const WebSocket = require('ws');
const OpusScript = require('opusscript');
const { db, uniqueCode } = require('./db');
const A = require('./access');
const rt = require('./realtime');

const OTA_URL = process.env.XIAOZHI_OTA_URL || 'https://api.tenclass.net/xiaozhi/ota/';
const SAMPLE_RATE = 16000;
const FRAME_MS = 60;
const FRAME_SAMPLES = (SAMPLE_RATE * FRAME_MS) / 1000;
const FRAME_BYTES = FRAME_SAMPLES * 2;
const REPLY_TIMEOUT_MS = 30000;   // รอ Xiaozhi เริ่มตอบ
const ACQUIRE_TIMEOUT_MS = 20000; // รอช่องว่างเพื่อพูด
const IDLE_CLOSE_MS = 120000;

const getBot = (userId) => db.prepare('SELECT * FROM bots WHERE user_id = ?').get(userId);
const setError = (userId, err) => db.prepare('UPDATE bots SET last_error = ? WHERE user_id = ?').run(err ? String(err).slice(0, 300) : null, userId);

// ---------- ลงทะเบียน/ตรวจสถานะกับ Xiaozhi ----------
function newIdentity() {
  const mac = ['02', ...Array.from(crypto.randomBytes(5), (b) => b.toString(16).padStart(2, '0'))].join(':');
  return { deviceId: mac, clientId: crypto.randomUUID() };
}

// ถาม Xiaozhi ว่าอุปกรณ์นี้ผูกกับ agent แล้วหรือยัง: ยัง → ได้รหัส 6 หลัก, ผูกแล้ว → ไม่มี activation
async function checkActivation(userId) {
  const bot = getBot(userId);
  if (!bot) return null;
  try {
    const res = await fetch(OTA_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', 'Device-Id': bot.device_id, 'Client-Id': bot.client_id,
        'User-Agent': 'ptt-bridge/1.0', 'Accept-Language': 'th-TH',
      },
      body: JSON.stringify({
        application: { name: 'xiaozhi', version: '1.6.0' },
        board: { type: 'ptt-bridge', name: 'ptt-bridge', mac: bot.device_id },
        mac_address: bot.device_id, uuid: bot.client_id,
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`Xiaozhi ตอบ HTTP ${res.status}`);
    const j = await res.json();
    const code = j.activation && j.activation.code ? String(j.activation.code) : null;
    const w = j.websocket || {};
    if (!w.url) throw new Error('Xiaozhi ไม่ได้ส่งที่อยู่ WebSocket กลับมา');
    db.prepare('UPDATE bots SET activation_code = ?, activated = ?, ws_url = ?, ws_token = ?, last_error = NULL WHERE user_id = ?')
      .run(code, code ? 0 : 1, w.url, w.token || '', userId);
    if (!!bot.activated !== !code) {
      rt.broadcastPresence();
      rt.scheduleChannels();
    }
  } catch (e) {
    setError(userId, `ติดต่อ Xiaozhi ไม่ได้: ${e.message}`);
  }
  return getBot(userId);
}

// ---------- เซสชันกับ Xiaozhi (1 บอท = 1 การสนทนาในเวลาเดียวกัน) ----------
const sessions = new Map(); // userId -> Session

class Session {
  constructor(userId) {
    this.userId = userId;
    this.ws = null;
    this.ready = null;
    this.sessionId = null;
    this.turn = null;
    this.idleTimer = null;
    this.enc = new OpusScript(SAMPLE_RATE, 1, OpusScript.Application.VOIP);
    this.dec = new OpusScript(SAMPLE_RATE, 1, OpusScript.Application.VOIP); // ถอดเป็น 16 kHz ได้เลยแม้ต้นทางเป็น 24 kHz
  }

  connect() {
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return this.ready;
    const bot = getBot(this.userId);
    this.ready = new Promise((resolve, reject) => {
      if (!bot || !bot.ws_url) return reject(new Error('บอทยังไม่ได้ลงทะเบียนกับ Xiaozhi'));
      const ws = new WebSocket(bot.ws_url, {
        headers: { Authorization: `Bearer ${bot.ws_token}`, 'Protocol-Version': '1', 'Device-Id': bot.device_id, 'Client-Id': bot.client_id },
        handshakeTimeout: 10000,
      });
      this.ws = ws;
      const helloTimer = setTimeout(() => { reject(new Error('Xiaozhi ไม่ตอบรับการเชื่อมต่อ')); ws.terminate(); }, 10000);
      ws.on('open', () => ws.send(JSON.stringify({
        type: 'hello', version: 1, transport: 'websocket',
        audio_params: { format: 'opus', sample_rate: SAMPLE_RATE, channels: 1, frame_duration: FRAME_MS },
      })));
      ws.on('message', (data, isBinary) => {
        if (isBinary) return this.onAudio(data);
        let m;
        try { m = JSON.parse(data); } catch { return; }
        if (m.type === 'hello') {
          clearTimeout(helloTimer);
          this.sessionId = m.session_id || null;
          setError(this.userId, null);
          return resolve();
        }
        this.onEvent(m);
      });
      ws.on('error', (e) => reject(e));
      ws.on('close', () => {
        clearTimeout(helloTimer);
        reject(new Error('การเชื่อมต่อกับ Xiaozhi ถูกปิด'));
        if (this.ws === ws) {
          this.ws = null;
          this.endTurn(false);
        }
      });
    });
    this.ready.catch((e) => setError(this.userId, `เชื่อมต่อ Xiaozhi ไม่สำเร็จ: ${e.message}`));
    return this.ready;
  }

  send(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ session_id: this.sessionId, ...obj }));
  }

  touchIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => { if (!this.turn && this.ws) this.ws.close(); }, IDLE_CLOSE_MS);
  }

  newTurn(channelId) {
    this.turn = {
      channelId, listening: false, started: null, buf: Buffer.alloc(0), out: [], userMessageId: null,
      accepting: false, texts: [], pending: [], handle: null, ttsDone: false, acquireSince: 0, acquireTimer: null, replyTimer: null,
    };
    return this.turn;
  }

  // จบรอบสนทนา; abort = บอก Xiaozhi ให้หยุดพูด/หยุดคิด
  endTurn(abort) {
    const turn = this.turn;
    if (!turn) return;
    this.turn = null;
    clearTimeout(turn.acquireTimer);
    clearTimeout(turn.replyTimer);
    if (turn.handle && !turn.handle.closed) turn.handle.end({ transcript: turn.texts.join(' ') });
    if (abort) this.send({ type: 'abort' });
    this.touchIdle();
  }

  waitReply(turn) {
    clearTimeout(turn.replyTimer);
    turn.replyTimer = setTimeout(() => { if (this.turn === turn && !turn.accepting) this.endTurn(true); }, REPLY_TIMEOUT_MS);
  }

  // ----- ขาเข้า: เสียงของคนในช่อง → Xiaozhi -----
  startVoice(channelId) {
    if (this.turn) {
      if (this.turn.channelId !== channelId) return false; // กำลังคุยอยู่ช่องอื่น
      this.endTurn(true);
    }
    const turn = this.newTurn(channelId);
    turn.listening = true;
    turn.started = this.connect().then(() => {
      if (this.turn !== turn) return false;
      this.send({ type: 'listen', state: 'start', mode: 'manual' });
      return true;
    });
    turn.started.then((ok) => ok && this.flush(turn), () => { if (this.turn === turn) this.endTurn(false); });
    return true;
  }

  flush(turn) {
    if (this.turn !== turn || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    for (const packet of turn.out) this.ws.send(packet, { binary: true });
    turn.out = [];
  }

  audio(pcm) {
    const turn = this.turn;
    if (!turn || !turn.listening) return;
    turn.buf = turn.buf.length ? Buffer.concat([turn.buf, pcm]) : pcm;
    let off = 0;
    while (turn.buf.length - off >= FRAME_BYTES) {
      turn.out.push(Buffer.from(this.enc.encode(turn.buf.subarray(off, off + FRAME_BYTES), FRAME_SAMPLES)));
      off += FRAME_BYTES;
    }
    turn.buf = turn.buf.subarray(off);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) turn.started.then((ok) => ok && this.flush(turn), () => {});
  }

  stopVoice(message) {
    const turn = this.turn;
    if (!turn || !turn.listening) return;
    turn.listening = false;
    if (!message) return this.endTurn(true); // พูดสั้นเกินไป ไม่ถือเป็นข้อความ
    if (turn.buf.length) {
      const last = Buffer.alloc(FRAME_BYTES);
      turn.buf.copy(last);
      turn.out.push(Buffer.from(this.enc.encode(last, FRAME_SAMPLES)));
      turn.buf = Buffer.alloc(0);
    }
    turn.userMessageId = message.id;
    turn.started.then((ok) => {
      if (!ok || this.turn !== turn) return;
      this.flush(turn);
      this.send({ type: 'listen', state: 'stop' });
      this.waitReply(turn);
    }, () => {});
  }

  sendText(channelId, text) {
    if (this.turn) return false;
    const turn = this.newTurn(channelId);
    this.connect().then(() => {
      if (this.turn !== turn) return;
      this.send({ type: 'listen', state: 'detect', text });
      this.waitReply(turn);
    }, () => { if (this.turn === turn) this.endTurn(false); });
    return true;
  }

  // ----- ขาออก: คำตอบจาก Xiaozhi → พูดในช่อง -----
  onEvent(m) {
    const turn = this.turn;
    if (!turn) return;
    if (m.type === 'stt' && m.text && turn.userMessageId) {
      rt.setTranscript(turn.userMessageId, String(m.text).slice(0, 4000), true); // เติมคำถอดเสียงให้ข้อความของคนพูด (ถ้ายังไม่มี)
    } else if (m.type === 'tts') {
      if (m.state === 'start') {
        turn.accepting = true;
        clearTimeout(turn.replyTimer);
      } else if (m.state === 'sentence_start' && m.text) {
        turn.texts.push(String(m.text));
      } else if (m.state === 'stop' && turn.accepting) {
        turn.ttsDone = true;
        if (turn.handle) turn.handle.end({ transcript: turn.texts.join(' ') });
        else if (!turn.pending.length) this.endTurn(false); // ไม่มีเสียงตอบ
      }
    }
  }

  onAudio(data) {
    const turn = this.turn;
    if (!turn || !turn.accepting || turn.listening) return;
    let pcm;
    try { pcm = Buffer.from(this.dec.decode(Buffer.from(data))); } catch { return; }
    if (turn.handle) return turn.handle.push(pcm);
    turn.pending.push(pcm);
    if (!turn.acquireSince) {
      turn.acquireSince = Date.now();
      this.acquire(turn);
    }
  }

  // ขอคิวพูดในช่อง — ถ้ามีคนพูดอยู่ให้รอจนว่าง
  acquire(turn) {
    if (this.turn !== turn) return;
    const user = A.getUser(this.userId);
    const handle = user && rt.beginServerTalk(turn.channelId, user, {
      onClosed: (message, finished) => {
        if (this.turn !== turn) return;
        this.turn = null;
        clearTimeout(turn.replyTimer);
        if (!finished) this.send({ type: 'abort' }); // ถูกคนแทรก/ถูกตัด
        db.prepare('UPDATE bots SET last_active = ? WHERE user_id = ?').run(Date.now(), this.userId);
        this.touchIdle();
      },
    });
    if (handle) {
      turn.handle = handle;
      turn.pending.forEach((p) => handle.push(p));
      turn.pending = [];
      if (turn.ttsDone) handle.end({ transcript: turn.texts.join(' ') });
      return;
    }
    if (!user || Date.now() - turn.acquireSince > ACQUIRE_TIMEOUT_MS) return this.endTurn(true);
    turn.acquireTimer = setTimeout(() => this.acquire(turn), 250);
  }

  destroy() {
    this.endTurn(false);
    clearTimeout(this.idleTimer);
    if (this.ws) this.ws.close();
    try { this.enc.delete(); this.dec.delete(); } catch { /* ignore */ }
  }
}

function sessionOf(userId) {
  if (!sessions.has(userId)) sessions.set(userId, new Session(userId));
  return sessions.get(userId);
}
function dropSession(userId) {
  const s = sessions.get(userId);
  if (s) s.destroy();
  sessions.delete(userId);
}

// บอทที่พร้อมตอบในช่องนี้
const botsIn = (channelId) => db.prepare(`SELECT b.* FROM bots b
  JOIN channel_members m ON m.user_id = b.user_id JOIN users u ON u.id = b.user_id
  WHERE m.channel_id = ? AND b.enabled = 1 AND b.activated = 1 AND u.disabled = 0`).all(channelId);

const listening = new Map(); // channelId -> Session[] ที่กำลังฟังคนพูดอยู่

function init() {
  rt.setHooks({
    onlineIds: () => db.prepare('SELECT b.user_id FROM bots b JOIN users u ON u.id = b.user_id WHERE b.enabled = 1 AND b.activated = 1 AND u.disabled = 0').all().map((r) => r.user_id),
    talkStart(channelId, user) {
      if (user.is_bot) return;
      const list = botsIn(channelId).map((b) => sessionOf(b.user_id)).filter((s) => s.startVoice(channelId));
      if (list.length) listening.set(channelId, list);
    },
    talkAudio(channelId, pcm) {
      const list = listening.get(channelId);
      if (list) for (const s of list) s.audio(pcm);
    },
    talkEnd(channelId, user, message) {
      const list = listening.get(channelId);
      if (!list) return;
      listening.delete(channelId);
      for (const s of list) s.stopVoice(message);
    },
  });
}

// ข้อความพิมพ์ในช่อง → บอทที่เปิด "ตอบข้อความพิมพ์" จะตอบเป็นเสียง
function onText(channelId, user, text) {
  if (user.is_bot) return;
  for (const b of botsIn(channelId)) if (b.reply_text) sessionOf(b.user_id).sendText(channelId, text.slice(0, 1000));
}

// ---------- จัดการบอท ----------
function createBot({ name, orgId, createdBy }) {
  const { deviceId, clientId } = newIdentity();
  const now = Date.now();
  return db.transaction(() => {
    let username;
    do { username = `bot_${crypto.randomBytes(4).toString('hex')}`; } while (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username));
    const info = db.prepare("INSERT INTO users (username, password_hash, role, display_name, is_bot, friend_code, created_at) VALUES (?, '!', 'user', ?, 1, ?, ?)")
      .run(username, name, uniqueCode('users', 'friend_code'), now);
    db.prepare('INSERT INTO bots (user_id, org_id, device_id, client_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(info.lastInsertRowid, orgId || null, deviceId, clientId, createdBy, now);
    return Number(info.lastInsertRowid);
  })();
}

// ออกรหัสอุปกรณ์ใหม่ (ใช้เมื่ออยากผูกกับ agent ตัวอื่น) — ต้องกรอกรหัสเปิดใช้งานใหม่
function resetIdentity(userId) {
  const { deviceId, clientId } = newIdentity();
  dropSession(userId);
  db.prepare('UPDATE bots SET device_id = ?, client_id = ?, ws_url = NULL, ws_token = NULL, activation_code = NULL, activated = 0, last_error = NULL WHERE user_id = ?')
    .run(deviceId, clientId, userId);
}

function botDto(b) {
  const u = A.getUser(b.user_id);
  const s = sessions.get(b.user_id);
  return {
    ...A.publicUser(u),
    botOrgId: b.org_id,
    botOrgName: b.org_id ? (A.getOrg(b.org_id) || {}).name || null : null,
    activated: !!b.activated,
    activationCode: b.activated ? null : b.activation_code,
    enabled: !!b.enabled,
    replyText: !!b.reply_text,
    lastError: b.last_error,
    lastActive: b.last_active,
    createdAt: b.created_at,
    busy: !!(s && s.turn),
    channels: db.prepare(`SELECT c.id, c.name, c.type FROM channel_members m JOIN channels c ON c.id = m.channel_id
      WHERE m.user_id = ? AND c.type = 'channel' ORDER BY c.name COLLATE NOCASE`).all(b.user_id),
  };
}

module.exports = { init, onText, getBot, createBot, resetIdentity, checkActivation, dropSession, botDto };
