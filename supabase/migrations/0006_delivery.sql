-- Delivery: what was shown to whom and when (idempotent digests), tracker sheet ids, unsubscribe via users.status.
alter table public.matches
  add column last_shown_at timestamptz,
  add column times_shown   integer not null default 0;

alter table public.users
  add column sheet_id text;                                    -- Google Sheet tracker (one per user), if any

create table public.digests (
  id            bigint generated always as identity primary key,
  user_id       uuid not null references public.users (id) on delete cascade,
  local_date    date not null,                                 -- in the user's delivery timezone
  status        text not null check (status in ('sending', 'sent', 'failed', 'skipped')),
  new_count     integer not null default 0,
  still_open_count integer not null default 0,
  provider_id   text,                                          -- email provider message id
  error         text,
  created_at    timestamptz not null default now(),
  sent_at       timestamptz,
  unique (user_id, local_date)                                 -- at most one digest per user per local day
);
alter table public.digests enable row level security;
revoke all on public.digests from anon, authenticated;
grant all on public.digests to service_role;
create index matches_shown_idx on public.matches (user_id, last_shown_at);
