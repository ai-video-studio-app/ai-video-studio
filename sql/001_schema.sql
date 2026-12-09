-- =====================================================================
-- ai-video-studio / Phase 1 schema
-- Apply in the Supabase SQL editor (or via scripts/apply-sql.ts).
-- Safe to re-run: every object is created IF NOT EXISTS or replaced.
-- =====================================================================

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------
-- projects: a video project owns a character_bible + visual_style that
-- every scene inherits automatically.
-- ---------------------------------------------------------------------
create table if not exists public.projects (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid not null references auth.users(id) on delete cascade,
  name                text not null check (length(trim(name)) between 1 and 120),
  description         text,
  character_bible     text not null default '',
  visual_style        text not null default '',
  default_aspect_ratio text not null default '9:16' check (default_aspect_ratio in ('9:16','16:9')),
  default_duration_sec int  not null default 5    check (default_duration_sec in (5,10)),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create index if not exists projects_user_id_idx on public.projects(user_id);

-- ---------------------------------------------------------------------
-- character_references: reference stills for the project's characters.
-- Engines that hold a face across scenes need image conditioning, so the
-- project keeps a set of stills (storage paths) next to the text bible.
-- ---------------------------------------------------------------------
create table if not exists public.character_references (
  id           uuid primary key default gen_random_uuid(),
  project_id   uuid not null references public.projects(id) on delete cascade,
  user_id      uuid not null references auth.users(id) on delete cascade,
  label        text not null default 'reference',
  storage_path text not null,
  mime_type    text not null default 'image/png',
  byte_size    int  not null default 0,
  position     int  not null default 1,
  created_at   timestamptz not null default now()
);
create index if not exists character_references_project_idx on public.character_references(project_id);
create index if not exists character_references_user_idx on public.character_references(user_id);

-- ---------------------------------------------------------------------
-- scenes: short 5-10s shots inside a project.
-- ---------------------------------------------------------------------
create table if not exists public.scenes (
  id            uuid primary key default gen_random_uuid(),
  project_id    uuid not null references public.projects(id) on delete cascade,
  user_id       uuid not null references auth.users(id) on delete cascade,
  position      int  not null default 1,
  title         text,
  idea          text not null check (length(trim(idea)) > 0),
  aspect_ratio  text not null default '9:16' check (aspect_ratio in ('9:16','16:9')),
  duration_sec  int  not null default 5    check (duration_sec in (5,10)),
  status        text not null default 'draft' check (status in ('draft','queued','generating','ready','failed')),
  latest_job_id uuid,
  video_path    text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists scenes_project_id_idx on public.scenes(project_id);
create index if not exists scenes_user_id_idx on public.scenes(user_id);

-- ---------------------------------------------------------------------
-- credit_accounts: one row per user. Balance can never go negative.
-- ---------------------------------------------------------------------
create table if not exists public.credit_accounts (
  user_id         uuid primary key references auth.users(id) on delete cascade,
  credits_balance int not null default 0 check (credits_balance >= 0),
  updated_at      timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- generation_jobs: durable record of every async generation.
-- ---------------------------------------------------------------------
create table if not exists public.generation_jobs (
  id                    uuid primary key default gen_random_uuid(),
  user_id               uuid not null references auth.users(id) on delete cascade,
  project_id            uuid not null references public.projects(id) on delete cascade,
  scene_id              uuid not null references public.scenes(id) on delete cascade,
  status                text not null default 'queued'
                          check (status in ('queued','running','succeeded','failed')),
  provider              text not null,
  provider_job_ref      text,
  aspect_ratio          text not null check (aspect_ratio in ('9:16','16:9')),
  duration_sec          int  not null check (duration_sec in (5,10)),
  scene_idea            text not null,
  enhanced_prompt       text,
  cost_credits          int  not null check (cost_credits > 0),
  deduct_transaction_id uuid,
  video_path            text,
  video_mime            text,
  error_code            text,
  error_message         text,
  attempts              int  not null default 0,
  idempotency_key       text not null,
  queued_at             timestamptz not null default now(),
  started_at            timestamptz,
  finished_at           timestamptz,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  constraint generation_jobs_idem unique (user_id, idempotency_key)
);
create index if not exists generation_jobs_user_id_idx on public.generation_jobs(user_id);
create index if not exists generation_jobs_scene_id_idx on public.generation_jobs(scene_id);
create index if not exists generation_jobs_status_idx on public.generation_jobs(status);

-- ---------------------------------------------------------------------
-- credit_transactions: append-only ledger. One row per deduct/refund/grant.
-- idempotency_key makes every money movement replay-safe.
-- ---------------------------------------------------------------------
create table if not exists public.credit_transactions (
  id                      uuid primary key default gen_random_uuid(),
  user_id                 uuid not null references auth.users(id) on delete cascade,
  scene_id                uuid references public.scenes(id) on delete set null,
  job_id                  uuid references public.generation_jobs(id) on delete set null,
  kind                    text not null check (kind in ('grant','deduct','refund')),
  amount                  int  not null check (amount > 0),
  balance_after           int  not null check (balance_after >= 0),
  idempotency_key         text not null,
  refunds_transaction_id  uuid references public.credit_transactions(id),
  reason                  text,
  created_at              timestamptz not null default now(),
  constraint credit_transactions_idem unique (user_id, idempotency_key),
  constraint credit_transactions_refund_once unique (refunds_transaction_id)
);
create index if not exists credit_transactions_user_idx on public.credit_transactions(user_id, created_at desc);

alter table public.scenes
  drop constraint if exists scenes_latest_job_fk;
alter table public.scenes
  add constraint scenes_latest_job_fk foreign key (latest_job_id)
  references public.generation_jobs(id) on delete set null;

alter table public.generation_jobs
  drop constraint if exists generation_jobs_deduct_fk;
alter table public.generation_jobs
  add constraint generation_jobs_deduct_fk foreign key (deduct_transaction_id)
  references public.credit_transactions(id) on delete set null;

-- ---------------------------------------------------------------------
-- updated_at maintenance
-- ---------------------------------------------------------------------
create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

drop trigger if exists projects_touch on public.projects;
create trigger projects_touch before update on public.projects
  for each row execute function public.touch_updated_at();

drop trigger if exists scenes_touch on public.scenes;
create trigger scenes_touch before update on public.scenes
  for each row execute function public.touch_updated_at();

drop trigger if exists generation_jobs_touch on public.generation_jobs;
create trigger generation_jobs_touch before update on public.generation_jobs
  for each row execute function public.touch_updated_at();
