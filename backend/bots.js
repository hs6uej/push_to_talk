// bots.js — บอทโต้ตอบด้วยเสียง มี 3 ชนิด (provider):
//   openai  — OpenAI Realtime API (เสียง→เสียงโดยตรง แบบโหมดคุยเสียงของ ChatGPT) ใช้ API key
//   google  — Gemini Live API บน Google Cloud Vertex AI (เสียง→เสียง) ใช้ไฟล์ service account .json
//   xiaozhi — "อุปกรณ์จำลอง" ที่ผูกกับ agent ใน xiaozhi.me ด้วยรหัสเปิดใช้งาน 6 หลัก
// เมื่อมีคนพูด/พิมพ์ในช่องที่บอทเป็นสมาชิก: ส่งเสียงไปให้ผู้ให้บริการ → รับเสียงตอบกลับมาพูดในช่อง
const crypto = require('crypto');
const WebSocket = require('ws');
const jwt = require('jsonwebtoken');
const SH = require('./smarthome');
const RADIO = require('./radio');

// คำสั่ง (function) ที่บอทตัวนี้เรียกได้: สมาร์ทโฮม + วิทยุ FM
const toolDefs = (bot) => (bot ? [...(SH.active(bot) ? SH.TOOLS : []), ...(bot.radio ? RADIO.TOOLS : [])] : []);
const runTool = (bot, name, args, ctx) => (String(name).startsWith('radio_') ? RADIO.run(bot, name, args, ctx) : SH.run(bot, name, args));
const openAiTools = (bot) => toolDefs(bot).map((t) => ({ type: 'function', ...t }));
const upperSchema = (x) => {
  const o = { ...x, type: String(x.type).toUpperCase() };
  if (x.properties) o.properties = Object.fromEntries(Object.entries(x.properties).map(([k, v]) => [k, upperSchema(v)]));
  return o;
};
const googleTools = (bot) => [{ functionDeclarations: toolDefs(bot).map((t) => ({ name: t.name, description: t.description, parameters: upperSchema(t.parameters) })) }];
const OpusScript = require('opusscript');
const { db, uniqueCode } = require('./db');
const A = require('./access');
const rt = require('./realtime');

const OTA_URL = process.env.XIAOZHI_OTA_URL || 'https://api.tenclass.net/xiaozhi/ota/';
const SAMPLE_RATE = 16000;
const FRAME_MS = 60;
const FRAME_SAMPLES = (SAMPLE_RATE * FRAME_MS) / 1000;
const FRAME_BYTES = FRAME_SAMPLES * 2;
const REPLY_TIMEOUT_MS = 30000;   // รอบอทเริ่มตอบ
const ACQUIRE_TIMEOUT_MS = 20000; // รอช่องว่างเพื่อพูด

const OPENAI_WS_URL = process.env.OPENAI_REALTIME_URL || 'wss://api.openai.com/v1/realtime';
const OPENAI_API_URL = process.env.OPENAI_API_URL || 'https://api.openai.com/v1';
const OPENAI_MODELS = ['gpt-realtime-2.1', 'gpt-realtime-2.1-mini', 'gpt-realtime'];
const OPENAI_VOICES = ['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse'];
const OPENAI_RATE = 24000; // Realtime API รับ/ส่ง PCM16 ที่ 24 kHz เท่านั้น
const DEFAULT_INSTRUCTIONS = 'คุณเป็นผู้ช่วยที่คุยด้วยเสียงในห้องวิทยุสื่อสารแบบกดเพื่อพูด ตอบเป็นภาษาไทยที่เป็นธรรมชาติเหมือนคนคุยกัน กระชับ ตรงประเด็น ถ้าไม่แน่ใจให้บอกตรงๆ ว่าไม่แน่ใจ ถ้าผู้ใช้พูดภาษาอื่นให้ตอบภาษานั้น';

