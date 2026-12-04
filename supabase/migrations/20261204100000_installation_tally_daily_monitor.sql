create extension if not exists pg_cron;

create table if not exists public.installation_tally_monitor_reports (
  report_date date primary key,
  last_activity_at timestamptz,
  last_activity_by text,
  imported_rows integer not null default 0,
  manual_corrections integer not null default 0,
  leonardo_updated boolean not null default false,
  checked_at timestamptz not null default now()
);

alter table public.installation_tally_monitor_reports enable row level security;

create or replace function public.run_installation_tally_monitor()
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_leonardo_id uuid;
  v_report_date date;
  v_start timestamptz;
  v_end timestamptz;
  v_imported_rows integer := 0;
  v_manual_corrections integer := 0;
  v_leonardo_imported boolean := false;
  v_leonardo_corrected boolean := false;
  v_last_activity_at timestamptz;
  v_last_activity_by text;
  v_leonardo_updated boolean := false;
begin
  select id into v_leonardo_id
  from public.profiles
  where lower(email) = lower('ahba.leonardo@gmail.com') and active = true
  limit 1;

  if v_leonardo_id is null then
    raise exception 'Active Leonardo workspace profile was not found';
  end if;

  v_report_date := (now() at time zone 'Asia/Manila')::date;
  v_start := v_report_date::timestamp at time zone 'Asia/Manila';
  v_end := (v_report_date + 1)::timestamp at time zone 'Asia/Manila';

  select count(*), coalesce(bool_or(imported_by = v_leonardo_id), false)
    into v_imported_rows, v_leonardo_imported
  from public.installation_imported_work_orders
  where imported_at >= v_start and imported_at < v_end;

  select count(*), coalesce(bool_or(updated_by = v_leonardo_id), false)
    into v_manual_corrections, v_leonardo_corrected
  from public.installation_tally_overrides
  where updated_at >= v_start and updated_at < v_end;

  v_leonardo_updated := v_leonardo_imported or v_leonardo_corrected;

  with activity as (
    select i.imported_at as activity_at, i.imported_by as actor_id
    from public.installation_imported_work_orders i
    where i.imported_at >= v_start and i.imported_at < v_end
    union all
    select o.updated_at as activity_at, o.updated_by as actor_id
    from public.installation_tally_overrides o
    where o.updated_at >= v_start and o.updated_at < v_end
  )
  select a.activity_at, coalesce(p.full_name, p.email, 'Unknown account')
    into v_last_activity_at, v_last_activity_by
  from activity a
  left join public.profiles p on p.id = a.actor_id
  order by a.activity_at desc
  limit 1;

  insert into public.installation_tally_monitor_reports (
    report_date, last_activity_at, last_activity_by, imported_rows,
    manual_corrections, leonardo_updated, checked_at
  ) values (
    v_report_date, v_last_activity_at, v_last_activity_by, v_imported_rows,
    v_manual_corrections, v_leonardo_updated, now()
  )
  on conflict (report_date) do update set
    last_activity_at = excluded.last_activity_at,
    last_activity_by = excluded.last_activity_by,
    imported_rows = excluded.imported_rows,
    manual_corrections = excluded.manual_corrections,
    leonardo_updated = excluded.leonardo_updated,
    checked_at = excluded.checked_at;

  if not v_leonardo_updated then
    insert into public.notifications (
      user_id, kind, title, body, due_on, deliver_at, dedupe_key,
      email_status, push_status
    ) values (
      v_leonardo_id, 'reminder', 'Installation Tally update needed',
      'ANUBIS check: no Installation Tally import or manual correction was recorded under your account today. Please review and update the tally if required.',
      v_report_date, v_end,
      'installation-tally-leonardo-' || to_char(v_report_date, 'YYYY-MM-DD'),
      'skipped', 'skipped'
    )
    on conflict (user_id, dedupe_key) do nothing;
  end if;

  return jsonb_build_object(
    'report_date', v_report_date,
    'leonardo_updated', v_leonardo_updated,
    'imported_rows', v_imported_rows,
    'manual_corrections', v_manual_corrections,
    'last_activity_at', v_last_activity_at,
    'last_activity_by', v_last_activity_by
  );
end;
$$;

revoke all on function public.run_installation_tally_monitor() from public, anon, authenticated;
grant execute on function public.run_installation_tally_monitor() to service_role;

select cron.unschedule(jobid)
from cron.job
where jobname = 'installation-tally-monitor-daily-1800-manila';

select cron.schedule(
  'installation-tally-monitor-daily-1800-manila',
  '0 10 * * *',
  $$select public.run_installation_tally_monitor();$$
);
