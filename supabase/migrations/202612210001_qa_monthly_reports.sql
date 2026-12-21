create table if not exists public.qa_monthly_reports (
 id uuid primary key default gen_random_uuid(), report_month date not null, team_code text not null, source_team_label text not null,
 jo_loaded integer not null default 0 check(jo_loaded>=0), jo_visited integer not null default 0 check(jo_visited>=0),
 report_total_visited integer, discrepancy_note text, source_file text not null default 'QA ATTENDANCE 2026.xlsx',
 created_at timestamptz not null default now(), unique(report_month,team_code)
);
alter table public.qa_monthly_reports enable row level security;
drop policy if exists "QA reports visible to QA and coordinator" on public.qa_monthly_reports;
create policy "QA reports visible to QA and coordinator" on public.qa_monthly_reports for select to authenticated using (
 exists(select 1 from public.profiles p where p.id=(select auth.uid()) and p.active=true and
 (p.teams @> array['QA']::text[] or exists(select 1 from public.project_coordinator_access c where c.user_id=p.id and c.active=true)))
);
grant select on public.qa_monthly_reports to authenticated;
insert into public.qa_monthly_reports(report_month,team_code,source_team_label,jo_loaded,jo_visited,report_total_visited,discrepancy_note) values
('2026-11-01','QAS01','Marvel Manzo',263,202,313,null),('2026-11-01','QAS02','Marlon Billones',160,98,313,null),
('2026-11-01','QAS03','Nikko Estrope',48,13,313,'Historical workbook label; current roster differs.'),
('2026-11-01','QAS04','Reynaldo Magallanes',0,0,313,'Historical workbook label; current roster differs.'),
('2026-12-01','QAS01','Marvel Manzo',159,126,150,'December 1: 10 visits appear in team detail but are omitted from daily grand total.'),
('2026-12-01','QAS02','Marlon Billones',5,4,150,null),('2026-12-01','QAS03','Nikko Estrope',4,2,150,'Historical workbook label; current roster differs.'),
('2026-12-01','QAS04','Tagalog / Bolivar',40,28,150,'Historical workbook label; current roster differs.')
on conflict(report_month,team_code) do update set source_team_label=excluded.source_team_label,jo_loaded=excluded.jo_loaded,jo_visited=excluded.jo_visited,report_total_visited=excluded.report_total_visited,discrepancy_note=excluded.discrepancy_note;