// วันเวลาปัจจุบัน (เวลาไทย) ต่อท้ายคำสั่งของบอท — รุ่นเสียงไม่มีนาฬิกาในตัว จึงต้องบอกให้
const BOT_TIMEZONE = process.env.BOT_TIMEZONE || 'Asia/Bangkok';
const GOOGLE_REFRESH_MS = Number(process.env.GOOGLE_REFRESH_MS) || 120000; // เชื่อมต่อเก่ากว่านี้ให้ต่อใหม่ (พร้อมบริบทเดิม) เพื่อให้เวลาที่บอทรู้ไม่คลาดเคลื่อน
function nowNote() {
  const d = new Date();
  const date = new Intl.DateTimeFormat('th-TH-u-ca-buddhist', { timeZone: BOT_TIMEZONE, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(d);
  const time = new Intl.DateTimeFormat('th-TH', { timeZone: BOT_TIMEZONE, hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  return `[ข้อมูลจากระบบ] ขณะนี้คือ${date} เวลา ${time} น. ตามเวลาประเทศไทย ใช้ข้อมูลนี้เมื่อถูกถามวัน เวลา หรือเรื่องที่ต้องรู้วันเวลาปัจจุบัน และถือว่าถูกต้องกว่าความจำของคุณ`;
}
const withNow = (bot) => [bot.instructions || DEFAULT_INSTRUCTIONS, nowNote(), SH.note(bot), RADIO.note(bot)].filter(Boolean).join('\n\n');

const GOOGLE_TOKEN_URL = process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';
const GOOGLE_LIVE_WS_URL = process.env.GOOGLE_LIVE_WS_URL || ''; // ว่าง = wss://{location}-aiplatform.googleapis.com/...
const GOOGLE_MODELS = ['gemini-3.8-live', 'gemini-live-2.5-flash-native-audio'];
const GOOGLE_LOCATIONS = ['us-central1', 'asia-south1', 'us', 'eu', 'global']; // us / eu = multi-region
const GOOGLE_API_URL = process.env.GOOGLE_API_URL || ''; // ว่าง = https://{host ของ location}
// ชื่อโฮสต์ของ Vertex AI ตาม location (region, multi-region us/eu หรือ global)
const googleHost = (loc) => (loc === 'global' ? 'aiplatform.googleapis.com' : loc === 'us' || loc === 'eu' ? `aiplatform.${loc}.rep.googleapis.com` : `${loc}-aiplatform.googleapis.com`);
const googleWsUrl = (loc) => GOOGLE_LIVE_WS_URL || `wss://${googleHost(loc)}/ws/google.cloud.aiplatform.v1.LlmBidiService/BidiGenerateContent`;
const googleModelPath = (sa, loc, model) => `projects/${sa.project_id}/locations/${loc}/publishers/google/models/${model}`;
const GOOGLE_VOICES = ['Kore', 'Aoede', 'Leda', 'Zephyr', 'Callirrhoe', 'Autonoe', 'Despina', 'Erinome', 'Laomedeia', 'Achernar', 'Gacrux', 'Pulcherrima', 'Vindemiatrix', 'Sulafat',
  'Puck', 'Charon', 'Fenrir', 'Orus', 'Enceladus', 'Iapetus', 'Umbriel', 'Algieba', 'Algenib', 'Rasalgethi', 'Alnilam', 'Schedar', 'Achird', 'Zubenelgenubi', 'Sadachbia', 'Sadaltager'];
const GOOGLE_RATE = 24000; // Gemini Live ส่งเสียงออกเป็น PCM16 24 kHz (ขาเข้ารับ 16 kHz ตรงกับระบบเรา)

// ตรวจ/อ่านไฟล์ service account .json — คืน object หรือ throw พร้อมข้อความที่ผู้ใช้เข้าใจ
function parseServiceAccount(raw) {
  let j;
  try { j = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { throw new Error('ไฟล์ .json อ่านไม่ได้'); }
  if (!j || j.type !== 'service_account' || !j.client_email || !j.private_key || !j.project_id) {
    throw new Error('ไม่ใช่ไฟล์ service account ของ Google Cloud (ต้องมี type=service_account, project_id, client_email, private_key)');
  }
  return j;
}

// แลก service account เป็น access token (เก็บไว้ใช้ซ้ำจนใกล้หมดอายุ)
const googleTokens = new Map(); // client_email -> { token, exp }
async function googleAccessToken(sa) {
  const cached = googleTokens.get(sa.client_email);
  if (cached && cached.exp > Date.now() + 60000) return cached.token;
  const now = Math.floor(Date.now() / 1000);
  let assertion;
  try {
    assertion = jwt.sign({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/cloud-platform', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }, sa.private_key, { algorithm: 'RS256' });
  } catch {
    throw new Error('private_key ในไฟล์ .json ใช้ไม่ได้');
  }
  // ใช้ที่อยู่ของ Google เสมอ ไม่ใช้ token_uri จากไฟล์
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }), signal: AbortSignal.timeout(15000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new Error(`Google ไม่ออก token ให้: ${j.error_description || j.error || `HTTP ${res.status}`}`);
  googleTokens.set(sa.client_email, { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 });
  return j.access_token;
}

// แปลง sample rate แบบ linear interpolation (เก็บสถานะข้ามชิ้นเพื่อไม่ให้เสียงสะดุด)
class Resampler {
  constructor(from, to) {
    this.step = from / to;
    this.pos = 0;
    this.prev = 0;
  }
  process(pcm) {
    const n = pcm.length >> 1;
    const out = Buffer.allocUnsafe(Math.ceil((n - this.pos) / this.step + 1) * 2);
    let o = 0;
    while (this.pos < n) {
      const i = Math.floor(this.pos);
      const a = i === 0 ? this.prev : pcm.readInt16LE((i - 1) * 2);
      const b = pcm.readInt16LE(i * 2);
      out.writeInt16LE(Math.round(a + (b - a) * (this.pos - i)), o);
      o += 2;
      this.pos += this.step;
    }
    this.pos -= n;
    if (n) this.prev = pcm.readInt16LE((n - 1) * 2);
    return out.subarray(0, o);
  }
}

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
  if (bot.provider === 'openai') return checkOpenAiKey(bot);
  if (bot.provider === 'google') return checkGoogleKey(bot);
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

// OpenAI: บอท "พร้อมใช้งาน" เมื่อ API key ใช้ได้จริง
async function checkOpenAiKey(bot) {
  let ok = false;
  let error = null;
  try {
    if (!bot.api_key) throw new Error('ยังไม่ได้ใส่ API key');
    const res = await fetch(`${OPENAI_API_URL}/models`, { headers: { Authorization: `Bearer ${bot.api_key}` }, signal: AbortSignal.timeout(15000) });
    if (res.status === 401) throw new Error('API key ไม่ถูกต้อง');
    if (!res.ok && res.status !== 403) throw new Error(`OpenAI ตอบ HTTP ${res.status}`); // 403 = key จำกัดสิทธิ์ดูรายชื่อรุ่น แต่ยังใช้คุยได้
    ok = true;
  } catch (e) {
    error = `ตรวจ API key ไม่ผ่าน: ${e.message}`;
  }
  db.prepare('UPDATE bots SET activated = ?, last_error = ? WHERE user_id = ?').run(ok ? 1 : 0, error, bot.user_id);
  if (!!bot.activated !== ok) {
    rt.broadcastPresence();
    rt.scheduleChannels();
  }
  return getBot(bot.user_id);
}

// Google: บอท "พร้อมใช้งาน" เมื่อไฟล์ .json ขอ token ได้จริง (สิทธิ์ใช้ Vertex AI ของโปรเจกต์ตรวจด้วยปุ่มทดสอบเสียง)
async function checkGoogleKey(bot) {
  let ok = false;
  let error = null;
  try {
    if (!bot.credentials) throw new Error('ยังไม่ได้อัปโหลดไฟล์ .json');
    await googleAccessToken(parseServiceAccount(bot.credentials));
    ok = true;
  } catch (e) {
    error = `ตรวจไฟล์ .json ไม่ผ่าน: ${e.message}`;
  }
  db.prepare('UPDATE bots SET activated = ?, last_error = ? WHERE user_id = ?').run(ok ? 1 : 0, error, bot.user_id);
  if (!!bot.activated !== ok) {
    rt.broadcastPresence();
    rt.scheduleChannels();
  }
  return getBot(bot.user_id);
}

// ลองเปิดเซสชัน Gemini Live ด้วยรุ่น/location หนึ่ง (ไม่ส่งเสียง จึงไม่มีค่าใช้จ่าย) — บอกว่าใช้ได้จริงหรือไม่
function probeGoogle(sa, token, location, model) {
  return new Promise((resolve) => {
    let done = false;
    let ws;
    const finish = (ok, error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws.terminate(); } catch { /* ปิดไปแล้ว */ }
      resolve({ model, location, ok, error: ok ? null : error });
    };
    const timer = setTimeout(() => finish(false, 'ไม่ตอบภายในเวลา'), 10000);
    try {
      ws = new WebSocket(googleWsUrl(location), { headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: 8000 });
    } catch (e) {
      return finish(false, e.message);
    }
    ws.on('open', () => ws.send(JSON.stringify({ setup: {
      model: googleModelPath(sa, location, model),
      generationConfig: { responseModalities: ['AUDIO'] },
      realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
    } })));
    ws.on('message', (d) => { try { if (JSON.parse(d.toString()).setupComplete) finish(true); } catch { /* ไม่ใช่ JSON */ } });
    ws.on('unexpected-response', (req, res) => { finish(false, `HTTP ${res.statusCode}`); req.destroy(); });
    ws.on('error', (e) => finish(false, e.message));
    ws.on('close', (code, reason) => finish(false, `${code}${String(reason || '') ? `: ${String(reason).slice(0, 160)}` : ''}`));
  });
}

// ชื่อรุ่นคุยเสียง (Live) ที่ Google ประกาศไว้ในแคตตาล็อกของ Vertex AI — ใช้เสริมรายชื่อที่ระบบรู้จัก (ดึงไม่ได้ก็ไม่เป็นไร)
async function googleCatalog(sa, token) {
  const found = new Set();
  try {
    let pageToken = '';
    for (let i = 0; i < 10; i++) {
      const url = `${GOOGLE_API_URL || `https://${googleHost('us-central1')}`}/v1beta1/publishers/google/models?pageSize=200${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, 'x-goog-user-project': sa.project_id }, signal: AbortSignal.timeout(15000) });
      if (!res.ok) break;
      const j = await res.json();
      for (const m of j.publisherModels || []) {
        const id = String(m.name || '').split('/').pop();
        if (/^gemini/.test(id) && /live|native-audio/.test(id) && !/transcribe|translate|robotics|tts|image/.test(id)) found.add(id);
      }
      pageToken = j.nextPageToken;
      if (!pageToken) break;
    }
  } catch { /* ใช้รายชื่อที่ระบบรู้จักแทน */ }
  return [...found];
}

// ตรวจทุกคู่ รุ่น × location ว่าโปรเจกต์นี้ใช้ได้จริงคู่ไหนบ้าง
async function listGoogleModels(bot) {
  if (!bot.credentials) throw new Error('ยังไม่ได้อัปโหลดไฟล์ .json');
  const sa = parseServiceAccount(bot.credentials);
  const token = await googleAccessToken(sa);
  const catalog = await googleCatalog(sa, token);
  const models = [...new Set([...GOOGLE_MODELS, ...catalog, ...(bot.model ? [bot.model] : [])])].slice(0, 12);
  const locations = [...new Set([...GOOGLE_LOCATIONS, ...(bot.location ? [bot.location] : [])])];
  const results = await Promise.all(models.flatMap((m) => locations.map((l) => probeGoogle(sa, token, l, m))));
  const rank = (r) => models.indexOf(r.model) * 100 + locations.indexOf(r.location);
  const usable = results.filter((r) => r.ok).sort((a, b) => rank(a) - rank(b)).map(({ model, location }) => ({ model, location }));
  // สาเหตุที่พบบ่อยที่สุดของคู่ที่ใช้ไม่ได้ (ช่วยบอกว่าติดสิทธิ์หรือแค่ไม่มีรุ่นนั้นใน location นั้น)
  const failed = results.filter((r) => !r.ok);
  return { usable, models, locations, catalog, tried: results.length, failed: failed.slice(0, 40).map(({ model, location, error }) => ({ model, location, error })) };
}

// รุ่นเสียง (realtime) ที่ API key นี้มองเห็น — เรียงรุ่นแนะนำขึ้นก่อน, ไม่เอารุ่น preview เก่าและ snapshot ลงวันที่
async function listOpenAiModels(apiKey) {
  const res = await fetch(`${OPENAI_API_URL}/models`, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15000) });
  if (res.status === 401) throw new Error('API key ไม่ถูกต้อง');
  if (res.status === 403) throw new Error('key นี้ไม่มีสิทธิ์ดูรายชื่อรุ่น (key แบบจำกัดสิทธิ์) — สร้างบอทแล้วใช้ปุ่ม "ทดสอบเสียง" เพื่อเช็คแทน');
  if (!res.ok) throw new Error(`OpenAI ตอบ HTTP ${res.status}`);
  const ids = ((await res.json()).data || []).map((m) => m.id);
  const realtime = ids.filter((id) => /^gpt-realtime/.test(id) && !/-\d{4}-\d{2}-\d{2}$/.test(id));
  const rank = (id) => { const i = OPENAI_MODELS.indexOf(id); return i < 0 ? OPENAI_MODELS.length : i; };
  realtime.sort((a, b) => rank(a) - rank(b) || b.localeCompare(a));
  return { models: realtime, recommended: realtime[0] || null, total: ids.length };
}

// ทดสอบบอทโดยไม่ต้องเข้าห้อง: ส่งข้อความสั้นๆ ไปจริง แล้วคืนเสียงตอบเป็น WAV + เวลาที่ใช้
// ใช้เซสชันชั่วคราวแยกจากเซสชันที่คุยในห้อง (Xiaozhi มีได้ทีละการเชื่อมต่อต่ออุปกรณ์ จึงปิดเซสชันในห้องก่อน)
const TEST_TEXT = 'ทดสอบเสียง ช่วยแนะนำตัวสั้นๆ หนึ่งประโยค';
async function testBot(userId) {
  const bot = getBot(userId);
  if (!bot) throw new Error('ไม่พบบอท');
  if (bot.provider === 'xiaozhi') {
    if (!bot.activated) throw new Error('บอทยังไม่ได้ผูกกับ Xiaozhi');
    dropSession(userId);
  }
  const s = newSession(bot);
  const t0 = Date.now();
  try {
    const cap = { chunks: [], firstAt: 0, done: null };
    const finished = new Promise((resolve) => { cap.done = resolve; });
    s.capture = cap;
    await s.connect();
    const connectMs = Date.now() - t0;
    const t1 = Date.now();
    s.sendText(0, TEST_TEXT);
    await Promise.race([finished, new Promise((r) => setTimeout(r, 30000))]);
    const pcm = Buffer.concat(cap.chunks);
    if (!pcm.length) throw new Error((getBot(userId) || {}).last_error || 'บอทไม่ตอบภายใน 30 วินาที');
    return {
      wav: Buffer.concat([rt.wavHeader(pcm.length), pcm]),
      transcript: s.turn ? s.turn.texts.join(' ') : cap.text || '',
      connectMs, firstAudioMs: cap.firstAt - t1, durationMs: Math.round(pcm.length / 32),
      model: bot.provider === 'xiaozhi' ? null : bot.model, voice: bot.voice,
    };
  } finally {
    s.capture = null;
    s.destroy();
  }
}

// ---------- เซสชันกับผู้ให้บริการ (1 บอท = 1 การสนทนาในเวลาเดียวกัน) ----------
const sessions = new Map(); // userId -> Session

// ส่วนกลาง: รอบสนทนา (turn), คิวเสียงขาเข้า, ขอคิวพูดในช่อง — คลาสลูกทำเฉพาะการคุยกับผู้ให้บริการ
// คลาสลูกต้องมี: connect(), pListenStart(), pAudio(pcm16k), pListenStop(), pText(text, speaker), pAbort()
// และเรียก replyStarted() / replyAudio(pcm16k) / replyText(text) / replyDone() / userTranscript(text) เมื่อมีคำตอบ
class BaseSession {
  constructor(userId) {
    this.userId = userId;
    this.ws = null;
    this.ready = null;
    this.turn = null;
    this.idleTimer = null;
    this.idleCloseMs = 120000;
    this.capture = null; // โหมดทดสอบ: เก็บเสียงตอบไว้แทนการพูดในช่อง
  }

  sendJson(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  touchIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => { if (!this.turn && this.ws) this.ws.close(); }, this.idleCloseMs);
  }

  newTurn(channelId) {
    this.turn = {
      channelId, listening: false, started: null, inQueue: [], userMessageId: null,
      accepting: false, texts: [], pending: [], handle: null, ttsDone: false, acquireSince: 0, acquireTimer: null, replyTimer: null,
    };
    return this.turn;
  }

  // จบรอบสนทนา; abort = บอกผู้ให้บริการให้หยุดพูด/หยุดคิด
  endTurn(abort) {
    const turn = this.turn;
    if (!turn) return;
    this.turn = null;
    clearTimeout(turn.acquireTimer);
    clearTimeout(turn.replyTimer);
    if (this.capture) { this.capture.text = turn.texts.join(' '); this.capture.done(); }
    if (turn.handle && !turn.handle.closed) turn.handle.end({ transcript: turn.texts.join(' ') });
    if (abort) this.pAbort();
    this.touchIdle();
  }

  waitReply(turn) {
    clearTimeout(turn.replyTimer);
    turn.replyTimer = setTimeout(() => { if (this.turn === turn && !turn.accepting) this.endTurn(true); }, REPLY_TIMEOUT_MS);
  }

  // ----- ขาเข้า: เสียง/ข้อความของคนในช่อง → ผู้ให้บริการ -----
  startVoice(channelId) {
    if (this.turn) {
      if (this.turn.channelId !== channelId) return false; // กำลังคุยอยู่ช่องอื่น
      this.endTurn(true);
    }
    const turn = this.newTurn(channelId);
    turn.listening = true;
    turn.started = this.connect().then(() => {
      if (this.turn !== turn) return false;
      this.pListenStart();
      return true;
    });
    turn.started.then((ok) => ok && this.flush(turn), () => { if (this.turn === turn) this.endTurn(false); });
    return true;
  }

  flush(turn) {
    if (this.turn !== turn || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    for (const pcm of turn.inQueue) this.pAudio(pcm);
    turn.inQueue = [];
  }

  audio(pcm) {
    const turn = this.turn;
    if (!turn || !turn.listening) return;
    turn.inQueue.push(pcm);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) turn.started.then((ok) => ok && this.flush(turn), () => {});
  }

  stopVoice(message) {
    const turn = this.turn;
    if (!turn || !turn.listening) return;
    turn.listening = false;
    if (!message) return this.endTurn(true); // พูดสั้นเกินไป ไม่ถือเป็นข้อความ
    turn.userMessageId = message.id;
    turn.started.then((ok) => {
      if (!ok || this.turn !== turn) return;
      this.flush(turn);
      this.pListenStop();
      this.waitReply(turn);
    }, () => {});
  }

  sendText(channelId, text, speaker) {
    if (this.turn) return false;
    const turn = this.newTurn(channelId);
    this.connect().then(() => {
      if (this.turn !== turn) return;
      this.pText(text, speaker);
      this.waitReply(turn);
    }, () => { if (this.turn === turn) this.endTurn(false); });
    return true;
  }

  // ----- ขาออก: คำตอบ → พูดในช่อง -----
  userTranscript(text, messageId) {
    const id = messageId || (this.turn && this.turn.userMessageId);
    if (id && text) rt.setTranscript(id, String(text).slice(0, 4000), true); // เติมคำถอดเสียงให้ข้อความของคนพูด (ถ้ายังไม่มี)
  }

  replyStarted() {
    const turn = this.turn;
    if (!turn || turn.listening) return false;
    turn.accepting = true;
    clearTimeout(turn.replyTimer);
    return true;
  }

  replyText(text) {
    if (this.turn && this.turn.accepting && text) this.turn.texts.push(String(text));
  }

  replyDone() {
    const turn = this.turn;
    if (!turn || !turn.accepting) return;
    turn.ttsDone = true;
    if (this.capture) return this.endTurn(false);
    if (turn.handle) turn.handle.end({ transcript: turn.texts.join(' ') });
    else if (!turn.pending.length) this.endTurn(false); // ไม่มีเสียงตอบ
  }

  replyAudio(pcm) {
    const turn = this.turn;
    if (!turn || !turn.accepting || turn.listening || !pcm.length) return;
    if (this.capture) {
      if (!this.capture.firstAt) this.capture.firstAt = Date.now();
      return this.capture.chunks.push(pcm);
    }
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
        if (!finished) this.pAbort(); // ถูกคนแทรก/ถูกตัด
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
  }
}

// ---------- Xiaozhi ----------
class XiaozhiSession extends BaseSession {
  constructor(userId) {
    super(userId);
    this.sessionId = null;
    this.buf = Buffer.alloc(0);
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
    this.sendJson({ session_id: this.sessionId, ...obj });
  }

  pListenStart() {
    this.buf = Buffer.alloc(0);
    this.send({ type: 'listen', state: 'start', mode: 'manual' });
  }

  sendFrame(frame) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(Buffer.from(this.enc.encode(frame, FRAME_SAMPLES)), { binary: true });
  }

  pAudio(pcm) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, pcm]) : pcm;
    let off = 0;
    for (; this.buf.length - off >= FRAME_BYTES; off += FRAME_BYTES) this.sendFrame(this.buf.subarray(off, off + FRAME_BYTES));
    this.buf = this.buf.subarray(off);
  }

  pListenStop() {
    if (this.buf.length) {
      const last = Buffer.alloc(FRAME_BYTES);
      this.buf.copy(last);
      this.sendFrame(last);
      this.buf = Buffer.alloc(0);
    }
    this.send({ type: 'listen', state: 'stop' });
  }

  pText(text) {
    this.send({ type: 'listen', state: 'detect', text });
  }

  pAbort() {
    this.send({ type: 'abort' });
  }

  onEvent(m) {
    if (m.type === 'stt') this.userTranscript(m.text);
    else if (m.type === 'tts') {
      if (m.state === 'start') this.replyStarted();
      else if (m.state === 'sentence_start') this.replyText(m.text);
      else if (m.state === 'stop') this.replyDone();
    }
  }

  onAudio(data) {
    if (!this.turn || !this.turn.accepting) return;
    try { this.replyAudio(Buffer.from(this.dec.decode(Buffer.from(data)))); } catch { /* เฟรมเสีย ข้ามไป */ }
  }

  destroy() {
    super.destroy();
    try { this.enc.delete(); this.dec.delete(); } catch { /* ignore */ }
  }
}

