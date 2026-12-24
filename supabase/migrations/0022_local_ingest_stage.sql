-- one row per completed local (Mac) ingest run: its "already ran today?" check
alter table public.runs drop constraint runs_stage_check;
alter table public.runs add constraint runs_stage_check check (stage in ('ingest','extract','match','verify','deliver','daily','ingest-local'));
