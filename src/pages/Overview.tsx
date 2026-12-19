
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { useAuth } from '../lib/auth'
import Hero from '../components/Hero'
import Announcements from '../components/Announcements'
import { actionKind, actionLabel, detailText } from '../lib/labels'
import type { FileRow } from '../types'

type DailyCount = {
  work_date: string
  daily_count: number
}

type TopTeam = { code: string; name: string; completed: number; departmentCode: string; departmentName: string }

type ActivityRow = {
  id: string
  action: string
  detail: unknown
  created_at: string
  profiles?: { email?: string } | null
}

type OverviewStats = {
  files: number
  people: number
  assignments: number
  activeTeams: number
  wtd: number
  mtd: number
  completedInstalled: number
}

function localISO(date: Date) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')
  ].join('-')
}

function getWeekStart(date: Date) {
  const start = new Date(date)
  const day = start.getDay()
  start.setDate(start.getDate() - (day === 0 ? 6 : day - 1))
  start.setHours(12, 0, 0, 0)
  return start
}

function displayName(full?: string | null, email?: string) {
  const first = full?.trim().split(/\s+/)[0]
  if (first) return first.charAt(0).toUpperCase() + first.slice(1)
  const part = (email ?? '').split('@')[0].split(/[._-]/)[0]
  return part ? part.charAt(0).toUpperCase() + part.slice(1) : 'there'
}

function StatCard({
  label,
  value,
  note,
  symbol
}: {
  label: string
  value: number
  note: string
  symbol: string
}) {
  return (
    <article className="ops-stat-card">
      <div className="ops-stat-top">
        <span>{label}</span>
        <span className="ops-stat-symbol">{symbol}</span>
      </div>
      <strong className="ops-stat-number">{value.toLocaleString()}</strong>
      <span className="ops-stat-note">{note}</span>
    </article>
  )
}

