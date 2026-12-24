-- sources that 404 five runs in a row are disabled and re-probed weekly
alter table public.sources add column if not exists consecutive_404s int not null default 0;
alter table public.sources add column if not exists disabled_at timestamptz;
alter table public.sources add column if not exists disabled_reason text;
alter table public.sources add column if not exists last_probe_at timestamptz;
