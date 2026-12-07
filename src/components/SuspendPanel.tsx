"use client";
import { useEffect, useState } from "react";
import { api } from "@/lib/api-client";
import { Panel } from "./ui";

type Row = { id: string; name: string; username: string; reason: string; at: string };
const when = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

export function SuspendPanel() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [who, setWho] = useState("");
  const [reason, setReason] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const load = () => api.suspended().then(setRows, (e) => setMsg(e.message));
  useEffect(() => { load(); }, []);
  const inp = "border border-line-2 bg-panel px-2.5 py-2 text-sm text-ink outline-none focus:border-ice-dim";
  const add = async () => {
    try { const r = await api.suspend({ who, reason }); setMsg(`${r.name} is suspended. They are signed out and cannot get back in.`); setWho(""); setReason(""); load(); }
    catch (e) { setMsg((e as Error).message); }
  };
  const remove = async (r: Row) => { try { await api.unsuspend(r.id); setMsg(`${r.name} can sign in again (if their Discord roles allow it).`); load(); } catch (e) { setMsg((e as Error).message); } };
  return (
    <Panel title={<span className="flex items-center gap-2">Suspended {rows && <span className="text-xs font-normal text-ink-3">{rows.length}</span>}</span>}>
      <div className="grid gap-4 p-4">
        <p className="text-sm text-ink-3">A suspended person is signed out and turned away, whatever their Discord roles are. Type their exact Discord username (or Discord ID). Take them off the list to let them back in.</p>
        <form className="grid gap-2 md:grid-cols-[1.2fr_1.2fr_auto]" onSubmit={(e) => { e.preventDefault(); add(); }}>
          <input className={inp} placeholder="Discord username or ID" value={who} onChange={(e) => setWho(e.target.value)} />
          <input className={inp} placeholder="Note (optional)" value={reason} onChange={(e) => setReason(e.target.value)} />
          <button className="btn-primary px-4 py-2" type="submit" disabled={!who.trim()}>Suspend</button>
        </form>
        {msg && <p className="text-sm text-ice">{msg}</p>}
        {rows === null ? <p className="text-sm text-ink-3">Loading…</p> : rows.length === 0 ? <p className="text-sm text-ink-3">Nobody is suspended.</p> : (
          <div className="grid gap-2">
            {rows.map((r) => (
              <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 border border-line p-3">
                <div><b>{r.name}</b> <span className="text-ink-3">@{r.username}</span><div className="text-xs text-ink-3">Suspended {when(r.at)}{r.reason ? ` · ${r.reason}` : ""}</div></div>
                <button className="btn px-3 py-1.5 text-sm" type="button" onClick={() => remove(r)}>Let back in</button>
              </div>
            ))}
          </div>
        )}
      </div>
    </Panel>
  );
}
