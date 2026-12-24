-- One row per LLM spend event (cron, previews/dry-runs, tag derivation, onboarding, backfills). The daily cap sums today's non-one_time rows.
create table if not exists public.llm_ledger (
  id                 bigint generated always as identity primary key,
  at                 timestamptz not null default now(),
  purpose            text not null,                    -- extract | verify | preview | tags | onboarding | backfill | seniority | repay | other
  model              text not null,
  input_tokens       integer not null default 0,
  output_tokens      integer not null default 0,
  cache_read_tokens  integer not null default 0,
  cache_write_tokens integer not null default 0,
  calls              integer not null default 0,
  batch              boolean not null default false,
  cost_usd           numeric(12,5) not null,
  one_time           boolean not null default false,   -- explicitly confirmed one-time job: logged, but outside the daily cap
  note               text
);
create index if not exists llm_ledger_at_idx on public.llm_ledger (at desc);
alter table public.llm_ledger enable row level security;

-- once-per-day alerts (cap hit, failures): the key is (ET day, kind)
create table if not exists public.alerts_sent (
  day     date not null,
  kind    text not null,
  sent_at timestamptz not null default now(),
  primary key (day, kind)
);
alter table public.alerts_sent enable row level security;
grant all on public.llm_ledger, public.alerts_sent to service_role;
grant all on all sequences in schema public to service_role;
