// radio.js — วิทยุ FM ออนไลน์: ดึงสตรีมของสถานี ถอดเป็น PCM16 16 kHz ด้วย ffmpeg แล้วเล่นเป็น "เสียงพื้นหลัง" ของช่อง
// - ไม่จองคิวพูด: ถ้ามีคน (หรือบอท) กำลังพูดในช่อง เสียงวิทยุช่วงนั้นถูกข้ามไป พอพูดจบวิทยุกลับมาเอง
// - ไม่บันทึกเป็นข้อความ และไม่ส่งให้บอทฟัง
// - รายชื่อสถานีมาจากไดเรกทอรีสาธารณะ radio-browser.info (เรียงตามความนิยมในไทย)
const { spawn } = require('child_process');
const dns = require('dns').promises;
const net = require('net');
const rt = require('./realtime');

const API = process.env.RADIO_API_URL || 'https://de1.api.radio-browser.info';
const FFMPEG = process.env.RADIO_FFMPEG || 'ffmpeg';
const MAX_PLAYING = Number(process.env.RADIO_MAX_CHANNELS) || 4;      // จำนวนช่องที่เล่นวิทยุพร้อมกันได้
const MAX_MS = (Number(process.env.RADIO_MAX_MINUTES) || 120) * 60000; // เล่นต่อเนื่องนานสุด แล้วปิดเอง
const EMPTY_MS = 60000;   // ไม่มีใครออนไลน์ในช่องนานเท่านี้ให้ปิดเอง
const FRAME = 3200;       // 100 ms ของ PCM16 16 kHz
const UA = 'ptt-radio/1.0';