// ---------- OpenAI Realtime (เสียง→เสียง) ----------
// โหมดกดเพื่อพูด: ปิดตัวตรวจจับเสียงของ OpenAI แล้วสั่งเองว่า "พูดจบแล้ว ตอบได้" (commit + response.create)
// เซสชันเปิดค้างไว้ระหว่างคุยเพื่อให้บอทจำบริบทก่อนหน้าได้ (ปิดเองเมื่อเงียบ 15 นาที)
class OpenAiSession extends BaseSession {
  constructor(userId) {
    super(userId);
    this.idleCloseMs = 15 * 60000;
    this.activeResp = null;       // id ของคำตอบที่กำลังเล่นอยู่ (กันเสียงค้างจากคำตอบที่ถูกยกเลิก)
    this.items = new Map();       // item_id ของเสียงผู้ใช้ -> messageId (คำถอดเสียงมาช้ากว่าคำตอบได้)
    this.awaitCommit = null;
    this.up = null;
    this.down = null;
  }

  connect() {
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return this.ready;
    const bot = getBot(this.userId);
    this.ready = new Promise((resolve, reject) => {
      if (!bot || !bot.api_key) return reject(new Error('ยังไม่ได้ใส่ API key'));
      const ws = new WebSocket(`${OPENAI_WS_URL}?model=${encodeURIComponent(bot.model || OPENAI_MODELS[0])}`, {
        headers: { Authorization: `Bearer ${bot.api_key}` }, handshakeTimeout: 10000,
      });
      this.ws = ws;
      let ready = false;
      const timer = setTimeout(() => { reject(new Error('OpenAI ไม่ตอบรับการเชื่อมต่อ')); ws.terminate(); }, 15000);
      ws.on('message', (data) => {
        let m;
        try { m = JSON.parse(data); } catch { return; }
        if (m.type === 'session.created') {
          return this.sendJson({
            type: 'session.update',
            session: {
              type: 'realtime',
              output_modalities: ['audio'],
              instructions: withNow(bot),
              ...(toolDefs(bot).length ? { tools: openAiTools(bot), tool_choice: 'auto' } : {}),
              audio: {
                input: { format: { type: 'audio/pcm', rate: OPENAI_RATE }, turn_detection: null },
                output: { format: { type: 'audio/pcm', rate: OPENAI_RATE }, voice: bot.voice || OPENAI_VOICES[0] },
              },
            },
          });
        }
        if (m.type === 'session.updated' && !ready) {
          ready = true;
          clearTimeout(timer);
          setError(this.userId, null);
          // ขอคำถอดเสียงของผู้พูดแยกอีกคำสั่ง — ถ้าบัญชีใช้รุ่นถอดเสียงนี้ไม่ได้ บอทยังคุยได้ตามปกติ
          if (!this.capture) this.sendJson({ type: 'session.update', session: { type: 'realtime', audio: { input: { transcription: { model: 'gpt-transcribe' } } } } });
          return resolve();
        }
        if (m.type === 'error') {
          const msg = (m.error && m.error.message) || 'ข้อผิดพลาดจาก OpenAI';
          if (!ready) { clearTimeout(timer); reject(new Error(msg)); return ws.close(); }
          if (m.error && m.error.code !== 'response_cancel_not_active') setError(this.userId, `OpenAI: ${msg}`);
          if (this.capture) this.endTurn(false); // โหมดทดสอบ: รายงานข้อผิดพลาดทันที
          return;
        }
        this.onEvent(m);
      });
      ws.on('unexpected-response', (req, res) => {
        clearTimeout(timer);
        reject(new Error(res.statusCode === 401 ? 'API key ไม่ถูกต้อง' : `OpenAI ตอบ HTTP ${res.statusCode}`));
        req.destroy();
        if (this.ws === ws) this.ws = null;
      });
      ws.on('error', (e) => reject(e));
      ws.on('close', () => {
        clearTimeout(timer);
        reject(new Error('การเชื่อมต่อกับ OpenAI ถูกปิด'));
        if (this.ws === ws) {
          this.ws = null;
          this.activeResp = null;
          this.items.clear();
          this.endTurn(false);
        }
      });
    });
    this.ready.catch((e) => setError(this.userId, `เชื่อมต่อ OpenAI ไม่สำเร็จ: ${e.message}`));
    return this.ready;
  }

