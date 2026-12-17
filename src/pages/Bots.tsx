// หน้าจัดการบอท — บอทโต้ตอบด้วยเสียงจาก Xiaozhi (xiaozhi.me) ที่เพิ่มลงช่องได้
import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { BotIcon, PlusIcon, RefreshCwIcon, Trash2Icon, XIcon } from 'lucide-react';
import { api, Bot, isSuper, Org } from '../lib/api';
import { store, useStore } from '../lib/store';
import AvatarEditor from '../components/AvatarEditor';
import { Badge, btnGhost, btnPrimary, card, inputCls, PageHeader, timeAgo, Toggle } from '../components/ui';

const Bots: React.FC = () => {
  const me = useStore((s) => s.me);
  const channels = useStore((s) => s.channels);
  const [bots, setBots] = useState<Bot[] | null>(null);
  const [orgs, setOrgs] = useState<Org[]>([]);
  const [name, setName] = useState('');
  const [orgId, setOrgId] = useState('');
  const [busy, setBusy] = useState(false);
  const superUser = isSuper(me);

  const load = useCallback(() => {
    api.get<{ bots: Bot[] }>('/api/bots').then((r) => setBots(r.bots)).catch((e) => store.toast(e.message, 'error'));
  }, []);
  useEffect(load, [load, channels]);
  useEffect(() => {
    if (superUser) api.get<{ orgs: Org[] }>('/api/admin/orgs').then((r) => setOrgs(r.orgs.filter((o) => o.status === 'active'))).catch(() => {});
  }, [superUser]);

  const patchBot = (b: Bot) => setBots((list) => (list || []).map((x) => (x.id === b.id ? b : x)));

  // ระหว่างรอกรอกรหัสใน xiaozhi.me ให้ถามสถานะเป็นระยะ
  const waiting = (bots || []).filter((b) => !b.activated && b.enabled).map((b) => b.id).join(',');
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
      await api.post('/api/bots', { name, orgId: orgId ? Number(orgId) : undefined });
      setName('');
    }, 'สร้างบอทแล้ว — นำรหัส 6 หลักไปกรอกที่ xiaozhi.me');
    setBusy(false);
  };

  // ช่องที่ฉันเพิ่มบอทตัวนี้ลงได้
  const addable = (b: Bot) => channels.filter((c) =>
    c.type === 'channel' && !c.echo && !b.channels.some((x) => x.id === c.id)
    && (b.botOrgId == null || c.orgId === b.botOrgId)
    && (superUser || c.role === 'owner' || c.role === 'moderator' || (c.orgId != null && c.orgId === me?.org?.id)));

  return (
    <div className="flex-1 min-h-0 overflow-y-auto">
      <PageHeader title="บอทโต้ตอบ (Xiaozhi)" />
      <div className="p-4 max-w-3xl mx-auto space-y-4">
        <div className={`${card} p-4 text-sm space-y-2`}>
          <p className="font-semibold flex items-center gap-2"><BotIcon className="w-4 h-4" /> วิธีใช้</p>
          <ol className="list-decimal pl-5 space-y-1 text-slate-600 dark:text-slate-300">
            <li>สร้างบอทด้านล่าง ระบบจะออก <b>รหัส 6 หลัก</b></li>
            <li>เปิด <a href="https://xiaozhi.me/console/agents" target="_blank" rel="noreferrer" className="text-emerald-600 underline">xiaozhi.me → Agents</a> เลือก agent ที่ต้องการ (หรือกด <b>Add Device</b>) แล้วกรอกรหัสนั้น</li>
            <li>เมื่อสถานะขึ้น “พร้อมใช้งาน” ให้เพิ่มบอทลงช่อง — บอทจะฟังทุกครั้งที่มีคนกดพูดในช่อง แล้วตอบกลับเป็นเสียง</li>
          </ol>
          <p className="text-xs text-slate-500">บุคลิก เสียง และความรู้ของบอทตั้งค่าที่ agent ใน xiaozhi.me · ระหว่างบอทพูด กดพูดแทรกได้ทันที · เสียงที่พูดในช่องที่มีบอทจะถูกส่งไปประมวลผลที่ Xiaozhi</p>
        </div>

        <form onSubmit={create} className={`${card} p-4 flex flex-wrap gap-2`}>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} placeholder="ชื่อบอท เช่น Javis" className={`${inputCls} flex-1 min-w-[10rem]`} aria-label="ชื่อบอท" />
          {superUser && (
            <select value={orgId} onChange={(e) => setOrgId(e.target.value)} className={`${inputCls} w-auto`} aria-label="ขอบเขตของบอท">
              <option value="">ส่วนกลาง (ใช้ได้ทุกช่อง)</option>
              {orgs.map((o) => <option key={o.id} value={o.id}>องค์กร {o.name}</option>)}
            </select>
          )}
          <button className={btnPrimary} disabled={busy || !name.trim()}><PlusIcon className="w-4 h-4" /> {busy ? 'กำลังสร้าง...' : 'สร้างบอท'}</button>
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
                    {!b.enabled ? <Badge>ปิดอยู่</Badge> : b.activated ? <Badge tone="green">พร้อมใช้งาน</Badge> : <Badge tone="amber">รอผูกกับ Xiaozhi</Badge>}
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

              {!b.activated && (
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

              {b.activated && (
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

export default Bots;
