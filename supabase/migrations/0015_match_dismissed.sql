-- A match removed on purpose (pure SWE / closed / stale): never returns in digests, "still open" fill or the Sheet.
alter table public.matches add column if not exists dismissed_at timestamptz;
alter table public.matches add column if not exists dismissed_reason text;