const norm = (s) => String(s || '').toLowerCase().replace(/[\s"'“”.,_()\-–]+/g, '').replace(/เอฟเอ็ม|fm|mhz|radio|เรดิโอ|คลื่น|สถานี|วิทยุ/g, '');
const pick = (s) => ({ id: s.stationuuid, name: String(s.name || '').trim().slice(0, 60), url: s.url_resolved || s.url, tags: String(s.tags || '').slice(0, 80) });

async function query(params) {
  const res = await fetch(`${API}/json/stations/search?${new URLSearchParams({ hidebroken: 'true', order: 'clickcount', reverse: 'true', ...params })}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`ดึงรายชื่อสถานีไม่ได้ (HTTP ${res.status})`);
  return (await res.json()).filter((s) => /^https?:\/\//.test(s.url_resolved || s.url || '') && s.name).map(pick);
}

let top = { at: 0, list: [] };
// สถานีไทยยอดนิยม (เก็บไว้ 6 ชั่วโมง)
async function popular() {
  if (top.list.length && Date.now() - top.at < 6 * 3600000) return top.list;
  try {
    top = { at: Date.now(), list: await query({ countrycode: 'TH', limit: '80' }) };
  } catch (e) {
    if (!top.list.length) throw e;
  }
  return top.list;
}

// หาสถานีจากคำที่พูด เช่น "กรีนเวฟ", "106.5", "cool" — ไม่พบในรายการยอดนิยมจึงค้นทั้งไดเรกทอรี
async function find(text) {
  const q = norm(text);
  const list = await popular();
  if (!q) return list[0] || null;
  const hit = list.find((s) => norm(s.name) === q) || list.find((s) => norm(s.name).includes(q) || (norm(s.name).length > 2 && q.includes(norm(s.name))));
  if (hit) return hit;
  const name = String(text).replace(/เอฟเอ็ม|คลื่น|สถานี|วิทยุ/g, '').trim();
  if (!name) return null;
  const found = (await query({ name, countrycode: 'TH', limit: '5' }).catch(() => []))[0] || (await query({ name, limit: '5' }).catch(() => []))[0];
  return found || null;
}

// ไม่ให้ ffmpeg ไปดึงที่อยู่ภายในเครือข่ายของเซิร์ฟเวอร์ (URL มาจากไดเรกทอรีภายนอก)
function privateIp(ip) {
  if (net.isIPv6(ip)) return /^(::1$|::$|f[cd]|fe80|::ffff:(10|127|192\.168|172\.(1[6-9]|2\d|3[01])|169\.254)\.)/i.test(ip);
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254) || a >= 224;
}
async function safeUrl(url) {
  if (process.env.RADIO_ALLOW_PRIVATE) return;
  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol)) throw new Error('ที่อยู่สตรีมไม่รองรับ');
  const addrs = await dns.lookup(u.hostname, { all: true });
  if (!addrs.length || addrs.some((a) => privateIp(a.address))) throw new Error('ที่อยู่สตรีมไม่อนุญาต');
}

const playing = new Map(); // channelId -> { station, proc, buf, timer, startedAt, emptySince, by }

function stop(channelId, why) {
  const p = playing.get(channelId);
  if (!p) return false;
  playing.delete(channelId);
  clearInterval(p.timer);
  clearTimeout(p.maxTimer);
  try { p.proc.kill('SIGKILL'); } catch { /* จบไปแล้ว */ }
  rt.sendToChannel(channelId, { type: 'radio', channelId, station: null, reason: why || null });
  rt.scheduleChannels();
  return true;
}

function play(channelId, station, by) {
  return new Promise((resolve, reject) => {
    stop(channelId);
    if (playing.size >= MAX_PLAYING) return reject(new Error(`เปิดวิทยุพร้อมกันได้สูงสุด ${MAX_PLAYING} ช่อง`));
    const proc = spawn(FFMPEG, [
      '-nostdin', '-loglevel', 'error', '-user_agent', 'Mozilla/5.0',
      '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5',
      '-re', // อ่านตามเวลาจริง — สตรีมแบบ HLS ส่งมาเป็นก้อนละหลายวินาที ถ้าไม่คุมจังหวะเสียงจะกระโดด
      '-i', station.url, '-vn', '-ac', '1', '-ar', '16000', '-af', 'volume=0.7', '-f', 's16le', 'pipe:1',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    const p = { station, proc, buf: Buffer.alloc(0), timer: null, maxTimer: null, startedAt: Date.now(), emptySince: 0, by };
    let started = false;
    let errText = '';
    const fail = (msg) => {
      clearTimeout(startTimer);
      try { proc.kill('SIGKILL'); } catch { /* จบไปแล้ว */ }
      if (!started) reject(new Error(msg));
    };
    const startTimer = setTimeout(() => fail('สถานีไม่ตอบ ลองสถานีอื่น'), 12000);
    proc.stderr.on('data', (d) => { errText = (errText + d).slice(-300); });
    proc.on('error', (e) => fail(e.code === 'ENOENT' ? 'เซิร์ฟเวอร์ยังไม่มีตัวถอดเสียง (ffmpeg)' : e.message));
    proc.on('close', () => {
      if (!started) return fail(`เปิดสตรีมของสถานีไม่ได้${errText ? ` (${errText.trim().split('\n').pop().slice(0, 120)})` : ''}`);
      if (playing.get(channelId) === p) stop(channelId, 'สัญญาณของสถานีหลุด');
    });
    proc.stdout.on('data', (d) => {
      p.buf = p.buf.length ? Buffer.concat([p.buf, d]) : d;
      if (p.buf.length > FRAME * 300) p.buf = p.buf.subarray(p.buf.length - FRAME * 20); // ค้างเกิน 30 วิ (ไม่ควรเกิด) → ทิ้งของเก่า
      if (started || p.buf.length < FRAME * 5) return;
      started = true;
      clearTimeout(startTimer);
      playing.set(channelId, p);
      // ปล่อยเสียงตามเวลาจริง ครั้งละ 100 ms
      let sent = 0;
      const t0 = Date.now();
      p.timer = setInterval(() => {
        const due = Math.floor((Date.now() - t0) / 100);
        if (due - sent > 10) sent = due - 1; // ตามไม่ทัน (เครื่องสะดุด) → ไม่ไล่ส่งย้อนหลัง
        while (sent < due && p.buf.length >= FRAME) {
          const frame = p.buf.subarray(0, FRAME);
          p.buf = p.buf.subarray(FRAME);
          sent += 1;
          if (!rt.isBusy(channelId)) rt.relayAudio(channelId, Buffer.from(frame)); // มีคนพูดอยู่ → ข้ามเสียงวิทยุช่วงนี้
        }
        if (rt.hasAudience(channelId)) p.emptySince = 0;
        else if (!p.emptySince) p.emptySince = Date.now();
        else if (Date.now() - p.emptySince > EMPTY_MS) stop(channelId, 'ไม่มีผู้ฟังในช่อง');
      }, 50);
      p.maxTimer = setTimeout(() => stop(channelId, 'เล่นครบเวลาที่กำหนด'), MAX_MS);
      rt.sendToChannel(channelId, { type: 'radio', channelId, station: station.name });
      rt.scheduleChannels();
      resolve(station);
    });
  });
}

const nowPlaying = (channelId) => { const p = playing.get(channelId); return p ? p.station.name : null; };

// ---------- คำสั่งให้บอทใช้ ----------
const TOOLS = [
  {
    name: 'radio_play',
    description: 'เปิดวิทยุ FM ออนไลน์ในช่องนี้ หรือเปลี่ยนสถานี ระบุชื่อสถานีหรือคลื่นตามที่ผู้พูดบอก ถ้าผู้พูดไม่ระบุสถานีให้เว้นว่าง ระบบจะเปิดสถานียอดนิยมให้',
    parameters: { type: 'object', properties: { station: { type: 'string', description: 'ชื่อสถานีหรือคลื่น เช่น Cool Fahrenheit, Green Wave, EFM, 106.5' } } },
  },
  { name: 'radio_stop', description: 'ปิดวิทยุที่กำลังเล่นในช่องนี้', parameters: { type: 'object', properties: {} } },
  { name: 'radio_list', description: 'ดูรายชื่อสถานีวิทยุยอดนิยมที่เปิดได้ และสถานีที่กำลังเล่นอยู่', parameters: { type: 'object', properties: {} } },
];

const note = (bot) => (bot && bot.radio
  ? '[วิทยุ FM] คุณเปิดวิทยุ FM ออนไลน์ให้คนในช่องฟังได้ด้วยคำสั่ง radio_play เปลี่ยนสถานีด้วย radio_play อีกครั้ง ปิดด้วย radio_stop และดูรายชื่อสถานีด้วย radio_list ใช้เมื่อผู้พูดขอเท่านั้น หลังเปิดแล้วบอกชื่อสถานีสั้นๆ ประโยคเดียว เพราะเสียงวิทยุจะเริ่มหลังคุณพูดจบ ถ้าเปิดไม่ได้ให้บอกสาเหตุและเสนอสถานีอื่น'
    + (top.list.length ? ` ชื่อสถานีที่ใช้กับ radio_play (ผู้พูดอาจเรียกเป็นภาษาไทย ให้เลือกชื่อที่ตรงที่สุดจากรายการนี้): ${top.list.slice(0, 30).map((s) => s.name).join(', ')}` : '')
  : '');

async function run(bot, name, args, ctx) {
  let a = args || {};
  if (typeof a === 'string') { try { a = JSON.parse(a || '{}'); } catch { a = {}; } }
  const channelId = ctx && ctx.channelId;
  let r;
  try {
    if (!bot || !bot.radio) r = { ok: false, error: 'บอทนี้ยังไม่ได้เปิดให้ใช้วิทยุ' };
    else if (name === 'radio_list') r = { ok: true, playing: channelId ? nowPlaying(channelId) : null, stations: (await popular()).slice(0, 25).map((s) => s.name) };
    else if (!channelId) r = { ok: false, error: 'ใช้ได้เฉพาะตอนคุยในช่อง' };
    else if (name === 'radio_stop') r = stop(channelId) ? { ok: true, stopped: true } : { ok: false, error: 'ตอนนี้ไม่ได้เปิดวิทยุอยู่' };
    else if (name === 'radio_play') {
      const station = await find(a.station);
      if (!station) r = { ok: false, error: `ไม่พบสถานี "${a.station}"`, try: (await popular()).slice(0, 8).map((s) => s.name) };
      else {
        await safeUrl(station.url);
        await play(channelId, station, bot.user_id);
        r = { ok: true, playing: station.name };
      }
    } else r = { ok: false, error: `ไม่รู้จักคำสั่ง ${name}` };
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  console.log(`[radio] bot ${bot && bot.user_id} ch ${channelId} ${name} ${JSON.stringify(a)} → ${JSON.stringify(r).slice(0, 200)}`);
  return r;
}

function init() {
  rt.setHooks({ radioOf: nowPlaying });
  popular().catch(() => {}); // โหลดรายชื่อสถานีไว้ล่วงหน้า ให้บอทรู้ชื่อสถานีตั้งแต่เริ่มคุย
}

module.exports = { init, TOOLS, note, run, stop, play, find, popular, nowPlaying, safeUrl };
