// หน้าจัดการบอท — บอทโต้ตอบด้วยเสียง (OpenAI Realtime, Google Gemini Live หรือ Xiaozhi) ที่เพิ่มลงช่องได้
import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { PlayIcon, PlugIcon, PlusIcon, RefreshCwIcon, SearchCheckIcon, SettingsIcon, Trash2Icon, UploadIcon, XIcon } from 'lucide-react';
import { api, Bot, isSuper, Org } from '../lib/api';
import { store, useStore } from '../lib/store';
import AvatarEditor from '../components/AvatarEditor';
import { Avatar, Badge, btnGhost, btnPrimary, card, inputCls, PageHeader, Sheet, timeAgo, Toggle } from '../components/ui';

interface OpenAiOptions { models: string[]; voices: string[]; defaultInstructions: string }
interface GoogleOptions { models: string[]; voices: string[]; locations: string[] }
const PROVIDER_LABEL: Record<Bot['provider'], string> = { openai: 'OpenAI', google: 'Google Gemini', xiaozhi: 'Xiaozhi' };

// อ่านไฟล์ service account .json ในเบราว์เซอร์ แล้วตรวจคร่าวๆ ก่อนส่ง
async function readServiceAccount(file: File): Promise<{ text: string; project: string; email: string }> {
  if (file.size > 20000) throw new Error('ไฟล์ใหญ่เกินไป — ไม่น่าใช่ไฟล์ service account');
  const text = await file.text();
  let j: any;
  try { j = JSON.parse(text); } catch { throw new Error('ไฟล์ .json อ่านไม่ได้'); }
  if (j?.type !== 'service_account' || !j.private_key || !j.client_email) throw new Error('ไม่ใช่ไฟล์ service account ของ Google Cloud');
  return { text, project: j.project_id, email: j.client_email };
}

interface KeyModels { models: string[]; recommended: string | null; total: number }
interface TestResult { audio: string; transcript: string; connectMs: number; firstAudioMs: number; durationMs: number; model: string | null; voice: string | null }

// ปุ่มทดสอบเสียง: ให้บอทตอบจริง 1 ประโยคแล้วเล่นในหน้านี้ (ไม่ต้องเข้าห้อง) พร้อมบอกเวลาที่ใช้หรือสาเหตุที่ไม่ผ่าน
const TestVoice: React.FC<{ bot: Bot }> = ({ bot }) => {
  const [state, setState] = useState<'idle' | 'running'>('idle');
  const [result, setResult] = useState<TestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setState('running');
    setError(null);
    setResult(null);
    try {
      const r = await api.post<TestResult>(`/api/bots/${bot.id}/test`);
      setResult(r);
      new Audio(`data:audio/wav;base64,${r.audio}`).play().catch(() => {});
    } catch (e: any) {
      setError(e.message);
    }
    setState('idle');
  };
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <button className={btnGhost} onClick={run} disabled={state === 'running'}>
          <PlayIcon className="w-4 h-4" /> {state === 'running' ? 'กำลังทดสอบ...' : 'ทดสอบเสียง'}
        </button>
        {result && (
          <span className="text-xs text-emerald-700 dark:text-emerald-400">
            ✓ ใช้ได้{result.model ? ` · ${result.model}` : ''}{result.voice ? ` · เสียง ${result.voice}` : ''} · เริ่มตอบใน {(result.firstAudioMs / 1000).toFixed(1)} วิ
          </span>
        )}
      </div>
      {result && (
        <>
          <audio controls src={`data:audio/wav;base64,${result.audio}`} className="w-full h-9" />
          {result.transcript && <p className="text-xs text-slate-500">“{result.transcript}”</p>}
        </>
      )}
      {error && <p className="text-xs text-red-600">{error}</p>}
    </div>
  );
};
const MODEL_HINT: Record<string, string> = { 'gpt-realtime-2.1': 'ฉลาดสุด', 'gpt-realtime-2.1-mini': 'เร็วและถูกกว่า', 'gpt-realtime': 'รุ่นก่อน' };

