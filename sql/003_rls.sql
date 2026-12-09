-- =====================================================================
-- Row level security: a signed-in user reaches only their own rows.
-- Credit balances and the ledger are readable but never writable by a
-- client: money moves only through the SECURITY DEFINER functions.
-- =====================================================================

alter table public.projects            enable row level security;
alter table public.character_references enable row level security;
alter table public.scenes              enable row level security;
alter table public.generation_jobs     enable row level security;
alter table public.credit_accounts     enable row level security;
alter table public.credit_transactions enable row level security;

-- force RLS for table owners too (defence in depth; service_role still bypasses)
alter table public.projects            force row level security;
alter table public.character_references force row level security;
alter table public.scenes              force row level security;
alter table public.generation_jobs     force row level security;
alter table public.credit_accounts     force row level security;
alter table public.credit_transactions force row level security;

-- projects ------------------------------------------------------------
drop policy if exists projects_select_own on public.projects;
create policy projects_select_own on public.projects
  for select to authenticated using (auth.uid() = user_id);

drop policy if exists projects_insert_own on public.projects;
create policy projects_insert_own on public.projects
  for insert to authenticated with check (auth.uid() = user_id);

drop policy if exists projects_update_own on public.projects;
create policy projects_update_own on public.projects
  for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists projects_delete_own on public.projects;
create policy projects_delete_own on public.projects
  for delete to authenticated using (auth.uid() = user_id);

-- character_references ------------------------------------------------
drop policy if exists charrefs_select_own on public.character_references;
create policy charrefs_select_own on public.character_references
  for select to authenticated using (auth.uid() = user_id);

drop policy if exists charrefs_insert_own on public.character_references;
create policy charrefs_insert_own on public.character_references
  for insert to authenticated
  with check (
    auth.uid() = user_id
    and exists (select 1 from public.projects p where p.id = project_id and p.user_id = auth.uid())
  );

drop policy if exists charrefs_delete_own on public.character_references;
create policy charrefs_delete_own on public.character_references
  for delete to authenticated using (auth.uid() = user_id);

-- scenes --------------------------------------------------------------
drop policy if exists scenes_select_own on public.scenes;
create policy scenes_select_own on public.scenes
  for select to authenticated using (auth.uid() = user_id);

drop policy if exists scenes_insert_own on public.scenes;
create policy scenes_insert_own on public.scenes
  for insert to authenticated
  with check (
    auth.uid() = user_id
    and exists (select 1 from public.projects p where p.id = project_id and p.user_id = auth.uid())
  );

drop policy if exists scenes_update_own on public.scenes;
create policy scenes_update_own on public.scenes
  for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists scenes_delete_own on public.scenes;
create policy scenes_delete_own on public.scenes
  for delete to authenticated using (auth.uid() = user_id);

-- generation_jobs -----------------------------------------------------
drop policy if exists jobs_select_own on public.generation_jobs;
create policy jobs_select_own on public.generation_jobs
  for select to authenticated using (auth.uid() = user_id);
-- no client insert/update/delete: jobs are created by start_generation()
-- and driven by the server with the service role.

-- credit_accounts -----------------------------------------------------
drop policy if exists credits_select_own on public.credit_accounts;
create policy credits_select_own on public.credit_accounts
  for select to authenticated using (auth.uid() = user_id);
-- no client write policies at all

-- credit_transactions -------------------------------------------------
drop policy if exists tx_select_own on public.credit_transactions;
create policy tx_select_own on public.credit_transactions
  for select to authenticated using (auth.uid() = user_id);
-- append-only, server/RPC writes only
