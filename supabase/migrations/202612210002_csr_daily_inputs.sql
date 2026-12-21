-- CSR daily performance inputs. Each CSR may write only their own daily row.
create table if not exists public.csr_daily_inputs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  report_date date not null default (now() at time zone 'Asia/Manila')::date,
  calls_handled integer not null default 0 check (calls_handled >= 0),
  successful_transactions integer not null default 0 check (successful_transactions >= 0),
  follow_ups integer not null default 0 check (follow_ups >= 0),
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(user_id, report_date)
);
alter table public.csr_daily_inputs enable row level security;
drop policy if exists csr_daily_select on public.csr_daily_inputs;
create policy csr_daily_select on public.csr_daily_inputs for select to authenticated using (
  user_id = (select auth.uid()) or exists (
    select 1 from public.profiles p where p.id=(select auth.uid()) and p.active=true
    and (p.role in ('owner','editor') or exists(select 1 from public.project_coordinator_access c where c.user_id=p.id and c.active=true))
  )
);
drop policy if exists csr_daily_insert on public.csr_daily_inputs;
create policy csr_daily_insert on public.csr_daily_inputs for insert to authenticated with check (
  user_id=(select auth.uid()) and exists(select 1 from public.profiles p where p.id=(select auth.uid()) and p.active=true and p.teams @> array['CSR']::text[])
);
drop policy if exists csr_daily_update on public.csr_daily_inputs;
create policy csr_daily_update on public.csr_daily_inputs for update to authenticated using (
  user_id=(select auth.uid()) and exists(select 1 from public.profiles p where p.id=(select auth.uid()) and p.active=true and p.teams @> array['CSR']::text[])
) with check (
  user_id=(select auth.uid()) and exists(select 1 from public.profiles p where p.id=(select auth.uid()) and p.active=true and p.teams @> array['CSR']::text[])
);
grant select, insert, update on public.csr_daily_inputs to authenticated;

-- Coordinators may see only the active CSR roster for their monitoring view.
drop policy if exists "coordinator reads csr roster" on public.profiles;
create policy "coordinator reads csr roster" on public.profiles for select to authenticated using (
  active=true and teams @> array['CSR']::text[] and exists (
    select 1 from public.project_coordinator_access c
    where c.user_id=(select auth.uid()) and c.active=true
  )
);
