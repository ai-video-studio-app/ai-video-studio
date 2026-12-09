-- Phase 3 (new scope): thirty-second videos by chaining shots.
--
-- A chain is a set of ordinary generation_jobs rows that share a chain_id and
-- carry their position in chain_index. Each shot keeps its own charge, its own
-- restore and its own provider call, so nothing about the proven credit cycle
-- changes. duration_sec is widened to allow the 30 second target on the row
-- that owns the merged file.
--
-- Additive and safe to re-run.

alter table public.generation_jobs
  add column if not exists chain_id    uuid,
  add column if not exists chain_index int,
  add column if not exists chain_total int;

alter table public.generation_jobs
  drop constraint if exists generation_jobs_duration_sec_check;
alter table public.generation_jobs
  add constraint generation_jobs_duration_sec_check
  check (duration_sec in (5, 10, 30));

alter table public.scenes
  drop constraint if exists scenes_duration_sec_check;
alter table public.scenes
  add constraint scenes_duration_sec_check
  check (duration_sec in (5, 10, 30));

alter table public.projects
  drop constraint if exists projects_default_duration_sec_check;
alter table public.projects
  add constraint projects_default_duration_sec_check
  check (default_duration_sec in (5, 10, 30));

create index if not exists generation_jobs_chain_idx
  on public.generation_jobs(chain_id, chain_index);