  // อัปเดตวันเวลาในคำสั่งก่อนทุกรอบ (การเชื่อมต่ออยู่ได้นาน เวลาที่บอกไว้ตอนเชื่อมต่อจะเก่า)
  refreshNow() {
    const bot = getBot(this.userId);
    if (bot) this.sendJson({ type: 'session.update', session: { type: 'realtime', instructions: withNow(bot) } });
  }

  pListenStart() {
    this.refreshNow();
    this.up = new Resampler(SAMPLE_RATE, OPENAI_RATE);
    this.sendJson({ type: 'input_audio_buffer.clear' });
  }

  pAudio(pcm) {
    this.sendJson({ type: 'input_audio_buffer.append', audio: this.up.process(pcm).toString('base64') });
  }

  pListenStop() {
    this.awaitCommit = this.turn ? this.turn.userMessageId : null;
    this.sendJson({ type: 'input_audio_buffer.commit' });
    this.sendJson({ type: 'response.create' });
  }

  pText(text, speaker) {
    this.refreshNow();
    this.sendJson({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: speaker ? `${speaker}: ${text}` : text }] } });
    this.sendJson({ type: 'response.create' });
  }

  pAbort() {
    this.activeResp = null;
    this.sendJson({ type: 'response.cancel' });
  }

  async runTools(calls) {
    const turn = this.turn;
    const bot = getBot(this.userId);
    const ctx = { channelId: turn && !this.capture ? turn.channelId : null };
    const outs = await Promise.all(calls.map((c) => runTool(bot, c.name, c.arguments, ctx)));
    calls.forEach((c, i) => this.sendJson({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: c.call_id, output: JSON.stringify(outs[i]) } }));
    if (this.turn === turn && turn && !turn.listening) this.sendJson({ type: 'response.create' }); // ยังอยู่ในรอบเดิม (ไม่ถูกแทรก) → ให้ตอบผล
  }

  onEvent(m) {
    switch (m.type) {
      case 'input_audio_buffer.committed':
        if (this.awaitCommit) this.items.set(m.item_id, this.awaitCommit);
        this.awaitCommit = null;
        if (this.items.size > 50) this.items.delete(this.items.keys().next().value);
        break;
      case 'conversation.item.input_audio_transcription.completed':
        this.userTranscript(m.transcript, this.items.get(m.item_id) || -1);
        this.items.delete(m.item_id);
        break;
      case 'response.created':
        if (this.replyStarted()) {
          this.activeResp = m.response && m.response.id;
          this.down = new Resampler(OPENAI_RATE, SAMPLE_RATE);
        }
        break;
      case 'response.output_audio.delta':
      case 'response.audio.delta': // ชื่อเดิมของรุ่น beta
        if (m.response_id === this.activeResp && m.delta) this.replyAudio(this.down.process(Buffer.from(m.delta, 'base64')));
        break;
      case 'response.output_audio_transcript.done':
      case 'response.audio_transcript.done':
        if (m.response_id === this.activeResp) this.replyText(m.transcript);
        break;
      case 'response.done': {
        const r = m.response || {};
        if (r.status === 'failed') {
          const err = r.status_details && r.status_details.error;
          setError(this.userId, `OpenAI: ${(err && err.message) || 'ตอบไม่สำเร็จ'}`);
        }
        if (r.id === this.activeResp) {
          this.activeResp = null;
          const calls = (r.output || []).filter((o) => o && o.type === 'function_call' && o.call_id);
          if (calls.length && r.status === 'completed') this.runTools(calls); // สั่งสมาร์ทโฮม แล้วให้รุ่นเสียงตอบผลต่อในรอบเดียวกัน
          else this.replyDone();
        }
        break;
      }
    }
  }
}

