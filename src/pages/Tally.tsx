
import { useCallback, useEffect, useMemo, useState } from 'react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../lib/auth'
import * as XLSX from 'xlsx'
import ExcelJS from 'exceljs'
import { jsPDF } from 'jspdf'

type Department = {
  id: string
  code: string
  name: string
  active: boolean
}

type Team = {
  id: string
  department_id: string
  code: string
  name: string
  active: boolean
}

type QADailyRow = { report_date:string; team_code:string; source_team_label:string; attendance_status:string|null; jo_loaded:number; jo_visited:number; reported_total_visited:number }
type QAMonthlyRow = { id:string; report_month:string; team_code:string; source_team_label:string; jo_loaded:number; jo_visited:number; report_total_visited:number|null; discrepancy_note:string|null }

type RosterRow = { team?: string | null; code?: string | null; team_code?: string | null; jo_mob?: string | null }

type ImportPreviewRow = {
  date: string
  teamCode: string
  teamName: string
  teamId: string
  count: number
}

type ImportPreview = {
  // Individual rows are retained for status breakdown and duplicate protection.
  fileName: string
  rows: ImportPreviewRow[]
  completedRows: number
  ignoredRows: number
  duplicateRows: number
  unmatched: Array<{ teamCode: string; count: number }>
  workOrders: Array<{ wo_id: string; work_date: string; team_id: string; department_id: string; team_assigned_raw: string; status: 'COMPLETED' | 'INCOMPLETE' | 'CANCELED' | 'OTHER'; team_remarks: string; source_file: string; raw_row: Record<string, unknown> }>
}

const getCurrentMonth = () => {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}

const addDays = (dateString: string, amount: number) => {
  const date = new Date(`${dateString}T12:00:00`)
  date.setDate(date.getDate() + amount)
  return formatDate(date)
}

const getMonthDates = (month: string) => {
  const [year, monthNumber] = month.split('-').map(Number)
  const days = new Date(year, monthNumber, 0).getDate()

  return Array.from({ length: days }, (_, index) =>
    `${month}-${String(index + 1).padStart(2, '0')}`
  )
}

type MonthWeekRange = { start: string; end: string; dayCount: number }

const getMonthWeekRanges = (month: string): MonthWeekRange[] => {
  const monthDates = getMonthDates(month)
  const ranges: MonthWeekRange[] = []
  let index = 0

  // If a month begins on Sunday, attach that single Sunday to the
  // following Monday–Sunday week instead of showing a one-day first week.
  if (monthDates.length > 1) {
    const [year, monthNumber, day] = monthDates[0].split('-').map(Number)
    if (new Date(year, monthNumber - 1, day).getDay() === 0) index = 0
  }

  while (index < monthDates.length) {
    const start = monthDates[index]
    const [year, monthNumber, day] = start.split('-').map(Number)
    const weekday = new Date(year, monthNumber - 1, day).getDay()
    const daysUntilSunday = weekday === 0 ? 0 : 7 - weekday
    let endIndex = Math.min(index + daysUntilSunday, monthDates.length - 1)

    // Merge an opening Sunday with the following full calendar week.
    if (index === 0 && weekday === 0 && monthDates.length > 1) {
      const nextMonday = 1
      const [ny, nm, nd] = monthDates[nextMonday].split('-').map(Number)
      const nextWeekday = new Date(ny, nm - 1, nd).getDay()
      endIndex = Math.min(nextMonday + (nextWeekday === 0 ? 0 : 7 - nextWeekday), monthDates.length - 1)
    }

    ranges.push({ start, end: monthDates[endIndex], dayCount: endIndex - index + 1 })
    index = endIndex + 1
  }
  return ranges
}

type TallyOverrideRow = { team_id: string; work_date: string; manual_count: number }

type ImportedWorkOrderRow = { work_date: string; team_id: string | null; department_id: string | null; status: string; wo_id: string }

async function fetchImportedWorkOrders(start: string, end: string): Promise<ImportedWorkOrderRow[]> {
  const pageSize = 1000
  const allRows: ImportedWorkOrderRow[] = []
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await supabase
      .from('installation_imported_work_orders')
      .select('work_date,team_id,department_id,status,wo_id')
      .gte('work_date', start)
      .lte('work_date', end)
      .order('wo_id')
      .range(offset, offset + pageSize - 1)
    if (error) throw error
    const page = (data ?? []) as ImportedWorkOrderRow[]
    allRows.push(...page)
    if (page.length < pageSize) return allRows
  }
}

const formatDate = (date: Date) => {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}


