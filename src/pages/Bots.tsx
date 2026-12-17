// หน้าจัดการบอท — บอทโต้ตอบด้วยเสียง (OpenAI Realtime, Google Gemini Live หรือ Xiaozhi) ที่เพิ่มลงช่องได้
import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { BotIcon, PlayIcon, PlusIcon, RefreshCwIcon, SearchCheckIcon, Trash2Icon, UploadIcon, XIcon } from 'lucide-react';
import { api, Bot, isSuper, Org } from '../lib/api';
import { store, useStore } from '../lib/store';
import AvatarEditor from '../components/AvatarEditor';
import { Badge, btnGhost, btnPrimary, card, inputCls, PageHeader, timeAgo, Toggle } from '../components/ui';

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
      store.toast(provider === 'xiaozhi' ? 'สร้างบอทแล้ว — นำรหัส 6 หลักไปกรอกที่ xiaozhi.me' : r.bot.activated ? 'สร้างบอทแล้ว — กด “ทดสอบเสียง” แล้วเพิ่มลงช่องได้เลย' : provider === 'google' ? 'สร้างบอทแล้ว แต่ไฟล์ .json ยังใช้ไม่ได้' : 'สร้างบอทแล้ว แต่ API key ยังใช้ไม่ได้', r.bot.activated || provider === 'xiaozhi' ? 'info' : 'error');
    });
    setBusy(false);
  };

  // ช่องที่ฉันเพิ่มบอทตัวนี้ลงได้
  const addable = (b: Bot) => channels.filter((c) =>
    c.type === 'channel' && !c.echo && !b.channels.some((x) => x.id === c.id)
    && (b.botOrgId == null || c.orgId === b.botOrgId)
    && (superUser || c.role === 'owner' || c.role === 'moderator' || (c.orgId != null && c.orgId === me?.org?.id)));

  return (
    <div className="flex-1 min-h-0 overflow-y-auto">
      <PageHeader title="บอทโต้ตอบ" />
      <div className="p-4 max-w-3xl mx-auto space-y-4">
        <div className={`${card} p-4 text-sm space-y-2`}>
          <p className="font-semibold flex items-center gap-2"><BotIcon className="w-4 h-4" /> วิธีใช้</p>
          <ul className="list-disc pl-5 space-y-1 text-slate-600 dark:text-slate-300">
            <li><b>OpenAI (คุยเสียงแบบ ChatGPT)</b> — ใส่ API key จาก <a href="https://platform.openai.com/api-keys" target="_blank" rel="noreferrer" className="text-emerald-600 underline">platform.openai.com</a> (คิดเงินตามการใช้งาน แยกจากค่าสมาชิก ChatGPT) แล้วตั้งบุคลิกของบอทได้ที่นี่</li>
            <li><b>Google Gemini (เสียงไทยธรรมชาติ)</b> — อัปโหลดไฟล์ <b>service account .json</b> จาก Google Cloud (โปรเจกต์ต้องเปิด Vertex AI API และ service account ต้องมี role “Vertex AI User”) คิดเงินที่บัญชี Google Cloud ตามการใช้งาน</li>
            <li><b>Xiaozhi</b> — ระบบออกรหัส 6 หลัก นำไปกรอกที่ <a href="https://xiaozhi.me/console/agents" target="_blank" rel="noreferrer" className="text-emerald-600 underline">xiaozhi.me</a> (Add Device) เพื่อผูกกับ agent</li>
            <li>เมื่อสถานะขึ้น “พร้อมใช้งาน” ให้เพิ่มบอทลงช่อง — บอทจะฟังทุกครั้งที่มีคนกดพูดในช่อง แล้วตอบกลับเป็นเสียง</li>
          </ul>
          <p className="text-xs text-slate-500">ระหว่างบอทพูด กดพูดแทรกได้ทันที · เสียงที่พูดในช่องที่มีบอทจะถูกส่งไปประมวลผลที่ผู้ให้บริการของบอท (OpenAI หรือ Xiaozhi)</p>
        </div>

        <form onSubmit={create} className={`${card} p-4 space-y-2`}>
          <div className="flex flex-wrap gap-2">
            <select value={provider} onChange={(e) => { setProvider(e.target.value as Bot['provider']); setModel(''); setVoice(''); }} className={`${inputCls} w-auto`} aria-label="ชนิดบอท">
              <option value="openai">OpenAI (แบบ ChatGPT)</option>
              <option value="google">Google Gemini (เสียงไทย)</option>
              <option value="xiaozhi">Xiaozhi</option>
            </select>
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} placeholder="ชื่อบอท เช่น Javis" className={`${inputCls} flex-1 min-w-[10rem]`} aria-label="ชื่อบอท" />
            {superUser && (
              <select value={orgId} onChange={(e) => setOrgId(e.target.value)} className={`${inputCls} w-auto`} aria-label="ขอบเขตของบอท">
                <option value="">ส่วนกลาง (ใช้ได้ทุกช่อง)</option>
                {orgs.map((o) => <option key={o.id} value={o.id}>องค์กร {o.name}</option>)}
              </select>
            )}
          </div>
          {provider === 'openai' && (
            <div className="flex flex-wrap gap-2">
              <input type="password" autoComplete="off" value={apiKey} onChange={(e) => { setApiKey(e.target.value); setKeyModels(null); }} placeholder="OpenAI API key (sk-...)" className={`${inputCls} flex-1 min-w-[14rem] font-mono`} aria-label="OpenAI API key" />
              <button type="button" className={btnGhost} disabled={checking || !apiKey.trim()} onClick={checkKey}>
                <SearchCheckIcon className="w-4 h-4" /> {checking ? 'กำลังตรวจ...' : 'ตรวจ key / รุ่นที่ใช้ได้'}
              </button>
              <select value={model} onChange={(e) => setModel(e.target.value)} className={`${inputCls} w-auto`} aria-label="รุ่น">
                {(keyModels?.models.length ? keyModels.models : openai.models).map((m) => <option key={m} value={m}>{m}{MODEL_HINT[m] ? ` — ${MODEL_HINT[m]}` : ''}</option>)}
              </select>
              <select value={voice} onChange={(e) => setVoice(e.target.value)} className={`${inputCls} w-auto`} aria-label="เสียง">
                {openai.voices.map((v) => <option key={v} value={v}>เสียง {v}</option>)}
              </select>
            </div>
          )}
          {provider === 'google' && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <label className={`${btnGhost} cursor-pointer`}>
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
                <select value={location} onChange={(e) => setLocation(e.target.value)} className={`${inputCls} w-auto`} aria-label="location">
                  {google.locations.map((l) => <option key={l} value={l}>{l}</option>)}
                </select>
                <select value={model} onChange={(e) => setModel(e.target.value)} className={`${inputCls} w-auto`} aria-label="รุ่น">
                  {google.models.map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
                <select value={voice} onChange={(e) => setVoice(e.target.value)} className={`${inputCls} w-auto`} aria-label="เสียง">
                  {google.voices.map((v) => <option key={v} value={v}>เสียง {v}</option>)}
                </select>
              </div>
              <p className="text-xs text-slate-500">{sa ? `✓ โปรเจกต์ ${sa.project} · ${sa.email}` : 'ไฟล์ .json ถูกเก็บในระบบและไม่แสดงกลับออกมาอีก — สร้างบอทแล้วกด “ทดสอบเสียง” เพื่อเช็คสิทธิ์และฟังเสียงไทย'}</p>
            </>
          )}
          {provider === 'openai' && (
            <p className="text-xs text-slate-500">
              {keyModels
                ? keyModels.models.length ? `✓ key นี้ใช้ได้กับ: ${keyModels.models.join(', ')}` : 'key นี้ไม่มีรุ่นเสียง (realtime) ให้ใช้ — ตรวจสิทธิ์/ยอดเงินในบัญชี OpenAI'
                : 'กด “ตรวจ key / รุ่นที่ใช้ได้” เพื่อดูว่า key นี้ใช้รุ่นไหนได้บ้างก่อนสร้าง'}
            </p>
          )}
          <button className={btnPrimary} disabled={busy || !name.trim() || (provider === 'openai' && !apiKey.trim()) || (provider === 'google' && !sa)}><PlusIcon className="w-4 h-4" /> {busy ? 'กำลังสร้าง...' : 'สร้างบอท'}</button>
        </form>

        {bots === null && <p className="text-center text-slate-400 text-sm">กำลังโหลด...</p>}
        {bots?.length === 0 && <p className="text-center text-slate-400 text-sm py-6">ยังไม่มีบอท</p>}

        {bots?.map((b) => {
          const options = addable(b);
          return (
            <div key={b.id} className={`${card} p-4 space-y-3`}>
              <div className="flex items-start gap-3">
                <AvatarEditor
                  name={b.displayName}
                  userId={b.id}
                  src={b.avatar}
                  title="รูปบอท"
                  onSave={async (blob) => { await api.upload(`/api/bots/${b.id}/avatar`, blob); load(); }}
                  onRemove={async () => { await api.del(`/api/bots/${b.id}/avatar`); load(); }}
                />
                <div className="flex-1 min-w-0 space-y-1">
                  <input
                    defaultValue={b.displayName}
                    key={b.displayName}
                    maxLength={40}
                    aria-label="ชื่อบอท"
                    onBlur={(e) => e.target.value.trim() && e.target.value.trim() !== b.displayName && act(() => api.patch(`/api/bots/${b.id}`, { name: e.target.value }), 'เปลี่ยนชื่อแล้ว')}
                    className="w-full bg-transparent font-semibold text-lg focus:outline-none focus:ring-2 focus:ring-emerald-500 rounded px-1 -mx-1"
                  />
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge tone="sky">{PROVIDER_LABEL[b.provider]}</Badge>
                    {!b.enabled ? <Badge>ปิดอยู่</Badge> : b.activated ? <Badge tone="green">พร้อมใช้งาน</Badge> : <Badge tone="amber">{b.provider === 'openai' ? 'API key ใช้ไม่ได้' : b.provider === 'google' ? 'ไฟล์ .json ใช้ไม่ได้' : 'รอผูกกับ Xiaozhi'}</Badge>}
                    {b.busy && <Badge tone="sky">กำลังสนทนา</Badge>}
                    <Badge>{b.botOrgId ? `องค์กร ${b.botOrgName}` : 'ส่วนกลาง'}</Badge>
                    {b.lastActive && <span className="text-xs text-slate-500">ตอบล่าสุด {timeAgo(b.lastActive)}</span>}
                  </div>
                </div>
                <button
                  onClick={() => confirm(`ลบบอท "${b.displayName}"? บอทจะออกจากทุกช่อง`) && act(() => api.del(`/api/bots/${b.id}`), 'ลบบอทแล้ว')}
                  className="p-2 text-slate-400 hover:text-red-600"
                  aria-label="ลบบอท"
                >
                  <Trash2Icon className="w-4 h-4" />
                </button>
              </div>

              {b.provider === 'openai' && <OpenAiSettings bot={b} options={openai} onSave={(body, ok) => act(() => api.patch(`/api/bots/${b.id}`, body), ok)} />}
              {b.provider === 'google' && <GoogleSettings bot={b} options={google} placeholder={openai.defaultInstructions} onSave={(body, ok) => act(() => api.patch(`/api/bots/${b.id}`, body), ok)} />}
              {b.provider === 'xiaozhi' && !b.activated && (
                <div className="rounded-xl border border-amber-300 bg-amber-50 dark:bg-amber-500/10 p-3 flex flex-wrap items-center gap-3">
                  <div className="flex-1 min-w-[12rem]">
                    <p className="text-xs text-amber-800 dark:text-amber-300">รหัสเปิดใช้งาน — กรอกที่ xiaozhi.me (Add Device)</p>
                    <p className="text-3xl font-mono font-bold tracking-[0.3em] tabular-nums">{b.activationCode || '——————'}</p>
                  </div>
                  <button
                    className={btnGhost}
                    onClick={() => api.post<{ bot: Bot }>(`/api/bots/${b.id}/check`).then((r) => { patchBot(r.bot); store.toast(r.bot.activated ? 'ผูกกับ Xiaozhi แล้ว' : 'ยังไม่ได้กรอกรหัสใน xiaozhi.me'); }).catch((e) => store.toast(e.message, 'error'))}
                  >
                    <RefreshCwIcon className="w-4 h-4" /> ตรวจสอบ
                  </button>
                </div>
              )}
              {b.activated && b.enabled && <TestVoice bot={b} />}
              {b.lastError && <p className="text-xs text-red-600">{b.lastError}</p>}

              <div className="divide-y dark:divide-slate-800 border-y dark:border-slate-800">
                <Toggle label="เปิดใช้งาน" hint="ปิดแล้วบอทจะไม่ฟังและไม่ตอบในทุกช่อง" checked={b.enabled} onChange={(v) => act(() => api.patch(`/api/bots/${b.id}`, { enabled: v }))} />
                <Toggle label="ตอบข้อความพิมพ์ด้วย" hint="นอกจากเสียงพูด ข้อความที่พิมพ์ในช่องก็ส่งให้บอทตอบ (ตอบกลับเป็นเสียง)" checked={b.replyText} onChange={(v) => act(() => api.patch(`/api/bots/${b.id}`, { replyText: v }))} />
              </div>

              <div className="space-y-2">
                <p className="text-sm font-semibold">อยู่ในช่อง ({b.channels.length})</p>
                <div className="flex flex-wrap gap-1.5">
                  {b.channels.map((c) => (
                    <span key={c.id} className="inline-flex items-center gap-1 rounded-full bg-slate-100 dark:bg-slate-800 pl-3 pr-1 py-1 text-sm">
                      <Link to={`/c/${c.id}`} className="hover:underline">{c.name}</Link>
                      <button onClick={() => act(() => api.del(`/api/channels/${c.id}/members/${b.id}`), 'นำบอทออกจากช่องแล้ว')} className="p-0.5 rounded-full text-slate-400 hover:text-red-600" aria-label={`นำออกจาก ${c.name}`}>
                        <XIcon className="w-3.5 h-3.5" />
                      </button>
                    </span>
                  ))}
                  {b.channels.length === 0 && <span className="text-sm text-slate-400">ยังไม่ได้เพิ่มลงช่องใด</span>}
                </div>
                {options.length > 0 && (
                  <select
                    value=""
                    onChange={(e) => e.target.value && act(() => api.post(`/api/channels/${e.target.value}/members`, { userId: b.id }), 'เพิ่มบอทลงช่องแล้ว')}
                    className={`${inputCls} sm:w-auto`}
                    aria-label="เพิ่มลงช่อง"
                  >
                    <option value="">+ เพิ่มลงช่อง...</option>
                    {options.map((c) => <option key={c.id} value={c.id}>{c.orgName ? `${c.name} (${c.orgName})` : c.name}</option>)}
                  </select>
                )}
              </div>

              {b.provider === 'xiaozhi' && b.activated && (
                <button
                  onClick={() => confirm('ออกรหัสใหม่เพื่อผูกกับ agent ตัวอื่น? ต้องกรอกรหัสใน xiaozhi.me อีกครั้ง (อุปกรณ์เดิมใน xiaozhi.me ลบทิ้งได้)') && act(() => api.post(`/api/bots/${b.id}/reset`), 'ออกรหัสใหม่แล้ว')}
                  className="text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 underline"
                >
                  เปลี่ยน agent (ออกรหัสผูกใหม่)
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};

// ค่าตั้งของบอท OpenAI: บุคลิก (คำสั่ง), รุ่น, เสียง, เปลี่ยน API key
const OpenAiSettings: React.FC<{ bot: Bot; options: OpenAiOptions; onSave: (body: object, ok: string) => void }> = ({ bot, options, onSave }) => {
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
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <select value={bot.model || ''} onChange={(e) => onSave({ model: e.target.value }, 'เปลี่ยนรุ่นแล้ว')} className={`${inputCls} w-auto`} aria-label="รุ่น">
          {models.map((m) => <option key={m} value={m}>{m}{usable?.length && !usable.includes(m) ? ' — key นี้ใช้ไม่ได้' : MODEL_HINT[m] ? ` — ${MODEL_HINT[m]}` : ''}</option>)}
        </select>
        <select value={bot.voice || ''} onChange={(e) => onSave({ voice: e.target.value }, 'เปลี่ยนเสียงแล้ว')} className={`${inputCls} w-auto`} aria-label="เสียง">
          {options.voices.map((v) => <option key={v} value={v}>เสียง {v}</option>)}
        </select>
      </div>
      {modelBlocked && <p className="text-xs text-red-600">key นี้ใช้รุ่น {bot.model} ไม่ได้ — เลือกรุ่นอื่นจากรายการ ({usable!.join(', ')})</p>}
      {usable?.length ? <p className="text-xs text-slate-500">รุ่นที่ key นี้ใช้ได้: {usable.join(', ')}</p> : null}
      <textarea
        value={instructions}
        onChange={(e) => setInstructions(e.target.value)}
        maxLength={4000}
        rows={4}
        placeholder={`บุคลิก/คำสั่งของบอท (เว้นว่าง = ค่าเริ่มต้น)\n${options.defaultInstructions}`}
        className={inputCls}
        aria-label="บุคลิกและคำสั่งของบอท"
      />
      <div className="flex flex-wrap gap-2">
        <button className={btnGhost} disabled={instructions === bot.instructions} onClick={() => onSave({ instructions }, 'บันทึกบุคลิกแล้ว — มีผลกับบทสนทนาถัดไป')}>บันทึกบุคลิก</button>
        <input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder={bot.hasKey ? 'เปลี่ยน API key (sk-...)' : 'ใส่ API key (sk-...)'} className={`${inputCls} flex-1 min-w-[12rem] font-mono`} aria-label="API key ใหม่" />
        <button className={btnGhost} disabled={!key.trim()} onClick={() => { onSave({ apiKey: key }, 'บันทึก API key แล้ว'); setKey(''); }}>บันทึก key</button>
      </div>
    </div>
  );
};

// ค่าตั้งของบอท Google Gemini: location, รุ่น, เสียง, บุคลิก, เปลี่ยนไฟล์ .json
const GoogleSettings: React.FC<{ bot: Bot; options: GoogleOptions; placeholder: string; onSave: (body: object, ok: string) => void }> = ({ bot, options, placeholder, onSave }) => {
  const [instructions, setInstructions] = useState(bot.instructions);
  useEffect(() => setInstructions(bot.instructions), [bot.instructions]);
  const withCurrent = (list: string[], cur: string | null) => (cur && !list.includes(cur) ? [cur, ...list] : list);
  return (
    <div className="space-y-2">
      <p className="text-xs text-slate-500">โปรเจกต์ {bot.project || '—'} · {bot.clientEmail || '—'}</p>
      <div className="flex flex-wrap gap-2">
        <select value={bot.location || ''} onChange={(e) => onSave({ location: e.target.value }, 'เปลี่ยน location แล้ว')} className={`${inputCls} w-auto`} aria-label="location">
          {withCurrent(options.locations, bot.location).map((l) => <option key={l} value={l}>{l}</option>)}
        </select>
        <select value={bot.model || ''} onChange={(e) => onSave({ model: e.target.value }, 'เปลี่ยนรุ่นแล้ว')} className={`${inputCls} w-auto`} aria-label="รุ่น">
          {withCurrent(options.models, bot.model).map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
        <select value={bot.voice || ''} onChange={(e) => onSave({ voice: e.target.value }, 'เปลี่ยนเสียงแล้ว — กดทดสอบเสียงเพื่อฟัง')} className={`${inputCls} w-auto`} aria-label="เสียง">
          {options.voices.map((v) => <option key={v} value={v}>เสียง {v}</option>)}
        </select>
      </div>
      <textarea
        value={instructions}
        onChange={(e) => setInstructions(e.target.value)}
        maxLength={4000}
        rows={4}
        placeholder={`บุคลิก/คำสั่งของบอท (เว้นว่าง = ค่าเริ่มต้น)\n${placeholder}`}
        className={inputCls}
        aria-label="บุคลิกและคำสั่งของบอท"
      />
      <div className="flex flex-wrap gap-2">
        <button className={btnGhost} disabled={instructions === bot.instructions} onClick={() => onSave({ instructions }, 'บันทึกบุคลิกแล้ว — มีผลกับบทสนทนาถัดไป')}>บันทึกบุคลิก</button>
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
      </div>
    </div>
  );
};

export default Bots;