export default function Overview() {
  const { profile } = useAuth()
  const isOwner = profile?.role === 'owner'

  const [stats, setStats] = useState<OverviewStats>({
    files: 0,
    people: 0,
    assignments: 0,
    activeTeams: 0,
    wtd: 0,
    mtd: 0,
    completedInstalled: 0
  })
  const [recent, setRecent] = useState<FileRow[]>([])
  const [days, setDays] = useState<{ key: string; label: string; count: number }[]>([])
  const [feed, setFeed] = useState<ActivityRow[]>([])
  const [topTeams, setTopTeams] = useState<TopTeam[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')

  useEffect(() => {
    let cancelled = false

    async function loadOverview() {
      setLoading(true)
      setLoadError('')

      try {
        const now = new Date()
        const today = localISO(now)
        const monthStart = `${today.slice(0, 7)}-01`
        const weekStart = localISO(getWeekStart(now))
        const queryStart = weekStart < monthStart ? weekStart : monthStart

        const [files, people, assignments, recentFiles, teams, daily, completed] =
          await Promise.all([
            supabase.from('files').select('*', { count: 'exact', head: true }),
            supabase.from('profiles').select('*', { count: 'exact', head: true })
              .eq('role', 'employee').eq('active', true),
            supabase.from('assignments').select('*', { count: 'exact', head: true }),
            supabase.from('files').select('*')
              .order('created_at', { ascending: false }).limit(5),
            supabase.from('installation_teams').select('id', { count: 'exact', head: true })
              .eq('active', true),
            supabase.from('installation_daily_counts')
              .select('work_date,daily_count')
              .gte('work_date', queryStart)
              .lte('work_date', today),
            supabase.from('installation_imported_work_orders')
              .select('wo_id', { count: 'exact', head: true })
              .eq('status', 'COMPLETED')
              .gte('work_date', monthStart)
              .lte('work_date', `${today.slice(0, 7)}-${String(new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate()).padStart(2, '0')}`)
          ])

        const [rosterResult, ordersResult, departmentResult] = await Promise.all([
          supabase.from('installation_teams').select('id,code,name,department_id').eq('active', true),
          supabase.from('installation_imported_work_orders').select('wo_id,team_id,status,work_date').eq('status', 'COMPLETED').gte('work_date', monthStart).lte('work_date', today),
          supabase.from('installation_departments').select('id,code,name').eq('active', true)
        ])
        if (rosterResult.error) throw rosterResult.error
        if (ordersResult.error) throw ordersResult.error
        if (departmentResult.error) throw departmentResult.error
        const roster = new Map((rosterResult.data ?? []).map(team => [team.id, team]))
        const departments = new Map((departmentResult.data ?? []).map(dept => [dept.id, dept]))
        const seenByTeam = new Map<string, Set<string>>()
        const totalsByTeam = new Map<string, number>()
        for (const row of ordersResult.data ?? []) {
          const wo = String(row.wo_id ?? '').trim().toUpperCase()
          if (!wo || !row.team_id || !roster.has(row.team_id)) continue
          const seen = seenByTeam.get(row.team_id) ?? new Set<string>()
          if (seen.has(wo)) continue
          seen.add(wo)
          seenByTeam.set(row.team_id, seen)
          totalsByTeam.set(row.team_id, (totalsByTeam.get(row.team_id) ?? 0) + 1)
        }
        const bestByDepartment = new Map<string, { team: typeof rosterResult.data[number]; completed: number }>()
        for (const [teamId, completedCount] of totalsByTeam) {
          const team = roster.get(teamId)
          if (!team?.department_id) continue
          const current = bestByDepartment.get(team.department_id)
          if (!current || completedCount > current.completed || (completedCount === current.completed && team.code.localeCompare(current.team.code) < 0)) {
            bestByDepartment.set(team.department_id, { team, completed: completedCount })
          }
        }
        const winners = [...bestByDepartment.entries()].flatMap(([departmentId, winner]) => {
          const department = departments.get(departmentId)
          return department ? [{ code:winner.team.code, name:winner.team.name, completed:winner.completed, departmentCode:department.code, departmentName:department.name }] : []
        }).sort((a,b) => a.departmentName.localeCompare(b.departmentName))
        setTopTeams(winners)
        if (daily.error) throw daily.error
        if (teams.error) throw teams.error
        if (completed.error) throw completed.error

        const records = (daily.data ?? []) as DailyCount[]
        const wtd = records
          .filter(row => row.work_date >= weekStart && row.work_date <= today)
          .reduce((sum, row) => sum + Number(row.daily_count || 0), 0)
        const mtd = records
          .filter(row => row.work_date >= monthStart && row.work_date <= today)
          .reduce((sum, row) => sum + Number(row.daily_count || 0), 0)

        const dayBuckets = Array.from({ length: 7 }, (_, index) => {
          const date = new Date()
          date.setDate(date.getDate() - (6 - index))
          const key = localISO(date)
          return {
            key,
            label: date.toLocaleDateString(undefined, { weekday: 'short' }),
            count: records
              .filter(row => row.work_date === key)
              .reduce((sum, row) => sum + Number(row.daily_count || 0), 0)
          }
        })

        if (cancelled) return

        setStats({
          files: files.count ?? 0,
          people: people.count ?? 0,
          assignments: assignments.count ?? 0,
          activeTeams: teams.count ?? 0,
          wtd,
          mtd,
          completedInstalled: completed.count ?? 0
        })
        setRecent((recentFiles.data ?? []) as FileRow[])
        setDays(dayBuckets)

        if (isOwner) {
          const latest = await supabase
            .from('audit_logs')
            .select('id,action,detail,created_at,profiles(email)')
            .order('created_at', { ascending: false })
            .limit(6)

          if (!cancelled) setFeed((latest.data ?? []) as ActivityRow[])
        }
      } catch (error) {
        if (!cancelled) {
          setLoadError(
            error instanceof Error
              ? error.message
              : 'Some dashboard information could not be loaded.'
          )
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    void loadOverview()
    const refreshId = window.setInterval(() => { void loadOverview() }, 30000)
    return () => { cancelled = true; window.clearInterval(refreshId) }
  }, [isOwner])

  const name = displayName(profile?.full_name, profile?.email)
  const today = new Date().toLocaleDateString(undefined, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric'
  })
  const maxDay = Math.max(1, ...days.map(day => day.count))

  return (
    <section className="ops-overview">
      <style>{`.ops-department-awards{margin:1rem 0 1.5rem;padding:1.35rem;border:1px solid #d5dfeb;border-radius:20px;background:linear-gradient(135deg,#fff,#f1f6fb);box-shadow:0 12px 28px rgba(30,60,90,.07)}.ops-awards-heading{display:flex;justify-content:space-between;align-items:center;gap:1rem;margin-bottom:1rem}.ops-awards-heading>div>span{font-size:.68rem;font-weight:800;letter-spacing:.16em;color:#9b762e}.ops-awards-heading h2{margin:.25rem 0;color:#183a31}.ops-awards-heading p{margin:0;color:#64748b}.ops-award-period{font-size:.68rem;font-weight:800;letter-spacing:.12em;color:#315c4b}.ops-department-award-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:.85rem}.ops-department-award{padding:1rem;border-radius:15px;border:1px solid #d6dfeb;background:#fff;min-width:0}.ops-dept-label{font-size:.68rem;text-transform:uppercase;letter-spacing:.1em;font-weight:800;color:#9b762e}.ops-department-award h3{margin:.5rem 0 .15rem;font-size:1.25rem;color:#173b30;overflow-wrap:anywhere}.ops-department-award p{margin:0;color:#64748b;font-size:.82rem}.ops-dept-score{font-size:2rem;font-weight:900;color:#245b45;margin:.9rem 0 .65rem}.ops-dept-score small{display:block;font-size:.58rem;letter-spacing:.1em;color:#64748b}.ops-department-award button{background:#173b30!important;color:#fff!important;border:0!important;font-weight:700}@media(max-width:650px){.ops-awards-heading{align-items:flex-start;flex-direction:column}}`}</style>
      <div className="ops-overview-heading">
        <div>
          <span className="ops-eyebrow">OPERATIONS CENTER</span>
          <h1>Good day, {name}.</h1>
          <p>{today} <span className="ops-heading-separator">·</span> Your workspace at a glance.</p>
        </div>
      </div>

      {loadError && <div className="notice error">{loadError}</div>}

      <div className="ops-overview-hero">
        <div className="ops-hero-copy">
          <span className="ops-eyebrow">INSTALLATION PERFORMANCE</span>
          <h2>Keep every team in sync.</h2>
          <p>Review daily installation counts and track team performance throughout the month.</p>
          <div className="ops-hero-actions">
            <Link className="btn primary" to="/tally">Open installation tally ↗</Link>
            <Link className="btn" to="/schedule">View schedule</Link>
          </div>
        </div>
        <img className="ops-hero-logo" src={`${import.meta.env.BASE_URL}AHBA%20LOGO%20TRANSPARENT.png`} alt="AHBA Development" />
      </div>

      <section className="ops-department-awards">
        <div className="ops-awards-heading"><div><span>MONTHLY TEAM RECOGNITION</span><h2>Department champions</h2><p>Leading team in each department · {new Date().toLocaleDateString(undefined,{month:'long',year:'numeric'})}</p></div><span className="ops-award-period">MONTH TO DATE</span></div>
        {loading && topTeams.length === 0 ? <p>Calculating department leaders…</p> : topTeams.length === 0 ? <p>No completed work orders recorded for active departments this month.</p> :
          <div className="ops-department-award-grid">{topTeams.map(team => <article className="ops-department-award" key={team.departmentCode}>
            <div className="ops-dept-label">{team.departmentName} · {team.departmentCode}</div><h3>{team.code}</h3><p>{team.name}</p>
            <div className="ops-dept-score">{team.completed.toLocaleString()}<small>COMPLETED WORK ORDERS</small></div>
            <button className="btn" type="button" onClick={() => {
              const p = window.open('', '_blank', 'width=900,height=1100'); if (!p) return
              const period = new Date().toLocaleDateString(undefined,{month:'long',year:'numeric'}).toUpperCase()
              const safe = (value:string) => value.replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char] ?? char))
              const doc = \`<!doctype html><html><head><title>AHBA Graffiti Champion Award</title><style>
@page{size:A4 portrait;margin:0}
*{box-sizing:border-box}
html,body{margin:0;width:210mm;height:297mm}
body{background:#101113;color:#fff;font-family:Arial,Helvetica,sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.poster{position:relative;width:210mm;height:297mm;overflow:hidden;padding:13mm;background:radial-gradient(ellipse at 12% 8%,#2a5c43 0,transparent 28%),radial-gradient(ellipse at 92% 24%,#164c63 0,transparent 25%),radial-gradient(ellipse at 80% 90%,#5a3216 0,transparent 27%),linear-gradient(145deg,#17191b,#090a0b 55%,#1b2420)}
.poster:before{content:"";position:absolute;inset:0;opacity:.2;background-image:repeating-linear-gradient(0deg,transparent 0 5px,#fff 6px,transparent 7px),repeating-linear-gradient(90deg,transparent 0 8px,#fff 9px,transparent 10px);pointer-events:none}
.splatter{position:absolute;inset:-15mm;pointer-events:none;opacity:.95;background:radial-gradient(circle at 4% 10%,#d5ff00 0 2px,transparent 3px),radial-gradient(circle at 8% 17%,#d5ff00 0 5px,transparent 6px),radial-gradient(circle at 95% 13%,#ff4d28 0 4px,transparent 5px),radial-gradient(circle at 91% 20%,#ff4d28 0 2px,transparent 3px),radial-gradient(circle at 8% 85%,#1bd6b2 0 4px,transparent 5px),radial-gradient(circle at 93% 83%,#e9c34a 0 5px,transparent 6px),radial-gradient(circle at 88% 90%,#e9c34a 0 2px,transparent 3px)}
.frame{position:absolute;inset:7mm;border:3mm solid #d5ff00;outline:1.2mm solid #f7f2e8;outline-offset:-5mm;box-shadow:0 0 0 2mm #101113,0 0 0 3mm #ff4d28;transform:rotate(-.5deg)}
.frame:after{content:"";position:absolute;inset:3mm;border:1mm dashed rgba(255,255,255,.65)}
.content{position:relative;z-index:2;height:100%;display:flex;flex-direction:column;align-items:center;text-align:center;padding:9mm 7mm}
.brand{font-size:11pt;letter-spacing:5px;font-weight:900;color:#d5ff00;text-shadow:3px 3px #111}
.tag{margin-top:5mm;background:#ff4d28;color:#fff;padding:3mm 8mm;font-size:10pt;font-weight:900;letter-spacing:3px;transform:rotate(-3deg);box-shadow:5px 5px 0 #d5ff00}
h1{margin:9mm 0 0;font-size:35pt;line-height:.88;font-weight:1000;letter-spacing:-2px;text-transform:uppercase;color:#fff;text-shadow:4px 4px 0 #ff4d28,8px 8px 0 #0b6b50,-2px -2px 0 #111}
.sub{margin-top:4mm;font-size:12pt;letter-spacing:4px;font-weight:900;color:#d5ff00}
.paintline{width:80%;height:3mm;margin:7mm 0;background:linear-gradient(90deg,transparent,#ff4d28 12%,#d5ff00 50%,#16c9a3 88%,transparent);transform:rotate(-2deg)}
.department{font-size:14pt;font-weight:900;letter-spacing:3px;text-transform:uppercase;color:#f8f1df}
.winner{margin-top:5mm;font-size:27pt;line-height:1;font-weight:1000;text-transform:uppercase;color:#fff;text-shadow:3px 3px 0 #0b6b50,6px 6px 0 #ff4d28}
.team{margin-top:4mm;font-size:13pt;font-weight:800;color:#d5ff00;letter-spacing:2px}
.score{margin-top:10mm;padding:6mm 13mm;border:2mm solid #d5ff00;background:rgba(0,0,0,.65);transform:rotate(-2deg);box-shadow:7px 7px 0 #ff4d28}
.score strong{display:block;font-size:43pt;line-height:1;color:#fff;text-shadow:3px 3px #0b6b50}
.score span{display:block;margin-top:2mm;font-size:10pt;letter-spacing:3px;font-weight:900;color:#d5ff00}
.period{margin-top:9mm;font-size:12pt;font-weight:900;letter-spacing:2px;color:#fff}
.message{margin-top:auto;max-width:145mm;font-size:12pt;line-height:1.5;font-weight:700;color:#f4eee0}
.signature{margin-top:7mm;width:75%;border-top:1px solid rgba(255,255,255,.65);padding-top:3mm;font-size:9pt;letter-spacing:3px;color:#d5ff00;font-weight:900}
.sticker{position:absolute;z-index:3;font-size:12pt;font-weight:1000;letter-spacing:2px;padding:2mm 4mm;border:1mm solid #fff;transform:rotate(9deg);color:#111;background:#d5ff00}
.sticker.one{top:42mm;left:10mm}.sticker.two{right:10mm;bottom:37mm;background:#ff4d28;color:#fff;transform:rotate(-8deg)}
@media print{body{margin:0}.poster{break-after:avoid}}
</style></head><body><main class="poster"><div class="splatter"></div><div class="frame"></div><div class="sticker one">TOP CREW</div><div class="sticker two">NO LIMITS</div><section class="content"><div class="brand">AHBA • PERFORMANCE CULTURE</div><div class="tag">MONTHLY DEPARTMENT AWARD</div><h1>Graffiti<br>Champion</h1><div class="sub">EXCELLENCE IN ACTION</div><div class="paintline"></div><div class="department">\${safe(team.departmentName || team.departmentCode || 'DEPARTMENT')}</div><div class="winner">\${safe(team.name)}</div><div class="team">\${safe(team.code)}</div><div class="score"><strong>\${team.completed.toLocaleString()}</strong><span>COMPLETED WORK ORDERS</span></div><div class="period">\${safe(period)}</div><p class="message">Big effort. Real impact. This team set the pace and raised the standard. Keep making your mark.</p><div class="signature">RECOGNITION • TEAMWORK • RESULTS</div></section></main><script>window.onload=()=>window.print()</script></body></html>\`
              p.document.write(doc); p.document.close()
            }}>Print department poster ↗</button>
          </article>)}</div>}
      </section>
      <div className="ops-section-heading">
        <div>
          <h2>Performance snapshot</h2>
          <p>Current reporting period · {new Date().toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}</p>
        </div>
        <Link to="/tally" className="ops-text-link">View full report →</Link>
      </div>

      <div className="ops-overview-stats">
        <StatCard label="Completed installed" value={stats.completedInstalled} note="Completed work orders · current month" symbol="✓" />
        <StatCard label="Days left this month" value={Math.max(0, new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0).getDate() - new Date().getDate())} note="Until month-end" symbol="◷" />
        <StatCard label="Week-to-date" value={stats.wtd} note="All teams · Monday to today" symbol="↗" />
        <StatCard label="Month-to-date" value={stats.mtd} note="All teams · this month" symbol="▥" />
        <StatCard label="Active teams" value={stats.activeTeams} note="Across all departments" symbol="◈" />
        <StatCard label="Active employees" value={stats.people} note="Enabled employee accounts" symbol="♙" />
      </div>

      <div className="ops-overview-columns">
        <article className="ops-panel ops-trend-panel">
          <div className="ops-panel-heading">
            <div>
              <h2>Daily installation activity</h2>
              <p>Last 7 days · all departments</p>
            </div>
            <span className="ops-mini-badge">DAILY</span>
          </div>

          {loading ? (
            <div className="ops-loading">Loading performance…</div>
          ) : (
            <div className="ops-chart">
              {days.map(day => (
                <div className="ops-chart-column" key={day.key}>
                  <strong>{day.count.toLocaleString()}</strong>
                  <div className="ops-chart-track">
                    <span
                      style={{
                        height: `${day.count === 0 ? 3 : Math.max(8, (day.count / maxDay) * 100)}%`
                      }}
                    />
                  </div>
                  <span className="ops-chart-label">{day.label}</span>
                </div>
              ))}
            </div>
          )}
          <div className="ops-chart-footnote">Counts are calculated from saved daily team records.</div>
        </article>

        <article className="ops-panel ops-shortcuts-panel">
          <div className="ops-panel-heading">
            <div>
              <h2>Quick access</h2>
              <p>Common workspace tasks</p>
            </div>
          </div>

          <Link className="ops-shortcut" to="/tally">
            <span className="ops-shortcut-icon">▥</span>
            <span><strong>Installation tally</strong><small>Enter daily counts and review WTD/MTD</small></span>
            <b>→</b>
          </Link>
          <Link className="ops-shortcut" to="/schedule">
            <span className="ops-shortcut-icon">▦</span>
            <span><strong>Team schedule</strong><small>Check the current roster and assignments</small></span>
            <b>→</b>
          </Link>
          <Link className="ops-shortcut" to="/teams">
            <span className="ops-shortcut-icon">♧</span>
            <span><strong>Team settings</strong><small>Manage departments and active teams</small></span>
            <b>→</b>
          </Link>
          <Link className="ops-shortcut" to="/files">
            <span className="ops-shortcut-icon">▱</span>
            <span><strong>Files & resources</strong><small>Open shared company files</small></span>
            <b>→</b>
          </Link>
        </article>
      </div>

      <Announcements canPost />

      {isOwner && (
        <div className="ops-panel">
          <div className="ops-panel-heading">
            <div>
              <h2>Recent workspace activity</h2>
              <p>Latest recorded actions</p>
            </div>
            <Link to="/activity" className="ops-text-link">Full activity log →</Link>
          </div>
          {feed.length === 0 ? (
            <p className="muted">No recent activity to show.</p>
          ) : (
            <div className="ops-activity-list">
              {feed.map(row => (
                <div className="ops-activity-row" key={row.id}>
                  <span className={`dot ${actionKind(row.action)}`} />
                  <div>
                    <strong>{row.profiles?.email ?? 'Workspace member'}</strong>
                    <span>{actionLabel(row.action)} · {detailText(row.detail)}</span>
                  </div>
                  <time>{new Date(row.created_at).toLocaleString()}</time>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="ops-overview-columns ops-lower-columns">
        <article className="ops-panel">
          <div className="ops-panel-heading">
            <div>
              <h2>Workspace resources</h2>
              <p>Content and collaboration overview</p>
            </div>
          </div>
          <div className="ops-resource-metrics">
            <div><span>Shared files</span><strong>{stats.files.toLocaleString()}</strong></div>
            <div><span>File assignments</span><strong>{stats.assignments.toLocaleString()}</strong></div>
          </div>
          <Link className="ops-text-link" to="/files">Browse shared files →</Link>
        </article>

        <article className="ops-panel">
          <div className="ops-panel-heading">
            <div>
              <h2>Recently added files</h2>
              <p>Latest shared resources</p>
            </div>
          </div>
          {recent.length === 0 ? (
            <p className="muted">No files have been added yet.</p>
          ) : (
            <div className="ops-recent-files">
              {recent.map(file => (
                <Link
                  className="ops-recent-file"
                  key={file.id}
                  to={file.kind === 'gsheet' ? `/file/${file.id}` : '/files'}
                >
                  <span className="ops-file-icon">▤</span>
                  <span><strong>{file.title}</strong><small>{file.month_label ?? file.kind}</small></span>
                  <b>→</b>
                </Link>
              ))}
            </div>
          )}
        </article>
      </div>

      {isOwner && (
        <div className="ops-footer-actions">
          <Link className="btn" to="/people">Manage people</Link>
          <Link className="btn" to="/design">Customize dashboard</Link>
        </div>
      )}
    </section>
  )
}
