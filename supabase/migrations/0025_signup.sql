-- Invite-only sign-up, user cap and first matches. Apply after 0024.
-- Sign-up is open at the Auth server only as far as the "before user created" hook allows: enable the hook
-- (public.hook_before_user_created) BEFORE allowing sign-ups.

create table if not exists public.invites (
  id          bigint generated always as identity primary key,
  email       text not null,
  code_hash   text not null unique,                 -- sha256 of the code; the code itself is only ever in the link
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null default now() + interval '7 days',
  used_at     timestamptz,
  used_by     uuid references public.users(id) on delete set null
);
alter table public.invites enable row level security;
revoke all on public.invites from anon, authenticated;
grant all on public.invites to service_role;

create table if not exists private.settings (name text primary key, value text not null);
insert into private.settings (name, value) values ('max_users', '10') on conflict do nothing;

create or replace function private.users_full() returns boolean language sql security definer stable set search_path = public as $$
  select (select count(*) from public.users where status <> 'deleted') >= coalesce((select value::int from private.settings where name = 'max_users'), 10);
$$;

create or replace function private.pending_invite(p_email text) returns setof public.invites language sql security definer stable set search_path = public as $$
  select * from public.invites where lower(email) = lower(p_email) and used_at is null and expires_at > now();
$$;

-- what the /join page shows. Knowing the code is being the invitee, so it may see the address it was made for.
create or replace function public.web_invite_check(p_code text) returns jsonb language sql security definer stable set search_path = public, extensions as $$
  select jsonb_build_object('email', i.email, 'full', private.users_full())
    from public.invites i where i.code_hash = encode(digest(p_code, 'sha256'), 'hex') and i.used_at is null and i.expires_at > now();
$$;

-- Supabase Auth calls this before creating any account: only a pending invite's address, carrying that invite's code, gets one.
create or replace function public.hook_before_user_created(event jsonb) returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare mail text := event->'user'->>'email'; code text := event->'user'->'user_metadata'->>'invite';
begin
  if not exists (select 1 from private.pending_invite(mail) i where i.code_hash = encode(digest(coalesce(code, ''), 'sha256'), 'hex')) then
    return jsonb_build_object('error', jsonb_build_object('http_code', 403, 'message', 'invite_required'));
  end if;
  if private.users_full() then return jsonb_build_object('error', jsonb_build_object('http_code', 403, 'message', 'user_limit')); end if;
  return '{}'::jsonb;
end $$;

-- After the emailed link signs them in: the invite for their (proven) address becomes their users row. Single use.
-- Returns 'ok', 'member' (already set up), 'full' or 'none'.
create or replace function public.web_redeem_invite(p_timezone text) returns text language plpgsql security definer set search_path = public as $$
declare u uuid := auth.uid(); mail text; inv public.invites%rowtype;
begin
  if u is null then raise insufficient_privilege; end if;
  if exists (select 1 from public.users where id = u) then return 'member'; end if;
  select email into mail from auth.users where id = u;
  perform pg_advisory_xact_lock(hashtext('job-radar-signup'));        -- two redemptions can't both take the last place
  select * into inv from private.pending_invite(mail) order by id desc limit 1;
  if inv.id is null then return 'none'; end if;
  if private.users_full() then return 'full'; end if;
  insert into public.users (id, email, timezone)
    values (u, lower(mail), coalesce((select name from pg_timezone_names where name = p_timezone), 'America/New_York'));
  update public.invites set used_at = now(), used_by = u where id = inv.id;
  return 'ok';
end $$;

-- ---------- first matches ----------
alter table public.jobs drop constraint if exists jobs_kind_check;
alter table public.jobs add constraint jobs_kind_check check (kind in ('verify', 'deliver', 'first_matches'));

-- Queued once, when a user who has never had a match finishes onboarding. Where the hosted scheduler exists, the worker is
-- started right away; if that fails the next daily run picks them up anyway.
create or replace function public.web_queue_first_matches() returns void language plpgsql security definer set search_path = public as $$
declare u uuid := auth.uid();
begin
  if u is null then raise insufficient_privilege; end if;
  perform pg_advisory_xact_lock(hashtext('first-matches:' || u::text));
  if not exists (select 1 from public.profiles where user_id = u) or not exists (select 1 from public.criteria where user_id = u)
     or exists (select 1 from public.matches where user_id = u) or exists (select 1 from public.jobs where user_id = u and kind = 'first_matches') then return; end if;
  insert into public.jobs (user_id, kind, run_after) values (u, 'first_matches', now());
  if to_regprocedure('public.dispatch_workflow(text,boolean)') is not null then
    begin execute 'select public.dispatch_workflow($1)' using 'first-matches.yml';
    exception when others then raise warning 'first-matches dispatch failed: %', sqlerrm; end;
  end if;
end $$;

create or replace function public.web_first_matches_status() returns text language sql security definer stable set search_path = public as $$
  select status from public.jobs where user_id = auth.uid() and kind = 'first_matches' order by id desc limit 1;
$$;

-- ---------- grants ----------
revoke all on function private.users_full(), private.pending_invite(text) from public, anon, authenticated;
do $$
declare f text;
begin
  foreach f in array array['web_redeem_invite(text)', 'web_queue_first_matches()', 'web_first_matches_status()'] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated, service_role', f);
  end loop;
  revoke all on function public.web_invite_check(text) from public;
  grant execute on function public.web_invite_check(text) to anon, authenticated, service_role;
  revoke all on function public.hook_before_user_created(jsonb) from public, anon, authenticated;
  if exists (select 1 from pg_roles where rolname = 'supabase_auth_admin') then
    grant usage on schema public to supabase_auth_admin;
    grant execute on function public.hook_before_user_created(jsonb) to supabase_auth_admin;
  end if;
end $$;
