-- =====================================================================
-- Table privileges for the API roles.
-- RLS decides which ROWS a request may touch; these grants decide which
-- TABLES the role may touch at all. Both are needed.
--   authenticated : read/write their own rows (RLS restricts to their own)
--   service_role  : full access, used only by the backend worker
--   anon          : nothing on our tables
-- =====================================================================
grant usage on schema public to anon, authenticated, service_role;

grant select, insert, update, delete on
  public.projects,
  public.character_references,
  public.scenes
to authenticated;

grant select on public.generation_jobs to authenticated;
grant select on public.credit_accounts to authenticated;
grant select on public.credit_transactions to authenticated;

grant all privileges on
  public.projects,
  public.character_references,
  public.scenes,
  public.generation_jobs,
  public.credit_accounts,
  public.credit_transactions
to service_role;

revoke all on
  public.projects,
  public.character_references,
  public.scenes,
  public.generation_jobs,
  public.credit_accounts,
  public.credit_transactions
from anon;
