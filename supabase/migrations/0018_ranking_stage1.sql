-- Ranking stage 1: user labels from the Sheet (with timestamp), the position an item held in the digest it was shown in
-- (position bias, later), and a verify cache that survives rolled-back dry-runs.

alter table public.matches drop constraint if exists matches_status_check;
alter table public.matches add constraint matches_status_check
  check (status in ('new','interested','applied','interviewing','pass','not_interested'));
update public.matches set status = 'not_interested' where status = 'pass';
alter table public.matches add column if not exists status_changed_at timestamptz;
alter table public.matches add column if not exists digest_id bigint;
alter table public.matches add column if not exists digest_position smallint;

-- One verification per (user, posting, verify signature). The signature = hash(profile version, enabled categories); a weight / filter edit
-- (criteria_version) never invalidates it. Written outside the dry-run transaction, so previews and re-ranks reuse it.
create table if not exists public.verify_cache (
  user_id     uuid not null references public.users(id) on delete cascade,
  posting_id  text not null references public.postings(id) on delete cascade,
  verify_sig  text not null,
  result      jsonb not null,
  created_at  timestamptz not null default now(),
  primary key (user_id, posting_id, verify_sig)
);
alter table public.verify_cache enable row level security;