const Bots: React.FC = () => {
  const me = useStore((s) => s.me);
  const channels = useStore((s) => s.channels);
  const [bots, setBots] = useState<Bot[] | null>(null);
  const [orgs, setOrgs] = useState<Org[]>([]);
  const [name, setName] = useState('');
  const [orgId, setOrgId] = useState('');
  const [busy, setBusy] = useState(false);
  const [provider, setProvider] = useState<Bot['provider']>('openai');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('');
  const [voice, setVoice] = useState('');
  const [openai, setOpenai] = useState<OpenAiOptions>({ models: [], voices: [], defaultInstructions: '' });
  const [google, setGoogle] = useState<GoogleOptions>({ models: [], voices: [], locations: [] });
  const [sa, setSa] = useState<{ text: string; project: string; email: string } | null>(null); // ไฟล์ .json ที่เลือกในฟอร์มสร้าง
  const [location, setLocation] = useState('');
  const [keyModels, setKeyModels] = useState<KeyModels | null>(null); // รุ่นที่ key ในฟอร์มสร้างใช้ได้
  const [checking, setChecking] = useState(false);

  const checkKey = async () => {
    setChecking(true);
    try {
      const r = await api.post<KeyModels>('/api/bots/models', { apiKey });
      setKeyModels(r);
      if (r.recommended) setModel(r.recommended);
      store.toast(r.models.length ? `key ใช้ได้ — มีรุ่นเสียง ${r.models.length} รุ่น` : 'key ใช้ได้ แต่ไม่พบรุ่นเสียง (realtime) ในบัญชีนี้', r.models.length ? 'info' : 'error');
    } catch (e: any) {
      setKeyModels(null);
      store.toast(e.message, 'error');
    }
    setChecking(false);
  };
  const superUser = isSuper(me);

  const load = useCallback(() => {
    api.get<{ bots: Bot[]; openai: OpenAiOptions; google: GoogleOptions }>('/api/bots').then((r) => { setBots(r.bots); setOpenai(r.openai); setGoogle(r.google); }).catch((e) => store.toast(e.message, 'error'));
  }, []);
  useEffect(load, [load, channels]);
  useEffect(() => {
    if (superUser) api.get<{ orgs: Org[] }>('/api/admin/orgs').then((r) => setOrgs(r.orgs.filter((o) => o.status === 'active'))).catch(() => {});
  }, [superUser]);

  const patchBot = (b: Bot) => setBots((list) => (list || []).map((x) => (x.id === b.id ? b : x)));

  // ระหว่างรอกรอกรหัสใน xiaozhi.me ให้ถามสถานะเป็นระยะ
  const waiting = (bots || []).filter((b) => b.provider === 'xiaozhi' && !b.activated && b.enabled).map((b) => b.id).join(',');
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => {
      waiting.split(',').forEach((id) => api.post<{ bot: Bot }>(`/api/bots/${id}/check`).then((r) => patchBot(r.bot)).catch(() => {}));
    }, 6000);
    return () => clearInterval(t);
  }, [waiting]);

  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    try {
      await fn();
      if (ok) store.toast(ok);
      load();
    } catch (e: any) {
      store.toast(e.message, 'error');
    }
  };

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    await act(async () => {
      const extra = provider === 'openai' ? { apiKey, model: model || undefined, voice: voice || undefined }
        : provider === 'google' ? { credentials: sa?.text, location: location || undefined, model: model || undefined, voice: voice || undefined } : {};
      const r = await api.post<{ bot: Bot }>('/api/bots', { name, provider, orgId: orgId ? Number(orgId) : undefined, ...extra });
      setName('');
      setApiKey('');
      setSa(null);
      setCreating(false);
      setOpenId(r.bot.id);
      store.toast(provider === 'xiaozhi' ? 'สร้างบอทแล้ว — นำรหัส 6 หลักไปกรอกที่ xiaozhi.me' : r.bot.activated ? 'สร้างบอทแล้ว — กด “ทดสอบเสียง” แล้วเพิ่มลงช่องได้เลย' : provider === 'google' ? 'สร้างบอทแล้ว แต่ไฟล์ .json ยังใช้ไม่ได้' : 'สร้างบอทแล้ว แต่ API key ยังใช้ไม่ได้', r.bot.activated || provider === 'xiaozhi' ? 'info' : 'error');
    });
    setBusy(false);
  };

  // ช่องที่ฉันเพิ่มบอทตัวนี้ลงได้
  const addable = (b: Bot) => channels.filter((c) =>
    c.type === 'channel' && !c.echo && !b.channels.some((x) => x.id === c.id)
    && (b.botOrgId == null || c.orgId === b.botOrgId)
    && (superUser || c.role === 'owner' || c.role === 'moderator' || (c.orgId != null && c.orgId === me?.org?.id)));

  const [openId, setOpenId] = useState<number | null>(null); // บอทที่เปิดหน้าตั้งค่าอยู่
  const [creating, setCreating] = useState(false);
  const open = bots?.find((b) => b.id === openId) || null;
  const save = (b: Bot) => (body: object, ok?: string) => act(() => api.patch(`/api/bots/${b.id}`, body), ok);
  const statusBadge = (b: Bot) => (!b.enabled ? <Badge>ปิดอยู่</Badge> : b.activated ? <Badge tone="green">พร้อมใช้งาน</Badge>
    : <Badge tone="amber">{b.provider === 'openai' ? 'API key ใช้ไม่ได้' : b.provider === 'google' ? 'ไฟล์ .json ใช้ไม่ได้' : 'รอผูกกับ Xiaozhi'}</Badge>);

  return (
    <div className="flex-1 min-h-0 overflow-y-auto">
      <PageHeader title="บอทโต้ตอบ">
        <button className={btnPrimary} onClick={() => setCreating(true)}><PlusIcon className="w-4 h-4" /> สร้างบอท</button>
      </PageHeader>
      <div className="p-4 max-w-5xl mx-auto space-y-4">
        <details className={`${card} px-4 py-3 text-sm`}>
          <summary className="font-semibold cursor-pointer select-none">วิธีใช้และชนิดของบอท</summary>
          <ul className="list-disc pl-5 space-y-1 mt-2 text-slate-600 dark:text-slate-300">
            <li><b>OpenAI (คุยเสียงแบบ ChatGPT)</b> — ใส่ API key จาก <a href="https://platform.openai.com/api-keys" target="_blank" rel="noreferrer" className="text-emerald-600 underline">platform.openai.com</a> (คิดเงินตามการใช้งาน แยกจากค่าสมาชิก ChatGPT)</li>
            <li><b>Google Gemini (เสียงไทยธรรมชาติ)</b> — อัปโหลดไฟล์ <b>service account .json</b> จาก Google Cloud (โปรเจกต์ต้องเปิด Vertex AI API และ service account ต้องมี role “Vertex AI User”)</li>
            <li><b>Xiaozhi</b> — ระบบออกรหัส 6 หลัก นำไปกรอกที่ <a href="https://xiaozhi.me/console/agents" target="_blank" rel="noreferrer" className="text-emerald-600 underline">xiaozhi.me</a> (Add Device) เพื่อผูกกับ agent</li>
            <li>เมื่อสถานะขึ้น “พร้อมใช้งาน” ให้เพิ่มบอทลงช่อง — บอทจะฟังทุกครั้งที่มีคนกดพูดในช่อง แล้วตอบกลับเป็นเสียง กดพูดแทรกได้ทันที</li>
            <li>เสียงที่พูดในช่องที่มีบอทจะถูกส่งไปประมวลผลที่ผู้ให้บริการของบอท (OpenAI, Google หรือ Xiaozhi)</li>
          </ul>
        </details>

        {bots === null && <p className="text-center text-slate-400 text-sm">กำลังโหลด...</p>}
        {bots?.length === 0 && <p className="text-center text-slate-400 text-sm py-6">ยังไม่มีบอท — กด “สร้างบอท” ด้านบน</p>}

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {bots?.map((b) => (
            <div key={b.id} className={`${card} p-3 flex flex-col gap-2`}>
              <button className="flex items-center gap-3 text-left min-w-0" onClick={() => setOpenId(b.id)} aria-label={`ตั้งค่า ${b.displayName}`}>
                <Avatar name={b.displayName} userId={b.id} src={b.avatar} size="lg" />
                <span className="min-w-0 flex-1">
                  <span className="block font-semibold truncate">{b.displayName}</span>
                  <span className="block text-xs text-slate-500 truncate">
                    {b.provider === 'xiaozhi' ? 'agent ใน xiaozhi.me' : `${b.model || '—'} · เสียง ${b.voice || '—'}`}
                  </span>
                </span>
              </button>
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge tone="sky">{PROVIDER_LABEL[b.provider]}</Badge>
                {statusBadge(b)}
                {b.busy && <Badge tone="sky">กำลังสนทนา</Badge>}
                <Badge>{b.channels.length} ช่อง</Badge>
              </div>
              {b.provider === 'xiaozhi' && !b.activated && b.activationCode && (
                <p className="text-xs text-amber-700 dark:text-amber-300">รหัสผูก <span className="font-mono font-bold text-base tracking-widest">{b.activationCode}</span></p>
              )}
              {b.lastError && <p className="text-xs text-red-600 line-clamp-2">{b.lastError}</p>}
              <div className="flex items-center gap-2 mt-auto pt-1">
                <button className={`${btnGhost} flex-1 !px-3`} onClick={() => setOpenId(b.id)}><SettingsIcon className="w-4 h-4" /> ตั้งค่า</button>
                <label className="flex items-center gap-1.5 text-xs text-slate-500 cursor-pointer">
                  <input type="checkbox" className="w-4 h-4 accent-emerald-600" checked={b.enabled} onChange={(e) => save(b)({ enabled: e.target.checked })} /> เปิดใช้
                </label>
              </div>
            </div>
          ))}
        </div>
      </div>

      {creating && (
        <Sheet title="สร้างบอท" onClose={() => setCreating(false)} wide>
          <form onSubmit={async (e) => { await create(e); }} className="space-y-3">
            <div className="grid gap-2 sm:grid-cols-2">
              <select value={provider} onChange={(e) => { setProvider(e.target.value as Bot['provider']); setModel(''); setVoice(''); }} className={inputCls} aria-label="ชนิดบอท">
                <option value="openai">OpenAI (แบบ ChatGPT)</option>
                <option value="google">Google Gemini (เสียงไทย)</option>
                <option value="xiaozhi">Xiaozhi</option>
              </select>
              <input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} placeholder="ชื่อบอท เช่น Javis" className={inputCls} aria-label="ชื่อบอท" />
              {superUser && (
                <select value={orgId} onChange={(e) => setOrgId(e.target.value)} className={`${inputCls} sm:col-span-2`} aria-label="ขอบเขตของบอท">
                  <option value="">ส่วนกลาง (ใช้ได้ทุกช่อง)</option>
                  {orgs.map((o) => <option key={o.id} value={o.id}>องค์กร {o.name}</option>)}
                </select>
              )}
            </div>
            {provider === 'openai' && (
              <>
                <div className="flex flex-wrap gap-2">
                  <input type="password" autoComplete="off" value={apiKey} onChange={(e) => { setApiKey(e.target.value); setKeyModels(null); }} placeholder="OpenAI API key (sk-...)" className={`${inputCls} flex-1 min-w-[14rem] font-mono`} aria-label="OpenAI API key" />
                  <button type="button" className={btnGhost} disabled={checking || !apiKey.trim()} onClick={checkKey}>
                    <SearchCheckIcon className="w-4 h-4" /> {checking ? 'กำลังตรวจ...' : 'ตรวจ key / รุ่นที่ใช้ได้'}
                  </button>
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <select value={model} onChange={(e) => setModel(e.target.value)} className={inputCls} aria-label="รุ่น">
                    {(keyModels?.models.length ? keyModels.models : openai.models).map((m) => <option key={m} value={m}>{m}{MODEL_HINT[m] ? ` — ${MODEL_HINT[m]}` : ''}</option>)}
                  </select>
                  <select value={voice} onChange={(e) => setVoice(e.target.value)} className={inputCls} aria-label="เสียง">
                    {openai.voices.map((v) => <option key={v} value={v}>เสียง {v}</option>)}
                  </select>
                </div>
                <p className="text-xs text-slate-500">
                  {keyModels
                    ? keyModels.models.length ? `✓ key นี้ใช้ได้กับ: ${keyModels.models.join(', ')}` : 'key นี้ไม่มีรุ่นเสียง (realtime) ให้ใช้ — ตรวจสิทธิ์/ยอดเงินในบัญชี OpenAI'
                    : 'กด “ตรวจ key / รุ่นที่ใช้ได้” เพื่อดูว่า key นี้ใช้รุ่นไหนได้บ้างก่อนสร้าง'}
                </p>
              </>
            )}
            {provider === 'google' && (
              <>
                <label className={`${btnGhost} cursor-pointer w-full`}>
                  <UploadIcon className="w-4 h-4" /> {sa ? 'เปลี่ยนไฟล์ .json' : 'เลือกไฟล์ service account .json'}
                  <input
                    type="file"
                    accept=".json,application/json"
                    hidden
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      if (f) readServiceAccount(f).then(setSa).catch((err) => { setSa(null); store.toast(err.message, 'error'); });
                    }}
                  />
                </label>
                <div className="grid gap-2 sm:grid-cols-3">
                  <select value={location} onChange={(e) => setLocation(e.target.value)} className={inputCls} aria-label="location">
                    {google.locations.map((l) => <option key={l} value={l}>{l}</option>)}
                  </select>
                  <select value={model} onChange={(e) => setModel(e.target.value)} className={inputCls} aria-label="รุ่น">
                    {google.models.map((m) => <option key={m} value={m}>{m}</option>)}
                  </select>
                  <select value={voice} onChange={(e) => setVoice(e.target.value)} className={inputCls} aria-label="เสียง">
                    {google.voices.map((v) => <option key={v} value={v}>เสียง {v}</option>)}
                  </select>
                </div>
                <p className="text-xs text-slate-500">{sa ? `✓ โปรเจกต์ ${sa.project} · ${sa.email}` : 'ไฟล์ .json ถูกเก็บในระบบและไม่แสดงกลับออกมาอีก'} — สร้างแล้วเปิด “ตั้งค่า” เพื่อตรวจรุ่นทั้งหมดที่โปรเจกต์ใช้ได้</p>
              </>
            )}
            <button className={`${btnPrimary} w-full`} disabled={busy || !name.trim() || (provider === 'openai' && !apiKey.trim()) || (provider === 'google' && !sa)}><PlusIcon className="w-4 h-4" /> {busy ? 'กำลังสร้าง...' : 'สร้างบอท'}</button>
          </form>
        </Sheet>
      )}

      {open && (
        <Sheet title={`ตั้งค่า ${open.displayName}`} onClose={() => setOpenId(null)} wide>
          <div className="space-y-3">
            <Section title="ตัวตน">
              <div className="flex items-start gap-3">
                <AvatarEditor
                  name={open.displayName}
                  userId={open.id}
                  src={open.avatar}
                  title="รูปบอท"
                  onSave={async (blob) => { await api.upload(`/api/bots/${open.id}/avatar`, blob); load(); }}
                  onRemove={async () => { await api.del(`/api/bots/${open.id}/avatar`); load(); }}
                />
                <div className="flex-1 min-w-0 space-y-1.5">
                  <input
                    defaultValue={open.displayName}
                    key={open.displayName}
                    maxLength={40}
                    aria-label="ชื่อบอท"
                    onBlur={(e) => e.target.value.trim() && e.target.value.trim() !== open.displayName && save(open)({ name: e.target.value }, 'เปลี่ยนชื่อแล้ว')}
                    className={`${inputCls} font-semibold`}
                  />
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge tone="sky">{PROVIDER_LABEL[open.provider]}</Badge>
                    {statusBadge(open)}
                    <Badge>{open.botOrgId ? `องค์กร ${open.botOrgName}` : 'ส่วนกลาง'}</Badge>
                    {open.lastActive && <span className="text-xs text-slate-500">ตอบล่าสุด {timeAgo(open.lastActive)}</span>}
                  </div>
                </div>
              </div>
              {open.lastError && <p className="text-xs text-red-600">{open.lastError}</p>}
            </Section>

            {open.provider === 'openai' && <OpenAiSettings bot={open} options={openai} onSave={save(open)} />}
            {open.provider === 'google' && <GoogleSettings bot={open} options={google} placeholder={openai.defaultInstructions} onSave={save(open)} />}
            {open.provider === 'xiaozhi' && !open.activated && (
              <Section title="ผูกกับ Xiaozhi">
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex-1 min-w-[12rem]">
                    <p className="text-xs text-amber-800 dark:text-amber-300">รหัสเปิดใช้งาน — กรอกที่ xiaozhi.me (Add Device)</p>
                    <p className="text-3xl font-mono font-bold tracking-[0.3em] tabular-nums">{open.activationCode || '——————'}</p>
                  </div>
                  <button
                    className={btnGhost}
                    onClick={() => api.post<{ bot: Bot }>(`/api/bots/${open.id}/check`).then((r) => { patchBot(r.bot); store.toast(r.bot.activated ? 'ผูกกับ Xiaozhi แล้ว' : 'ยังไม่ได้กรอกรหัสใน xiaozhi.me'); }).catch((e) => store.toast(e.message, 'error'))}
                  >
                    <RefreshCwIcon className="w-4 h-4" /> ตรวจสอบ
                  </button>
                </div>
              </Section>
            )}

            {open.provider !== 'xiaozhi' && <SmartHome bot={open} reload={load} />}

            {open.activated && open.enabled && <Section title="ทดสอบเสียง"><TestVoice key={`${open.id}-${open.model}-${open.voice}-${open.location}`} bot={open} /></Section>}

            <Section title="การทำงาน">
              <div className="divide-y dark:divide-slate-800 -my-1">
                <Toggle label="เปิดใช้งาน" hint="ปิดแล้วบอทจะไม่ฟังและไม่ตอบในทุกช่อง" checked={open.enabled} onChange={(v) => save(open)({ enabled: v })} />
                <Toggle label="ตอบข้อความพิมพ์ด้วย" hint="ข้อความที่พิมพ์ในช่องก็ส่งให้บอทตอบ (ตอบกลับเป็นเสียง)" checked={open.replyText} onChange={(v) => save(open)({ replyText: v })} />
                {open.provider !== 'xiaozhi' && (
                  <Toggle
                    label="เปิดวิทยุ FM ออนไลน์ได้"
                    hint="สั่งด้วยเสียง เช่น “เปิดวิทยุ Cool Fahrenheit”, “เปลี่ยนเป็นกรีนเวฟ”, “ปิดวิทยุ” — วิทยุเล่นเป็นเสียงพื้นหลังของช่อง และหลบให้เมื่อมีคนพูด"
                    checked={open.radio}
                    onChange={(v) => save(open)({ radio: v }, v ? 'เปิดให้บอทสั่งวิทยุ FM ได้แล้ว' : undefined)}
                  />
                )}
              </div>
            </Section>

            <Section title={`อยู่ในช่อง (${open.channels.length})`}>
              <div className="flex flex-wrap gap-1.5">
                {open.channels.map((c) => (
                  <span key={c.id} className="inline-flex items-center gap-1 rounded-full bg-slate-100 dark:bg-slate-800 pl-3 pr-1 py-1 text-sm">
                    <Link to={`/c/${c.id}`} className="hover:underline">{c.name}</Link>
                    <button onClick={() => act(() => api.del(`/api/channels/${c.id}/members/${open.id}`), 'นำบอทออกจากช่องแล้ว')} className="p-0.5 rounded-full text-slate-400 hover:text-red-600" aria-label={`นำออกจาก ${c.name}`}>
                      <XIcon className="w-3.5 h-3.5" />
                    </button>
                  </span>
                ))}
                {open.channels.length === 0 && <span className="text-sm text-slate-400">ยังไม่ได้เพิ่มลงช่องใด</span>}
              </div>
              {addable(open).length > 0 && (
                <select
                  value=""
                  onChange={(e) => e.target.value && act(() => api.post(`/api/channels/${e.target.value}/members`, { userId: open.id }), 'เพิ่มบอทลงช่องแล้ว')}
                  className={inputCls}
                  aria-label="เพิ่มลงช่อง"
                >
                  <option value="">+ เพิ่มลงช่อง...</option>
                  {addable(open).map((c) => <option key={c.id} value={c.id}>{c.orgName ? `${c.name} (${c.orgName})` : c.name}</option>)}
                </select>
              )}
            </Section>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              {open.provider === 'xiaozhi' && open.activated ? (
                <button
                  onClick={() => confirm('ออกรหัสใหม่เพื่อผูกกับ agent ตัวอื่น? ต้องกรอกรหัสใน xiaozhi.me อีกครั้ง (อุปกรณ์เดิมใน xiaozhi.me ลบทิ้งได้)') && act(() => api.post(`/api/bots/${open.id}/reset`), 'ออกรหัสใหม่แล้ว')}
                  className="text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 underline"
                >
                  เปลี่ยน agent (ออกรหัสผูกใหม่)
                </button>
              ) : <span />}
              <button
                className="inline-flex items-center gap-1.5 text-sm text-red-600 hover:underline"
                onClick={() => confirm(`ลบบอท "${open.displayName}"? บอทจะออกจากทุกช่อง`) && (setOpenId(null), act(() => api.del(`/api/bots/${open.id}`), 'ลบบอทแล้ว'))}
              >
                <Trash2Icon className="w-4 h-4" /> ลบบอทนี้
              </button>
            </div>
          </div>
        </Sheet>
      )}
    </div>
  );
};

