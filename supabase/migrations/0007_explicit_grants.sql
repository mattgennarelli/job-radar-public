-- Explicit grants. The hosted project has "auto-expose new tables" OFF, so NOTHING is granted by default: every table,
-- sequence and function the app needs gets an explicit grant here (and in the migration that creates it).
-- Idempotent: safe to re-run. Pipeline connects as the owner (postgres); service_role is for the Data API / edge functions.

grant usage on schema public to service_role, authenticated;
revoke all on all tables    in schema public from anon;
revoke all on all sequences in schema public from anon;
revoke all on all functions in schema public from anon;

-- service role: full access (it also bypasses RLS)
grant all on all tables    in schema public to service_role;
grant all on all sequences in schema public to service_role;
grant execute on all functions in schema public to service_role;

-- signed-in users (RLS limits rows): re-assert the user-facing grants from 0002 so a fresh project needs nothing else.
grant select on public.users to authenticated;
grant update (timezone) on public.users to authenticated;
grant select, insert, update, delete on public.profiles to authenticated;
grant select, insert, update, delete on public.criteria to authenticated;
grant select on public.matches to authenticated;
grant update (status, notes) on public.matches to authenticated;
grant select on public.postings to authenticated;
grant select on public.posting_extracts to authenticated;
-- sources, runs, jobs, digests: service role only (no authenticated grant, RLS on, no policies).

-- Future tables: add RLS + explicit grants in the migration that creates them (no default privileges are set on purpose).
