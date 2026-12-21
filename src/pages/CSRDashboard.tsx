import { useEffect, useMemo, useState } from 'react'
import { useAuth } from '../lib/auth'
import { supabase } from '../lib/supabase'

type DailyRow = { id:string; user_id:string; report_date:string; calls_handled:number; successful_transactions:number; follow_ups:number; notes:string|null }
const today = () => new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Manila',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date())
const monthStart = (date:string) => date.slice(0,7)+'-01'
const styles = `
.csr-page{display:grid;gap:18px;color:var(--text)}.csr-hero{padding:25px 28px;border-radius:22px;background:linear-gradient(118deg,#102c43,#15566b 62%,#138477);color:#fff;box-shadow:0 14px 30px #123b5022}.csr-kicker{font-size:10px;letter-spacing:.16em;font-weight:850;color:#a7eee0}.csr-hero h1{font-size:clamp(25px,3vw,36px);letter-spacing:-.04em;margin:8px 0}.csr-hero p{margin:0;color:#d8e9ed}.csr-metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}.csr-card{background:var(--surface);border:1px solid var(--border);border-radius:17px;padding:17px}.csr-card span{display:block;color:var(--muted);font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.06em}.csr-card strong{display:block;font-size:30px;margin-top:5px;font-variant-numeric:tabular-nums}.csr-panel{background:var(--surface);border:1px solid var(--border);border-radius:18px;padding:19px}.csr-panel h2{font-size:18px;margin:0 0 5px}.csr-muted{font-size:12px;color:var(--muted);margin:0 0 15px}.csr-form{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}.csr-field{display:grid;gap:6px;font-size:12px;font-weight:750}.csr-field input,.csr-field textarea,.csr-field select{width:100%;border:1px solid var(--border);background:var(--surface);color:var(--text);border-radius:11px;padding:11px;font:inherit}.csr-field textarea{min-height:74px;resize:vertical}.csr-wide{grid-column:1/-1}.csr-actions{display:flex;gap:9px;align-items:center;flex-wrap:wrap}.csr-primary,.csr-secondary{border:0;border-radius:11px;padding:11px 16px;font:inherit;font-weight:800;cursor:pointer}.csr-primary{background:#146b70;color:#fff}.csr-secondary{background:var(--surface);color:var(--text);border:1px solid var(--border)}.csr-table-wrap{overflow:auto}.csr-table{width:100%;border-collapse:collapse;min-width:560px}.csr-table th,.csr-table td{padding:11px 10px;border-bottom:1px solid var(--border);font-size:12px;text-align:left}.csr-table th{font-size:10px;color:var(--muted);text-transform:uppercase}.csr-num{text-align:right!important;font-weight:800;font-variant-numeric:tabular-nums}.csr-status{font-size:12px;color:var(--muted)}.csr-error{color:#b9382c;font-size:12px}@media(max-width:650px){.csr-metrics{grid-template-columns:1fr 1fr}.csr-form{grid-template-columns:1fr 1fr}.csr-hero{padding:21px}.csr-wide{grid-column:1/-1}}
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
  const {data,error}=await supabase.from('csr_daily_inputs').select('*').eq('user_id',profile.id).gte('report_date',monthStart(date)).lte('report_date',date.slice(0,7)+'-'+new Date(Number(date.slice(0,4)),Number(date.slice(5,7)),0).getDate()).order('report_date',{ascending:false})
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
  if(error)setError(error.message);else{setMessage('Daily figures saved.');await load()}
  setSaving(false)
 }
 const exportCsv=()=>{
  const csv=[['Date','Calls handled','Successful transactions','Follow-ups','Notes'],...rows.map(r=>[r.report_date,r.calls_handled,r.successful_transactions,r.follow_ups,r.notes??''])].map(line=>line.map(v=>'"'+String(v).replace(/"/g,'""')+'"').join(',')).join('\r\n')
  const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download='CSR-daily-report-'+date.slice(0,7)+'.csv';a.click();URL.revokeObjectURL(url)
 }
 return <section className="csr-page"><style>{styles}</style>
  <header className="csr-hero"><span className="csr-kicker">AHBA DEVELOPMENT · CUSTOMER SERVICE</span><h1>Good day, {profile?.full_name?.split(' ')[0]||'CSR'}.</h1><p>Your daily activity desk · record your calls, completed transactions and follow-ups.</p></header>
  <div className="csr-metrics"><article className="csr-card"><span>Calls handled · MTD</span><strong>{totals.calls.toLocaleString()}</strong></article><article className="csr-card"><span>Successful transactions · MTD</span><strong>{totals.success.toLocaleString()}</strong></article><article className="csr-card"><span>Follow-ups · MTD</span><strong>{totals.follow.toLocaleString()}</strong></article></div>
  <section className="csr-panel"><h2>Daily input</h2><p className="csr-muted">One entry per day. Saving again updates that day's figures rather than creating a duplicate.</p>
   <div className="csr-form">
    <label className="csr-field">Reporting date<input type="date" value={date} max={today()} onChange={e=>setDate(e.target.value)}/></label>
    <label className="csr-field">Calls handled<input type="number" min="0" step="1" value={calls} onChange={e=>setCalls(e.target.value)}/></label>
    <label className="csr-field">Successful transactions<input type="number" min="0" step="1" value={success} onChange={e=>setSuccess(e.target.value)}/></label>
    <label className="csr-field">Follow-ups<input type="number" min="0" step="1" value={follow} onChange={e=>setFollow(e.target.value)}/></label>
    <label className="csr-field csr-wide">Notes (optional)<textarea value={notes} onChange={e=>setNotes(e.target.value)} placeholder="Add a short note for your daily report…"/></label>
   </div><div className="csr-actions" style={{marginTop:14}}><button className="csr-primary" onClick={save} disabled={saving}>{saving?'Saving…':'Save daily input'}</button><span className="csr-status">{message}</span>{error&&<span className="csr-error">{error}</span>}</div>
  </section>
  <section className="csr-panel"><div style={{display:'flex',justifyContent:'space-between',gap:10,alignItems:'center',flexWrap:'wrap'}}><div><h2>My monthly activity</h2><p className="csr-muted">Daily history for {date.slice(0,7)} · totals update automatically.</p></div><button className="csr-secondary" onClick={exportCsv}>Export CSV for Excel</button></div>
   {loading?<p className="csr-status">Loading your entries…</p>:rows.length===0?<p className="csr-status">No entries recorded for this month yet.</p>:<div className="csr-table-wrap"><table className="csr-table"><thead><tr><th>Date</th><th className="csr-num">Calls</th><th className="csr-num">Successful</th><th className="csr-num">Follow-ups</th><th>Notes</th></tr></thead><tbody>{rows.map(r=><tr key={r.id}><td>{new Date(r.report_date+'T12:00:00').toLocaleDateString('en-PH',{weekday:'short',month:'short',day:'numeric'})}</td><td className="csr-num">{r.calls_handled}</td><td className="csr-num">{r.successful_transactions}</td><td className="csr-num">{r.follow_ups}</td><td>{r.notes||'—'}</td></tr>)}</tbody><tfoot><tr><td><strong>MONTH TOTAL</strong></td><td className="csr-num">{totals.calls}</td><td className="csr-num">{totals.success}</td><td className="csr-num">{totals.follow}</td><td/></tr></tfoot></table></div>}
  </section>
 </section>
}