// การ์ดย่อยในหน้าตั้งค่า
const Section: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <section className="rounded-xl border border-slate-200 dark:border-slate-800 p-3 space-y-2">
    <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">{title}</h3>
    {children}
  </section>
);


// ค่าตั้งของบอท OpenAI: บุคลิก (คำสั่ง), รุ่น, เสียง, เปลี่ยน API key
const OpenAiSettings: React.FC<{ bot: Bot; options: OpenAiOptions; onSave: (body: object, ok?: string) => void }> = ({ bot, options, onSave }) => {
  const [instructions, setInstructions] = useState(bot.instructions);
  const [key, setKey] = useState('');
  const [usable, setUsable] = useState<string[] | null>(null); // รุ่นที่ key ของบอทนี้ใช้ได้ (null = ยังไม่ทราบ)
  useEffect(() => setInstructions(bot.instructions), [bot.instructions]);
  useEffect(() => {
    if (!bot.hasKey || !bot.activated) return;
    api.post<KeyModels>('/api/bots/models', { id: bot.id }).then((r) => setUsable(r.models)).catch(() => setUsable(null));
  }, [bot.id, bot.hasKey, bot.activated]);
  const base = usable?.length ? usable : options.models;
  const models = bot.model && !base.includes(bot.model) ? [bot.model, ...base] : base;
  const modelBlocked = !!usable?.length && !!bot.model && !usable.includes(bot.model);
  return (
    <>
      <Section title="รุ่นและเสียง">
      <div className="grid gap-2 sm:grid-cols-2">
        <select value={bot.model || ''} onChange={(e) => onSave({ model: e.target.value }, 'เปลี่ยนรุ่นแล้ว')} className={inputCls} aria-label="รุ่น">
          {models.map((m) => <option key={m} value={m}>{m}{usable?.length && !usable.includes(m) ? ' — key นี้ใช้ไม่ได้' : MODEL_HINT[m] ? ` — ${MODEL_HINT[m]}` : ''}</option>)}
        </select>
        <select value={bot.voice || ''} onChange={(e) => onSave({ voice: e.target.value }, 'เปลี่ยนเสียงแล้ว')} className={inputCls} aria-label="เสียง">
          {options.voices.map((v) => <option key={v} value={v}>เสียง {v}</option>)}
        </select>
      </div>
      {modelBlocked && <p className="text-xs text-red-600">key นี้ใช้รุ่น {bot.model} ไม่ได้ — เลือกรุ่นอื่นจากรายการ ({usable!.join(', ')})</p>}
      {usable?.length ? <p className="text-xs text-slate-500">รุ่นที่ key นี้ใช้ได้: {usable.join(', ')}</p> : null}
      </Section>
      <Section title="บุคลิกและคำสั่ง">
      <textarea
        value={instructions}
        onChange={(e) => setInstructions(e.target.value)}
        maxLength={4000}
        rows={6}
        placeholder={`เว้นว่าง = ค่าเริ่มต้น\n${options.defaultInstructions}`}
        className={inputCls}
        aria-label="บุคลิกและคำสั่งของบอท"
      />
        <button className={btnGhost} disabled={instructions === bot.instructions} onClick={() => onSave({ instructions }, 'บันทึกบุคลิกแล้ว — มีผลกับบทสนทนาถัดไป')}>บันทึกบุคลิก</button>
      </Section>
      <Section title="API key">
      <div className="flex flex-wrap gap-2">
        <input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder={bot.hasKey ? 'เปลี่ยน API key (sk-...)' : 'ใส่ API key (sk-...)'} className={`${inputCls} flex-1 min-w-[12rem] font-mono`} aria-label="API key ใหม่" />
        <button className={btnGhost} disabled={!key.trim()} onClick={() => { onSave({ apiKey: key }, 'บันทึก API key แล้ว'); setKey(''); }}>บันทึก key</button>
      </div>
      </Section>
    </>
  );
};


