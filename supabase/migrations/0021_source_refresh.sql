-- Incremental ingest + staleness: when each source last ingested OK, and when it last finished a full-mode sweep without error
-- (paged boards run incrementally between weekly full sweeps; closing postings still needs that sweep's listing to be complete).
alter table sources add column if not exists last_ok_at timestamptz;
alter table sources add column if not exists last_full_sweep_at timestamptz;
update sources s set last_ok_at = r.at from (select source_id, max(started_at) at from runs where stage='ingest' and error is null group by 1) r where r.source_id = s.id and s.last_ok_at is null;
update sources s set last_full_sweep_at = r.at from (select source_id, max(started_at) at from runs where stage='ingest' and error is null group by 1) r where r.source_id = s.id and s.last_full_sweep_at is null;
