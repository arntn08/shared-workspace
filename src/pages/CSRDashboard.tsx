import { useEffect, useMemo, useState } from 'react'
import { useAuth } from '../lib/auth'
import { supabase } from '../lib/supabase'

type DailyRow = { id:string; user_id:string; report_date:string; calls_handled:number; successful_transactions:number; follow_ups:number; notes:string|null }
const today = () => new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Manila',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date())
const monthStart = (date:string) => date.slice(0,7)+'-01'
const styles = `
.csr-page{display:grid;gap:16px;max-width:1440px;margin:0 auto;color:var(--text)}
.csr-hero{display:flex;align-items:center;justify-content:space-between;gap:20px;padding:24px 28px;border-radius:20px;background:linear-gradient(118deg,#102c43,#15566b 62%,#138477);color:#fff;box-shadow:0 12px 26px #123b501c}
.csr-hero-copy{min-width:0}.csr-kicker{font-size:10px;letter-spacing:.16em;font-weight:850;color:#a7eee0}.csr-hero h1{font-size:clamp(25px,3vw,34px);line-height:1.15;letter-spacing:-.035em;margin:8px 0;color:#fff!important}.csr-hero p{margin:0;color:#e4f2f4;font-size:13px;line-height:1.5}
.csr-hero-date{flex:0 0 auto;padding:11px 14px;border:1px solid #ffffff35;border-radius:13px;background:#ffffff12;color:#fff;font-size:12px;font-weight:750}.csr-hero-date span{display:block;font-size:9px;letter-spacing:.1em;color:#c7e9e7;text-transform:uppercase;margin-bottom:3px}
.csr-metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}.csr-card{display:flex;align-items:center;justify-content:space-between;gap:12px;background:var(--surface);border:1px solid var(--border);border-radius:15px;padding:15px 17px;min-height:82px}.csr-card span{display:block;color:var(--muted);font-size:10px;font-weight:850;text-transform:uppercase;letter-spacing:.055em;line-height:1.4;max-width:150px}.csr-card strong{display:block;font-size:28px;line-height:1;font-variant-numeric:tabular-nums;color:var(--text)}
.csr-panel{background:var(--surface);border:1px solid var(--border);border-radius:17px;padding:20px}.csr-panel-head{display:flex;justify-content:space-between;align-items:flex-start;gap:14px;margin-bottom:16px}.csr-panel h2{font-size:17px;line-height:1.25;margin:0 0 4px;color:var(--text)}.csr-muted{font-size:12px;line-height:1.5;color:var(--muted);margin:0}
.csr-form{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px}.csr-field{display:grid;gap:7px;min-width:0;font-size:11px;font-weight:800;color:var(--text)}.csr-field input,.csr-field textarea{width:100%;min-height:43px;box-sizing:border-box;border:1px solid var(--border);background:var(--surface);color:var(--text);border-radius:10px;padding:10px 12px;font:inherit;font-size:13px;outline:none}.csr-field input:focus,.csr-field textarea:focus{border-color:#168087;box-shadow:0 0 0 3px #16808718}.csr-field textarea{min-height:72px;resize:vertical}.csr-date-field{grid-column:1/-1;max-width:280px}.csr-wide{grid-column:1/-1}
.csr-actions{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-top:16px;padding-top:14px;border-top:1px solid var(--border)}.csr-primary,.csr-secondary{border:0;border-radius:10px;padding:11px 16px;font:inherit;font-size:12px;font-weight:850;cursor:pointer;transition:transform .15s ease,filter .15s ease}.csr-primary{background:#146b70;color:#fff}.csr-primary:hover,.csr-secondary:hover{filter:brightness(1.04);transform:translateY(-1px)}.csr-primary:disabled{opacity:.6;cursor:wait;transform:none}.csr-secondary{background:var(--surface);color:var(--text);border:1px solid var(--border)}.csr-status{font-size:12px;color:var(--muted)}.csr-error{font-size:12px;color:#b9382c}
.csr-history-head{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:12px}.csr-month-label{font-size:11px;color:var(--muted);margin-top:3px}.csr-table-wrap{overflow:auto;border:1px solid var(--border);border-radius:12px}.csr-table{width:100%;border-collapse:collapse;min-width:600px}.csr-table th,.csr-table td{padding:12px 13px;border-bottom:1px solid var(--border);font-size:12px;text-align:left;vertical-align:middle}.csr-table th{font-size:10px;letter-spacing:.06em;color:var(--muted);text-transform:uppercase;background:color-mix(in srgb,var(--surface) 88%,var(--text) 4%)}.csr-table tbody tr:last-child td{border-bottom:0}.csr-table tfoot td{font-weight:850;background:color-mix(in srgb,var(--surface) 88%,#168087 12%);border-bottom:0}.csr-num{text-align:right!important;font-weight:800;font-variant-numeric:tabular-nums}.csr-empty{padding:22px;border:1px dashed var(--border);border-radius:12px;text-align:center;color:var(--muted);font-size:12px}
.employee-ops-shell .ops-brand-copy strong{color:var(--text)!important;opacity:1!important}.employee-ops-shell .ops-brand-copy span{color:var(--muted)!important;opacity:1!important}
@media(max-width:760px){.csr-hero{align-items:flex-start;flex-direction:column;padding:21px}.csr-hero-date{align-self:flex-start}.csr-metrics{grid-template-columns:1fr 1fr}.csr-card:last-child{grid-column:1/-1}.csr-form{grid-template-columns:1fr 1fr}.csr-date-field{max-width:none}.csr-panel{padding:16px}}
@media(max-width:480px){.csr-page{gap:12px}.csr-metrics{gap:8px}.csr-card{padding:12px;min-height:72px}.csr-card strong{font-size:24px}.csr-card span{font-size:9px}.csr-form{grid-template-columns:1fr}.csr-date-field,.csr-wide{grid-column:1}.csr-panel-head{display:block}.csr-hero h1{font-size:26px}}
`
export default function CSRDashboard(){
 const {profile}=useAuth()
 const [rows,setRows]=useState<DailyRow[]>([])
 const [date,setDate]=useState(today())
 const [calls,setCalls]=useState('0'),[success,setSuccess]=useState('0'),[follow,setFollow]=useState('0'),[notes,setNotes]=useState('')
 const [loading,setLoading]=useState(true),[saving,setSaving]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState('')
 const load=async()=>{
  if(!profile)return
  setLoading(true);setError('')
  const end=date.slice(0,7)+'-'+String(new Date(Number(date.slice(0,4)),Number(date.slice(5,7)),0).getDate()).padStart(2,'0')
  const {data,error}=await supabase.from('csr_daily_inputs').select('*').eq('user_id',profile.id).gte('report_date',monthStart(date)).lte('report_date',end).order('report_date',{ascending:false})
  if(error)setError(error.message)
  setRows((data??[]) as DailyRow[]);setLoading(false)
 }
 useEffect(()=>{load()},[profile?.id,date.slice(0,7)])
 useEffect(()=>{const row=rows.find(r=>r.report_date===date);setCalls(String(row?.calls_handled??0));setSuccess(String(row?.successful_transactions??0));setFollow(String(row?.follow_ups??0));setNotes(row?.notes??'')},[date,rows])
 const totals=useMemo(()=>rows.reduce((a,r)=>({calls:a.calls+r.calls_handled,success:a.success+r.successful_transactions,follow:a.follow+r.follow_ups}),{calls:0,success:0,follow:0}),[rows])
 const save=async()=>{
  if(!profile)return
  const values=[calls,success,follow].map(v=>Number(v))
  if(values.some(v=>!Number.isInteger(v)||v<0)){setError('Enter whole numbers of zero or higher.');return}
  setSaving(true);setError('');setMessage('')
  const {error}=await supabase.from('csr_daily_inputs').upsert({user_id:profile.id,report_date:date,calls_handled:values[0],successful_transactions:values[1],follow_ups:values[2],notes:notes.trim()||null,updated_at:new Date().toISOString()},{onConflict:'user_id,report_date'})
  if(error)setError(error.message);else{setMessage('Daily figures saved successfully.');await load()}
  setSaving(false)
 }
 const exportCsv=()=>{
  const csv=[['Date','Calls handled','Successful transactions','Follow-ups','Notes'],...rows.map(r=>[r.report_date,r.calls_handled,r.successful_transactions,r.follow_ups,r.notes??''])].map(line=>line.map(v=>'"'+String(v).replace(/"/g,'""')+'"').join(',')).join('\r\n')
  const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download='CSR-daily-report-'+date.slice(0,7)+'.csv';a.click();URL.revokeObjectURL(url)
 }
 return <section className="csr-page"><style>{styles}</style>
  <header className="csr-hero"><div className="csr-hero-copy"><span className="csr-kicker">AHBA DEVELOPMENT · CUSTOMER SERVICE</span><h1>Good day, {profile?.full_name?.split(' ')[0]||'CSR'}.</h1><p>Your daily activity desk. Record your calls, completed transactions and follow-ups in one place.</p></div><div className="csr-hero-date"><span>Today's date</span>{new Date(today()+'T12:00:00').toLocaleDateString('en-PH',{weekday:'long',month:'long',day:'numeric',year:'numeric'})}</div></header>
  <div className="csr-metrics"><article className="csr-card"><span>Calls handled · this month</span><strong>{totals.calls.toLocaleString()}</strong></article><article className="csr-card"><span>Successful transactions · this month</span><strong>{totals.success.toLocaleString()}</strong></article><article className="csr-card"><span>Follow-ups · this month</span><strong>{totals.follow.toLocaleString()}</strong></article></div>
  <section className="csr-panel"><div className="csr-panel-head"><div><h2>Daily input</h2><p className="csr-muted">Choose the reporting date, enter your figures, then save. You can update a date's entry later.</p></div></div>
   <div className="csr-form">
    <label className="csr-field csr-date-field">Reporting date<input type="date" value={date} max={today()} onChange={e=>setDate(e.target.value)}/></label>
    <label className="csr-field">Calls handled<input type="number" min="0" step="1" inputMode="numeric" value={calls} onChange={e=>setCalls(e.target.value)}/></label>
    <label className="csr-field">Successful transactions<input type="number" min="0" step="1" inputMode="numeric" value={success} onChange={e=>setSuccess(e.target.value)}/></label>
    <label className="csr-field">Follow-ups<input type="number" min="0" step="1" inputMode="numeric" value={follow} onChange={e=>setFollow(e.target.value)}/></label>
    <label className="csr-field csr-wide">Notes (optional)<textarea value={notes} onChange={e=>setNotes(e.target.value)} placeholder="Add a short note about today's activity, pending cases or concerns…"/></label>
   </div><div className="csr-actions"><button className="csr-primary" onClick={save} disabled={saving}>{saving?'Saving…':'Save daily report'}</button><span className="csr-status" role="status">{message}</span>{error&&<span className="csr-error" role="alert">{error}</span>}</div>
  </section>
  <section className="csr-panel"><div className="csr-history-head"><div><h2>My monthly activity</h2><p className="csr-month-label">Daily report history and totals for {new Date(date.slice(0,7)+'-15T12:00:00').toLocaleDateString('en-PH',{month:'long',year:'numeric'})}.</p></div><button className="csr-secondary" onClick={exportCsv} disabled={rows.length===0}>Export Excel CSV</button></div>
   {loading?<p className="csr-status">Loading your entries…</p>:rows.length===0?<div className="csr-empty">No daily reports recorded for this month yet. Your saved entries will appear here.</div>:<div className="csr-table-wrap"><table className="csr-table"><thead><tr><th>Reporting date</th><th className="csr-num">Calls handled</th><th className="csr-num">Successful</th><th className="csr-num">Follow-ups</th><th>Notes</th></tr></thead><tbody>{rows.map(r=><tr key={r.id}><td>{new Date(r.report_date+'T12:00:00').toLocaleDateString('en-PH',{weekday:'short',month:'short',day:'numeric'})}</td><td className="csr-num">{r.calls_handled}</td><td className="csr-num">{r.successful_transactions}</td><td className="csr-num">{r.follow_ups}</td><td>{r.notes||'—'}</td></tr>)}</tbody><tfoot><tr><td>MONTH TOTAL</td><td className="csr-num">{totals.calls}</td><td className="csr-num">{totals.success}</td><td className="csr-num">{totals.follow}</td><td/></tr></tfoot></table></div>}
  </section>
 </section>
}
