-- =====================================================================
-- Credit engine: atomic, concurrency-safe deduction and idempotent refund.
--
-- Rules enforced here, not in application code:
--   * a balance can never go negative (guarded UPDATE + CHECK constraint)
--   * every money movement carries a unique idempotency_key per user,
--     so a retried request can never charge or restore twice
--   * a refund can reference a given deduct row exactly once
--     (unique constraint on refunds_transaction_id)
--   * only these SECURITY DEFINER functions can move money; RLS gives
--     authenticated users SELECT only on credit_accounts/credit_transactions
-- =====================================================================

-- ---------------------------------------------------------------------
-- grant_credits: admin/service-role only (signup bonus, top-ups, tests).
-- ---------------------------------------------------------------------
create or replace function public.grant_credits(
  p_user_id uuid,
  p_amount  int,
  p_reason  text default null,
  p_idempotency_key text default null
) returns table (transaction_id uuid, balance_after int, replayed boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_balance int;
  v_tx      public.credit_transactions;
  v_key     text := coalesce(p_idempotency_key, 'grant:' || gen_random_uuid()::text);
begin
  if p_amount is null or p_amount <= 0 then
    raise exception 'INVALID_AMOUNT' using detail = 'amount must be > 0';
  end if;

  select * into v_tx from credit_transactions
    where user_id = p_user_id and idempotency_key = v_key;
  if found then
    return query select v_tx.id, v_tx.balance_after, true;
    return;
  end if;

  insert into credit_accounts (user_id, credits_balance)
    values (p_user_id, 0)
    on conflict (user_id) do nothing;

  update credit_accounts
     set credits_balance = credits_balance + p_amount, updated_at = now()
   where user_id = p_user_id
   returning credits_balance into v_balance;

  insert into credit_transactions (user_id, kind, amount, balance_after, idempotency_key, reason)
    values (p_user_id, 'grant', p_amount, v_balance, v_key, p_reason)
    returning * into v_tx;

  return query select v_tx.id, v_tx.balance_after, false;
end $$;

-- ---------------------------------------------------------------------
-- deduct_credits: atomic decrement. Either the balance covers the charge
-- and the ledger row lands, or nothing happens at all.
-- ---------------------------------------------------------------------
create or replace function public.deduct_credits(
  p_user_id uuid,
  p_amount  int,
  p_idempotency_key text,
  p_scene_id uuid default null,
  p_job_id   uuid default null,
  p_reason   text default null
) returns table (transaction_id uuid, balance_after int, replayed boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_balance int;
  v_tx      public.credit_transactions;
  v_role    text := coalesce(auth.role(), 'service_role');
begin
  if p_amount is null or p_amount <= 0 then
    raise exception 'INVALID_AMOUNT';
  end if;
  if p_idempotency_key is null or length(trim(p_idempotency_key)) = 0 then
    raise exception 'MISSING_IDEMPOTENCY_KEY';
  end if;
  if v_role = 'authenticated' and (p_user_id is null or auth.uid() <> p_user_id) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  -- replay of an already-applied charge: return it, do not charge again
  select * into v_tx from credit_transactions
    where user_id = p_user_id and idempotency_key = p_idempotency_key;
  if found then
    return query select v_tx.id, v_tx.balance_after, true;
    return;
  end if;

  -- the single atomic step: the WHERE guard is what makes this safe under
  -- concurrency. Postgres serialises the row update, so two simultaneous
  -- charges cannot both read the same balance.
  update credit_accounts
     set credits_balance = credits_balance - p_amount, updated_at = now()
   where user_id = p_user_id
     and credits_balance >= p_amount
   returning credits_balance into v_balance;

  if v_balance is null then
    raise exception 'INSUFFICIENT_CREDITS'
      using errcode = 'P0001',
            detail  = format('user %s has less than %s credits', p_user_id, p_amount);
  end if;

  begin
    insert into credit_transactions (user_id, scene_id, job_id, kind, amount, balance_after, idempotency_key, reason)
      values (p_user_id, p_scene_id, p_job_id, 'deduct', p_amount, v_balance, p_idempotency_key, p_reason)
      returning * into v_tx;
  exception when unique_violation then
    -- a concurrent request with the same idempotency key won the race.
    -- give our decrement back and report the charge that actually exists.
    update credit_accounts
       set credits_balance = credits_balance + p_amount, updated_at = now()
     where user_id = p_user_id;
    select * into v_tx from credit_transactions
      where user_id = p_user_id and idempotency_key = p_idempotency_key;
    return query select v_tx.id, v_tx.balance_after, true;
    return;
  end;

  return query select v_tx.id, v_tx.balance_after, false;
end $$;

-- ---------------------------------------------------------------------
-- refund_credits: restores a charge exactly once. Calling it twice, or
-- from two workers at the same time, restores once and reports replayed.
-- ---------------------------------------------------------------------
create or replace function public.refund_credits(
  p_deduct_transaction_id uuid,
  p_reason text default null
) returns table (transaction_id uuid, balance_after int, replayed boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_deduct  public.credit_transactions;
  v_refund  public.credit_transactions;
  v_balance int;
  v_key     text;
  v_role    text := coalesce(auth.role(), 'service_role');
begin
  -- row lock: serialises concurrent refunds of the same charge
  select * into v_deduct from credit_transactions
    where id = p_deduct_transaction_id
    for update;
  if not found then
    raise exception 'DEDUCT_TRANSACTION_NOT_FOUND';
  end if;
  if v_deduct.kind <> 'deduct' then
    raise exception 'NOT_A_DEDUCT_TRANSACTION';
  end if;
  if v_role = 'authenticated' and auth.uid() <> v_deduct.user_id then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  v_key := 'refund:' || p_deduct_transaction_id::text;

  select * into v_refund from credit_transactions
    where user_id = v_deduct.user_id and idempotency_key = v_key;
  if found then
    return query select v_refund.id, v_refund.balance_after, true;
    return;
  end if;

  update credit_accounts
     set credits_balance = credits_balance + v_deduct.amount, updated_at = now()
   where user_id = v_deduct.user_id
   returning credits_balance into v_balance;

  if v_balance is null then
    insert into credit_accounts (user_id, credits_balance)
      values (v_deduct.user_id, v_deduct.amount)
      on conflict (user_id) do update set credits_balance = credit_accounts.credits_balance + v_deduct.amount
      returning credits_balance into v_balance;
  end if;

  begin
    insert into credit_transactions
        (user_id, scene_id, job_id, kind, amount, balance_after, idempotency_key, refunds_transaction_id, reason)
      values (v_deduct.user_id, v_deduct.scene_id, v_deduct.job_id, 'refund', v_deduct.amount, v_balance,
              v_key, v_deduct.id, p_reason)
      returning * into v_refund;
  exception when unique_violation then
    update credit_accounts
       set credits_balance = credits_balance - v_deduct.amount, updated_at = now()
     where user_id = v_deduct.user_id;
    select * into v_refund from credit_transactions
      where user_id = v_deduct.user_id and idempotency_key = v_key;
    return query select v_refund.id, v_refund.balance_after, true;
    return;
  end;

  return query select v_refund.id, v_refund.balance_after, false;
end $$;

-- ---------------------------------------------------------------------
-- start_generation: creates the job and charges the credit in ONE
-- transaction, so a job can never exist without its charge and a charge
-- can never exist without its job. Locks the scene row so two taps on
-- the same scene cannot produce two jobs.
-- ---------------------------------------------------------------------
create or replace function public.start_generation(
  p_scene_id uuid,
  p_cost_credits int,
  p_provider text,
  p_idempotency_key text
) returns table (job_id uuid, deduct_transaction_id uuid, balance_after int, replayed boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_scene  public.scenes;
  v_proj   public.projects;
  v_job    public.generation_jobs;
  v_deduct record;
  v_role   text := coalesce(auth.role(), 'service_role');
  v_uid    uuid := auth.uid();
begin
  if p_idempotency_key is null or length(trim(p_idempotency_key)) = 0 then
    raise exception 'MISSING_IDEMPOTENCY_KEY';
  end if;
  if p_cost_credits is null or p_cost_credits <= 0 then
    raise exception 'INVALID_AMOUNT';
  end if;

  select * into v_scene from scenes where id = p_scene_id for update;
  if not found then
    raise exception 'SCENE_NOT_FOUND' using errcode = 'P0002';
  end if;
  if v_role = 'authenticated' and v_scene.user_id <> v_uid then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  -- replay: the same request already produced a job, return it untouched
  select * into v_job from generation_jobs
    where user_id = v_scene.user_id and idempotency_key = p_idempotency_key;
  if found then
    return query select v_job.id, v_job.deduct_transaction_id, null::int, true;
    return;
  end if;

  if v_scene.status in ('queued','generating') then
    raise exception 'SCENE_BUSY'
      using errcode = 'P0001',
            detail  = 'scene already has a generation in flight';
  end if;

  select * into v_proj from projects where id = v_scene.project_id;

  insert into generation_jobs
      (user_id, project_id, scene_id, status, provider, aspect_ratio, duration_sec,
       scene_idea, cost_credits, idempotency_key)
    values
      (v_scene.user_id, v_scene.project_id, v_scene.id, 'queued', p_provider,
       v_scene.aspect_ratio, v_scene.duration_sec, v_scene.idea, p_cost_credits, p_idempotency_key)
    returning * into v_job;

  select * into v_deduct from deduct_credits(
    v_scene.user_id, p_cost_credits, 'job:' || v_job.id::text, v_scene.id, v_job.id,
    'generation for scene ' || v_scene.id::text
  );

  update generation_jobs
     set deduct_transaction_id = v_deduct.transaction_id
   where id = v_job.id
   returning * into v_job;

  update scenes
     set status = 'queued', latest_job_id = v_job.id
   where id = v_scene.id;

  return query select v_job.id, v_deduct.transaction_id, v_deduct.balance_after, false;
end $$;

-- ---------------------------------------------------------------------
-- Permissions: money functions are callable by signed-in users only for
-- their own rows (enforced inside each function). grant_credits is
-- service-role only.
-- ---------------------------------------------------------------------
revoke all on function public.grant_credits(uuid,int,text,text) from public, anon, authenticated;
grant execute on function public.grant_credits(uuid,int,text,text) to service_role;

revoke all on function public.deduct_credits(uuid,int,text,uuid,uuid,text) from public, anon;
grant execute on function public.deduct_credits(uuid,int,text,uuid,uuid,text) to authenticated, service_role;

revoke all on function public.refund_credits(uuid,text) from public, anon;
grant execute on function public.refund_credits(uuid,text) to authenticated, service_role;

revoke all on function public.start_generation(uuid,int,text,text) from public, anon;
grant execute on function public.start_generation(uuid,int,text,text) to authenticated, service_role;

-- ---------------------------------------------------------------------
-- Signup bonus: every new auth user gets an account with free credits.
-- ---------------------------------------------------------------------
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_bonus int := coalesce(nullif(current_setting('app.signup_free_credits', true), '')::int, 10);
begin
  insert into credit_accounts (user_id, credits_balance)
    values (new.id, 0)
    on conflict (user_id) do nothing;
  perform public.grant_credits(new.id, v_bonus, 'signup bonus', 'signup-grant');
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();