interface GoogleScan { usable: { model: string; location: string }[]; models: string[]; locations: string[]; catalog: string[]; tried: number; failed: { model: string; location: string; error: string }[] }

// ค่าตั้งของบอท Google Gemini: รุ่น × location (ตรวจกับ Google ได้ว่าคู่ไหนใช้ได้จริง), เสียง, บุคลิก, เปลี่ยนไฟล์ .json
const GoogleSettings: React.FC<{ bot: Bot; options: GoogleOptions; placeholder: string; onSave: (body: object, ok?: string) => void }> = ({ bot, options, placeholder, onSave }) => {
  const [instructions, setInstructions] = useState(bot.instructions);
  const [scan, setScan] = useState<GoogleScan | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  useEffect(() => setInstructions(bot.instructions), [bot.instructions]);
  const withCurrent = (list: string[], cur: string | null) => (cur && !list.includes(cur) ? [cur, ...list] : list);
  const models = withCurrent([...new Set([...(scan?.models || []), ...options.models])], bot.model);
  const okHere = (m: string) => scan?.usable.some((u) => u.model === m && u.location === bot.location);
  const runScan = async () => {
    setScanning(true);
    setScanError(null);
    try {
      setScan(await api.post<GoogleScan>(`/api/bots/${bot.id}/google-models`));
    } catch (e: any) {
      setScanError(e.message);
    }
    setScanning(false);
  };
  const pickModel = (v: string) => {
    if (v !== '__custom') return onSave({ model: v }, 'เปลี่ยนรุ่นแล้ว');
    const id = window.prompt('ชื่อรุ่น (model ID) จาก Google Cloud เช่น gemini-3.8-live', bot.model || '');
    if (id && id.trim()) onSave({ model: id.trim() }, 'เปลี่ยนรุ่นแล้ว — กดทดสอบเสียงเพื่อเช็คว่าใช้ได้');
  };
  const firstError = scan?.failed.find((f) => !/^(1008|1007|HTTP 404)/.test(f.error))?.error || scan?.failed[0]?.error;
  return (
    <>
      <Section title="รุ่นและเสียง">
        <div className="grid gap-2 sm:grid-cols-3">
          <select value={bot.model || ''} onChange={(e) => pickModel(e.target.value)} className={inputCls} aria-label="รุ่น">
            {models.map((m) => <option key={m} value={m}>{m}{scan ? (okHere(m) ? ' ✓' : ' ✗') : ''}</option>)}
            <option value="__custom">พิมพ์ชื่อรุ่นเอง...</option>
          </select>
          <select value={bot.location || ''} onChange={(e) => onSave({ location: e.target.value }, 'เปลี่ยน location แล้ว')} className={inputCls} aria-label="location">
            {withCurrent(options.locations, bot.location).map((l) => <option key={l} value={l}>{l}</option>)}
          </select>
          <select value={bot.voice || ''} onChange={(e) => onSave({ voice: e.target.value }, 'เปลี่ยนเสียงแล้ว — กดทดสอบเสียงเพื่อฟัง')} className={inputCls} aria-label="เสียง">
            {options.voices.map((v) => <option key={v} value={v}>เสียง {v}</option>)}
          </select>
        </div>
        <button className={btnGhost} onClick={runScan} disabled={scanning}>
          <SearchCheckIcon className="w-4 h-4" /> {scanning ? 'กำลังถาม Google... (ราว 10 วิ)' : 'ตรวจรุ่นทั้งหมดที่โปรเจกต์นี้ใช้ได้'}
        </button>
        {scanError && <p className="text-xs text-red-600">{scanError}</p>}
        {scan && (
          <div className="space-y-1.5">
            <p className="text-xs text-slate-500">
              ลอง {scan.models.length} รุ่น × {scan.locations.length} location = {scan.tried} คู่ · ใช้ได้ {scan.usable.length} คู่{scan.usable.length ? ' — กดเพื่อเลือก' : ''}
            </p>
            <div className="flex flex-wrap gap-1.5">
              {scan.usable.map((u) => {
                const cur = u.model === bot.model && u.location === bot.location;
                return (
                  <button
                    key={`${u.model}@${u.location}`}
                    onClick={() => !cur && onSave({ model: u.model, location: u.location }, `ใช้ ${u.model} ที่ ${u.location} แล้ว`)}
                    className={`rounded-full px-3 py-1 text-xs border ${cur ? 'bg-emerald-600 border-emerald-600 text-white' : 'border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'}`}
                  >
                    {u.model} · {u.location}
                  </button>
                );
              })}
            </div>
            {scan.usable.length === 0 && firstError && <p className="text-xs text-red-600">ไม่มีคู่ไหนใช้ได้ — Google ตอบ: {firstError}</p>}
            <p className="text-xs text-slate-500">
              {scan.catalog.length ? `แคตตาล็อกของ Google มีรุ่นคุยเสียง: ${scan.catalog.join(', ')}` : 'ดึงแคตตาล็อกรุ่นจาก Google ไม่ได้ จึงลองเฉพาะรุ่นที่ระบบรู้จัก'} · รุ่นอื่นให้เลือก “พิมพ์ชื่อรุ่นเอง”
            </p>
          </div>
        )}
      </Section>
      <Section title="ข้อมูลสด">
        <Toggle
          label="ค้นข้อมูลจาก Google"
          hint="ให้บอทค้นเองเมื่อถูกถามเรื่องสดใหม่ เช่น อากาศ ฝุ่น ราคาทอง ข่าว — ตอบช้าลงเล็กน้อย และมีค่าค้นหาที่บัญชี Google Cloud เมื่อเกินโควตาฟรี"
          checked={bot.search}
          disabled={bot.toolsOn}
          onChange={(v) => onSave({ search: v }, v ? 'เปิดการค้น Google แล้ว — กดทดสอบเสียงเพื่อเช็ค' : 'ปิดการค้น Google แล้ว')}
        />
        <p className="text-xs text-slate-500">
          บอททุกตัวรู้วันและเวลาปัจจุบัน (เวลาไทย) อยู่แล้ว ไม่ต้องเปิดการค้น
          {bot.toolsOn ? ' · Google ไม่ให้ใช้การค้นพร้อมกับคำสั่งสมาร์ทโฮม/วิทยุ FM ในบอทตัวเดียว — บอทนี้เปิดคำสั่งอยู่ การค้นจึงถูกปิด (แยกเป็นบอทอีกตัวได้)' : ''}
        </p>
      </Section>
      <Section title="บุคลิกและคำสั่ง">
        <textarea
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
          maxLength={4000}
          rows={6}
          placeholder={`เว้นว่าง = ค่าเริ่มต้น\n${placeholder}`}
          className={inputCls}
          aria-label="บุคลิกและคำสั่งของบอท"
        />
        <button className={btnGhost} disabled={instructions === bot.instructions} onClick={() => onSave({ instructions }, 'บันทึกบุคลิกแล้ว — มีผลกับบทสนทนาถัดไป')}>บันทึกบุคลิก</button>
      </Section>
      <Section title="บัญชี Google Cloud">
        <p className="text-xs text-slate-500 break-all">โปรเจกต์ {bot.project || '—'} · {bot.clientEmail || '—'}</p>
        <label className={`${btnGhost} cursor-pointer`}>
          <UploadIcon className="w-4 h-4" /> เปลี่ยนไฟล์ .json
          <input
            type="file"
            accept=".json,application/json"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) readServiceAccount(f).then((r) => onSave({ credentials: r.text }, 'บันทึกไฟล์ .json แล้ว')).catch((err) => store.toast(err.message, 'error'));
            }}
          />
        </label>
      </Section>
    </>
  );
};