// ---------- Google Gemini Live บน Vertex AI (เสียง→เสียง) ----------
// โหมดกดเพื่อพูด: ปิดตัวตรวจจับเสียงของ Google แล้วบอกเองด้วย activityStart / activityEnd
// การเชื่อมต่ออยู่ได้ราว 10 นาที จึงเก็บ "handle" ไว้ต่อบทสนทนาเดิมเมื่อเชื่อมใหม่ (บอทยังจำบริบทได้)
class GoogleSession extends BaseSession {
  constructor(userId) {
    super(userId);
    this.idleCloseMs = 9 * 60000;
    this.handle = null;      // สำหรับต่อบทสนทนาเดิม
    this.bare = false;       // true = เซิร์ฟเวอร์ไม่รับการค้น Google จึงเชื่อมแบบไม่ค้น
    this.openedAt = 0;
    this.minimal = false;    // true = เซิร์ฟเวอร์ไม่รับค่าตั้งเสริม จึงใช้ค่าตั้งขั้นต่ำ
    this.accept = false;     // รับเสียงตอบเฉพาะหลังส่งคำถามของรอบนี้แล้ว (กันเสียงค้างจากรอบที่ถูกแทรก)
    this.outText = '';
    this.inText = '';
    this.lastUserMsg = null;
    this.down = null;
  }

