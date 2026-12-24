-- Egress meter: bytes each worker run pulled from Postgres (what Supabase bills as egress). Tiny table, one row per run.
create table if not exists public.egress_log (
  id        bigint generated always as identity primary key,
  at        timestamptz not null default now(),
  kind      text not null,                 -- daily | deliver | tool:<command>
  bytes     bigint not null,
  by_stage  jsonb not null default '{}'::jsonb
);
create index if not exists egress_log_at_idx on public.egress_log (at);
alter table public.egress_log enable row level security;   -- service role only