interface HomeDevice { id: string; name: string; category: string; product: string; online: boolean; allowed: boolean }
interface HomeReply { bot: Bot; regions: { id: string; label: string }[]; devices?: HomeDevice[] }

// สมาร์ทโฮม (Smart Life / Tuya): เชื่อมบัญชี เลือกอุปกรณ์ที่บอทสั่งได้ และทดสอบเปิด/ปิด
const SmartHome: React.FC<{ bot: Bot; reload: () => void }> = ({ bot, reload }) => {
  const home = bot.smarthome;
  const [accessId, setAccessId] = useState('');
  const [secret, setSecret] = useState('');
  const [devices, setDevices] = useState<HomeDevice[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setDevices(null); setError(null); }, [bot.id]);
  const run = async (fn: () => Promise<HomeReply | unknown>, ok?: string) => {
    setBusy(true);
    setError(null);
    try {
      const r = (await fn()) as HomeReply;
      if (r && r.devices) setDevices(r.devices);
      if (ok) store.toast(ok);
      reload();
    } catch (e: any) {
      setError(e.message);
    }
    setBusy(false);
  };
  const connect = () => run(async () => {
    const r = await api.post<HomeReply>(`/api/bots/${bot.id}/smarthome`, accessId ? { accessId, secret } : {});
    setAccessId('');
    setSecret('');
    return r;
  }, accessId ? 'เชื่อม Smart Life แล้ว — ติ๊กเลือกอุปกรณ์ที่ให้บอทสั่งได้' : undefined);
  const setAllowed = (id: string, on: boolean) => {
    const ids = (devices || []).filter((d) => (d.id === id ? on : d.allowed)).map((d) => d.id);
    return run(() => api.patch<HomeReply>(`/api/bots/${bot.id}/smarthome`, { allowed: ids }));
  };
  const test = (d: HomeDevice, power: 'on' | 'off') => run(() => api.post(`/api/bots/${bot.id}/smarthome/test`, { deviceId: d.id, power }), `สั่ง${power === 'on' ? 'เปิด' : 'ปิด'} ${d.name} แล้ว`);

  return (
    <Section title="สมาร์ทโฮม (Smart Life)">
      {!home && (
        <>
          <details className="text-xs text-slate-600 dark:text-slate-300">
            <summary className="cursor-pointer select-none font-medium">วิธีเอา Access ID / Access Secret (ทำครั้งเดียว ราว 10 นาที)</summary>
            <ol className="list-decimal pl-5 mt-1.5 space-y-1">
              <li>สมัครและเข้า <a href="https://platform.tuya.com" target="_blank" rel="noreferrer" className="text-emerald-600 underline">platform.tuya.com</a> → Cloud → Development → Create Cloud Project (Industry: Smart Home, Data Center: Singapore)</li>
              <li>ตอนสร้างให้เลือกบริการ IoT Core และ Smart Home Basic Service (ทดลองใช้ฟรี)</li>
              <li>เข้าโปรเจกต์ → แท็บ Devices → Link App Account → Add App Account แล้วใช้แอป Smart Life สแกน QR (เมนู ฉัน → ไอคอนสแกนมุมขวาบน)</li>
              <li>กลับไปแท็บ Overview คัดลอก Access ID และ Access Secret มาวางที่นี่</li>
            </ol>
          </details>
          <div className="grid gap-2 sm:grid-cols-2">
            <input value={accessId} onChange={(e) => setAccessId(e.target.value)} placeholder="Access ID / Client ID" autoComplete="off" className={`${inputCls} font-mono`} aria-label="Tuya Access ID" />
            <input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="Access Secret / Client Secret" autoComplete="off" className={`${inputCls} font-mono`} aria-label="Tuya Access Secret" />
          </div>
          <button className={btnGhost} disabled={busy || !accessId.trim() || !secret.trim()} onClick={connect}>
            <PlugIcon className="w-4 h-4" /> {busy ? 'กำลังเชื่อม... (หา data center ให้อัตโนมัติ)' : 'เชื่อม Smart Life'}
          </button>
        </>
      )}
      {home && (
        <>
          <Toggle
            label="ให้บอทสั่งอุปกรณ์ได้"
            hint={`ทุกคนในช่องที่มีบอทนี้สั่งได้ด้วยเสียง เฉพาะอุปกรณ์ที่ติ๊กไว้ · โปรเจกต์ ${home.accessId} · ${home.region}`}
            checked={home.enabled}
            onChange={(v) => run(() => api.patch<HomeReply>(`/api/bots/${bot.id}/smarthome`, { enabled: v }))}
          />
          {!devices && (
            <div className="flex flex-wrap items-center gap-1.5">
              {home.devices.map((d) => <Badge key={d.id} tone="green">{d.name}</Badge>)}
              {home.devices.length === 0 && <span className="text-sm text-amber-700 dark:text-amber-300">ยังไม่ได้เลือกอุปกรณ์ — บอทยังสั่งอะไรไม่ได้</span>}
            </div>
          )}
          {devices && (
            <ul className="divide-y dark:divide-slate-800 max-h-72 overflow-y-auto rounded-lg border border-slate-200 dark:border-slate-800">
              {devices.map((d) => (
                <li key={d.id} className="flex items-center gap-2 px-2.5 py-1.5">
                  <input type="checkbox" className="w-4 h-4 accent-emerald-600" checked={d.allowed} disabled={busy} onChange={(e) => setAllowed(d.id, e.target.checked)} aria-label={`ให้บอทสั่ง ${d.name}`} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm truncate">{d.name}</span>
                    <span className={`block text-xs ${d.online ? 'text-emerald-600' : 'text-slate-400'}`}>{d.online ? 'ออนไลน์' : 'ออฟไลน์'}{d.product ? ` · ${d.product}` : ''}</span>
                  </span>
                  <button className="text-xs px-2 py-1 rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800" disabled={busy} onClick={() => test(d, 'on')}>เปิด</button>
                  <button className="text-xs px-2 py-1 rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800" disabled={busy} onClick={() => test(d, 'off')}>ปิด</button>
                </li>
              ))}
              {devices.length === 0 && <li className="px-3 py-3 text-sm text-slate-500">ไม่พบอุปกรณ์ — ตรวจว่าได้ Link App Account ในโปรเจกต์ Tuya แล้ว และบัญชี Smart Life มีอุปกรณ์อยู่</li>}
            </ul>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <button className={btnGhost} disabled={busy} onClick={connect}><RefreshCwIcon className="w-4 h-4" /> {busy ? 'กำลังโหลด...' : devices ? 'โหลดรายการใหม่' : 'เลือกอุปกรณ์ / ทดสอบ'}</button>
            <button className="text-xs text-slate-500 hover:text-red-600 underline" disabled={busy} onClick={() => confirm('ยกเลิกการเชื่อม Smart Life ของบอทนี้?') && run(async () => { await api.del(`/api/bots/${bot.id}/smarthome`); setDevices(null); }, 'ยกเลิกการเชื่อมแล้ว')}>ยกเลิกการเชื่อม</button>
          </div>
          <p className="text-xs text-slate-500">ชื่อที่บอทใช้เรียกคือชื่ออุปกรณ์ในแอป Smart Life — ตั้งชื่อให้พูดง่าย เช่น “ไฟหน้าบ้าน” แล้วกดโหลดรายการใหม่</p>
        </>
      )}
      {error && <p className="text-xs text-red-600">{error}</p>}
    </Section>
  );
};

export default Bots;
