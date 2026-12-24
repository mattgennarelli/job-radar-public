-- Row-level security. Pipeline uses service_role (bypasses RLS); end users are `authenticated`.
-- Default-deny: every table has RLS on; users get only the policies below.

alter table public.users            enable row level security;
alter table public.profiles         enable row level security;
alter table public.criteria         enable row level security;
alter table public.sources          enable row level security;
alter table public.postings         enable row level security;
alter table public.posting_extracts enable row level security;
alter table public.matches          enable row level security;
alter table public.runs             enable row level security;
alter table public.jobs             enable row level security;

revoke all on all tables in schema public from anon, authenticated;
revoke all on all functions in schema public from anon, authenticated, public;

-- users: read/update own row (not plan / stripe / status — those are service-owned)
grant select on public.users to authenticated;
grant update (timezone) on public.users to authenticated;
create policy users_select_own on public.users for select to authenticated using (id = auth.uid());
create policy users_update_own on public.users for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

-- profiles / criteria: full control of own row
grant select, insert, update, delete on public.profiles to authenticated;
grant select, insert, update, delete on public.criteria to authenticated;
create policy profiles_own on public.profiles for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy criteria_own on public.criteria for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- matches: read own; update ONLY the user-owned columns (status, notes)
grant select on public.matches to authenticated;
grant update (status, notes) on public.matches to authenticated;
create policy matches_select_own on public.matches for select to authenticated using (user_id = auth.uid());
create policy matches_update_own on public.matches for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- postings / extracts: readable only when the user has a match for that posting
grant select on public.postings to authenticated;
grant select on public.posting_extracts to authenticated;
create policy postings_via_match on public.postings for select to authenticated
  using (exists (select 1 from public.matches m where m.posting_id = postings.id and m.user_id = auth.uid()));
create policy extracts_via_match on public.posting_extracts for select to authenticated
  using (exists (select 1 from public.matches m where m.posting_id = posting_extracts.posting_id and m.user_id = auth.uid()));

-- sources, runs, jobs: no policies, no grants -> service_role only (runs hold cost data; alerts go to the operator only)

-- service_role: full access (explicit grants; it also bypasses RLS)
grant all on all tables in schema public to service_role;
grant execute on all functions in schema public to service_role;
