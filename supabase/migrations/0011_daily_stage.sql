-- one row per completed daily pipeline run (used by the backup cron's "already ran today?" check and the new-postings burst alert)
alter table public.runs drop constraint runs_stage_check;
alter table public.runs add constraint runs_stage_check check (stage in ('ingest','extract','match','verify','deliver','daily'));