  setupMessage(bot, sa, variant) {
    const setup = {
      model: googleModelPath(sa, bot.location || GOOGLE_LOCATIONS[0], bot.model || GOOGLE_MODELS[0]),
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: bot.voice || GOOGLE_VOICES[0] } } },
      },
      systemInstruction: { parts: [{ text: withNow(bot) }] },
      realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
    };
    // Google ไม่ให้ใช้การค้นกับคำสั่ง (function) ในเซสชันเดียวกัน — ถ้าเชื่อมสมาร์ทโฮมไว้ให้ใช้คำสั่งสมาร์ทโฮม
    if (variant !== 'bare') {
      if (toolDefs(bot).length) setup.tools = googleTools(bot);
      else if (bot.search) setup.tools = [{ googleSearch: {} }]; // ค้นฝั่งเซิร์ฟเวอร์ของ Google เอง ไม่ต้องตอบ tool call
    }
    if (variant !== 'minimal' && variant !== 'bare') {
      setup.inputAudioTranscription = {};
      setup.outputAudioTranscription = {};
      setup.contextWindowCompression = { slidingWindow: {} };
      setup.sessionResumption = variant === 'resume' && this.handle ? { handle: this.handle } : {};
    }
    return { setup };
  }

  // ลองเชื่อมตามลำดับ: ต่อบทสนทนาเดิม → เริ่มใหม่พร้อมค่าตั้งเสริม → ค่าตั้งขั้นต่ำ → (ถ้าเปิดค้น Google) ขั้นต่ำแบบไม่ค้น
  connect() {
    // การเชื่อมต่อเก่าแล้ว และต่อบทสนทนาเดิมได้ → ต่อใหม่เพื่อให้บอทรู้เวลาปัจจุบัน
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.handle && !this.minimal && Date.now() - this.openedAt > GOOGLE_REFRESH_MS) {
      const old = this.ws;
      this.ws = null;
      old.close();
    }
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return this.ready;
    this.ready = (async () => {
      const bot = getBot(this.userId);
      const variants = this.bare ? ['bare'] : this.minimal ? ['minimal'] : [...(this.handle ? ['resume'] : []), 'full', 'minimal'];
      if (bot && (bot.search || toolDefs(bot).length) && !this.bare) variants.push('bare');
      if (!bot || !bot.credentials) throw new Error('ยังไม่ได้อัปโหลดไฟล์ .json');
      const sa = parseServiceAccount(bot.credentials);
      const token = await googleAccessToken(sa);
      let lastErr;
      for (const variant of variants) {
        try {
          await this.open(bot, sa, token, variant);
          if (variant === 'minimal' || variant === 'bare') this.minimal = true;
          if (variant === 'bare') {
            this.bare = true;
            setError(this.userId, `Google ไม่รับ${toolDefs(bot).length ? 'คำสั่งสมาร์ทโฮม/วิทยุ' : 'การค้นหา'}กับรุ่น/location นี้ — บอทยังคุยได้แต่${toolDefs(bot).length ? 'สั่งอุปกรณ์หรือเปิดวิทยุไม่ได้' : 'ไม่ค้นข้อมูลสด'} (${lastErr ? lastErr.message : ''})`);
          }
          return;
        } catch (e) {
          lastErr = e;
          if (variant === 'resume') this.handle = null;
          if (e.fatal) break; // สิทธิ์/โปรเจกต์ผิด ลองแบบอื่นก็ไม่ผ่าน
        }
      }
      throw lastErr;
    })();
    this.ready.catch((e) => setError(this.userId, `เชื่อมต่อ Google ไม่สำเร็จ: ${e.message}`));
    return this.ready;
  }

  open(bot, sa, token, variant) {
    return new Promise((resolve, reject) => {
      const loc = bot.location || GOOGLE_LOCATIONS[0];
      const ws = new WebSocket(googleWsUrl(loc), { headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: 10000 });
      this.ws = ws;
      let ready = false;
      const fail = (msg, fatal) => { const e = new Error(msg); e.fatal = !!fatal; reject(e); };
      const timer = setTimeout(() => { fail('Google ไม่ตอบรับการเชื่อมต่อ'); ws.terminate(); }, 15000);
      ws.on('open', () => ws.send(JSON.stringify(this.setupMessage(bot, sa, variant))));
      ws.on('message', (data) => { // Google ส่ง JSON มาในเฟรมแบบ binary ได้
        let m;
        try { m = JSON.parse(data.toString()); } catch { return; }
        if (m.setupComplete && !ready) {
          ready = true;
          this.openedAt = Date.now();
          clearTimeout(timer);
          if (variant !== 'bare') setError(this.userId, null);
          return resolve();
        }
        this.onEvent(m);
      });
      ws.on('unexpected-response', (req, res) => {
        clearTimeout(timer);
        const hint = res.statusCode === 403 ? ' — service account ไม่มีสิทธิ์ใช้ Vertex AI (ให้ role "Vertex AI User") หรือโปรเจกต์ยังไม่เปิด Vertex AI API'
          : res.statusCode === 404 ? ' — ตรวจ location/รุ่น' : '';
        fail(`Google ตอบ HTTP ${res.statusCode}${hint}`, res.statusCode === 401 || res.statusCode === 403);
        req.destroy();
        if (this.ws === ws) this.ws = null;
      });
      ws.on('error', (e) => fail(e.message));
      ws.on('close', (code, reason) => {
        clearTimeout(timer);
        const why = String(reason || '').slice(0, 200);
        if (!ready) fail(`Google ปฏิเสธการตั้งค่า (${code}${why ? `: ${why}` : ''})`, /permission|denied|not enabled|billing/i.test(why));
        if (this.ws === ws) {
          this.ws = null;
          this.accept = false;
          if (ready && this.turn && code !== 1000) setError(this.userId, `Google ปิดการเชื่อมต่อ (${code}${why ? `: ${why}` : ''})`);
          if (ready) this.endTurn(false);
        }
      });
    });
  }

  pListenStart() {
    this.accept = false;
    this.inText = '';
    this.sendJson({ realtimeInput: { activityStart: {} } }); // ถ้าบอทยังพูดค้างอยู่ จะถูกตัดทันที
  }

  pAudio(pcm) {
    this.sendJson({ realtimeInput: { audio: { data: pcm.toString('base64'), mimeType: 'audio/pcm;rate=16000' } } });
  }

  beginReply() {
    this.replyGen = (this.replyGen || 0) + 1;
    this.toolsRunning = 0;
    this.toolUsed = false;
    clearTimeout(this.toolTimer);
    this.accept = true;
    this.outText = '';
    this.down = new Resampler(GOOGLE_RATE, SAMPLE_RATE);
  }

  pListenStop() {
    this.lastUserMsg = this.turn ? this.turn.userMessageId : null;
    this.beginReply();
    this.sendJson({ realtimeInput: { activityEnd: {} } });
  }

  pText(text, speaker) {
    this.lastUserMsg = null;
    this.inText = '';
    this.beginReply();
    this.sendJson({ clientContent: { turns: [{ role: 'user', parts: [{ text: speaker ? `${speaker}: ${text}` : text }] }], turnComplete: true } });
  }

  pAbort() {
    this.accept = false; // Gemini ไม่มีคำสั่งยกเลิกโดยตรง — เสียงที่เหลือถูกทิ้ง และถูกตัดจริงเมื่อเริ่มรอบถัดไป
  }

  flushUserText() {
    if (this.lastUserMsg && this.inText.trim()) {
      this.userTranscript(this.inText.trim(), this.lastUserMsg);
      this.lastUserMsg = null;
    }
  }

  onEvent(m) {
    if (m.sessionResumptionUpdate) {
      if (m.sessionResumptionUpdate.resumable && m.sessionResumptionUpdate.newHandle) this.handle = m.sessionResumptionUpdate.newHandle;
      return;
    }
    if (m.toolCall) return this.onToolCall(m.toolCall);
    const sc = m.serverContent;
    if (!sc) return;
    if (sc.inputTranscription && sc.inputTranscription.text) {
      this.inText += sc.inputTranscription.text;
      if (sc.inputTranscription.finished) this.flushUserText();
    }
    if (!this.accept) return;
    if (sc.outputTranscription && sc.outputTranscription.text) this.outText += sc.outputTranscription.text;
    for (const part of (sc.modelTurn && sc.modelTurn.parts) || []) {
      const d = part.inlineData && part.inlineData.data;
      if (!d) continue;
      if (this.turn && !this.turn.accepting) this.replyStarted();
      if (this.toolUsed) this.armToolTimer(15000); // ยังมีเสียงตามมา
      this.replyAudio(this.down.process(Buffer.from(d, 'base64')));
    }
    if (sc.turnComplete) {
      if (this.toolsRunning > 0) return; // รอผลคำสั่งก่อน แล้วรุ่นเสียงจะพูดต่อ
      // หลังใช้คำสั่ง รุ่นเสียงอาจพูดเป็น 2 ช่วง (ก่อนและหลังได้ผล) — รอสักครู่ว่ามีเสียงตามมาอีกไหม
      if (this.toolUsed) return this.armToolTimer(2000);
      this.finishReply();
    }
  }

  finishReply() {
    clearTimeout(this.toolTimer);
    this.toolUsed = false;
    this.accept = false;
    this.flushUserText();
    if (this.turn && !this.turn.accepting) return this.endTurn(false); // ไม่มีเสียงตอบ (เช่น ฟังไม่ออก)
    this.replyText(this.outText.trim());
    this.replyDone();
  }

  armToolTimer(ms) {
    const gen = this.replyGen;
    clearTimeout(this.toolTimer);
    this.toolTimer = setTimeout(() => { if (gen === this.replyGen && this.accept && !this.toolsRunning) this.finishReply(); }, ms);
  }

  // รุ่นเสียงขอใช้คำสั่งสมาร์ทโฮม → ทำ แล้วส่งผลกลับให้พูดต่อ
  async onToolCall(tc) {
    const calls = (tc.functionCalls || []).filter((c) => c && c.name);
    if (!calls.length) return;
    const gen = this.replyGen;
    const ws = this.ws;
    const mine = this.accept; // false = คำสั่งของรอบที่ถูกแทรกไปแล้ว (ยังทำและตอบกลับ แต่ไม่ยุ่งกับรอบปัจจุบัน)
    if (mine) { this.toolsRunning += 1; this.toolUsed = true; clearTimeout(this.toolTimer); }
    const bot = getBot(this.userId);
    const ctx = { channelId: this.turn && !this.capture ? this.turn.channelId : null };
    const outs = await Promise.all(calls.map((c) => runTool(bot, c.name, c.args, ctx)));
    if (this.ws === ws) this.sendJson({ toolResponse: { functionResponses: calls.map((c, i) => ({ id: c.id, name: c.name, response: outs[i] })) } });
    if (mine && gen === this.replyGen) {
      this.toolsRunning -= 1;
      this.armToolTimer(15000); // ถ้าไม่มีเสียงตามมาเลย ให้จบรอบ
    }
  }
}