export default function Tally() {
  const { profile } = useAuth()

  const [isCoordinator, setIsCoordinator] = useState(false)
  useEffect(() => {
    let live = true
    if (!profile?.active || !profile.id) { setIsCoordinator(false); return }
    supabase.from('project_coordinator_access').select('user_id').eq('user_id', profile.id).eq('active', true).maybeSingle()
      .then(({ data }) => { if (live) setIsCoordinator(!!data) })
    return () => { live = false }
  }, [profile?.id, profile?.active])

  // Owners, Editors, HR, and the dedicated Project Coordinator can manage tally operations.
  const canEdit = profile?.active === true &&
    (profile.role === 'owner' || profile.role === 'editor' || profile.role === 'hr' || isCoordinator)

  const [departments, setDepartments] = useState<Department[]>([])
  const [myTeamCodes, setMyTeamCodes] = useState<string[]>([])
  const [expandedTeams, setExpandedTeams] = useState<Record<string, boolean>>({})
  const [teams, setTeams] = useState<Team[]>([])
  const [departmentId, setDepartmentId] = useState('')
  const selectedDepartmentCode = departments.find(item => item.id === departmentId)?.code ?? ''
  const [qaRows, setQaRows] = useState<QAMonthlyRow[]>([])
  const [qaLoading, setQaLoading] = useState(false)
  const [qaDailyRows, setQaDailyRows] = useState<QADailyRow[]>([])
  const [qaDailyLoading, setQaDailyLoading] = useState(false)
  const [qaError, setQaError] = useState('')
  const [qaWeekOffset, setQaWeekOffset] = useState(0)
  const [month, setMonth] = useState(getCurrentMonth)
  useEffect(() => {
    let live = true
    setQaLoading(true)
    supabase.from('qa_monthly_reports').select('*')
      .gte('report_month', '2026-11-01').lte('report_month', '2026-12-01')
      .order('team_code')
      .then(({ data, error }) => {
        if (!live) return
        if (error) setQaError(error.message)
        else setQaRows((data ?? []) as QAMonthlyRow[])
        setQaLoading(false)
      })
    return () => { live = false }
  }, [])
  useEffect(() => {
    let live = true
    const [year, monthNumber] = month.split('-').map(Number)
    const lastDay = new Date(year, monthNumber, 0).getDate()
    setQaDailyLoading(true)
    supabase.from('qa_daily_reports').select('report_date,team_code,source_team_label,attendance_status,jo_loaded,jo_visited,reported_total_visited')
      .gte('report_date', `${month}-01`).lte('report_date', `${month}-${String(lastDay).padStart(2, '0')}`)
      .order('report_date').order('team_code')
      .then(({ data, error }) => {
        if (!live) return
        if (error) setQaError(error.message)
        else setQaDailyRows((data ?? []) as QADailyRow[])
        setQaDailyLoading(false)
      })
    return () => { live = false }
  }, [month])
  const [weekOffset, setWeekOffset] = useState(() => {
    const today = formatDate(new Date())
    return getMonthWeekRanges(getCurrentMonth()).findIndex(range => today >= range.start && today <= range.end)
  })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [importPreview, setImportPreview] = useState<ImportPreview | null>(null)
  const [importing, setImporting] = useState(false)
  const [importedLoads, setImportedLoads] = useState<Array<{work_date:string; team_id:string|null; department_id:string|null; status:string; wo_id:string}>>([])
  const [loadBreakdownError, setLoadBreakdownError] = useState('')
  const [tallyView, setTallyView] = useState<'wtd-mtd' | 'total-loads'>('wtd-mtd')
  const [totalLoadsSearch, setTotalLoadsSearch] = useState('')
  const [totalLoadsMinimized, setTotalLoadsMinimized] = useState(false)
  const [totalLoadsSort, setTotalLoadsSort] = useState<'' | 'high-low' | 'low-high'>('')
  const [quotaOpen, setQuotaOpen] = useState(false)
  const [quotaSort, setQuotaSort] = useState<'' | 'high-low' | 'low-high'>('')
  const [hoveredQuotaPreview, setHoveredQuotaPreview] = useState<string | null>(null)
  const [selectedQuotaTeamId, setSelectedQuotaTeamId] = useState<string | null>(null)
  const [quotaTargets, setQuotaTargets] = useState<Record<string, number>>({})
  const [scheduledDays, setScheduledDays] = useState<Record<string, number>>({})
  const [scheduledDayDates, setScheduledDayDates] = useState<Record<string, string[]>>({})
  const [hoveredScheduledPreview, setHoveredScheduledPreview] = useState<string | null>(null)
  const [quotaDraft, setQuotaDraft] = useState<number>(50)
  const [quotaEditMode, setQuotaEditMode] = useState(false)
  const [savingQuota, setSavingQuota] = useState(false)
  const [exportDialogOpen, setExportDialogOpen] = useState(false)
  const [exportDepartmentId, setExportDepartmentId] = useState('')
  const [tallyOverrides, setTallyOverrides] = useState<Record<string, number>>({})
  const [editMode, setEditMode] = useState(false)
  const [editDraft, setEditDraft] = useState<Record<string, number>>({})
  const [savingEdits, setSavingEdits] = useState(false)

  useEffect(() => {
    if (canEdit || !profile?.id) return
    let cancelled = false
    supabase.rpc('my_roster').then(({ data, error }) => {
      if (cancelled || error) return
      const rows = (data ?? []) as RosterRow[]
      setMyTeamCodes([...new Set(rows.flatMap(row => [row.code, row.team_code, row.team]).map(value => value?.trim()).filter((code): code is string => Boolean(code)))])
    })
    return () => { cancelled = true }
  }, [canEdit, profile?.id])

  const monthDates = useMemo(() => getMonthDates(month), [month])
  const monthStart = `${month}-01`
  const monthEnd = monthDates[monthDates.length - 1]
  // Calendar weeks are Monday–Sunday. At month boundaries, show only
  // dates belonging to the selected month so MTD never crosses months.
  const monthWeekRanges = useMemo(() => getMonthWeekRanges(month), [month])
  const selectedWeek = monthWeekRanges[Math.min(Math.max(weekOffset, 0), monthWeekRanges.length - 1)]
  const weekStart = selectedWeek.start
  const weekEnd = selectedWeek.end
  const dates = useMemo(
    () => Array.from({ length: selectedWeek.dayCount }, (_, index) => addDays(weekStart, index)),
    [selectedWeek.dayCount, weekStart]
  )
  const nowDate = formatDate(new Date())
  const reportDate = nowDate < weekStart ? weekStart : nowDate > weekEnd ? weekEnd : nowDate
  // Imported records and every displayed date are scoped to the selected month.
  const importedStart = monthStart
  const importedEnd = monthEnd

  const activeTeams = useMemo(
    () =>
      teams
        .filter(team => team.active && team.department_id === departmentId)
        .sort((a, b) => a.code.localeCompare(b.code)),
    [teams, departmentId, canEdit, myTeamCodes]
  )

  // Load monthly schedule counts independently from the weekly tally board.
  // Changing weeks or departments must never reread every Google Sheets tab.
  useEffect(() => {
    let cancelled = false
    const loadMonthlyScheduledDays = async () => {
      try {
        const [selectedYear, selectedMonth] = month.split('-').map(Number)
        const monthNames = ['January','February','March','April','May','June','July','August','September','October','November','December']
        const selectedMonthName = monthNames[selectedMonth - 1]
        const scheduledDateKeys = new Set<string>()
        const { data: scheduleFiles, error: scheduleFilesError } = await supabase
          .from('files')
          .select('id,title,month_label')
          .eq('kind', 'gsheet')
          .order('created_at', { ascending: false })
        if (scheduleFilesError) throw scheduleFilesError
        const fileRows = (scheduleFiles ?? []) as Array<{id:string;title:string;month_label:string|null}>
        const normalizedMonthLabel = (selectedMonthName + ' ' + selectedYear).toUpperCase()
        const scheduleFile =
          fileRows.find(file => file.month_label?.trim().toUpperCase() === normalizedMonthLabel) ??
          fileRows.find(file => file.title?.trim().toUpperCase() === selectedMonthName.toUpperCase()) ??
          fileRows.find(file => file.title?.toUpperCase().includes(selectedMonthName.toUpperCase()) && file.title?.includes(String(selectedYear)))

        const { data: monthlyTeams, error: monthlyTeamsError } = await supabase
          .from('installation_teams')
          .select('id,department_id,code,name,active')
        if (monthlyTeamsError) throw monthlyTeamsError
        const { data: monthlyDepartments, error: monthlyDepartmentsError } = await supabase
          .from('installation_departments')
          .select('id,code,name,active')
        if (monthlyDepartmentsError) throw monthlyDepartmentsError
        const teamByNormalizedCode = new Map<string, Team>()
        const normalizeTeamCode = (value: string) => {
          const compact = value.trim().toUpperCase().replace(/\s+/g, '')
          const omt = compact.match(/^AHBA_OMT0*(\d+)$/)
          if (omt) return 'AHBA_OMT' + omt[1].padStart(3, '0')
          // Historical spreadsheet code AHBA_NI maps to the current SLI roster.
          const ni = compact.match(/^AHBA_NI0*(\d+)$/)
          if (ni) return 'AHBA_SLI' + ni[1].padStart(3, '0')
          return compact
        }
        ;((monthlyTeams ?? []) as Team[]).forEach(team => teamByNormalizedCode.set(normalizeTeamCode(team.code), team))
  
        const invokeReadSheet = async (body: { fileId: string; tab?: string }) => {
          let lastFailure: unknown = null
          for (let attempt = 0; attempt < 3; attempt += 1) {
            const { data, error } = await supabase.functions.invoke('read-sheet', { body })
            if (!error && data && !data.error) return data
            lastFailure = new Error(data?.error || error?.message || 'Could not read the schedule spreadsheet.')
            const status = (error as any)?.context?.status
            // Edge Functions can occasionally return a transient 502 during a cold start.
            // Retry server/network failures, but do not repeat authorization or missing-file errors.
            if (attempt < 2 && (!status || status >= 500)) {
              await new Promise(resolve => window.setTimeout(resolve, 700 * (attempt + 1)))
              continue
            }
            break
          }
          throw lastFailure instanceof Error ? lastFailure : new Error('Could not read the schedule spreadsheet after 3 attempts.')
        }
  
        if (scheduleFile) {
          const firstSheet = await invokeReadSheet({ fileId: scheduleFile.id })
  
          const tabs = (firstSheet.tabs ?? []) as string[]
          const dailyTabs = tabs.filter(tab => {
            const match = tab.trim().match(/^([A-Z]{3})\s+(\d{1,2})$/i)
            if (!match || match[1].toUpperCase() !== selectedMonthName.slice(0, 3).toUpperCase()) return false
            const day = Number(match[2])
            return Number.isInteger(day) && day >= 1 && day <= new Date(selectedYear, selectedMonth, 0).getDate()
          })
  
          const eligibleSections = new Set(['TEAMSLR2MANTEAM', 'TEAMSLROMT', 'NAPAUDITTEAM', 'CIELONEWINSTALL'])
          const processDailyTab = (tabName: string, rawRows: unknown[]) => {
            const tabMatch = tabName.trim().match(/^([A-Z]{3})\s+(\d{1,2})$/i)
            if (!tabMatch) return
            const day = Number(tabMatch[2])
            const dateKey = String(selectedYear) + '-' + String(selectedMonth).padStart(2, '0') + '-' + String(day).padStart(2, '0')
            let section = ''
  
            ;(rawRows ?? []).forEach(rawRow => {
              const cells = (Array.isArray(rawRow) ? rawRow : []).map(value => String(value ?? '').trim())
              const headingCell = cells.slice(0, 3).find(Boolean)
              if (headingCell) {
                const heading = headingCell.toUpperCase().replace(/[^A-Z0-9]/g, '')
                if (heading.startsWith('TEAMSLR2MANTEAM')) section = 'TEAMSLR2MANTEAM'
                else if (heading.startsWith('TEAMSLROMT')) section = 'TEAMSLROMT'
                else if (heading.startsWith('NAPAUDITTEAM')) section = 'NAPAUDITTEAM'
                else if (heading.startsWith('CIELONEWINSTALL')) section = 'CIELONEWINSTALL'
                else if (heading.startsWith('CODINGRESTDAY')) section = 'CODINGRESTDAY'
                else if (['RESERVED','ADVANCETEAM','OFFICE','BACKEND','QA'].includes(heading)) section = heading
              }
  
              if (!eligibleSections.has(section)) return
              const sheetTeamCode = cells[3] ?? ''
              if (!sheetTeamCode) return
              // OMT daily tabs schedule by team code alone (the technician
              // cells are often intentionally blank). Other sections need an
              // assigned driver/technician so empty placeholders are excluded.
              if (section !== 'TEAMSLROMT' && !cells.slice(4, 7).some(Boolean)) return
              const team = teamByNormalizedCode.get(normalizeTeamCode(sheetTeamCode))
              if (team) scheduledDateKeys.add(team.id + '|' + dateKey)
            })
          }
  
          if (firstSheet.tab && dailyTabs.includes(firstSheet.tab)) {
            processDailyTab(firstSheet.tab, firstSheet.rows ?? [])
          }
  
          const remainingTabs = dailyTabs.filter(tab => tab !== firstSheet.tab)
          const batchSize = 4
          for (let offset = 0; offset < remainingTabs.length; offset += batchSize) {
            const batch = remainingTabs.slice(offset, offset + batchSize)
            const results = await Promise.all(batch.map(async tab => {
              const data = await invokeReadSheet({ fileId: scheduleFile.id, tab })
              return { tab, rows: data.rows ?? [] }
            }))
            results.forEach(result => processDailyTab(result.tab, result.rows))
          }
        } else {
          // No registered spreadsheet for this month: retain the database
          // snapshot fallback for months that have not been registered yet.
          const { data: rosterData, error: rosterError } = await supabase
            .from('roster')
            .select('name,code,team')
          if (rosterError) throw rosterError
          const rosterByName = new Map<string, { code: string | null; team: string | null }>()
          ;((rosterData ?? []) as Array<{name:string;code:string|null;team:string|null}>).forEach(person => {
            const normalizedName = person.name?.trim().replace(/^\*+/, '').toUpperCase()
            if (normalizedName && !rosterByName.has(normalizedName)) {
              rosterByName.set(normalizedName, { code: person.code, team: person.team })
            }
          })
  
          const scheduleRows: Array<{tab:string;employee_team:string|null;employee_name:string|null}> = []
          const pageSize = 1000
          for (let offset = 0; ; offset += pageSize) {
            const { data, error } = await supabase
              .from('schedule_daily_assignments')
              .select('tab,employee_team,employee_name')
              .range(offset, offset + pageSize - 1)
            if (error) throw error
            const page = (data ?? []) as Array<{tab:string;employee_team:string|null;employee_name:string|null}>
            scheduleRows.push(...page)
            if (page.length < pageSize) break
          }
  
          const monthPrefix = monthNames[selectedMonth - 1].slice(0, 3).toUpperCase()
          const lastDay = new Date(selectedYear, selectedMonth, 0).getDate()
          scheduleRows.forEach(row => {
            const employeeName = row.employee_name?.trim().replace(/^\*+/, '').toUpperCase()
            const sectionCode = row.employee_team?.trim()
            const tabMatch = row.tab?.trim().match(/^([A-Z]{3})\s+(\d{1,2})$/i)
            if (!employeeName || !tabMatch || tabMatch[1].toUpperCase() !== monthPrefix) return
            const day = Number(tabMatch[2])
            if (!Number.isInteger(day) || day < 1 || day > lastDay) return
  
            let assignedTeam = sectionCode ? teamByNormalizedCode.get(normalizeTeamCode(sectionCode)) : undefined
            if (!assignedTeam) {
              const rosterPerson = rosterByName.get(employeeName)
              if (!rosterPerson?.code) return
              assignedTeam = teamByNormalizedCode.get(normalizeTeamCode(rosterPerson.code))
              if (!assignedTeam) return
              const rosterGroup = (rosterPerson.team ?? '').toUpperCase()
              const departmentCode = ((monthlyDepartments ?? []) as Department[]).find(dept => dept.id === assignedTeam?.department_id)?.code.toUpperCase() ?? ''
              if (departmentCode === 'SLI' && /SLR/.test(rosterGroup)) return
              if (departmentCode === 'SLR' && !/SLR/.test(rosterGroup)) return
              if (departmentCode === 'OMT' && !/OMT/.test(rosterGroup)) return
            }
            scheduledDateKeys.add(assignedTeam.id + '|' + month + '-' + String(day).padStart(2, '0'))
          })
        }
  
        const scheduledDaysByTeam: Record<string, number> = {}
        ;((monthlyTeams ?? []) as Team[]).forEach(team => {
          scheduledDaysByTeam[team.id] = [...scheduledDateKeys].filter(key => key.startsWith(team.id + '|')).length
        })
        const scheduledDatesByTeam: Record<string, string[]> = {}
        ;((monthlyTeams ?? []) as Team[]).forEach(team => {
          scheduledDatesByTeam[team.id] = [...scheduledDateKeys]
            .filter(key => key.startsWith(team.id + '|'))
            .map(key => key.slice(team.id.length + 1))
            .sort()
        })
        if (!cancelled) {
          setScheduledDays(scheduledDaysByTeam)
          setScheduledDayDates(scheduledDatesByTeam)
        }
  
  
      } catch (err) {
        if (!cancelled) {
          console.error('Could not load monthly scheduled days:', err)
          setError(err instanceof Error ? err.message : 'Could not load monthly scheduled days.')
        }
      }
    }
    void loadMonthlyScheduledDays()
    return () => { cancelled = true }
  }, [month])

  const loadBoard = useCallback(async () => {
    setLoading(true)
    setError('')
    setMessage('')

    try {
      const [departmentResult, teamResult] = await Promise.all([
        supabase
          .from('installation_departments')
          .select('id,code,name,active')
          .order('code'),
        supabase
          .from('installation_teams')
          .select('id,department_id,code,name,active')
          .order('code')
      ])

      if (departmentResult.error) throw departmentResult.error
      if (teamResult.error) throw teamResult.error

      const departmentRows = (departmentResult.data ?? []) as Department[]
      const teamRows = (teamResult.data ?? []) as Team[]

      setDepartments(departmentRows)
      setTeams(teamRows)

      const { data: quotaRows, error: quotaError } = await supabase
        .from('installation_team_monthly_quotas')
        .select('team_id,target_quota')
        .eq('quota_month', month)
      if (quotaError) throw quotaError
      const quotaMap: Record<string, number> = {}
      ;((quotaRows ?? []) as Array<{team_id:string;target_quota:number}>).forEach(row => {
        quotaMap[row.team_id] = Number(row.target_quota)
      })
      setQuotaTargets(quotaMap)
      setQuotaDraft(50)

      const selectedDepartment =
        departmentRows.find(
          item => item.id === departmentId && item.active
        ) ??
        departmentRows.find(
          item => item.code === 'SLI' && item.active
        ) ??
        departmentRows.find(item => item.active)

      if (!selectedDepartment) {
        setDepartmentId('')
        return
      }

      if (selectedDepartment.id !== departmentId) {
        setDepartmentId(selectedDepartment.id)
      }

      const teamIds = teamRows
        .filter(
          team =>
            team.active &&
            team.department_id === selectedDepartment.id
        )
        .map(team => team.id)

      if (teamIds.length === 0) {
        setImportedLoads([])
        return
      }

      try {
        setImportedLoads(await fetchImportedWorkOrders(importedStart, importedEnd))
        setLoadBreakdownError('')
      } catch (loadError) {
        const message = loadError instanceof Error ? loadError.message : 'Unknown database error'
        setImportedLoads([])
        setLoadBreakdownError(
          message.includes('installation_imported_work_orders')
            ? 'The imported-work-orders table is not available yet. Run the supplied Supabase SQL, then refresh.'
            : `Could not load imported status totals: ${message}`
        )
      }

      const { data: overrideRows, error: overrideError } = await supabase
        .from('installation_tally_overrides')
        .select('team_id,work_date,manual_count')
        .gte('work_date', importedStart)
        .lte('work_date', importedEnd)
      if (overrideError) throw overrideError
      const overrideMap: Record<string, number> = {}
      ;((overrideRows ?? []) as TallyOverrideRow[]).forEach(row => {
        overrideMap[`${row.team_id}|${row.work_date}`] = Number(row.manual_count)
      })
      setTallyOverrides(overrideMap)
      setEditMode(false)
      setEditDraft({})

    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not load the tally board.'
      )
    } finally {
      setLoading(false)
    }
  }, [departmentId, importedEnd, importedStart, month, monthEnd, monthStart])

  useEffect(() => {
    void loadBoard()
  }, [loadBoard])

  // Keep the selected month and reporting-week work orders fresh.
  useEffect(() => {
    const refreshImportedLoads = async () => {
      try {
        setImportedLoads(await fetchImportedWorkOrders(importedStart, importedEnd))
        setLoadBreakdownError('')
      } catch (loadError) {
        setLoadBreakdownError(loadError instanceof Error ? loadError.message : 'Could not refresh imported status totals.')
      }
    }
    const timer = window.setInterval(() => { void refreshImportedLoads() }, 30000)
    return () => window.clearInterval(timer)
  }, [importedEnd, importedStart])

  const getTeamQuota = (teamId: string) => quotaTargets[teamId] ?? 50

  async function saveQuotaTargets() {
    setSavingQuota(true)
    setError('')
    setMessage('')
    try {
      const target = Math.max(0, Math.floor(Number(quotaDraft) || 0))
      const rows = activeTeams.map(team => ({
        team_id: team.id,
        quota_month: month,
        target_quota: target,
        updated_by: profile?.id
      }))
      const { error: saveError } = await supabase
        .from('installation_team_monthly_quotas')
        .upsert(rows, { onConflict: 'team_id,quota_month' })
      if (saveError) throw saveError
      const next = { ...quotaTargets }
      rows.forEach(row => { next[row.team_id] = row.target_quota })
      setQuotaTargets(next)
      setQuotaDraft(target)
      setQuotaEditMode(false)
      setMessage(`Monthly quota of ${target} saved for all ${rows.length} active teams.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the monthly quota for all teams.')
    } finally {
      setSavingQuota(false)
    }
  }

  function changeWeek(offset: number) {
    let targetMonth = month
    let targetOffset = weekOffset + offset
    if (targetOffset < 0) {
      const [year, monthNumber] = month.split('-').map(Number)
      const previous = new Date(year, monthNumber - 2, 1)
      targetMonth = `${previous.getFullYear()}-${String(previous.getMonth() + 1).padStart(2, '0')}`
      targetOffset = getMonthWeekRanges(targetMonth).length - 1
    } else if (targetOffset >= monthWeekRanges.length) {
      const [year, monthNumber] = month.split('-').map(Number)
      const next = new Date(year, monthNumber, 1)
      targetMonth = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}`
      targetOffset = 0
    }
    setMonth(targetMonth)
    setWeekOffset(targetOffset)
  }

  function normalizeHeader(value: unknown) {
    return String(value ?? '').trim().toUpperCase().replace(/\s+/g, ' ')
  }
  function parseExcelDate(value: unknown): string | null {
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      return formatDate(value)
    }

    if (typeof value === 'number' && Number.isFinite(value)) {
      const parsed = XLSX.SSF.parse_date_code(value)
      if (parsed) {
        return `${parsed.y}-${String(parsed.m).padStart(2, '0')}-${String(parsed.d).padStart(2, '0')}`
      }
    }

    const raw = String(value ?? '').trim()
    if (!raw) return null
    const iso = raw.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/)
    if (iso) return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`

    const parsed = new Date(raw)
    if (!Number.isNaN(parsed.getTime())) return formatDate(parsed)
    return null
  }

  async function previewExcel(file: File | undefined) {
    setError('')
    setMessage('')
    setImportPreview(null)
    if (!file) return
    if (!canEdit) {
      setError('Only active Owners, Editors, HR, and authorized Project Coordinators can import completed installations.')
      return
    }

    try {
      const bytes = await file.arrayBuffer()
      const workbook = XLSX.read(bytes, { type: 'array', cellDates: true })
      const sheetName = workbook.SheetNames.find(name => /load history/i.test(name)) ?? workbook.SheetNames[0]
      if (!sheetName) throw new Error('The Excel workbook has no worksheets.')
      const sheet = workbook.Sheets[sheetName]
      const records = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '', raw: true })
      if (!records.length) throw new Error('The selected worksheet contains no data rows.')

      const headers = Object.keys(records[0]).map(normalizeHeader)
      const required = ['DATE', 'STATUS', 'TEAM ASSIGNED', 'WO ID']
      const missing = required.filter(header => !headers.includes(header))
      if (missing.length) throw new Error(`Missing required Excel column(s): ${missing.join(', ')}.`)

      const normalizeTeamCode = (value: unknown) =>
        String(value ?? '').trim().toUpperCase().replace(/\s+/g, '').replace(/[–—]/g, '-')
      const teamByCode = new Map<string, Team>()
      const teamAliases = new Map<string, Team[]>()
      const addAlias = (alias: string, team: Team) => {
        if (!alias) return
        const current = teamAliases.get(alias) ?? []
        if (!current.some(item => item.id === team.id)) current.push(team)
        teamAliases.set(alias, current)
      }
      teams.filter(team => team.active).forEach(team => {
        const code = normalizeTeamCode(team.code)
        teamByCode.set(code, team)
        addAlias(code, team)
        // Excel exports may use three-digit OMT codes while Supabase stores
        // the matching two-digit codes. Map each code to its own team.
        const omtCodeAliases: Record<string, string> = {
          AHBA_OMT001: 'AHBA_OMT01',
          AHBA_OMT002: 'AHBA_OMT02',
          AHBA_OMT003: 'AHBA_OMT03'
        }
        const aliasTarget = omtCodeAliases[code]
        if (aliasTarget) {
          const matchingTeam = teams.find(
            item => item.active && normalizeTeamCode(item.code) === aliasTarget
          )
          if (matchingTeam) addAlias(code, matchingTeam)
        }
        // Excel exports sometimes include a company prefix that isn't part of the configured team code.
        const stripped = code.replace(/^(AHBA_|A8_|AHBA-|A8-)/, '')
        if (stripped !== code) addAlias(stripped, team)
        addAlias(code.replace(/^(AHBA_|A8_|AHBA-|A8-)/, ''), team)
      })
      const grouped = new Map<string, ImportPreviewRow>()
      const workOrders: ImportPreview['workOrders'] = []
      const seenWorkOrders = new Set<string>()
      const unmatchedCounts = new Map<string, number>()
      let completedRows = 0
      let ignoredRows = 0
      let duplicateRows = 0

      for (const record of records) {
        const normalized: Record<string, unknown> = {}
        Object.entries(record).forEach(([key, value]) => {
          normalized[normalizeHeader(key)] = value
        })

        const status = String(normalized.STATUS ?? '').trim().toUpperCase()
        const isCompleted = status === 'COMPLETED'
        if (isCompleted) completedRows += 1
        else ignoredRows += 1

        const workOrder = String(normalized['WO ID'] ?? '').trim().toUpperCase()
        const date = parseExcelDate(normalized.DATE)
        const teamCode = String(normalized['TEAM ASSIGNED'] ?? '').trim().toUpperCase()

        if (workOrder && seenWorkOrders.has(workOrder)) {
          duplicateRows += 1
          continue
        }
        if (workOrder) seenWorkOrders.add(workOrder)

        if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
          ignoredRows += 1
          continue
        }
        const normalizedTeamCode = normalizeTeamCode(teamCode)
        let team = teamByCode.get(normalizedTeamCode)
        if (!team) {
          const strippedCode = normalizedTeamCode.replace(/^(AHBA_|A8_|AHBA-|A8-)/, '')
          const candidates = teamAliases.get(strippedCode) ?? []
          if (candidates.length === 1) team = candidates[0]
        }
        if (!team) {
          unmatchedCounts.set(teamCode || '(blank team)', (unmatchedCounts.get(teamCode || '(blank team)') ?? 0) + 1)
          continue
        }

        const key = `${team.id}|${date}`
        if (!isCompleted) {
          if (workOrder) workOrders.push({ wo_id: workOrder, work_date: date, team_id: team.id, department_id: team.department_id, team_assigned_raw: teamCode, status: status.includes('CANCEL') ? 'CANCELED' : status.includes('INCOMPLETE') || status.includes('IN COMPLE') ? 'INCOMPLETE' : 'OTHER', team_remarks: String(normalized['TEAM REMARKS'] ?? ''), source_file: file.name, raw_row: Object.fromEntries(Object.entries(record).map(([key, value]) => [key, value instanceof Date ? value.toISOString() : value])) })
          continue
        }
        const normalizedStatus = status.includes('CANCEL')
          ? 'CANCELED'
          : status.includes('INCOMPLETE') || status.includes('IN COMPLE')
            ? 'INCOMPLETE'
            : status === 'COMPLETED'
              ? 'COMPLETED'
              : 'OTHER'
        if (workOrder) {
          workOrders.push({
            wo_id: workOrder,
            work_date: date,
            team_id: team.id,
            department_id: team.department_id,
            team_assigned_raw: teamCode,
            status: normalizedStatus,
            team_remarks: String(normalized['TEAM REMARKS'] ?? ''),
            source_file: file.name,
            raw_row: Object.fromEntries(Object.entries(record).map(([key, value]) => [key, value instanceof Date ? value.toISOString() : value]))
          })
        }

        const existing = grouped.get(key)
        if (existing) existing.count += 1
        else grouped.set(key, { date, teamCode: team.code, teamName: team.name, teamId: team.id, count: 1 })
      }

      const rows = [...grouped.values()].sort((a, b) => a.date.localeCompare(b.date) || a.teamCode.localeCompare(b.teamCode))
      if (!rows.length) {
        const sampleCodes = [...unmatchedCounts.entries()].slice(0, 8).map(([code, count]) => `${code} (${count})`).join(', ')
        throw new Error(
          completedRows === 0
            ? 'No rows have STATUS = COMPLETED. Check that the Excel status column contains COMPLETED.'
            : `Found ${completedRows} completed rows, but none matched a configured active team and valid date. Unmatched team codes: ${sampleCodes || 'none'}.`
        )
      }
      setImportPreview({
        fileName: file.name,
        rows,
        completedRows,
        ignoredRows,
        duplicateRows,
        unmatched: [...unmatchedCounts.entries()].map(([teamCode, count]) => ({ teamCode, count })),
        workOrders
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not read this Excel file.')
    }
  }

  async function importCompletedCounts() {
    if (!canEdit || !importPreview || importing) return
    setImporting(true)
    setError('')
    setMessage('')
    try {
      if (importPreview.workOrders.length) {
        const { error: recordsError } = await supabase
          .from('installation_imported_work_orders')
          .upsert(importPreview.workOrders.map(row => ({
            ...row,
            imported_by: profile?.id ?? null
          })), { onConflict: 'wo_id' })
        if (recordsError) throw recordsError
      }

      setMessage(`Imported ${importPreview.workOrders.length.toLocaleString()} work-order rows. WTD/MTD and Total Loads now recalculate from unique imported work orders.`)
      setImportPreview(null)
      await loadBoard()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not import completed installations.')
    } finally {
      setImporting(false)
    }
  }

  // Count each WO ID once, regardless of duplicate imports.
  const uniqueImportedLoads = useMemo(() => {
    const seen = new Set<string>()
    return importedLoads.filter(row => {
      const woId = String(row.wo_id ?? '').trim().toUpperCase()
      if (!woId || seen.has(woId)) return false
      seen.add(woId)
      return true
    })
  }, [importedLoads])

  const departmentTeamIds = useMemo(
    () => new Set(teams.filter(team => team.department_id === departmentId).map(team => team.id)),
    [teams, departmentId]
  )

  const monthLoads = useMemo(
    () => uniqueImportedLoads.filter(row =>
      row.work_date >= monthStart &&
      row.work_date <= monthEnd &&
      Boolean(row.team_id && departmentTeamIds.has(row.team_id)) &&
      ['COMPLETED', 'INCOMPLETE', 'CANCELED'].includes(String(row.status).trim().toUpperCase())
    ),
    [uniqueImportedLoads, monthStart, monthEnd, departmentTeamIds]
  )

  const totalLoadsTeamRows = useMemo(() => activeTeams.map(team => {
    const rows = monthLoads.filter(row => row.team_id === team.id)
    const countStatus = (status: string) => rows.filter(row => String(row.status).trim().toUpperCase() === status).length
    return {
      team,
      total: rows.length,
      completed: countStatus('COMPLETED'),
      incomplete: countStatus('INCOMPLETE'),
      canceled: countStatus('CANCELED'),
      completionRate: rows.length ? (countStatus('COMPLETED') / rows.length) * 100 : null
    }
  }).filter(item => {
    const query = totalLoadsSearch.trim().toLowerCase()
    return !query || item.team.code.toLowerCase().includes(query) || item.team.name.toLowerCase().includes(query)
  }).sort((a, b) => totalLoadsSort === 'high-low'
    ? b.total - a.total || a.team.code.localeCompare(b.team.code)
    : totalLoadsSort === 'low-high'
      ? a.total - b.total || a.team.code.localeCompare(b.team.code)
      : a.team.code.localeCompare(b.team.code, undefined, { numeric: true, sensitivity: 'base' })),
  [activeTeams, monthLoads, totalLoadsSearch, totalLoadsSort])

  function importedCount(teamId: string, date: string) {
    return uniqueImportedLoads.filter(row =>
      row.team_id === teamId && row.work_date === date &&
      String(row.status).trim().toUpperCase() === 'COMPLETED'
    ).length
  }

  function importedStatusCount(teamId: string, date: string, status: string) {
    return uniqueImportedLoads.filter(row =>
      row.team_id === teamId &&
      row.work_date === date &&
      String(row.status).trim().toUpperCase() === status
    ).length
  }

  function dailyStatusTotal(date: string, status: string) {
    return activeTeams.reduce((sum, team) => sum + importedStatusCount(team.id, date, status), 0)
  }

  function getCount(teamId: string, date: string) {
    const key = `${teamId}|${date}`
    return Object.prototype.hasOwnProperty.call(tallyOverrides, key)
      ? tallyOverrides[key]
      : importedCount(teamId, date)
  }

  function getWTD(teamId: string) {
    return dates.filter(date => date >= weekStart && date <= reportDate)
      .reduce((sum, date) => sum + getCount(teamId, date), 0)
  }

  function getMTD(teamId: string) {
    const monthReportEnd = reportDate < monthEnd ? reportDate : monthEnd
    return monthDates.filter(date => date >= monthStart && date <= monthReportEnd)
      .reduce((sum, date) => sum + getCount(teamId, date), 0)
  }

  const getDepartmentQuota = () => quotaTargets[departmentId] ?? 50
  const departmentCompletedTotal = activeTeams.reduce((sum, team) => sum + getMTD(team.id), 0)
  const departmentQuota = getDepartmentQuota()
  const departmentShortfall = Math.max(0, departmentQuota - departmentCompletedTotal)
  const departmentQuotaProgress = departmentQuota > 0 ? departmentCompletedTotal / departmentQuota * 100 : 0
  const selectedDepartmentName = departments.find(item => item.id === departmentId)?.name ?? 'Selected department'

  function beginTableEdit() {
    const draft: Record<string, number> = {}
    activeTeams.forEach(team => dates.forEach(date => {
      draft[`${team.id}|${date}`] = getCount(team.id, date)
    }))
    setEditDraft(draft)
    setEditMode(true)
    setError('')
    setMessage('')
  }

  function cancelTableEdit() {
    setEditDraft({})
    setEditMode(false)
  }

  async function saveTableEdits() {
    if (!canEdit || savingEdits) return
    setSavingEdits(true)
    setError('')
    setMessage('')
    try {
      if (!profile?.id) throw new Error('Your account could not be verified. Please sign in again.')
      const changed: Array<{ team_id: string; work_date: string; manual_count: number; updated_by: string }> = []
      activeTeams.forEach(team => dates.forEach(date => {
        const key = `${team.id}|${date}`
        const next = Number(editDraft[key] ?? getCount(team.id, date))
        const previous = getCount(team.id, date)
        if (next !== previous) {
          changed.push({ team_id: team.id, work_date: date, manual_count: next, updated_by: profile.id })
        }
      }))

      if (changed.some(row => !Number.isInteger(row.manual_count) || row.manual_count < 0)) {
        throw new Error('Counts must be whole numbers greater than or equal to zero.')
      }
      if (changed.length) {
        const { error: saveError } = await supabase
          .from('installation_tally_overrides')
          .upsert(changed, { onConflict: 'team_id,work_date' })
        if (saveError) throw saveError
        const nextOverrides = { ...tallyOverrides }
        changed.forEach(row => { nextOverrides[`${row.team_id}|${row.work_date}`] = row.manual_count })
        setTallyOverrides(nextOverrides)
      }
      setEditMode(false)
      setEditDraft({})
      setMessage(changed.length ? `Saved ${changed.length} corrected daily count(s). WTD and MTD have been recalculated.` : 'No count changes to save.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save table edits. Check the Supabase tally override migration.')
    } finally {
      setSavingEdits(false)
    }
  }

  const departmentWTD = activeTeams.reduce((sum, team) => sum + getWTD(team.id), 0)
  const departmentMTD = activeTeams.reduce((sum, team) => sum + getMTD(team.id), 0)
  const completedInstalled = monthLoads.filter(row => String(row.status).trim().toUpperCase() === 'COMPLETED').length
  const daysRemaining = month === getCurrentMonth()
    ? Math.max(0, Number(monthEnd.slice(-2)) - Number(nowDate.slice(-2)))
    : month > getCurrentMonth() ? Number(monthEnd.slice(-2)) : 0

  const departmentDailyTotals = useMemo(
    () =>
      dates.map(date =>
        activeTeams.reduce(
          (sum, team) => sum + getCount(team.id, date),
          0
        )
      ),
    [dates, activeTeams, uniqueImportedLoads, tallyOverrides, editDraft]
  )

  function exportMonthlyQuotaPdf() {
    if (!activeTeams.length) return
    const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4', compress: true })
    const pageWidth = doc.internal.pageSize.getWidth()
    const pageHeight = doc.internal.pageSize.getHeight()
    const margin = 10
    const department = departments.find(item => item.id === departmentId)
    const departmentLabel = department?.code ?? 'Department'
    const monthLabel = new Date(`${month}-01T12:00:00`).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
    const generatedLabel = new Date().toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short' })
    const rows = activeTeams.map(team => {
      const total = getMTD(team.id)
      const target = getTeamQuota(team.id)
      const teamLoads = monthLoads.filter(row => row.team_id === team.id)
      const completedLoads = teamLoads.filter(row => String(row.status).trim().toUpperCase() === 'COMPLETED').length
      const completionRate = teamLoads.length ? completedLoads / teamLoads.length * 100 : null
      const shortfall = Math.max(0, target - total)
      const critical = target > 0 && total <= target * .4
      const nte = target > 0 && total <= target * .6
      const below = total < target
      const status = target === 0 ? 'No target' : critical ? 'NTE + Disciplinary Action' : nte ? 'Subject for NTE' : below ? 'Below quota' : 'Quota'
      const statusColor: [number, number, number] = critical || nte ? [185, 28, 28] : below ? [180, 103, 0] : [20, 126, 70]
      const fillColor: [number, number, number] = critical ? [250, 226, 229] : nte ? [252, 235, 237] : below ? [250, 242, 229] : [233, 245, 239]
      return { team, total, scheduled: scheduledDays[team.id] ?? 0, target, completionRate, shortfall, status, statusColor, fillColor }
    })
    if (quotaSort === 'high-low') rows.sort((a,b) => b.total - a.total || a.team.code.localeCompare(b.team.code))
    else if (quotaSort === 'low-high') rows.sort((a,b) => a.total - b.total || a.team.code.localeCompare(b.team.code))
    else rows.sort((a,b) => a.team.code.localeCompare(b.team.code))
    const atQuota = rows.filter(row => row.total >= row.target).length
    const columns = [
      { label: 'TEAM', width: 78, align: 'left' as const },
      { label: 'TEAM TOTAL', width: 24, align: 'right' as const },
      { label: 'SCHEDULED DAYS', width: 24, align: 'right' as const },
      { label: 'TARGET', width: 20, align: 'right' as const },
      { label: 'COMPLETION RATE', width: 28, align: 'right' as const },
      { label: 'SHORTFALL', width: 20, align: 'right' as const },
      { label: 'STATUS', width: 79, align: 'left' as const }
    ]
    const tableWidth = columns.reduce((sum, column) => sum + column.width, 0)
    const tableX = (pageWidth - tableWidth) / 2
    const headerY = 39
    const tableHeaderHeight = 7
    const footerY = pageHeight - 5
    const rowArea = footerY - (headerY + tableHeaderHeight) - 5
    const rowHeight = Math.min(8, rowArea / Math.max(rows.length, 1))
    const fontSize = rows.length > 28 ? 5.1 : rows.length > 22 ? 5.7 : 6.4
    const teamFontSize = Math.max(4.5, fontSize - (rows.length > 22 ? .3 : 0))
    doc.setFillColor(20, 66, 46); doc.rect(0, 0, pageWidth, 25, 'F')
    doc.setTextColor(255, 255, 255); doc.setFont('helvetica', 'bold'); doc.setFontSize(14); doc.text('AHBA DEVELOPMENT', margin, 9.5)
    doc.setFontSize(8); doc.text('MONTHLY TEAM QUOTA REPORT', margin, 16)
    doc.setFont('helvetica', 'normal'); doc.setFontSize(7)
    doc.text(`${departmentLabel}  |  ${monthLabel}`, pageWidth - margin, 10, { align: 'right' })
    doc.text(`Generated: ${generatedLabel}`, pageWidth - margin, 17, { align: 'right' })
    doc.setTextColor(30, 41, 59); doc.setFont('helvetica', 'bold'); doc.setFontSize(8)
    doc.text(`${atQuota} of ${rows.length} active teams at quota`, margin, 31)
    doc.setFont('helvetica', 'normal'); doc.setFontSize(6.5); doc.setTextColor(90, 100, 110)
    const sortLabel = quotaSort === 'high-low' ? 'Highest to lowest' : quotaSort === 'low-high' ? 'Lowest to highest' : 'Team code order'
    doc.text(`Shared target per team: ${rows.length ? rows[0].target.toLocaleString() : 0}  |  Sorted: ${sortLabel}`, margin, 35)
    let x = tableX; doc.setFillColor(232, 239, 248); doc.rect(tableX, headerY, tableWidth, tableHeaderHeight, 'F')
    doc.setDrawColor(205, 216, 229); doc.setLineWidth(.15)
    columns.forEach(column => { doc.setFont('helvetica', 'bold'); doc.setFontSize(5.8); doc.setTextColor(55, 75, 105); doc.text(column.label, column.align === 'right' ? x + column.width - 2 : x + 2, headerY + 4.6, { align: column.align }); x += column.width })
    let y = headerY + tableHeaderHeight
    rows.forEach(row => {
      doc.setFillColor(...row.fillColor); doc.rect(tableX, y, tableWidth, rowHeight, 'F'); doc.setDrawColor(210, 220, 228); doc.line(tableX, y + rowHeight, tableX + tableWidth, y + rowHeight)
      const values = [[`${row.team.code} · ${row.team.name}`], [row.total.toLocaleString()], [String(row.scheduled)], [row.target.toLocaleString()], [row.completionRate === null ? '—' : `${row.completionRate.toFixed(1)}%`], [row.shortfall.toLocaleString()], [row.status]]
      let cellX = tableX
      values.forEach((value, index) => { const column = columns[index]; const textX = column.align === 'right' ? cellX + column.width - 2 : cellX + 2; if (index === 6) doc.setTextColor(...row.statusColor); else doc.setTextColor(28, 39, 52); doc.setFont('helvetica', index === 0 || index === 6 ? 'bold' : 'normal'); doc.setFontSize(index === 0 ? teamFontSize : fontSize); const clipped = doc.splitTextToSize(value[0], column.width - 4)[0] ?? ''; doc.text(clipped, textX, y + rowHeight / 2 + fontSize * .12, { align: column.align }); cellX += column.width })
      y += rowHeight
    })
    doc.setFont('helvetica', 'normal'); doc.setFontSize(5.8); doc.setTextColor(100, 110, 120)
    doc.text('Status thresholds are monitoring flags, not automatic sanctions.', margin, footerY)
    doc.text('1-page summary · landscape A4', pageWidth - margin, footerY, { align: 'right' })
    doc.save(`AHBA-Monthly-Team-Quota-${departmentLabel}-${month}.pdf`)
  }
  async function exportMonthlyExcel(selectedDepartmentId: string) {
    const selectedTeamIds = new Set(teams.filter(team => team.department_id === selectedDepartmentId).map(team => team.id))
    const selectedDepartment = departments.find(item => item.id === selectedDepartmentId)
    if (!selectedDepartment) return

    const monthOrders = uniqueImportedLoads.filter(row =>
      row.work_date >= monthStart &&
      row.work_date <= monthEnd &&
      Boolean(row.team_id && selectedTeamIds.has(row.team_id)) &&
      ['COMPLETED', 'INCOMPLETE', 'CANCELED'].includes(String(row.status).trim().toUpperCase())
    )
    const teamsWithRecords = new Set(monthOrders.map(row => row.team_id).filter((id): id is string => Boolean(id)))
    const exportTeams = teams
      .filter(team => team.department_id === selectedDepartmentId && (team.active || teamsWithRecords.has(team.id)))
      .sort((a, b) => a.code.localeCompare(b.code))

    const workbook = new ExcelJS.Workbook()
    workbook.creator = 'AHBA Development'
    workbook.company = 'AHBA Development'
    workbook.subject = 'Monthly installation tally and work-order register'
    workbook.title = `AHBA Installation Tally ${selectedDepartment.code} ${month}`
    workbook.created = new Date()
    workbook.modified = new Date()
    workbook.calcProperties.fullCalcOnLoad = true

    const green = '174D35'
    const greenDark = '103A29'
    const gold = 'C7A45A'
    const paleGreen = 'EAF2ED'
    const paleGold = 'F5F0E4'
    const borderColor = 'D8E1DB'
    const white = 'FFFFFF'
    const muted = '607067'
    const generated = new Date()
    const monthLabel = new Date(`${month}-01T12:00:00`).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })

    let logoImageId: number | null = null
    try {
      const logoResponse = await fetch(`${import.meta.env.BASE_URL}AHBA%20LOGO%20TRANSPARENT.png`)
      if (logoResponse.ok) {
        const logoBlob = await logoResponse.blob()
        const logoData = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result))
          reader.onerror = () => reject(new Error('Could not read the AHBA logo.'))
          reader.readAsDataURL(logoBlob)
        })
        logoImageId = workbook.addImage({ base64: logoData, extension: 'png' })
      }
    } catch (logoError) {
      console.warn('AHBA export logo could not be loaded; continuing without it.', logoError)
    }

    const addBrandHeader = (sheet: ExcelJS.Worksheet, lastColumn: number, subtitle: string) => {
      sheet.mergeCells(1, 1, 2, 2)
      sheet.mergeCells(1, 3, 1, Math.max(8, lastColumn))
      sheet.mergeCells(2, 3, 2, Math.max(8, lastColumn))
      sheet.getCell('C1').value = 'AHBA DEVELOPMENT'
      sheet.getCell('C1').font = { name: 'Aptos Display', size: 17, bold: true, color: { argb: greenDark } }
      sheet.getCell('C1').alignment = { vertical: 'middle', horizontal: 'left' }
      sheet.getCell('C2').value = subtitle
      sheet.getCell('C2').font = { name: 'Aptos', size: 11, bold: true, color: { argb: muted } }
      sheet.getCell('C2').alignment = { vertical: 'middle', horizontal: 'left' }
      sheet.getRow(1).height = 28
      sheet.getRow(2).height = 22
      sheet.getRow(3).height = 24
      sheet.mergeCells(3, 3, 3, Math.max(4, lastColumn))
      sheet.getCell('C3').value = `Department: ${selectedDepartment.code}  |  Reporting month: ${monthLabel}  |  Generated: ${generated.toLocaleDateString('en-PH')}`
      sheet.getCell('A3').font = { name: 'Aptos', size: 9, color: { argb: muted }, italic: true }
      sheet.getCell('A3').alignment = { vertical: 'middle', horizontal: 'left' }
      sheet.getCell('A3').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: paleGreen } }
      if (logoImageId !== null) {
        sheet.addImage(logoImageId, 'A1:B3')
      }
    }

    const styleHeader = (sheet: ExcelJS.Worksheet, rowNumber: number, startColumn: number, endColumn: number) => {
      const row = sheet.getRow(rowNumber)
      row.height = 34
      for (let col = startColumn; col <= endColumn; col += 1) {
        const cell = row.getCell(col)
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: green } }
        cell.font = { name: 'Aptos', size: 9, bold: true, color: { argb: white } }
        cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }
        cell.border = { bottom: { style: 'medium', color: { argb: gold } } }
      }
    }

    const styleBody = (sheet: ExcelJS.Worksheet, firstRow: number, lastRow: number, lastColumn: number) => {
      for (let rowNumber = firstRow; rowNumber <= lastRow; rowNumber += 1) {
        const row = sheet.getRow(rowNumber)
        row.height = 22
        for (let col = 1; col <= lastColumn; col += 1) {
          const cell = row.getCell(col)
          cell.font = { name: 'Aptos', size: 9, color: { argb: '26352D' } }
          cell.alignment = { vertical: 'middle', horizontal: col <= 3 ? 'left' : 'center' }
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: rowNumber % 2 === 0 ? white : 'F4F7F5' } }
          cell.border = {
            bottom: { style: 'hair', color: { argb: borderColor } },
            right: { style: 'hair', color: { argb: borderColor } }
          }
        }
      }
    }

    const setupPrint = (sheet: ExcelJS.Worksheet, lastColumn: number) => {
      sheet.pageSetup = {
        paperSize: 9,
        orientation: 'landscape',
        fitToPage: true,
        fitToWidth: 1,
        fitToHeight: 0,
        margins: { left: 0.25, right: 0.25, top: 0.45, bottom: 0.45, header: 0.2, footer: 0.2 },
        printTitlesRow: '1:5'
      }
      sheet.headerFooter.oddFooter = '&LAHBA Development&CConfidential · Internal Operations&RPage &P of &N'
      sheet.views = [{ state: 'frozen', ySplit: 5, xSplit: sheet.name === 'Monthly Tally' ? 3 : 0, topLeftCell: sheet.name === 'Monthly Tally' ? 'D6' : 'A6' }]
      sheet.autoFilter = { from: { row: 5, column: 1 }, to: { row: Math.max(5, sheet.rowCount), column: lastColumn } }
    }

    const monthDatesLocal = getMonthDates(month)
    const monthly = workbook.addWorksheet('Monthly Tally', { properties: { tabColor: { argb: green } } })
    const firstDayColumn = 4
    const lastDayColumn = firstDayColumn + monthDatesLocal.length - 1
    const completedColumn = lastDayColumn + 1
    const incompleteColumn = completedColumn + 1
    const canceledColumn = incompleteColumn + 1
    const totalColumn = canceledColumn + 1
    const colLetter = (index: number) => {
      let n = index
      let result = ''
      while (n > 0) {
        const rem = (n - 1) % 26
        result = String.fromCharCode(65 + rem) + result
        n = Math.floor((n - 1) / 26)
      }
      return result
    }

    addBrandHeader(monthly, totalColumn, 'MONTHLY INSTALLATION TALLY')
    const monthlyHeaders = ['Department', 'Team', 'Team name', ...monthDatesLocal.map(date => new Date(`${date}T12:00:00`)), 'Completed MTD', 'Incomplete', 'Canceled', 'Total Loads']
    monthly.addRow([])
    monthly.addRow(monthlyHeaders)
    styleHeader(monthly, 5, 1, totalColumn)
    monthDatesLocal.forEach((_, index) => { monthly.getCell(5, firstDayColumn + index).numFmt = 'ddd, dd-mmm' })

    const recordRange = "'Work Order Records'"
    const teamRowStart = 6
    exportTeams.forEach((team, index) => {
      const rowNumber = teamRowStart + index
      const row = monthly.getRow(rowNumber)
      row.getCell(1).value = selectedDepartment.code
      row.getCell(2).value = team.code
      row.getCell(3).value = team.name || team.code
      monthDatesLocal.forEach((date, dayIndex) => {
        const dateColumn = colLetter(firstDayColumn + dayIndex)
        const formula = `COUNTIFS(${recordRange}!$B:$B,$A${rowNumber},${recordRange}!$C:$C,$B${rowNumber},${recordRange}!$A:$A,">="&${dateColumn}$5,${recordRange}!$A:$A,"<"&${dateColumn}$5+1,${recordRange}!$E:$E,"COMPLETED")`
        const cached = monthOrders.filter(item => item.team_id === team.id && item.work_date === date && String(item.status).trim().toUpperCase() === 'COMPLETED').length
        row.getCell(firstDayColumn + dayIndex).value = { formula, result: cached }
        row.getCell(firstDayColumn + dayIndex).numFmt = '0'
      })
      const completedLetter = colLetter(completedColumn)
      const incompleteLetter = colLetter(incompleteColumn)
      const canceledLetter = colLetter(canceledColumn)
      const lastDailyLetter = colLetter(lastDayColumn)
      const completed = monthOrders.filter(item => item.team_id === team.id && String(item.status).trim().toUpperCase() === 'COMPLETED').length
      const incomplete = monthOrders.filter(item => item.team_id === team.id && String(item.status).trim().toUpperCase() === 'INCOMPLETE').length
      const canceled = monthOrders.filter(item => item.team_id === team.id && String(item.status).trim().toUpperCase() === 'CANCELED').length
      row.getCell(completedColumn).value = { formula: `SUM(D${rowNumber}:${lastDailyLetter}${rowNumber})`, result: completed }
      row.getCell(incompleteColumn).value = { formula: `COUNTIFS(${recordRange}!$B:$B,$A${rowNumber},${recordRange}!$C:$C,$B${rowNumber},${recordRange}!$E:$E,"INCOMPLETE")`, result: incomplete }
      row.getCell(canceledColumn).value = { formula: `COUNTIFS(${recordRange}!$B:$B,$A${rowNumber},${recordRange}!$C:$C,$B${rowNumber},${recordRange}!$E:$E,"CANCELED")`, result: canceled }
      row.getCell(totalColumn).value = { formula: `${completedLetter}${rowNumber}+${incompleteLetter}${rowNumber}+${canceledLetter}${rowNumber}`, result: completed + incomplete + canceled }
    })
    const monthlyLastRow = Math.max(5, teamRowStart + exportTeams.length - 1)
    const monthlyTotalRow = monthlyLastRow + 1
    monthly.getCell(monthlyTotalRow, 1).value = 'TOTAL INSTALLED'
    monthly.mergeCells(monthlyTotalRow, 1, monthlyTotalRow, 3)
    for (let col = firstDayColumn; col <= totalColumn; col += 1) {
      const letter = colLetter(col)
      const value = exportTeams.reduce((sum, team) => {
        if (col <= lastDayColumn) {
          const date = monthDatesLocal[col - firstDayColumn]
          return sum + monthOrders.filter(item => item.team_id === team.id && item.work_date === date && String(item.status).trim().toUpperCase() === 'COMPLETED').length
        }
        const status = col === completedColumn ? 'COMPLETED' : col === incompleteColumn ? 'INCOMPLETE' : col === canceledColumn ? 'CANCELED' : ''
        return sum + (status ? monthOrders.filter(item => item.team_id === team.id && String(item.status).trim().toUpperCase() === status).length : monthOrders.filter(item => item.team_id === team.id).length)
      }, 0)
      monthly.getCell(monthlyTotalRow, col).value = { formula: `SUM(${letter}${teamRowStart}:${letter}${monthlyLastRow})`, result: value }
    }
    for (let col = 1; col <= totalColumn; col += 1) {
      const cell = monthly.getCell(monthlyTotalRow, col)
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: greenDark } }
      cell.font = { name: 'Aptos', size: 9, bold: true, color: { argb: white } }
      cell.alignment = { vertical: 'middle', horizontal: col <= 3 ? 'left' : 'center' }
    }
    styleBody(monthly, teamRowStart, monthlyLastRow, totalColumn)
    const monthlyPresentRow = monthlyTotalRow + 1
    monthly.getCell(monthlyPresentRow, 1).value = 'TEAMS PRESENT'
    monthly.mergeCells(monthlyPresentRow, 1, monthlyPresentRow, 3)
    for (let dayIndex = 0; dayIndex < monthDatesLocal.length; dayIndex += 1) {
      const date = monthDatesLocal[dayIndex]
      const present = new Set(monthOrders
        .filter(item => item.work_date === date && String(item.status).trim().toUpperCase() === 'COMPLETED' && item.team_id)
        .map(item => item.team_id))
      monthly.getCell(monthlyPresentRow, firstDayColumn + dayIndex).value = present.size
    }
    for (let col = 1; col <= totalColumn; col += 1) {
      const cell = monthly.getCell(monthlyPresentRow, col)
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: paleGreen } }
      cell.font = { name: 'Aptos', size: 9, bold: true, color: { argb: greenDark } }
      cell.alignment = { vertical: 'middle', horizontal: col <= 3 ? 'left' : 'center' }
    }
    monthly.getRow(monthlyPresentRow).height = 24
    for (let col = 1; col <= totalColumn; col += 1) {
      const cell = monthly.getCell(monthlyTotalRow, col)
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: greenDark } }
      cell.font = { name: 'Aptos', size: 9, bold: true, color: { argb: white } }
    }
    for (let col = completedColumn; col <= totalColumn; col += 1) {
      for (let rowNumber = 6; rowNumber <= monthlyLastRow; rowNumber += 1) {
        monthly.getCell(rowNumber, col).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: paleGold } }
        monthly.getCell(rowNumber, col).font = { name: 'Aptos', size: 9, bold: true, color: { argb: greenDark } }
      }
    }
    monthly.columns = [
      { width: 14 }, { width: 18 }, { width: 24 },
      ...monthDatesLocal.map(() => ({ width: 11 })),
      { width: 15 }, { width: 13 }, { width: 13 }, { width: 14 }
    ]
    monthly.getRow(5).height = 36
    monthly.getColumn(1).alignment = { vertical: 'middle', horizontal: 'left' }
    setupPrint(monthly, totalColumn)
    monthly.autoFilter = { from: { row: 5, column: 1 }, to: { row: Math.max(5, monthlyLastRow), column: totalColumn } }

    const daily = workbook.addWorksheet('Daily Breakdown', { properties: { tabColor: { argb: gold } } })
    addBrandHeader(daily, 7, 'DAILY TEAM PERFORMANCE · COMPLETED / INCOMPLETE / CANCELED')
    daily.addRow([])
    daily.addRow(['Work date', 'Department', 'Team', 'Completed', 'Incomplete', 'Canceled', 'Total Loads'])
    styleHeader(daily, 5, 1, 7)
    const dailyData: Array<{ date: string; team: Team; completed: number; incomplete: number; canceled: number }> = []
    for (const team of exportTeams) {
      for (const date of monthDatesLocal) {
        const matching = monthOrders.filter(item => item.team_id === team.id && item.work_date === date)
        const completed = matching.filter(item => String(item.status).trim().toUpperCase() === 'COMPLETED').length
        const incomplete = matching.filter(item => String(item.status).trim().toUpperCase() === 'INCOMPLETE').length
        const canceled = matching.filter(item => String(item.status).trim().toUpperCase() === 'CANCELED').length
        if (completed + incomplete + canceled > 0) dailyData.push({ date, team, completed, incomplete, canceled })
      }
    }
    dailyData.forEach(item => {
      const row = daily.addRow([new Date(`${item.date}T12:00:00`), selectedDepartment.code, item.team.code, item.completed, item.incomplete, item.canceled, item.completed + item.incomplete + item.canceled])
      row.getCell(1).numFmt = 'dd-mmm-yyyy'
    })
    const dailyLastRow = Math.max(5, daily.rowCount)
    styleBody(daily, 6, dailyLastRow, 7)
    const dailyTotalRow = dailyLastRow + 1
    daily.getCell(dailyTotalRow, 1).value = 'DEPARTMENT TOTAL'
    daily.mergeCells(dailyTotalRow, 1, dailyTotalRow, 3)
    for (let col = 4; col <= 7; col += 1) {
      const letter = colLetter(col)
      const value = dailyData.reduce((sum, item) => sum + (col === 4 ? item.completed : col === 5 ? item.incomplete : col === 6 ? item.canceled : item.completed + item.incomplete + item.canceled), 0)
      daily.getCell(dailyTotalRow, col).value = { formula: `SUM(${letter}6:${letter}${dailyLastRow})`, result: value }
    }
    for (let col = 1; col <= 7; col += 1) {
      const cell = daily.getCell(dailyTotalRow, col)
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: greenDark } }
      cell.font = { name: 'Aptos', size: 9, bold: true, color: { argb: white } }
    }
    daily.columns = [{ width: 16 }, { width: 15 }, { width: 20 }, { width: 14 }, { width: 14 }, { width: 14 }, { width: 15 }]
    setupPrint(daily, 7)
    daily.autoFilter = { from: { row: 5, column: 1 }, to: { row: dailyLastRow, column: 7 } }

    const records = workbook.addWorksheet('Work Order Records', { properties: { tabColor: { argb: '789486' } } })
    addBrandHeader(records, 6, 'SOURCE REGISTER · EDITABLE WORK ORDER STATUS AND NOTES')
    records.addRow([])
    records.addRow(['Work date', 'Department', 'Team', 'WO ID', 'Status', 'Notes (editable)'])
    styleHeader(records, 5, 1, 6)
    monthOrders.forEach(item => {
      const row = records.addRow([
        new Date(`${item.work_date}T12:00:00`),
        selectedDepartment.code,
        teams.find(team => team.id === item.team_id)?.code ?? 'Unassigned',
        item.wo_id,
        String(item.status).trim().toUpperCase(),
        ''
      ])
      row.getCell(1).numFmt = 'dd-mmm-yyyy'
      row.getCell(5).dataValidation = { type: 'list', allowBlank: false, formulae: ['"COMPLETED,INCOMPLETE,CANCELED"'], showErrorMessage: true, errorTitle: 'Invalid status', error: 'Choose COMPLETED, INCOMPLETE, or CANCELED.' }
    })
    const recordsLastRow = Math.max(5, records.rowCount)
    styleBody(records, 6, recordsLastRow, 6)
    for (let rowNumber = 6; rowNumber <= recordsLastRow; rowNumber += 1) {
      records.getCell(rowNumber, 5).font = { name: 'Aptos', size: 9, bold: true, color: { argb: greenDark } }
      records.getCell(rowNumber, 6).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: paleGold } }
    }
    records.columns = [{ width: 16 }, { width: 15 }, { width: 20 }, { width: 27 }, { width: 18 }, { width: 38 }]
    setupPrint(records, 6)
    records.autoFilter = { from: { row: 5, column: 1 }, to: { row: recordsLastRow, column: 6 } }

    const buffer = await workbook.xlsx.writeBuffer()
    const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `AHBA-Installation-Tally-${selectedDepartment.code}-${month}.xlsx`
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    setExportDialogOpen(false)
  }

  function exportCsv() {
    const escapeCsv = (value: string | number) => `"${String(value).replace(/"/g, '""')}"`
    const rows: (string | number)[][] = [['Team', ...dates, 'WTD (selected period)', 'MTD']]
    activeTeams.forEach(team => rows.push([team.code, ...dates.map(date => getCount(team.id, date)), getWTD(team.id), getMTD(team.id)]))
    rows.push(['TOTAL INSTALLED', ...dates.map(date => activeTeams.reduce((sum, team) => sum + getCount(team.id, date), 0)), departmentWTD, departmentMTD])
    rows.push(['TEAMS PRESENT', ...dates.map(date => activeTeams.filter(team => getCount(team.id, date) > 0).length),
      activeTeams.filter(team => dates.some(date => date >= weekStart && date <= reportDate && getCount(team.id, date) > 0)).length,
      activeTeams.filter(team => monthDates.some(date => date >= monthStart && date <= reportDate && getCount(team.id, date) > 0)).length])
    const csv = rows.map(row => row.map(escapeCsv).join(',')).join('\r\n')
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `installation-tally-${month}-${departments.find(item => item.id === departmentId)?.code ?? 'department'}.csv`
    anchor.click()
    URL.revokeObjectURL(url)
  }

  return (
    <section className={`tally-page ${canEdit ? 'tally-can-edit' : 'tally-readonly'}`}>
      <style>{`
        .tally-page {
          --tally-accent: var(--accent, #956b25);
          --tally-border: var(--border, #e8dcc6);
          --tally-card: var(--card, #fffdf8);
          --tally-soft: var(--surface, #f7f1e6);
          color: var(--text, #30291e);
        }

        .tally-page .tally-control-layout {
          display: grid;
          grid-template-columns: minmax(190px, 250px) minmax(0, 1fr);
          gap: .5rem .8rem;
          align-items: center;
        }
        .tally-page .tally-department-inline { display:flex; align-items:center; gap:.55rem; min-width:0; }
        .tally-page .tally-department-inline label { font-size:.72rem; }
        .tally-page .tally-department-inline select { height:30px; min-height:30px; padding:3px 8px; font-size:.72rem; }
        .tally-page .tally-view-tools { grid-column:1 / -1; display:flex; align-items:center; gap:.5rem; flex-wrap:wrap; }
        .tally-page .tally-toolbar { min-width:0; }
        .tally-page .tally-toolbar > div { display:flex; justify-content:flex-end; }
        .tally-page .tally-toolbar > div > div { gap:.35rem !important; }
        .tally-page .tally-toolbar .btn { min-height:29px; padding:3px 8px; }
        .tally-page .tally-view-tabs {
          display: flex;
          gap: .5rem;
          flex-wrap: wrap;
        }
        .tally-page .tally-toolbar {
          display: grid;
          grid-template-columns: minmax(180px, 1fr) minmax(240px, 1fr);
          gap: .75rem;
          align-items: end;
        }

        .tally-page .tally-scroll {
          overflow: auto;
          max-width: 100%;
          max-height: 75vh;
          border: 1px solid var(--tally-border);
          border-radius: 16px;
          background: var(--tally-card);
          scrollbar-gutter: stable;
        }

        .tally-page .qa-daily-table { width:max-content; min-width:100%; table-layout:auto; font-size:.76rem; }
        .tally-page .qa-daily-table thead th { min-width:58px; padding:.45rem .25rem; font-size:.72rem; }
        .tally-page .qa-daily-table thead th:first-child,
        .tally-page .qa-daily-table tbody th:first-child { min-width:150px; width:150px; white-space:normal; }
        .tally-page .qa-daily-table thead th:nth-last-child(-n+2) { min-width:70px; }
        .tally-page .qa-daily-table tbody td { min-width:58px; height:46px; padding:3px 2px; }
        .tally-page .qa-daily-table tbody th { padding:.45rem .55rem; }
        .tally-page .qa-daily-table tbody tr.tally-total-installed-row > th,
        .tally-page .qa-daily-table tbody tr.tally-total-installed-row > td { bottom:42px; }
        .tally-page .qa-daily-table tbody tr.tally-teams-present-row > th,
        .tally-page .qa-daily-table tbody tr.tally-teams-present-row > td { bottom:0; }
        .tally-page .qa-count-table {
          width: 100%;
          min-width: 720px;
          table-layout: fixed;
        }
        .tally-page .qa-count-table thead th,
        .tally-page .qa-count-table tbody th,
        .tally-page .qa-count-table tbody td,
        .tally-page .qa-count-table tfoot th {
          min-width: 0;
          padding: .85rem 1rem;
          white-space: normal;
          overflow-wrap: anywhere;
        }
        .tally-page .qa-count-table thead th:first-child { min-width: 0; width: 100px; }
        .tally-page .qa-count-table thead th:nth-child(2) { text-align: left; }
        .tally-page .qa-count-table thead th:nth-child(n+3),
        .tally-page .qa-count-table tbody td:nth-child(n+3),
        .tally-page .qa-count-table tfoot th:nth-child(n+3) {
          width: 150px;
          text-align: right;
          white-space: nowrap;
        }
        .tally-page .qa-count-table tbody td:nth-child(2) { text-align: left; }
        .tally-page .qa-count-table {
          border-collapse: separate;
          border-spacing: 0;
          width: max-content;
          min-width: 100%;
          font-size: 1rem;
        }

        .tally-page .tally-table th,
        .tally-page .tally-table td {
          border-bottom: 1px solid var(--tally-border);
          border-right: 1px solid rgba(140, 110, 65, 0.12);
        }

        .tally-page .tally-table thead th {
          position: sticky;
          top: 0;
          z-index: 3;
          min-width: 84px;
          height: 60px;
          padding: 1rem 0.75rem;
          background: var(--tally-soft);
          color: var(--text, #30291e);
          text-align: center;
          font-size: 1.05rem;
          font-weight: 800;
          white-space: nowrap;
        }

        .tally-page .tally-table thead th:first-child {
          left: 0;
          z-index: 5;
          min-width: 210px;
          text-align: left;
          background: var(--tally-card);
          color: var(--text, #30291e);
        }

        .tally-page .tally-table thead th:nth-last-child(-n+2) {
          min-width: 120px;
          background: var(--tally-accent);
          color: white;
        }

        .tally-page .tally-table tbody th:first-child {
          position: sticky;
          left: 0;
          z-index: 2;
          min-width: 210px;
          padding: 1rem;
          background: var(--tally-soft);
          color: var(--text, #30291e);
          text-align: left;
          white-space: nowrap;
          font-size: 1.05rem;
          font-weight: 800;
        }

        .tally-page .tally-table tbody tr:nth-child(even) td {
          background: var(--tally-card);
        }

        .tally-page .tally-table tbody tr:hover td {
          background: var(--tally-soft);
        }

        .tally-page .tally-table tbody tr:hover th:first-child {
          background: var(--tally-soft);
        }
        .tally-page .tally-table tbody tr.tally-total-installed-row th,
        .tally-page .tally-table tbody tr.tally-total-installed-row td {
          position: sticky; bottom: 42px; z-index: 2;
          background: #e5f2e9; color: #145332; font-weight: 850;
          border-top: 2px solid #2b8a57;
        }
        .tally-page .tally-table tbody tr.tally-teams-present-row th,
        .tally-page .tally-table tbody tr.tally-teams-present-row td {
          position: sticky; bottom: 0; z-index: 2;
          background: #e8eef8; color: #244c80; font-weight: 850;
          border-bottom: 0;
        }
        .tally-page .tally-table tbody tr.tally-total-installed-row th,
        .tally-page .tally-table tbody tr.tally-teams-present-row th {
          left: 0; z-index: 4;
        }
        .tally-page .tally-mobile-summary { display: grid; grid-template-columns: repeat(auto-fit,minmax(130px,1fr)); gap: .5rem; margin-top: .7rem; }
        .tally-page .tally-mobile-summary-day { display:flex; flex-direction:column; gap:.2rem; border:1px solid var(--tally-border); border-radius:10px; background:var(--tally-soft); padding:.65rem; font-size:.78rem; }
        .tally-page .tally-mobile-summary-day strong { color:#145332; }
        .tally-page .tally-mobile-summary-day small { color:#244c80; }

        .tally-page .tally-table td {
          min-width: 84px;
          padding: 8px;
          text-align: center;
          height: 72px;
        }

        .tally-page .tally-table input {
          transition: background 120ms ease, border-color 120ms ease;
        }

        .tally-page .tally-table input:hover {
          background: #f7eddb !important;
          border-color: #c5a66e !important;
        }

        .tally-page .tally-table input:focus {
          background: white !important;
          border-color: #956b25 !important;
          outline: 2px solid #956b25;
        }

        .tally-page .tally-table input:disabled {
          opacity: 1;
          cursor: default;
        }

        .tally-page .tally-table td:nth-last-child(-n+2) {
          background: color-mix(in srgb, var(--tally-accent) 9%, var(--tally-card));
        }

        .tally-page .tally-table td:nth-last-child(-n+2) input {
          background: var(--tally-soft);
          border-color: var(--tally-border);
          color: var(--text, #30291e);
          font-size: 1.2rem;
          font-weight: 800;
          text-align: center;
        }

        .tally-page .tally-summary {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 1rem;
          margin-bottom: 1rem;
        }

        .tally-page .tally-summary-card {
          border: 1px solid var(--tally-border);
          border-radius: 15px;
          padding: 1.1rem 1.25rem;
          background: var(--tally-card);
          box-shadow: 0 5px 20px rgba(70, 48, 15, 0.035);
        }

        .tally-page .tally-live-summary {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: .75rem;
          margin-bottom: .75rem;
        }
        .tally-page .page-head { margin-bottom: .75rem; }
        .tally-page .tally-live-summary .tally-summary-card {
          padding: .75rem 1rem;
          border-radius: 14px;
        }
        .tally-page .tally-live-summary .tally-summary-number {
          margin-top: .15rem;
          font-size: clamp(1.35rem, 2vw, 1.7rem);
        }
        .tally-page .tally-live-summary small { font-size: .75rem; }
        .tally-page > .card { padding: .85rem 1rem; }
        .tally-page .tally-toolbar { gap: .75rem; }
        .tally-page .tally-note { margin: .45rem 0 0; }
        .tally-page .tally-table thead th { height: 44px; padding: .65rem .6rem; }
        .tally-page .tally-table td { height: 54px; padding: 5px; }
        .tally-page .tally-table tbody th:first-child { padding: .65rem .8rem; }
        .tally-page .tally-scroll { max-height: min(72vh, 680px); }
        .tally-page .tally-live-card {
          position: relative;
          overflow: hidden;
          border-radius: 18px;
          background: linear-gradient(135deg, var(--tally-card), var(--tally-soft));
          box-shadow: 0 10px 30px rgba(0, 0, 0, 0.045);
        }
        .tally-page .tally-live-card::after {
          content: '';
          position: absolute;
          width: 100px;
          height: 100px;
          right: -28px;
          top: -30px;
          border-radius: 50%;
          background: color-mix(in srgb, var(--tally-accent) 10%, transparent);
          pointer-events: none;
        }
        .tally-page .tally-live-card small { display: block; margin-top: .35rem; }
        .tally-page .tally-summary-number {
          margin-top: 0.35rem;
          font-size: 1.8rem;
          font-weight: 750;
          line-height: 1.2;
          color: var(--tally-accent);
          font-variant-numeric: tabular-nums;
        }


        .tally-page .tally-mobile-teams { display: none; }
        .tally-page .tally-mobile-team {
          border: 1px solid var(--tally-border);
          border-radius: 12px;
          background: var(--tally-card);
          margin: 0;
          min-width: 0;
          overflow: hidden;
          align-self: start;
        }
        .tally-page .tally-mobile-team summary {
          list-style: none;
          cursor: pointer;
          padding: .6rem .65rem;
          display: grid;
          grid-template-columns: minmax(0,1fr) auto;
          gap: .4rem;
          align-items: center;
        }
        .tally-page .tally-mobile-team summary::-webkit-details-marker { display:none; }
        .tally-page .tally-mobile-team-name { font-size: .82rem; font-weight: 800; overflow-wrap:anywhere; line-height:1.2; }
        .tally-page .tally-mobile-totals { display:flex; gap:.3rem; }
        .tally-page .tally-mobile-total { min-width: 42px; text-align:center; border-radius:8px; background:var(--tally-soft); padding:.28rem .35rem; }
        .tally-page .tally-mobile-total strong { display:block; color:var(--tally-accent); font-size:.92rem; line-height:1.15; }
        .tally-page .tally-mobile-total small { font-size:.6rem; }
        .tally-page .tally-mobile-days { padding: 0 .5rem .5rem; display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:.3rem; }
        .tally-page .tally-mobile-day {
          display:flex;
          flex-direction:column;
          justify-content:center;
          align-items:center;
          gap:.12rem;
          min-width:0;
          border-radius:8px;
          background:var(--tally-soft);
          padding:.3rem .15rem;
          font-size:.72rem;
        }
        .tally-page .tally-mobile-day input { width:100%; max-width:100%; min-height:32px; text-align:center; border:1px solid var(--tally-border); border-radius:7px; background:var(--tally-card); color:var(--text); font-size:.82rem; }
        @media (max-width: 600px) {
          .tally-page .tally-mobile-teams {
            display:grid;
            grid-template-columns:repeat(2,minmax(0,1fr));
            gap:.45rem;
            align-items:start;
          }
          .tally-page .tally-desktop-table { display:none; }
          .tally-page .tally-edit-banner {
          display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap;
          margin:-.85rem -1rem 1rem;padding:1.25rem 1.4rem;border-radius:16px 16px 12px 12px;
          color:#f3fff7;background:linear-gradient(115deg,#123f2b,#176b43 58%,#218653);
          box-shadow:0 10px 24px rgba(13,74,43,.18);
        }
        .tally-page .tally-edit-banner h2 { margin:0;font-size:clamp(1.2rem,2.3vw,1.75rem);font-weight:850;letter-spacing:-.025em; }
        .tally-page .tally-edit-banner p { margin:.3rem 0 0;color:rgba(243,255,247,.78);font-size:.88rem; }
        .tally-page .tally-edit-actions { display:flex;gap:.5rem;flex-wrap:wrap; }
        .tally-page .tally-edit-banner .btn { border-color:rgba(255,255,255,.35); }
        .tally-page .tally-edit-banner .btn.primary { background:#f3fff7;color:#145332;border-color:#f3fff7; }
        .tally-page .tally-edit-banner .btn:not(.primary) { background:rgba(255,255,255,.12);color:#fff; }
        .tally-page .tally-month-title { align-items:flex-start; }
          .tally-page .tally-month-title > span { display:none; }
          .tally-page .tally-mobile-totals { gap:.25rem; }
          .tally-page .tally-mobile-total { min-width:38px; padding:.25rem .3rem; }
          .tally-page .tally-mobile-team summary { padding:.5rem; grid-template-columns:minmax(0,1fr) auto; gap:.25rem; }
          .tally-page .tally-mobile-team-name { font-size:.74rem; }
          .tally-page .tally-mobile-team-name small { font-size:.58rem; margin-top:.12rem !important; }
          .tally-page .tally-mobile-days { grid-template-columns:repeat(4,minmax(0,1fr)); gap:.25rem; padding:.05rem .35rem .4rem; }
          .tally-page .tally-mobile-day { font-size:.65rem; padding:.25rem .08rem; }
          .tally-page .tally-toolbar { grid-template-columns:1fr; }
        }
        @media (max-width: 350px) {
          .tally-page .tally-mobile-teams { grid-template-columns:1fr; }
        }

        .tally-page .tally-month-title {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 1rem;
          flex-wrap: wrap;
          margin-bottom: 1rem;
        }

        .tally-page .tally-note {
          margin: 0.8rem 0 0;
          color: var(--muted, #776b58);
          font-size: 0.88rem;
          line-height: 1.5;
        }

        @media (max-width: 760px) {
          .tally-page .tally-control-layout {
            grid-template-columns: 1fr;
            gap: .75rem;
          }
          .tally-page .tally-toolbar {
            grid-template-columns: 1fr 1fr;
          }

          .tally-page .tally-summary,
          .tally-page .tally-live-summary {
            grid-template-columns: 1fr 1fr;
            gap: .5rem;
          }

          .tally-page .tally-live-summary .tally-summary-card { padding: .7rem; }
          .tally-page .tally-live-summary .tally-summary-number { font-size: 1.35rem; }

          .tally-page .tally-summary-card:last-child {
            grid-column: 1 / -1;
          }

          .tally-page .tally-scroll {
            max-height: min(68vh, 560px);
          }

          .tally-page .tally-table {
            font-size: 0.95rem;
          }

          .tally-page .tally-table thead th,
          .tally-page .tally-table td {
            min-width: 76px;
          }

          .tally-page .tally-table thead th:first-child,
          .tally-page .tally-table tbody th:first-child {
            min-width: 175px;
          }
        }

        /* AHBA compact tally: fit the operational board into one desktop viewport. */
        @media (min-width: 761px) and (min-height: 650px) {
          .tally-page {
            height: calc(100dvh - 154px);
            min-height: 490px;
            max-height: calc(100dvh - 154px);
            display: flex;
            flex-direction: column;
            gap: 6px;
            overflow: hidden;
          }
          .tally-page .page-head { flex: 0 0 auto; margin: 0; align-items: center; }
          .tally-page .page-head h1 { font-size: 1.45rem; line-height: 1.1; }
          .tally-page .page-head p { font-size: .72rem; }
          .tally-page .page-head .btn { min-height: 30px; padding: 5px 9px; font-size: .72rem; }
          .tally-page .tally-subtabs { flex: 0 0 auto; margin: 0 !important; }
          .tally-page .tally-subtabs .btn { min-height: 27px; padding: 4px 9px; font-size: .7rem; }
          .tally-page .tally-live-summary { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 6px; margin: 0; }
          .tally-page .tally-live-summary .tally-summary-card { padding: 5px 9px; border-radius: 8px; }
          .tally-page .tally-live-summary .tally-summary-number { margin: 1px 0; font-size: .98rem; line-height: 1; }
          .tally-page .tally-live-summary small { display: none; }
          .tally-page .tally-live-summary .muted { font-size: .65rem; }
          .tally-page .tally-control-panel { flex: 0 0 auto; padding: 7px 10px !important; margin: 0 !important; }
          .tally-page .tally-control-layout { grid-template-columns: minmax(190px,240px) minmax(0,1fr); gap: 6px 10px; align-items: center; }
          .tally-page .tally-view-tools { grid-column:1 / -1; display:flex; align-items:center; gap:6px; }
          .tally-page .tally-department-inline { gap:6px; }
          .tally-page .tally-department-inline label { font-size:.66rem; }
          .tally-page .tally-department-inline select { height:29px; min-height:29px; font-size:.7rem; }
          .tally-page .tally-toolbar > div { justify-content:flex-end; }
          .tally-page .tally-view-tabs { gap: 5px; }
          .tally-page .tally-view-tabs .btn { min-height: 29px; padding: 4px 9px; font-size: .72rem; }
          .tally-page .tally-toolbar { grid-template-columns: minmax(170px,1fr) minmax(210px,1fr); gap: 8px; }
          .tally-page .tally-toolbar label { font-size: .68rem; margin: 0 0 3px; }
          .tally-page .tally-toolbar select { min-height: 29px; height: 29px; padding: 4px 8px; font-size: .72rem; }
          .tally-page .tally-toolbar > div > div { gap: 4px !important; }
          .tally-page .tally-toolbar > div .btn { min-height: 28px; padding: 3px 8px; }
          .tally-page .tally-control-panel > .tally-note { display: none; }
          .tally-page .tally-department-summary { flex: 0 0 auto; grid-template-columns: repeat(3,minmax(0,1fr)); gap: 6px; margin: 0; }
          .tally-page .tally-department-summary-card { min-height: 0; padding: 6px 10px !important; border-radius: 9px; }
          .tally-page .tally-department-summary-card > .tally-summary-number { font-size: 1.18rem; line-height: 1.05; margin: 2px 0 0; }
          .tally-page .tally-department-summary-card > .muted { font-size: .66rem !important; }
          .tally-page .tally-weekly-board { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; padding: 8px 10px !important; margin: 0; overflow: hidden; }
          .tally-page .tally-edit-banner { flex: 0 0 auto; margin: 0 0 6px !important; padding: 0 0 6px !important; border-radius: 0; background: transparent; color: var(--text); box-shadow: none; border-bottom: 1px solid var(--tally-border); }
          .tally-page .tally-edit-banner h2 { font-size: .92rem; color: var(--text); }
          .tally-page .tally-edit-banner p { margin: 2px 0 0; color: var(--muted); font-size: .66rem; }
          .tally-page .tally-edit-banner .btn { min-height: 27px; padding: 4px 9px; font-size: .7rem; border-color: var(--tally-border); }
          .tally-page .tally-edit-banner .btn.primary { background: var(--accent); color: white; border-color: var(--accent); }
          .tally-page .tally-edit-banner .btn:not(.primary) { background: var(--card); color: var(--text); }
          .tally-page .tally-scroll.tally-desktop-table { flex: 1 1 auto; min-height: 0; height: 100%; max-height: none; overflow: auto; border-radius: 8px; }
          .tally-page .tally-table { width: 100%; min-width: 0; font-size: .72rem; }
          .tally-page .tally-table thead th { height: 30px; min-width: 0; padding: 3px 5px; font-size: .68rem; }
          .tally-page .tally-table thead th:first-child,
          .tally-page .tally-table tbody th:first-child { min-width: 126px; width: 126px; padding: 3px 8px; font-size: .68rem; }
          .tally-page .tally-table thead th:nth-last-child(-n+2) { min-width: 58px; width: 58px; }
          .tally-page .tally-table td { min-width: 0; height: 16px; padding: 0 3px; font-size: .66rem; }
          .tally-page .tally-table td strong { font-size: .7rem !important; min-width: 0 !important; min-height: 0 !important; padding: 2px 4px; border-radius: 5px !important; }
          .tally-page .tally-table input { width: 48px !important; min-height: 16px !important; height: 16px; padding: 0 2px; font-size: .65rem !important; border-radius: 4px !important; }
          .tally-page .tally-table tbody tr.tally-total-installed-row th,
          .tally-page .tally-table tbody tr.tally-total-installed-row td { bottom: 20px; }
          .tally-page .tally-table tbody tr.tally-teams-present-row th,
          .tally-page .tally-table tbody tr.tally-teams-present-row td { bottom: 0; }
          .tally-page .tally-weekly-board > .tally-note { display: none; }
          .tally-page.tally-can-edit > .tally-team-summary-card { display: none; }
          .tally-page .tally-workspace-layout {
            flex: 1 1 auto;
            min-height: 0;
            display: grid;
            grid-template-columns: minmax(0, 1fr) 188px;
            grid-template-rows: minmax(0, 1fr);
            gap: 8px;
            align-items: stretch;
          }
          .tally-page .tally-workspace-layout > .tally-department-summary {
            grid-column: 2;
            grid-row: 1;
            display: flex;
            flex-direction: column;
            gap: 7px;
            margin: 0;
            min-width: 0;
            align-self: start;
          }
          .tally-page .tally-workspace-layout > .tally-weekly-board {
            grid-column: 1;
            grid-row: 1;
            min-width: 0;
            height: 100%;
          }
          .tally-page .tally-department-summary-card {
            padding: 8px 10px !important;
            min-height: 0;
            border-radius: 10px;
            background: linear-gradient(145deg,var(--tally-card),var(--tally-soft));
          }
          .tally-page .tally-department-summary-card > .tally-summary-number {
            font-size: 1.3rem;
            line-height: 1.05;
            margin: 3px 0 1px;
          }
          .tally-page .tally-department-summary-card > .muted { font-size: .66rem !important; }
          .tally-page .tally-summary-card { box-shadow: none; }
          .tally-page .notice { flex: 0 0 auto; margin: 0; padding: 5px 8px; font-size: .72rem; }
        }
        @media (max-width: 760px), (max-height: 649px) {
          .tally-page { height: auto; max-height: none; min-height: 0; overflow: visible; }
          .tally-page .tally-weekly-board { overflow: visible; }
          .tally-page .tally-workspace-layout { display: flex; flex-direction: column; flex: initial; min-height: 0; }
          .tally-page .tally-workspace-layout > .tally-department-summary { display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); }
          .tally-page .tally-workspace-layout > .tally-weekly-board { height: auto; }
        }
/* Excel import confirmation dialog */
.tally-import-backdrop{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;padding:1.25rem;background:rgba(10,22,38,.58);backdrop-filter:blur(7px);-webkit-backdrop-filter:blur(7px)}
.tally-import-modal{width:min(920px,calc(100vw - 2.5rem));max-height:min(88dvh,900px);overflow:auto;padding:clamp(1rem,2vw,1.5rem);border:1px solid var(--tally-border);box-shadow:0 28px 90px rgba(0,0,0,.28);border-radius:18px;background:var(--card,#fff)}
.tally-import-metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:.65rem;margin:.9rem 0}
.tally-import-metrics .tally-summary-card{min-width:0;padding:.8rem;min-height:auto}
.tally-import-metrics .tally-summary-number{font-size:1.55rem}
.tally-import-explainer{padding:.85rem 1rem;border:1px solid var(--tally-border);border-radius:12px;background:var(--surface,var(--card));line-height:1.5}
.tally-import-explainer p{margin:.35rem 0 0}
.tally-import-warning{margin:.75rem 0}
.tally-import-table-wrap{max-height:34dvh;overflow:auto;border:1px solid var(--tally-border);border-radius:10px;margin-top:.8rem}
.tally-import-table-wrap .tally-table{margin:0}
.tally-import-actions{display:flex;justify-content:flex-end;gap:.6rem;margin-top:1rem}
@media(max-width:640px){.tally-import-backdrop{padding:.5rem;align-items:flex-end}.tally-import-modal{width:100%;max-height:92dvh;border-radius:18px 18px 10px 10px}.tally-import-metrics{grid-template-columns:1fr 1fr}.tally-import-metrics .tally-summary-card:first-child{grid-column:1/-1}.tally-import-table-wrap{max-height:30dvh}}

/* Keep both calculation rows pinned independently of the scrolling team rows.
   Sticky positioning on table rows is inconsistent in Chromium; pin the cells. */
.tally-page .tally-table tbody tr.tally-total-installed-row > th,
.tally-page .tally-table tbody tr.tally-total-installed-row > td {
  position: sticky !important;
  bottom: 42px !important;
  z-index: 5 !important;
  background: #e5f2e9 !important;
  color: #145332 !important;
  font-weight: 850 !important;
  border-top: 2px solid #2b8a57 !important;
}
.tally-page .tally-table tbody tr.tally-teams-present-row > th,
.tally-page .tally-table tbody tr.tally-teams-present-row > td {
  position: sticky !important;
  bottom: 0 !important;
  z-index: 5 !important;
  background: #e8eef8 !important;
  color: #244c80 !important;
  font-weight: 850 !important;
  border-bottom: 0 !important;
}
.tally-page .tally-table tbody tr.tally-total-installed-row > th:first-child,
.tally-page .tally-table tbody tr.tally-teams-present-row > th:first-child {
  left: 0 !important;
  z-index: 7 !important;
}
      .tally-page .tally-total-loads-backdrop { position:fixed; inset:0; z-index:1200; background:rgba(12,22,36,.38); backdrop-filter:blur(3px); display:flex; align-items:center; justify-content:center; padding:24px; }
      .tally-page .tally-total-loads-window { width:min(96vw,1500px); height:min(88vh,900px); margin:0 !important; padding:0 !important; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 24px 80px rgba(0,0,0,.28); border:1px solid var(--tally-border); }
      .tally-page .tally-total-loads-windowbar { flex:0 0 auto; display:flex; align-items:center; justify-content:space-between; gap:12px; padding:10px 14px; border-bottom:1px solid var(--tally-border); background:var(--tally-soft); }
      .tally-page .tally-total-loads-window-actions { display:flex; gap:6px; }
      .tally-page .tally-total-loads-window-actions .btn { min-width:34px; min-height:30px; padding:3px 9px; font-size:1rem; }
      .tally-page .tally-total-loads-windowbody { flex:1 1 auto; min-height:0; overflow:auto; padding:14px; }
      .tally-page .tally-total-loads-minimized { position:fixed; right:24px; bottom:20px; z-index:1201; display:flex; align-items:center; gap:12px; border:1px solid var(--tally-border); border-radius:12px; padding:11px 16px; background:var(--tally-card); color:var(--text); box-shadow:0 8px 28px rgba(0,0,0,.2); font-weight:750; cursor:pointer; }
      .tally-page .tally-total-loads-window .tally-total-loads-scroll { max-height:none !important; max-height:calc(88vh - 330px) !important; }
      @media(max-width:760px) { .tally-page .tally-total-loads-backdrop { padding:8px; align-items:stretch; } .tally-page .tally-total-loads-window { width:100%; height:100%; max-height:100%; } .tally-page .tally-total-loads-windowbody { padding:9px; } .tally-page .tally-total-loads-window .tally-total-loads-scroll { max-height:calc(100% - 280px) !important; } }

            /* Total Loads is a wide daily ledger: preserve readable day columns and scroll horizontally. */
      .tally-page .tally-total-loads-scroll { width:100%; max-width:100%; overflow:auto !important; overscroll-behavior:contain; }
      .tally-page .tally-total-loads-table { width:max-content !important; min-width:max-content !important; table-layout:auto !important; border-collapse:separate; border-spacing:0; }
      .tally-page .tally-total-loads-table th,
      .tally-page .tally-total-loads-table td { box-sizing:border-box; }
      .tally-page .tally-total-loads-table thead th:not(:first-child):not(:nth-last-child(-n+5)),
      .tally-page .tally-total-loads-table tbody td:not(:nth-child(1)):not(:nth-last-child(-n+5)),
      .tally-page .tally-total-loads-table tfoot td:not(:nth-child(1)):not(:nth-last-child(-n+5)) { width:58px !important; min-width:58px !important; max-width:58px !important; padding:5px 3px !important; text-align:center; white-space:nowrap !important; }
      .tally-page .tally-total-loads-table thead th:not(:first-child):not(:nth-last-child(-n+5)) { height:48px; line-height:1.2; font-size:.7rem !important; white-space:normal !important; overflow:hidden !important; }
      .tally-page .tally-total-loads-table th:first-child,
      .tally-page .tally-total-loads-table tbody th:first-child { position:sticky; left:0; z-index:4; width:132px !important; min-width:132px !important; max-width:132px !important; background:#e8eef8; white-space:nowrap; }
      .tally-page .tally-total-loads-table thead th:first-child { z-index:7; background:#dce7f3; }
      .tally-page .tally-total-loads-table thead th:nth-last-child(-n+5),
      .tally-page .tally-total-loads-table tbody td:nth-last-child(-n+5),
      .tally-page .tally-total-loads-table tfoot td:nth-last-child(-n+5) { min-width:96px !important; width:96px !important; max-width:130px !important; white-space:nowrap !important; }
      /* Keep Canceled and Completion rate visible at the right edge during horizontal scrolling. */
      .tally-page .tally-total-loads-table thead th:nth-last-child(1),
      .tally-page .tally-total-loads-table tbody td:nth-last-child(1),
      .tally-page .tally-total-loads-table tfoot td:nth-last-child(1) {
        position:sticky; right:0; z-index:5; width:132px !important; min-width:132px !important; max-width:132px !important;
        background:#8a641f; color:#fff; box-shadow:-3px 0 6px rgba(25,40,60,.10);
      }
      .tally-page .tally-total-loads-table tbody td:nth-last-child(1),
      .tally-page .tally-total-loads-table tfoot td:nth-last-child(1) { background:#f0f3f8; color:inherit; }
      .tally-page .tally-total-loads-table thead th:nth-last-child(2),
      .tally-page .tally-total-loads-table tbody td:nth-last-child(2),
      .tally-page .tally-total-loads-table tfoot td:nth-last-child(2) {
        position:sticky; right:132px; z-index:5; width:104px !important; min-width:104px !important; max-width:104px !important;
        background:#8a641f; color:#fff; box-shadow:-3px 0 6px rgba(25,40,60,.08);
      }
      .tally-page .tally-total-loads-table tbody td:nth-last-child(2),
      .tally-page .tally-total-loads-table tfoot td:nth-last-child(2) { background:#f0f3f8; color:inherit; }
      .tally-page .tally-total-loads-table thead th:nth-last-child(1),
      .tally-page .tally-total-loads-table thead th:nth-last-child(2) { z-index:8; }
      .tally-page .tally-total-loads-table tbody td > div { min-width:0; }
      .tally-page .tally-total-loads-table tbody td > div span,
      .tally-page .tally-total-loads-table tfoot td > div span { font-size:.68rem; }

      /* Table-first desktop layout: compress navigation and reporting controls. */
      @media (min-width: 761px) and (min-height: 650px) {
        .tally-page { min-height:0; height:calc(100dvh - 74px); max-height:calc(100dvh - 74px); overflow:hidden; display:flex; flex-direction:column; gap:6px; }
        .tally-page > .card:first-of-type { flex:0 0 auto; min-height:0; padding:6px 12px !important; margin:0 !important; border-radius:10px !important; }
        .tally-page > .card:first-of-type label { display:flex; align-items:center; gap:8px; font-size:.72rem; }
        .tally-page > .card:first-of-type select { min-height:32px; height:32px; margin-left:0 !important; min-width:190px !important; padding:4px 9px; font-size:.78rem; }
        .tally-page > .card:first-of-type > span { font-size:.7rem !important; }
        .tally-page .page-head { flex:0 0 auto; margin:0 !important; padding:0 0 5px; align-items:center; }
        .tally-page .page-head h1 { font-size:1.35rem; line-height:1.1; margin:0; }
        .tally-page .page-head p { font-size:.68rem; }
        .tally-page .page-head .btn { min-height:30px; padding:5px 9px; font-size:.7rem; }
        .tally-page .tally-subtabs { flex:0 0 auto; margin:0 !important; }
        .tally-page .tally-subtabs .btn { min-height:25px; padding:3px 8px; font-size:.66rem; }
        .tally-page .tally-live-summary { flex:0 0 auto; display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:6px; margin:0 !important; }
        .tally-page .tally-live-summary .tally-summary-card { padding:5px 10px !important; min-height:42px; border-radius:9px; display:grid; grid-template-columns:1fr auto; align-items:center; column-gap:10px; }
        .tally-page .tally-live-summary .tally-summary-card > .muted { font-size:.64rem; }
        .tally-page .tally-live-summary .tally-summary-number { grid-column:2; grid-row:1 / span 2; font-size:1.15rem; line-height:1; margin:0; }
        .tally-page .tally-live-summary .tally-summary-card small { grid-column:1; font-size:.58rem; line-height:1.1; }
        .tally-page .tally-control-panel { flex:0 0 auto; padding:5px 9px !important; margin:0 !important; border-radius:10px; }
        .tally-page .tally-control-layout { grid-template-columns:auto auto minmax(220px,1fr); gap:10px; align-items:center; }
        .tally-page .tally-view-tabs { gap:5px; }
        .tally-page .tally-view-tabs .btn { min-height:29px; padding:4px 9px; font-size:.7rem; }
        .tally-page .tally-toolbar { display:block; }
        .tally-page .tally-toolbar label { display:none !important; }
        .tally-page .tally-toolbar > div > div { gap:6px !important; }
        .tally-page .tally-toolbar .btn { min-height:28px; padding:3px 9px; }
        .tally-page .tally-control-panel > .tally-note { display:none; }
        .tally-page .tally-workspace-layout { flex:1 1 auto; min-height:240px; }
        .tally-page .tally-workspace-layout > .tally-weekly-board { min-height:0; height:100%; }
        .tally-page .tally-weekly-board { padding:8px !important; margin:0 !important; }
        .tally-page .tally-edit-banner { margin:0 0 5px !important; padding:0 0 5px !important; }
        .tally-page .tally-edit-banner h2 { font-size:.86rem; }
        .tally-page .tally-edit-banner p { font-size:.62rem; margin:1px 0 0; }
        .tally-page .tally-edit-banner .btn { min-height:26px; padding:3px 8px; font-size:.68rem; }
        .tally-page .tally-scroll.tally-desktop-table { max-height:none; height:100%; flex:1 1 auto; min-height:0; }
      }
      `}</style>

      {selectedDepartmentCode === 'QA' && <div className="card" style={{display:'flex',alignItems:'center',gap:'.75rem',padding:'.65rem .8rem',borderRadius:14,marginBottom:'1rem',flexWrap:'wrap'}}>
        <label style={{fontWeight:750}}>Department
          <select value={departmentId} onChange={event=>setDepartmentId(event.target.value)} style={{marginLeft:'.65rem',minWidth:220}}>
            {departments.filter(item=>item.active).sort((a,b)=>a.code.localeCompare(b.code)).map(item=><option key={item.id} value={item.id}>{item.code} — {item.name}</option>)}
          </select>
        </label>
        <span className="muted" style={{fontSize:'.8rem'}}>Counted reports · QA activity</span>
      </div>}
      {selectedDepartmentCode === 'QA' ? <>
        <div className="page-head">
          <div>
            <h1>QA Counted Report</h1>
            <p className="muted" style={{margin:0}}>Daily JO Loaded and JO Visited · source: QA ATTENDANCE 2026 workbook</p>
          </div>
          <div style={{display:'flex',gap:'.5rem',alignItems:'center',flexWrap:'wrap'}}>
            <label>Report month
              <select value={month} onChange={event=>{setMonth(event.target.value);setQaWeekOffset(0)}}>
                <option value="2026-11">November 2026</option>
                <option value="2026-12">December 2026</option>
              </select>
            </label>
            <button type="button" className="btn" onClick={()=>window.print()}>Print report</button>
          </div>
        </div>
        {qaError && <div className="notice error">{qaError}</div>}
        {qaLoading || qaDailyLoading ? <div className="card"><p className="muted">Loading QA daily counts…</p></div> : (() => {
          const reportRows = qaRows.filter(row=>row.report_month.startsWith(month)).sort((a,b)=>a.team_code.localeCompare(b.team_code))
          const monthDatesLocal = getMonthDates(month)
          const weekRanges = getMonthWeekRanges(month)
          const week = weekRanges[Math.min(Math.max(qaWeekOffset,0),weekRanges.length-1)]
          const weekDates = monthDatesLocal.filter(date=>date>=week.start && date<=week.end)
          const detailRows = qaDailyRows.filter(row=>row.team_code!=='__TOTAL__')
          const totalRows = qaDailyRows.filter(row=>row.team_code==='__TOTAL__')
          const recordByKey = new Map(detailRows.map(row=>[`${row.team_code}|${row.report_date}`,row]))
          const reportedByDate = new Map(totalRows.map(row=>[row.report_date,Number(row.reported_total_visited||0)]))
          const getDaily = (teamCode:string,date:string) => recordByKey.get(`${teamCode}|${date}`)
          const sumMetric = (teamCode:string| null, datesToSum:string[], metric:'jo_loaded'|'jo_visited') =>
            datesToSum.reduce((sum,date)=>sum+(teamCode ? Number(getDaily(teamCode,date)?.[metric]||0) : detailRows.filter(row=>row.report_date===date).reduce((v,row)=>v+Number(row[metric]||0),0)),0)
          const loaded = sumMetric(null,monthDatesLocal,'jo_loaded')
          const visited = sumMetric(null,monthDatesLocal,'jo_visited')
          const reported = monthDatesLocal.reduce((sum,date)=>sum+(reportedByDate.get(date)||0),0)
          const gap = visited-reported
          const weeklyLoaded = sumMetric(null,weekDates,'jo_loaded')
          const weeklyVisited = sumMetric(null,weekDates,'jo_visited')
          const teamDailyTotals = (date:string) => ({
            loaded:sumMetric(null,[date],'jo_loaded'),
            visited:sumMetric(null,[date],'jo_visited')
          })
          const teamWTD = (teamCode:string,metric:'jo_loaded'|'jo_visited')=>sumMetric(teamCode,weekDates,metric)
          const teamMTD = (teamCode:string,metric:'jo_loaded'|'jo_visited')=>sumMetric(teamCode,monthDatesLocal,metric)
          const teamLabel = (teamCode:string)=>reportRows.find(row=>row.team_code===teamCode)?.source_team_label ?? detailRows.find(row=>row.team_code===teamCode)?.source_team_label ?? ''
          const present = (date:string)=>new Set(detailRows.filter(row=>row.report_date===date && (Number(row.jo_loaded)>0 || Number(row.jo_visited)>0)).map(row=>row.team_code)).size
          return <>
            <div className="tally-live-summary" style={{gridTemplateColumns:'repeat(3,minmax(0,1fr))'}}>
              <div className="tally-summary-card"><div className="muted">JO Loaded · MTD</div><div className="tally-summary-number">{loaded.toLocaleString()}</div><small className="muted">Individual team daily records</small></div>
              <div className="tally-summary-card"><div className="muted">JO Visited · team detail</div><div className="tally-summary-number">{visited.toLocaleString()}</div><small className="muted">Sum of daily team entries</small></div>
              <div className="tally-summary-card"><div className="muted">Workbook daily total</div><div className="tally-summary-number">{reported.toLocaleString()}</div><small className="muted">{gap ? `${gap} visit difference to review` : 'Reconciled'}</small></div>
            </div>
            <div className="card tally-weekly-board">
              <div className="tally-edit-banner" style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:'.75rem',flexWrap:'wrap'}}>
                <div><h2>QA — {month==='2026-11'?'November':'December'} 2026</h2><p>Daily team count · loaded / visited · historical workbook labels retained</p></div>
                <div style={{display:'flex',alignItems:'center',gap:'.4rem'}}>
                  <button type="button" className="btn" aria-label="Previous QA week" disabled={qaWeekOffset<=0} onClick={()=>setQaWeekOffset(v=>Math.max(0,v-1))}>←</button>
                  <span style={{fontSize:'.78rem',fontWeight:750,whiteSpace:'nowrap'}}>{new Date(week.start+'T12:00:00').toLocaleDateString('en-US',{month:'short',day:'numeric'})} – {new Date(week.end+'T12:00:00').toLocaleDateString('en-US',{month:'short',day:'numeric'})}</span>
                  <button type="button" className="btn" aria-label="Next QA week" disabled={qaWeekOffset>=weekRanges.length-1} onClick={()=>setQaWeekOffset(v=>Math.min(weekRanges.length-1,v+1))}>→</button>
                </div>
              </div>
              <div className="tally-scroll" role="region" aria-label="QA daily counted report table" tabIndex={0}>
                <table className="tally-table qa-daily-table">
                  <thead><tr>
                    <th>QA Team / Source label</th>
                    {monthDatesLocal.map(date=><th key={date}><span style={{display:'block',fontSize:'.65rem',opacity:.75}}>{new Date(date+'T12:00:00').toLocaleDateString('en-US',{weekday:'short'})}</span>{Number(date.slice(8))}</th>)}
                    <th title="Selected week total">WTD</th><th title="Month to date">MTD</th>
                  </tr></thead>
                  <tbody>
                    {reportRows.map(row=><tr key={row.team_code}>
                      <th scope="row"><strong>{row.team_code}</strong><span style={{display:'block',fontSize:'.68rem',fontWeight:500,opacity:.78,whiteSpace:'normal'}}>{teamLabel(row.team_code)}</span></th>
                      {monthDatesLocal.map(date=>{
                        const daily=getDaily(row.team_code,date)
                        const load=Number(daily?.jo_loaded||0), visit=Number(daily?.jo_visited||0)
                        return <td key={date} title={`${row.team_code} · ${date} · ${teamLabel(row.team_code)}`} style={{minWidth:62}}>
                          <span style={{display:'block',fontSize:'.69rem',fontWeight:800,color:'#176b43'}}>L {load}</span>
                          <span style={{display:'block',fontSize:'.69rem',fontWeight:800,color:'#315b8b'}}>V {visit}</span>
                        </td>
                      })}
                      <td><strong style={{display:'block',fontSize:'.68rem',color:'#176b43'}}>L {teamWTD(row.team_code,'jo_loaded')}</strong><strong style={{display:'block',fontSize:'.68rem',color:'#315b8b'}}>V {teamWTD(row.team_code,'jo_visited')}</strong></td>
                      <td><strong style={{display:'block',fontSize:'.68rem',color:'#176b43'}}>L {teamMTD(row.team_code,'jo_loaded')}</strong><strong style={{display:'block',fontSize:'.68rem',color:'#315b8b'}}>V {teamMTD(row.team_code,'jo_visited')}</strong></td>
                    </tr>)}
                    <tr className="tally-total-installed-row">
                      <th scope="row">TOTAL LOADED / VISITED</th>
                      {monthDatesLocal.map(date=>{const total=teamDailyTotals(date);return <td key={date}><strong style={{display:'block',fontSize:'.68rem'}}>L {total.loaded}</strong><strong style={{display:'block',fontSize:'.68rem'}}>V {total.visited}</strong></td>})}
                      <td><strong style={{display:'block',fontSize:'.68rem'}}>L {weeklyLoaded}</strong><strong style={{display:'block',fontSize:'.68rem'}}>V {weeklyVisited}</strong></td>
                      <td><strong style={{display:'block',fontSize:'.68rem'}}>L {loaded}</strong><strong style={{display:'block',fontSize:'.68rem'}}>V {visited}</strong></td>
                    </tr>
                    <tr className="tally-teams-present-row">
                      <th scope="row">TEAMS PRESENT</th>
                      {monthDatesLocal.map(date=><td key={date}><strong>{present(date)}</strong></td>)}
                      <td><strong>{new Set(detailRows.filter(row=>weekDates.includes(row.report_date)&&(Number(row.jo_loaded)>0||Number(row.jo_visited)>0)).map(row=>row.team_code)).size}</strong></td>
                      <td><strong>{new Set(detailRows.filter(row=>Number(row.jo_loaded)>0||Number(row.jo_visited)>0).map(row=>row.team_code)).size}</strong></td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <p className="tally-note">Each daily cell shows JO Loaded (L) and JO Visited (V). WTD follows the selected calendar week; MTD covers the full selected month. Teams Present counts teams with at least one loaded or visited JO that day.</p>
            </div>
            {gap!==0 && <div className="notice warning"><strong>Needs review — {gap} visits discrepancy.</strong> Team daily detail totals {visited}, while the workbook daily grand-total row adds up to {reported}. The source values are preserved separately.</div>}
            <p className="muted" style={{fontSize:'.78rem'}}>Historical team labels remain exactly as recorded in the workbook. November includes QAS04 / Reynaldo Magallanes with no JO counts; December QAS04 is recorded as “Team 09 - Bolivar / Tagalog”. QAS05 has no source activity row.</p>
          </>
        })()}
      </> : <>
      <div className="page-head">
        <div>
          <h1>Installation Tally</h1>
          <p className="muted" style={{ margin: 0 }}>
            Weekly installation performance by team
          </p>
        </div>

        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          {canEdit && (
            <label className="btn" style={{ cursor: importing ? 'wait' : 'pointer' }}>
              {importing ? 'Importing…' : 'Import Excel'}
              <input
                type="file"
                accept=".xlsx,.xls"
                disabled={importing || loading}
                onChange={event => {
                  void previewExcel(event.target.files?.[0])
                  event.currentTarget.value = ''
                }}
                style={{ display: 'none' }}
              />
            </label>
          )}
          {canEdit && <>
            <button type="button" className="btn primary" onClick={() => { setExportDepartmentId(departmentId || departments.find(item => item.active)?.id || ''); setExportDialogOpen(true) }} disabled={loading || teams.length === 0 || departments.length === 0}>
              Export full month · Excel
            </button>
            <button type="button" className="btn" onClick={exportCsv} disabled={loading || activeTeams.length === 0}>
              Export current view · CSV
            </button>
          </>}
        </div>
      </div>

      {exportDialogOpen && <div className="tally-quota-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) setExportDialogOpen(false) }}>
        <section className="card tally-quota-modal" role="dialog" aria-modal="true" aria-labelledby="tally-export-title" style={{maxWidth:460}}>
          <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:12}}>
            <div><h2 id="tally-export-title" style={{margin:0,fontSize:'1.05rem'}}>Export monthly Excel</h2><p className="muted" style={{margin:'.25rem 0 0'}}>Choose one department for {month}</p></div>
            <button type="button" className="btn" onClick={()=>setExportDialogOpen(false)}>Close</button>
          </div>
          <label style={{display:'grid',gap:6,marginTop:18,fontWeight:650}}>Department
            <select className="input" value={exportDepartmentId} onChange={event=>setExportDepartmentId(event.target.value)}>
              <option value="">Select department</option>
              {departments.filter(item=>item.active).sort((a,b)=>a.code.localeCompare(b.code)).map(item=><option key={item.id} value={item.id}>{item.code} — {item.name}</option>)}
            </select>
          </label>
          <p className="muted" style={{fontSize:'.82rem',marginTop:10}}>The workbook will include all active teams and imported work orders for the selected department and entire calendar month.</p>
          <div style={{display:'flex',justifyContent:'flex-end',gap:8,marginTop:18}}>
            <button type="button" className="btn" onClick={()=>setExportDialogOpen(false)}>Cancel</button>
            <button type="button" className="btn primary" disabled={!exportDepartmentId} onClick={()=>exportMonthlyExcel(exportDepartmentId)}>Download Excel</button>
          </div>
        </section>
      </div>}

      {quotaOpen&&<div className="tally-quota-backdrop" role="presentation" onMouseDown={e=>{if(e.target===e.currentTarget)setQuotaOpen(false)}}>
        <section className="card tally-quota-modal" role="dialog" aria-modal="true" aria-label="Monthly team quota">
          <div style={{display:'flex',justifyContent:'space-between',gap:'.75rem',alignItems:'center',flexWrap:'wrap'}}>
            <div>
              <h2 style={{margin:0,fontSize:'1.05rem'}}>Monthly team quota</h2>
              <p className="muted" style={{margin:'.2rem 0 0'}}>One shared target for every active team · {month} · Default: 50 per team</p>
            </div>
            <div style={{display:'flex',alignItems:'center',gap:'.5rem',flexWrap:'wrap'}}>
              <strong>{activeTeams.filter(team=>getMTD(team.id)>=getTeamQuota(team.id)).length} / {activeTeams.length} teams at quota</strong>
              <button type="button" className="btn primary" onClick={exportMonthlyQuotaPdf} disabled={activeTeams.length===0}>Export PDF</button>
              {canEdit && !quotaEditMode && <button type="button" className="btn" onClick={()=>{
                const currentTargets=activeTeams.map(team=>getTeamQuota(team.id))
                const uniform=currentTargets.length>0 && currentTargets.every(value=>value===currentTargets[0])
                setQuotaDraft(uniform?currentTargets[0]:50)
                setQuotaEditMode(true)
              }}>Edit overall target</button>}
              {canEdit && quotaEditMode && <>
                <button type="button" className="btn secondary" disabled={savingQuota} onClick={()=>{setQuotaDraft(50);setQuotaEditMode(false)}}>Cancel</button>
                <button type="button" className="btn primary" disabled={savingQuota || activeTeams.length===0} onClick={()=>void saveQuotaTargets()}>{savingQuota?'Saving…':'Apply to all teams'}</button>
              </>}
              <button type="button" className="btn secondary" onClick={()=>setQuotaOpen(false)}>Close ✕</button>
            </div>
          </div>
          {quotaEditMode && <div style={{display:'flex',alignItems:'center',gap:'.75rem',flexWrap:'wrap',padding:'.85rem',marginTop:'.8rem',border:'1px solid var(--border)',borderRadius:12,background:'var(--surface, var(--card))'}}>
            <label htmlFor="overall-team-quota" style={{fontWeight:800}}>Monthly target per team</label>
            <input id="overall-team-quota" aria-label="Overall monthly quota per team" type="number" min="0" step="1" inputMode="numeric" value={quotaDraft} onChange={e=>setQuotaDraft(e.target.value===''?0:Number(e.target.value))} style={{width:110,minHeight:40,textAlign:'right',border:'1px solid var(--border)',borderRadius:8,padding:'.4rem',background:'var(--card)',color:'var(--text)',fontWeight:800}} />
            <span className="muted" style={{fontSize:'.82rem'}}>This single value will replace the target for all {activeTeams.length} active teams in this department for {month}.</span>
          </div>}
          <div style={{display:'flex',justifyContent:'flex-end',alignItems:'center',gap:'.55rem',marginTop:'.85rem',flexWrap:'wrap'}}>
            <label htmlFor="monthly-quota-sort" className="muted" style={{fontSize:'.82rem',fontWeight:700}}>Sort by team total</label>
            <select id="monthly-quota-sort" aria-label="Sort monthly quota teams by total" value={quotaSort} onChange={e=>setQuotaSort(e.target.value as 'high-low' | 'low-high')} style={{minHeight:38,border:'1px solid var(--border)',borderRadius:8,padding:'.35rem .65rem',background:'var(--card)',color:'var(--text)'}}>
              <option value="">Select sort order</option>
              <option value="high-low">Highest to lowest</option>
              <option value="low-high">Lowest to highest</option>
            </select>
          </div>
          <div style={{overflowX:'auto',marginTop:'.5rem'}}>
            <table style={{width:'100%',borderCollapse:'collapse',fontSize:'.9rem'}}>
              <thead><tr>
                <th style={{textAlign:'left',padding:'.55rem'}}>Team</th>
                <th style={{textAlign:'right',padding:'.55rem'}}>Team Total</th>
                <th style={{textAlign:'right',padding:'.55rem'}}>Scheduled Days</th>
                <th style={{textAlign:'right',padding:'.55rem'}}>Target</th>
                <th style={{textAlign:'right',padding:'.55rem'}}>Completion rate</th>
                <th style={{textAlign:'right',padding:'.55rem'}}>Shortfall</th>
                <th style={{textAlign:'left',padding:'.55rem'}}>Status</th>
              </tr></thead>
              <tbody>{(quotaSort ? [...activeTeams].sort((a,b)=>quotaSort==='high-low'?getMTD(b.id)-getMTD(a.id):getMTD(a.id)-getMTD(b.id)) : activeTeams).map(team=>{
                const total=getMTD(team.id)
                const target=getTeamQuota(team.id)
                const teamLoads=monthLoads.filter(row=>row.team_id===team.id)
                const completedLoads=teamLoads.filter(row=>String(row.status).trim().toUpperCase()==='COMPLETED').length
                const completionRate=teamLoads.length?(completedLoads/teamLoads.length)*100:null
                const shortfall=Math.max(0,target-total)
                const critical=target>0 && total<=target*.4
                const nte=target>0 && total<=target*.6
                const below=total<target
                return <tr key={team.id} style={{background:critical?'rgba(220,38,38,.16)':nte?'rgba(220,38,38,.10)':below?'rgba(217,119,6,.08)':'rgba(22,163,74,.07)',borderTop:'1px solid var(--border)'}}>
                  <th scope="row" style={{textAlign:'left',padding:'.65rem',fontWeight:800}}>{team.code} · {team.name}</th>
                  <td style={{textAlign:'right',padding:'.65rem',fontWeight:900,fontVariantNumeric:'tabular-nums',position:'relative'}}>
                    <button type="button"
                      onMouseEnter={()=>setHoveredQuotaPreview(team.id)}
                      onMouseLeave={()=>setHoveredQuotaPreview(current=>current===team.id?null:current)}
                      onFocus={()=>setHoveredQuotaPreview(team.id)}
                      onBlur={()=>setHoveredQuotaPreview(current=>current===team.id?null:current)}
                      onClick={()=>{setSelectedQuotaTeamId(team.id);setHoveredQuotaPreview(null)}}
                      aria-label={`View load breakdown for ${team.code}`}
                      style={{position:'relative',zIndex:hoveredQuotaPreview===team.id?3:1,border:0,background:'transparent',color:'inherit',font:'inherit',fontWeight:900,cursor:'pointer',padding:'.15rem .35rem',borderRadius:7,textDecoration:'underline',textDecorationStyle:'dotted',textUnderlineOffset:4}}>
                      {total}
                    </button>
                    {hoveredQuotaPreview===team.id && <div role="status" style={{position:'absolute',top:'calc(100% + 2px)',right:0,zIndex:10,display:'block',width:'190px',maxWidth:'min(190px, 90vw)',boxSizing:'border-box',padding:'.6rem .7rem',borderRadius:9,background:'#ffffff',color:'#172033',border:'1px solid #cbd5e1',boxShadow:'0 8px 20px rgba(15,23,42,.18)',textAlign:'left',fontSize:'.78rem',lineHeight:1.4,fontWeight:500,pointerEvents:'none'}}>
                      <strong style={{display:'block',marginBottom:'.3rem',fontSize:'.8rem',color:'#172033'}}>{team.code} · {month}</strong>
                      <div style={{display:'flex',justifyContent:'space-between',gap:'.75rem',padding:'.1rem 0'}}><span>Completed</span><b>{completedLoads.toLocaleString()}</b></div>
                      <div style={{display:'flex',justifyContent:'space-between',gap:'.75rem',padding:'.1rem 0'}}><span>Incomplete</span><b>{teamLoads.filter(row=>String(row.status).trim().toUpperCase()==='INCOMPLETE').length.toLocaleString()}</b></div>
                      <div style={{display:'flex',justifyContent:'space-between',gap:'.75rem',padding:'.1rem 0'}}><span>Canceled</span><b>{teamLoads.filter(row=>String(row.status).trim().toUpperCase()==='CANCELED').length.toLocaleString()}</b></div>
                      <span style={{display:'block',marginTop:'.3rem',paddingTop:'.3rem',borderTop:'1px solid #e2e8f0',color:'#64748b',fontSize:'.72rem'}}>Click the total for full details</span>
                    </div>}
                  </td>
                  <td tabIndex={0} aria-label={'Scheduled days for ' + team.code}
                    onMouseEnter={()=>setHoveredScheduledPreview(team.id)}
                    onMouseLeave={()=>setHoveredScheduledPreview(current=>current===team.id?null:current)}
                    onFocus={()=>setHoveredScheduledPreview(team.id)}
                    onBlur={()=>setHoveredScheduledPreview(current=>current===team.id?null:current)}
                    style={{textAlign:'right',padding:'.65rem',fontWeight:800,fontVariantNumeric:'tabular-nums',position:'relative'}}>
                    <span style={{textDecoration:'underline',textDecorationStyle:'dotted',textUnderlineOffset:3,cursor:'help'}}>{scheduledDays[team.id] ?? 0}</span>
                    {hoveredScheduledPreview===team.id && <div role="status" style={{position:'absolute',top:'calc(100% + 2px)',right:0,zIndex:20,width:190,maxWidth:'min(190px,90vw)',boxSizing:'border-box',padding:'.6rem .7rem',borderRadius:9,background:'#fff',color:'#172033',border:'1px solid #cbd5e1',boxShadow:'0 8px 20px rgba(15,23,42,.18)',textAlign:'left',fontSize:'.76rem',lineHeight:1.4,fontWeight:500}}>
                      <strong style={{display:'block',marginBottom:'.3rem',color:'#172033'}}>{team.code} · Scheduled dates</strong>
                      {(scheduledDayDates[team.id] ?? []).length ? <div style={{display:'grid',gridTemplateColumns:'repeat(3,minmax(0,1fr))',gap:'.2rem'}}>{(scheduledDayDates[team.id] ?? []).map(date=><span key={date} style={{padding:'.12rem .2rem',borderRadius:5,background:'#eef3f7',textAlign:'center'}}>{new Date(date+'T12:00:00').toLocaleDateString('en-US',{month:'short',day:'numeric'})}</span>)}</div> : <span>No scheduled dates found for this month.</span>}
                      <div style={{marginTop:'.35rem',paddingTop:'.3rem',borderTop:'1px solid #e2e8f0',color:'#64748b'}}>Total: {scheduledDays[team.id] ?? 0} scheduled days</div>
                    </div>}
                  </td>
                  <td style={{textAlign:'right',padding:'.65rem',fontWeight:800,fontVariantNumeric:'tabular-nums'}}>{target.toLocaleString()}</td>
                  <td style={{textAlign:'right',padding:'.65rem',fontWeight:800,fontVariantNumeric:'tabular-nums'}}>{completionRate===null?'—':`${completionRate.toFixed(1)}%`}</td>
                  <td style={{textAlign:'right',padding:'.65rem',fontVariantNumeric:'tabular-nums'}}>{shortfall}</td>
                  <td style={{padding:'.65rem',fontWeight:800,color:critical?'#dc2626':nte?'#dc2626':below?'#b7791f':'#16834a'}}>{target===0?'No target':critical?'NTE + Disciplinary Action':nte?'Subject for NTE':below?'Below quota':'Quota'}</td>
                </tr>
              })}</tbody>
            </table>
          </div>
          {selectedQuotaTeamId && (() => {
            const selectedTeam = activeTeams.find(item=>item.id===selectedQuotaTeamId)
            if (!selectedTeam) return null
            const selectedRows = monthLoads.filter(row=>row.team_id===selectedTeam.id)
            const countStatus = (status:string) => selectedRows.filter(row=>String(row.status).trim().toUpperCase()===status).length
            const completed = countStatus('COMPLETED')
            const incomplete = countStatus('INCOMPLETE')
            const canceled = countStatus('CANCELED')
            const totalLoads = completed + incomplete + canceled
            const rate = totalLoads ? completed / totalLoads * 100 : null
            return <div role="presentation" onMouseDown={event=>{if(event.target===event.currentTarget)setSelectedQuotaTeamId(null)}} style={{position:'fixed',inset:0,zIndex:1200,display:'grid',placeItems:'center',padding:16,background:'rgba(10,18,28,.48)',backdropFilter:'blur(5px)',WebkitBackdropFilter:'blur(5px)'}}>
              <section role="dialog" aria-modal="true" aria-label={`Total loads for ${selectedTeam.code}`} className="card" style={{width:'min(520px,100%)',maxHeight:'85vh',overflowY:'auto',padding:'1.15rem',borderRadius:18,border:'1px solid var(--border)',boxShadow:'0 24px 70px rgba(0,0,0,.28)'}}>
                <div style={{display:'flex',justifyContent:'space-between',alignItems:'flex-start',gap:12}}>
                  <div><h3 style={{margin:0,fontSize:'1.05rem'}}>{selectedTeam.code}</h3><p className="muted" style={{margin:'.25rem 0 0',fontSize:'.84rem'}}>{selectedTeam.name} · {month}</p></div>
                  <button type="button" className="btn secondary" onClick={()=>setSelectedQuotaTeamId(null)}>Close ✕</button>
                </div>
                <div style={{display:'grid',gridTemplateColumns:'repeat(2,minmax(0,1fr))',gap:'.65rem',marginTop:'1rem'}}>
                  {([['Total loads',totalLoads],['Completed',completed],['Incomplete',incomplete],['Canceled',canceled]] as Array<[string,number]>).map(([label,value])=><div key={label} style={{padding:'.8rem',border:'1px solid var(--border)',borderRadius:12,background:'var(--surface, var(--card))'}}><div className="muted" style={{fontSize:'.78rem'}}>{label}</div><strong style={{display:'block',fontSize:'1.45rem',marginTop:'.15rem',fontVariantNumeric:'tabular-nums'}}>{value.toLocaleString()}</strong></div>)}
                </div>
                <div style={{marginTop:'.8rem',padding:'.8rem',borderRadius:12,background:'var(--surface, var(--card))',border:'1px solid var(--border)',display:'flex',justifyContent:'space-between',gap:12,alignItems:'center'}}>
                  <span className="muted">Completion rate</span><strong>{rate===null?'—':`${rate.toFixed(1)}%`}</strong>
                </div>
                <p className="muted" style={{fontSize:'.76rem',margin:'.75rem 0 0'}}>Counts include unique imported work orders with status COMPLETED, INCOMPLETE, or CANCELED for this team and month.</p>
              </section>
            </div>
          })()}
          <p className="muted" style={{fontSize:'.76rem',margin:'.65rem 0 0'}}>The overall target applies equally to every active team in the selected department. Status thresholds scale with the shared target: 60% or below is flagged for review; 40% or below receives the higher-priority indicator. These are monitoring flags, not automatic sanctions.</p>
        </section>
      </div>}

      {error && <div className="notice error">{error}</div>}
      {message && <div className="notice">{message}</div>}


      {importPreview && (
        <div className="tally-import-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget && !importing) setImportPreview(null) }}>
          <section className="card tally-import-modal" role="dialog" aria-modal="true" aria-labelledby="tally-import-title">
            <div className="tally-month-title">
              <div>
                <span className="muted" style={{fontSize:'.72rem',fontWeight:800,letterSpacing:'.08em',textTransform:'uppercase'}}>Excel import · review required</span>
                <h2 id="tally-import-title" style={{margin:'.2rem 0 0'}}>Confirm installation import</h2>
                <p className="muted" style={{margin:'.25rem 0 0',overflowWrap:'anywhere'}}>{importPreview.fileName}</p>
              </div>
              <button type="button" className="btn" onClick={() => setImportPreview(null)} disabled={importing}>✕ Close</button>
            </div>
            <div className="tally-summary tally-import-metrics">
              <div className="tally-summary-card"><div className="muted">Completed rows found</div><div className="tally-summary-number">{importPreview.completedRows.toLocaleString()}</div></div>
              <div className="tally-summary-card"><div className="muted">Completed counts to import</div><div className="tally-summary-number">{importPreview.rows.reduce((sum, row) => sum + row.count, 0).toLocaleString()}</div></div>
              <div className="tally-summary-card"><div className="muted">Duplicate WO IDs skipped</div><div className="tally-summary-number">{importPreview.duplicateRows.toLocaleString()}</div></div>
            </div>
            <div className="tally-import-explainer">
              <strong>Before you confirm</strong>
              <p>Only rows with <strong>STATUS = COMPLETED</strong> update WTD/MTD. Completed, incomplete and canceled work orders are saved individually for Total Loads. Repeated WO IDs in this file are skipped; existing WO IDs are safely updated by their unique ID.</p>
            </div>
            {importPreview.unmatched.length > 0 && (
              <div className="notice error tally-import-warning">
                <strong>{importPreview.unmatched.reduce((sum,item)=>sum+item.count,0).toLocaleString()} rows have unmatched team codes</strong> and will be excluded. Please review these before importing.
                <ul>{importPreview.unmatched.map(item => <li key={item.teamCode}>{item.teamCode}: {item.count}</li>)}</ul>
              </div>
            )}
            <div className="tally-import-table-wrap">
              <table className="tally-table">
                <thead><tr><th>Installation date</th><th>Team code</th><th>Team name</th><th>Completed count</th></tr></thead>
                <tbody>{importPreview.rows.map(row => (
                  <tr key={row.teamId + '|' + row.date}>
                    <td>{row.date}</td><td>{row.teamCode}</td><td>{row.teamName}</td><td><strong>{row.count.toLocaleString()}</strong></td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
            <div className="tally-import-actions">
              <button type="button" className="btn" onClick={() => setImportPreview(null)} disabled={importing}>Cancel</button>
              <button type="button" className="btn primary" onClick={() => void importCompletedCounts()} disabled={importing || importPreview.rows.length === 0}>
                {importing ? 'Importing…' : 'Confirm Import'}
              </button>
            </div>
          </section>
        </div>
      )}

      <div className="card tally-control-panel" style={{ marginBottom: '1rem' }}>
        <div className="tally-control-layout">
          <div className="tally-department-inline">
            <label style={{fontWeight:750,whiteSpace:'nowrap'}}>Department</label>
            <select aria-label="Department" value={departmentId} onChange={event=>setDepartmentId(event.target.value)} style={{minWidth:0,width:'100%'}}>
              {departments.filter(item=>item.active).sort((a,b)=>a.code.localeCompare(b.code)).map(item=><option key={item.id} value={item.id}>{item.code} — {item.name}</option>)}
            </select>
          </div>
          <div className="tally-toolbar">
            <div>
              <div style={{display:'flex',gap:'.35rem',alignItems:'center',justifyContent:'center'}}>
                <button type="button" className="btn" aria-label="Previous week" onClick={() => changeWeek(-1)}>←</button>
                <div style={{flex:'0 1 auto',minWidth:0,textAlign:'center',fontWeight:700,whiteSpace:'nowrap',fontSize:'.82rem'}}>
                  {new Date(`${weekStart}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
                  {' — '}
                  {new Date(`${weekEnd}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                </div>
                <button type="button" className="btn" aria-label="Next week" onClick={() => changeWeek(1)}>→</button>
              </div>
            </div>
          </div>
          <div className="tally-view-tools">
          <div role="tablist" aria-label="Installation tally views" className="tally-view-tabs">
            <button
              type="button"
              role="tab"
              aria-selected={tallyView === 'wtd-mtd'}
              className={tallyView === 'wtd-mtd' ? 'btn primary' : 'btn'}
              onClick={() => setTallyView('wtd-mtd')}
            >
              WTD / MTD
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tallyView === 'total-loads'}
              className={tallyView === 'total-loads' ? 'btn primary' : 'btn'}
              onClick={() => { setTallyView('total-loads'); setTotalLoadsMinimized(false) }}
            >
              Total Loads
            </button>
          </div>

          <button
            type="button"
            className={quotaOpen ? 'btn' : 'btn secondary'}
            onClick={() => setQuotaOpen(true)}
            style={{whiteSpace:'nowrap',minHeight:29,padding:'4px 10px',fontSize:'.72rem',justifySelf:'start'}}
          >
            Monthly Team Quota · View table
          </button>
          </div>
        </div>
        {tallyView === 'wtd-mtd' && (
          <p className="tally-note">
            {canEdit
              ? 'Enter a daily count and leave the field to save. Reporting weeks follow Monday–Sunday calendar weeks. The first and last week show only dates inside the selected month; WTD covers the selected week and MTD starts on day 1 of that month.'
              : 'Read-only view. Contact an owner or editor to update counts.'}
          </p>
        )}
      </div>

      {tallyView === 'total-loads' && !totalLoadsMinimized && (
      <div className="tally-total-loads-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) { setTallyView('wtd-mtd'); setTotalLoadsMinimized(false) } }}>
      <section className="card tally-total-loads-window" role="dialog" aria-modal="true" aria-labelledby="total-loads-title">
        <div className="tally-total-loads-windowbar">
          <strong id="total-loads-title">Total Loads · {month}</strong>
          <div className="tally-total-loads-window-actions">
            <button type="button" className="btn" aria-label="Minimize Total Loads window" title="Minimize" onClick={() => setTotalLoadsMinimized(true)}>—</button>
            <button type="button" className="btn" aria-label="Close Total Loads window" title="Close" onClick={() => { setTallyView('wtd-mtd'); setTotalLoadsMinimized(false) }}>×</button>
          </div>
        </div>
        <div className="tally-total-loads-windowbody">
        <div className="tally-month-title">
          <div>
            <h2 style={{ margin: 0 }}>Imported load status</h2>
            <p className="muted" style={{ margin: '0.35rem 0 0' }}>Excel work orders by status · {month}</p>
          </div>
          <span className="muted" style={{ fontSize: '0.85rem' }}>Duplicates excluded by WO ID</span>
        </div>
        {loadBreakdownError && <div className="notice error">{loadBreakdownError}</div>}
        <div className="tally-summary" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: '.55rem', marginBottom: '.7rem' }}>
          {([
            ['Total load', ['COMPLETED','INCOMPLETE','CANCELED']],
            ['Completed', ['COMPLETED']],
            ['Incomplete', ['INCOMPLETE']],
            ['Canceled', ['CANCELED']]
          ] as Array<[string,string[]]>).map(([label,statuses]) => {
            const count = monthLoads.filter(row =>
              statuses.includes(String(row.status).trim().toUpperCase())
            ).length
            return <div className="tally-summary-card" key={label} style={{ padding: '.65rem .8rem', minHeight: 'auto' }}>
              <div className="muted">{label}</div>
              <div className="tally-summary-number" style={{ fontSize: '1.35rem', lineHeight: 1.15, margin: '.15rem 0' }}>{count.toLocaleString()}</div>
              <div className="muted" style={{ fontSize: '0.8rem' }}>Selected department · this month</div>
            </div>
          })}
          <div className="tally-summary-card" style={{ padding: '.65rem .8rem', minHeight: 'auto' }}>
            <div className="muted">Completion rate</div>
            <div className="tally-summary-number" style={{ fontSize: '1.35rem', lineHeight: 1.15, margin: '.15rem 0' }}>
              {monthLoads.length
                ? `${((monthLoads.filter(row => String(row.status).trim().toUpperCase() === 'COMPLETED').length / monthLoads.length) * 100).toFixed(1)}%`
                : '—'}
            </div>
            <div className="muted" style={{ fontSize: '0.8rem' }}>
              Completed ÷ total loads · this month
            </div>
          </div>
        </div>
        {canEdit && <>
          <div className="tally-toolbar" style={{ display: 'flex', alignItems: 'end', gap: '.75rem', flexWrap: 'wrap', marginBottom: '.75rem' }}>
            <label style={{ flex: '1 1 240px', minWidth: 0 }}>
              Search teams
              <input
                type="search"
                value={totalLoadsSearch}
                onChange={event => setTotalLoadsSearch(event.target.value)}
                placeholder="Search team code or team name…"
                aria-label="Search Total Loads teams"
              />
            </label>
            <label style={{ flex: '0 1 220px' }}>
              Sort by total loads
              <select
                value={totalLoadsSort}
                onChange={event => setTotalLoadsSort(event.target.value as '' | 'high-low' | 'low-high')}
                aria-label="Sort Total Loads from highest to lowest or lowest to highest"
              >
                <option value="">Select sort order</option>
                <option value="high-low">Highest to lowest</option>
                <option value="low-high">Lowest to highest</option>
              </select>
            </label>
            {totalLoadsSearch && <button type="button" className="btn" onClick={() => setTotalLoadsSearch('')}>Clear search</button>}
          </div>
          <div className="tally-scroll tally-total-loads-scroll" style={{ maxHeight: '420px' }}>
            <table className="tally-table tally-total-loads-table">
              <thead>
                <tr>
                  <th>Team</th>
                  {monthDates.map(date => <th key={date} title={date}>{new Date(`${date}T12:00:00`).toLocaleDateString('en-US',{weekday:'short'})}<br />{new Date(`${date}T12:00:00`).getDate()}</th>)}
                  <th>Total load</th><th>Completed</th><th>Incomplete</th><th>Canceled</th><th>Completion rate</th>
                </tr>
              </thead>
              <tbody>
                {totalLoadsTeamRows.length ? totalLoadsTeamRows.map(item => (
                  <tr key={item.team.id}>
                    <th scope="row" title={item.team.name} style={{ fontSize: '.72rem', whiteSpace: 'nowrap', letterSpacing: '-0.03em', paddingLeft: '.45rem', paddingRight: '.45rem' }}>{item.team.code}</th>
                    {monthDates.map(date => {
                      const daily = monthLoads.filter(row => row.team_id === item.team.id && row.work_date === date)
                      const count = (status:string) => daily.filter(row => String(row.status).trim().toUpperCase() === status).length
                      return <td key={date} title={`${item.team.code} · ${date}`} style={{textAlign:'center',fontSize:'.68rem',whiteSpace:'nowrap'}}>
                        <div style={{display:'grid',gap:2,lineHeight:1.2}}>
                          <span style={{color:'#167348',fontWeight:800}}>C {count('COMPLETED')}</span>
                          <span style={{color:'#a66a13',fontWeight:750}}>I {count('INCOMPLETE')}</span>
                          <span style={{color:'#b44747',fontWeight:750}}>X {count('CANCELED')}</span>
                        </div>
                      </td>
                    })}
                    <td><strong>{item.total.toLocaleString()}</strong></td>
                    <td>{item.completed.toLocaleString()}</td>
                    <td>{item.incomplete.toLocaleString()}</td>
                    <td>{item.canceled.toLocaleString()}</td>
                    <td><strong>{item.completionRate === null ? '—' : `${item.completionRate.toFixed(1)}%`}</strong></td>
                  </tr>
                )) : <tr><td colSpan={monthDates.length + 6} style={{ textAlign: 'center', padding: '1.25rem' }}>No teams match your search.</td></tr>}
              </tbody>
              <tfoot>
                <tr className="tally-total-installed-row">
                  <th scope="row">DAILY TOTAL</th>
                  {monthDates.map(date => {
                    const daily = monthLoads.filter(row => row.work_date === date)
                    const count = (status:string) => daily.filter(row => String(row.status).trim().toUpperCase() === status).length
                    return <td key={date} style={{textAlign:'center',fontSize:'.68rem',whiteSpace:'nowrap'}}>
                      <div style={{display:'grid',gap:2,lineHeight:1.2}}>
                        <span style={{color:'#167348'}}>C {count('COMPLETED')}</span>
                        <span style={{color:'#a66a13'}}>I {count('INCOMPLETE')}</span>
                        <span style={{color:'#b44747'}}>X {count('CANCELED')}</span>
                      </div>
                    </td>
                  })}
                  <td><strong>{monthLoads.length.toLocaleString()}</strong></td>
                  <td>{monthLoads.filter(row=>String(row.status).trim().toUpperCase()==='COMPLETED').length.toLocaleString()}</td>
                  <td>{monthLoads.filter(row=>String(row.status).trim().toUpperCase()==='INCOMPLETE').length.toLocaleString()}</td>
                  <td>{monthLoads.filter(row=>String(row.status).trim().toUpperCase()==='CANCELED').length.toLocaleString()}</td>
                  <td>—</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </>}
        <p className="tally-note">Daily cells show each team's unique work orders by status: C = Completed, I = Incomplete, X = Canceled. The final columns summarize the selected month's totals. WTD/MTD count only COMPLETED work orders.</p>
        </div>
      </section>
      </div>
      )}
      {tallyView === 'total-loads' && totalLoadsMinimized && (
        <button type="button" className="tally-total-loads-minimized" onClick={() => setTotalLoadsMinimized(false)}>
          <span>▤</span> Total Loads · {month} <span aria-hidden="true">↑</span>
        </button>
      )}

      {tallyView === 'wtd-mtd' && (
      <>
      <div className="tally-workspace-layout">
      <div className="tally-summary tally-department-summary">
        <div className="tally-summary-card tally-live-card tally-department-summary-card">
          <div className="muted">Completed installed · {month}</div>
          <div className="tally-summary-number">{completedInstalled.toLocaleString()}</div>
          <div className="muted" style={{fontSize:'.68rem'}}>Completed work orders · this month</div>
        </div>
        <div className="tally-summary-card tally-live-card tally-department-summary-card">
          <div className="muted">Days remaining</div>
          <div className="tally-summary-number">{daysRemaining}</div>
          <div className="muted" style={{fontSize:'.68rem'}}>{month === getCurrentMonth() ? 'Until month-end' : 'Selected month'}</div>
        </div>
        <div className="tally-summary-card tally-department-summary-card">
          <div className="muted">Department WTD</div>
          <div className="tally-summary-number">
            {departmentWTD.toLocaleString()}
          </div>
          <div className="muted" style={{ fontSize: '0.8rem' }}>
            Selected in-month reporting period · all active teams
          </div>
        </div>

        <div className="tally-summary-card tally-department-summary-card">
          <div className="muted">Department MTD</div>
          <div className="tally-summary-number">
            {departmentMTD.toLocaleString()}
          </div>
          <div className="muted" style={{ fontSize: '0.8rem' }}>
            Month-to-Date · all active teams
          </div>
        </div>

        <div className="tally-summary-card tally-department-summary-card">
          <div className="muted">Active teams</div>
          <div className="tally-summary-number">
            {activeTeams.length}
          </div>
          <div className="muted" style={{ fontSize: '0.8rem' }}>
            In the selected department
          </div>
        </div>
      </div>

      <div className="card tally-weekly-board">
        <div className="tally-edit-banner" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
          <div>
            <h2>
              {departments.find(item => item.id === departmentId)?.code ?? 'Department'}
              {' — '}
              {new Date(`${weekStart}T12:00:00`).toLocaleDateString('en-US', { month: 'long', day: 'numeric' })}
              {'–'}
              {new Date(`${weekEnd}T12:00:00`).toLocaleDateString('en-US', { day: 'numeric', year: 'numeric' })}
            </h2>
            <p>Weekly installation tally · {dates.length} reporting days</p>
          </div>
          {canEdit && <div className="tally-edit-actions" style={{ marginLeft: 'auto', display: 'flex', justifyContent: 'flex-end', flexShrink: 0 }}>
            {!editMode ? (
              <button type="button" className="btn primary" onClick={beginTableEdit} disabled={loading || activeTeams.length === 0}>Edit Table</button>
            ) : <>
              <button type="button" className="btn" onClick={cancelTableEdit} disabled={savingEdits}>Cancel</button>
              <button type="button" className="btn primary" onClick={() => void saveTableEdits()} disabled={savingEdits}>{savingEdits ? 'Saving…' : 'Save Changes'}</button>
            </>}
          </div>}
        </div>

        {loading ? (
          <p className="muted">Loading weekly board…</p>
        ) : activeTeams.length === 0 ? (
          <div className="empty">
            No active teams in this department. Add teams in Team Settings first.
          </div>
        ) : (
          <div className="tally-scroll tally-desktop-table" role="region" aria-label="Weekly team tally table" tabIndex={0}>
            <table className="tally-table">
              <thead>
                <tr>
                  <th>Team</th>
                  {dates.map(date => (
                    <th key={date}>
                      <span style={{ display: 'block', fontSize: '0.75rem', opacity: 0.8 }}>
                        {new Date(`${date}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short' })}
                      </span>
                      {Number(date.slice(8))}
                    </th>
                  ))}
                  <th title="Week-to-Date">WTD</th>
                  <th title="Month-to-Date">MTD</th>
                </tr>
              </thead>

              <tbody>
                {activeTeams.map((team, teamIndex) => (
                  <tr key={team.id}>
                    <th scope="row">{team.code}</th>

                    {dates.map(date => {
                      const key = `${team.id}|${date}`
                      const completed = getCount(team.id, date)
                      return <td key={date}>
                        {editMode ? <input
                          aria-label={`${team.code} ${date} completed count`}
                          type="number"
                          min="0"
                          step="1"
                          inputMode="numeric"
                          value={editDraft[key] ?? completed}
                          onChange={event => setEditDraft(current => ({ ...current, [key]: event.target.value === '' ? 0 : Number(event.target.value) }))}
                          style={{width:'76px',maxWidth:'100%',minHeight:'42px',textAlign:'center',border:'1px solid var(--tally-accent)',borderRadius:'9px',fontSize:'1.05rem',fontWeight:800,background:'var(--tally-card)',color:'var(--text)'}}
                        /> : <strong title={`${team.code} · ${date} · completed installations`}>{completed.toLocaleString()}</strong>}
                      </td>
                    })}

                    <td>
                      <strong
                        title="Week-to-Date"
                        style={{
                          display: 'inline-flex',
                          minWidth: '72px',
                          minHeight: '42px',
                          alignItems: 'center',
                          justifyContent: 'center',
                          borderRadius: '10px',
                          background: '#e8d6b3',
                          color: '#674615',
                          fontSize: '1.15rem'
                        }}
                      >
                        {getWTD(team.id).toLocaleString()}
                      </strong>
                    </td>

                    <td>
                      <strong
                        title="Month-to-Date"
                        style={{
                          display: 'inline-flex',
                          minWidth: '72px',
                          minHeight: '42px',
                          alignItems: 'center',
                          justifyContent: 'center',
                          borderRadius: '10px',
                          background: '#dfc797',
                          color: '#503510',
                          fontSize: '1.15rem'
                        }}
                      >
                        {getMTD(team.id).toLocaleString()}
                      </strong>
                    </td>
                  </tr>
                ))}
                <tr className="tally-total-installed-row">
                  <th scope="row">TOTAL INSTALLED</th>
                  {dates.map((date, index) => <td key={date}><strong>{departmentDailyTotals[index].toLocaleString()}</strong></td>)}
                  <td><strong>{departmentWTD.toLocaleString()}</strong></td>
                  <td><strong>{departmentMTD.toLocaleString()}</strong></td>
                </tr>
                <tr className="tally-teams-present-row">
                  <th scope="row">TEAMS PRESENT</th>
                  {dates.map(date => <td key={date}><strong>{activeTeams.filter(team => getCount(team.id, date) > 0).length}</strong></td>)}
                  <td><strong>{activeTeams.filter(team => dates.some(date => date >= weekStart && date <= reportDate && getCount(team.id, date) > 0)).length}</strong></td>
                  <td><strong>{activeTeams.filter(team => monthDates.some(date => date >= monthStart && date <= reportDate && getCount(team.id, date) > 0)).length}</strong></td>
                </tr>
              </tbody>
            </table>
          </div>
        )}

        {!loading && activeTeams.length > 0 && (
          <div className="tally-mobile-teams" aria-label="Team tally cards">
            {activeTeams.map(team => (
              <details className="tally-mobile-team" key={team.id} open={!!expandedTeams[team.id]}>
                <summary onClick={event => { event.preventDefault(); setExpandedTeams(current => ({ ...current, [team.id]: !current[team.id] })) }}>
                  <span className="tally-mobile-team-name">{team.code}<small className="muted" style={{display:'block',fontWeight:400,marginTop:'.2rem'}}>{expandedTeams[team.id] ? 'Hide daily counts' : 'Tap to view daily counts'}</small></span>
                  <span className="tally-mobile-totals">
                    <span className="tally-mobile-total"><small>WTD</small><strong>{getWTD(team.id).toLocaleString()}</strong></span>
                    <span className="tally-mobile-total"><small>MTD</small><strong>{getMTD(team.id).toLocaleString()}</strong></span>
                  </span>
                </summary>
                {expandedTeams[team.id] && <div className="tally-mobile-days">
                  {dates.map(date => {
                    const key = `${team.id}|${date}`
                    return <div className="tally-mobile-day" key={date}>
                      <span><strong>{new Date(`${date}T12:00:00`).toLocaleDateString('en-US',{weekday:'short'})}</strong><small className="muted" style={{display:'block'}}>{Number(date.slice(8))}</small></span>
                      {editMode ? <input aria-label={`${team.code} ${date} count`} type="number" min="0" step="1" inputMode="numeric" value={editDraft[key] ?? getCount(team.id,date)} onChange={event=>setEditDraft(current=>({...current,[key]:event.target.value===''?0:Number(event.target.value)}))}/> : <strong>{getCount(team.id,date).toLocaleString()}</strong>}
                    </div>
                  })}
                </div>}
              </details>
            ))}
            <div className="tally-mobile-summary" aria-label="Daily installation totals">
              {dates.map((date, index) => (
                <div className="tally-mobile-summary-day" key={date}>
                  <span>{new Date(`${date}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}</span>
                  <strong>{departmentDailyTotals[index].toLocaleString()} installed</strong>
                  <small>{activeTeams.filter(team => getCount(team.id, date) > 0).length} teams present</small>
                </div>
              ))}
            </div>
          </div>
        )}

        <p className="tally-note">
          WTD means Week-to-Date within the selected in-month reporting period. MTD means
          Month-to-Date from the 1st through the reporting date, never including dates
          from the previous or following month. WTD / MTD and the daily table show completed installations only. Use the separate Total Loads window for the daily Completed, Incomplete and Canceled work-order breakdown.
        </p>
      </div>
      </div>
      <div className="card tally-team-summary-card">
        <div className="tally-month-title">
          <div>
            <h2 style={{ margin: 0 }}>{departments.find(item => item.id === departmentId)?.code ?? 'Department'} — Team Summary</h2>
            <p className="muted" style={{ margin: '0.35rem 0 0' }}>Combined installation tally · no individual team breakdown</p>
          </div>
        </div>
        {loading ? <p className="muted">Loading team summary…</p> : (
          <div className="tally-summary">
            {dates.filter(date => date >= weekStart && date <= reportDate).map(date => (
              <div className="tally-summary-card" key={date}>
                <div className="muted">{new Date(`${date}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}</div>
                <div className="tally-summary-number">{departmentDailyTotals[dates.indexOf(date)].toLocaleString()}</div>
              </div>
            ))}
            <div className="tally-summary-card">
              <div className="muted">Selected week total</div>
              <div className="tally-summary-number">{departmentWTD.toLocaleString()}</div>
            </div>
          </div>
        )}
        <p className="tally-note">Combined totals across all active teams in this department. Individual team names and team-by-team rows are hidden from employee view.</p>
      </div>
      </>
      )}
      </>}
    </section>
  )
}
