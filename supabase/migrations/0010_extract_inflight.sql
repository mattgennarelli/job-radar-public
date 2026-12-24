-- Double-extract guard: postings claimed by an in-flight extract (sync or batch) are skipped by every other extract run.
-- A claim is released when its run finishes; claims older than 26h (a batch expires at 24h) are ignored, so a crashed run can't block forever.
create table if not exists public.extract_inflight (
  posting_id text primary key references public.postings (id) on delete cascade,
  batch_id   text not null,            -- 'claiming:<token>' / 'sync:<token>' until submit, then the Anthropic batch id
  claimed_at timestamptz not null default now()
);
alter table public.extract_inflight enable row level security;