function newSession(bot) {
  if (bot && bot.provider === 'openai') return new OpenAiSession(bot.user_id);
  if (bot && bot.provider === 'google') return new GoogleSession(bot.user_id);
  return new XiaozhiSession(bot ? bot.user_id : 0);
}

function sessionOf(userId) {
  if (!sessions.has(userId)) {
    const bot = getBot(userId);
    const s = newSession(bot);
    s.userId = userId;
    sessions.set(userId, s);
  }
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
  RADIO.init();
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
  for (const b of botsIn(channelId)) if (b.reply_text) sessionOf(b.user_id).sendText(channelId, text.slice(0, 2000), user.display_name || user.username);
}

// ---------- จัดการบอท ----------
function createBot({ name, orgId, createdBy, provider = 'xiaozhi', apiKey = null, model = null, voice = null, instructions = null, credentials = null, location = null }) {
  const { deviceId, clientId } = provider === 'xiaozhi' ? newIdentity() : { deviceId: '', clientId: '' };
  const now = Date.now();
  return db.transaction(() => {
    let username;
    do { username = `bot_${crypto.randomBytes(4).toString('hex')}`; } while (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username));
    const info = db.prepare("INSERT INTO users (username, password_hash, role, display_name, is_bot, friend_code, created_at) VALUES (?, '!', 'user', ?, 1, ?, ?)")
      .run(username, name, uniqueCode('users', 'friend_code'), now);
    db.prepare('INSERT INTO bots (user_id, org_id, provider, device_id, client_id, api_key, model, voice, instructions, credentials, location, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(info.lastInsertRowid, orgId || null, provider, deviceId, clientId, apiKey, model, voice, instructions, credentials, location, createdBy, now);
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

// ค่าตั้งสมาร์ทโฮมที่ส่งให้หน้าเว็บ — ไม่มี Access Secret
function smartHomeDto(b) {
  const c = SH.config(b);
  if (!c) return null;
  return { enabled: !!c.enabled, region: c.region, accessId: `${c.accessId.slice(0, 4)}…${c.accessId.slice(-3)}`, devices: c.devices.map((d) => ({ id: d.id, name: d.name })) };
}

function googleInfo(b) {
  try { const sa = JSON.parse(b.credentials); return { project: sa.project_id || null, email: sa.client_email || null }; } catch { return { project: null, email: null }; }
}

function botDto(b) {
  const u = A.getUser(b.user_id);
  const s = sessions.get(b.user_id);
  return {
    ...A.publicUser(u),
    provider: b.provider,
    model: b.model,
    voice: b.voice,
    instructions: b.instructions || '',
    hasKey: !!(b.api_key || b.credentials), // ไม่ส่ง API key / ไฟล์ .json กลับไปที่หน้าเว็บ
    location: b.location,
    search: !!b.search,
    radio: !!b.radio,
    toolsOn: toolDefs(b).length > 0, // มีคำสั่ง (สมาร์ทโฮม/วิทยุ) — บอท Google จะใช้การค้นพร้อมกันไม่ได้
    smarthome: smartHomeDto(b),
    project: b.provider === 'google' ? googleInfo(b).project : null,       // ชื่อโปรเจกต์และอีเมลของ service account ไม่ใช่ความลับ
    clientEmail: b.provider === 'google' ? googleInfo(b).email : null,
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

module.exports = { listGoogleModels, listOpenAiModels, testBot, init, onText, getBot, createBot, resetIdentity, checkActivation, dropSession, botDto, OPENAI_MODELS, OPENAI_VOICES, DEFAULT_INSTRUCTIONS, GOOGLE_MODELS, GOOGLE_VOICES, GOOGLE_LOCATIONS, parseServiceAccount };
