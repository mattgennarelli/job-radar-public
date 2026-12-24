-- Web app: profile and criteria editing. Apply after 0023, and before code that reads criteria.prior_sigs reaches production.

-- verify signatures that were current before the user's own profile / category edits: matches carrying one stay listed
-- ("being re-checked") until a new verification replaces them
alter table public.criteria add column if not exists prior_sigs text[] not null default '{}';

-- ---------- per-user daily limits ----------
create table if not exists public.user_quota (
  user_id uuid not null references public.users(id) on delete cascade,
  day     date not null,
  kind    text not null check (kind in ('parse', 'edit')),
  n       integer not null default 0,
  primary key (user_id, day, kind)
);
alter table public.user_quota enable row level security;
grant all on public.user_quota to service_role;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

-- counts one use for the signed-in user; raises when today's limit (America/New_York) is used up
create or replace function private.take_quota(p_user uuid, p_kind text) returns void language plpgsql security definer set search_path = public as $$
declare lim int := case p_kind when 'parse' then 5 when 'edit' then 1 end; ok int;
begin
  if p_user is null or lim is null then raise insufficient_privilege; end if;
  insert into public.user_quota (user_id, day, kind, n) values (p_user, (now() at time zone 'America/New_York')::date, p_kind, 1)
    on conflict (user_id, day, kind) do update set n = user_quota.n + 1 where user_quota.n < lim
    returning n into ok;
  if ok is null then raise exception 'quota_exceeded' using errcode = 'P0001'; end if;
end $$;

-- the web server calls this before a paid resume parse (a user calling it directly only uses up their own parses)
create or replace function public.web_take_parse() returns void language sql security definer set search_path = public as $$
  select private.take_quota(auth.uid(), 'parse');
$$;

create or replace function public.web_quota_left() returns table (kind text, remaining int) language sql security definer stable set search_path = public as $$
  select k.kind, k.lim - coalesce(q.n, 0)
    from (values ('parse', 5), ('edit', 1)) k(kind, lim)
    left join public.user_quota q on q.kind = k.kind and q.user_id = auth.uid() and q.day = (now() at time zone 'America/New_York')::date
   where auth.uid() is not null;
$$;

-- ---------- writes signed by the web server ----------
-- A signed-in user can call any function with their own token, so these accept only a payload the web server signed (HMAC-SHA256
-- with a secret the browser never sees) after validating it. The payload names the user and expires, and the row version it was
-- built from must still be current, so it can't be replayed. To set the secret (once, by the operator):
--   insert into private.app_secrets (name, value) values ('web_write', '<same value as WEB_WRITE_SECRET>');
create extension if not exists pgcrypto;
create table if not exists private.app_secrets (name text primary key, value text not null check (length(value) >= 32));

create or replace function private.verified_payload(p_payload text, p_signature text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare secret text; j jsonb;
begin
  select value into secret from private.app_secrets where name = 'web_write';
  if secret is null or p_signature is distinct from encode(hmac(p_payload, secret, 'sha256'), 'hex') then raise insufficient_privilege; end if;
  j := p_payload::jsonb;
  if auth.uid() is null or (j->>'uid')::uuid is distinct from auth.uid() or (j->>'exp')::bigint < extract(epoch from now()) then raise insufficient_privilege; end if;
  return j;
end $$;

-- Every profiles / criteria update bumps its version (0001 trigger). Older matches without a signature are matched by those
-- version numbers, so they are stamped with the current signature BEFORE any web write, or the write would hide them.
create or replace function private.stamp_sigs(p_user uuid, p_sig text) returns void language sql security definer set search_path = public as $$
  update public.matches m set verify_sig = p_sig
    from public.criteria c, public.profiles p
   where m.user_id = p_user and c.user_id = p_user and p.user_id = p_user and coalesce(p_sig, '') <> ''
     and m.verify_sig is null and m.criteria_version = c.version and m.profile_version = p.version;
$$;

-- records the pre-edit signature so matches graded under it stay listed ("being re-checked"); keeps the last 10
create or replace function private.keep_listed(p_user uuid, p_prior text) returns void language sql security definer set search_path = public as $$
  update public.criteria set prior_sigs = (array_append(array_remove(prior_sigs, p_prior), p_prior))[greatest(1, cardinality(array_append(array_remove(prior_sigs, p_prior), p_prior)) - 9):]
   where user_id = p_user and coalesce(p_prior, '') <> '';
$$;

alter table public.profiles add column if not exists resume_file_path text;      -- the uploaded file in the 'resumes' bucket, if any

-- ---------- what counts as a change to a profile ----------
-- Only matching-relevant content bumps the version (and so re-grades jobs): experience, education, skills, certifications,
-- experience-year settings, and the body of the resume text (it is what the grader reads). Name, contact details, the header
-- block, punctuation, spacing, capitals and ordering are cosmetic.
create or replace function private.norm_text(t text) returns text language sql immutable set search_path = '' as $$
  select btrim(regexp_replace(lower(coalesce(t, '')), '[^[:alnum:]+#]+', ' ', 'g'));
$$;
create or replace function private.norm_json(v jsonb) returns jsonb language plpgsql immutable set search_path = '' as $$
begin
  return case jsonb_typeof(v)
    when 'string' then nullif(to_jsonb(private.norm_text(v #>> '{}')), '""'::jsonb)
    when 'array' then (select jsonb_agg(x order by x::text) from (select private.norm_json(e) x from jsonb_array_elements(v) t(e)) s where x is not null)
    when 'object' then (select jsonb_object_agg(k, private.norm_json(val)) from jsonb_each(v) t(k, val)
                         where private.norm_json(val) is not null and not (k = 'kind' and val = '"work"'::jsonb))
    when 'null' then null
    else v end;
end $$;
-- the resume from its first section heading on; without a recognizable heading, minus contact lines and a leading name line
create or replace function private.resume_body(t text) returns text language sql immutable set search_path = '' as $$
  with r as (select btrim(l) l, row_number() over (order by n) i from regexp_split_to_table(coalesce(t, ''), E'\n') with ordinality s(l, n) where btrim(l) <> ''),
  head as (select min(i) i from r where i <= 10 and private.norm_text(l) ~ '^(professional |work |technical )?(summary|profile|objective|experience|education|skills|projects|certifications)$')
  select private.norm_text(string_agg(r.l, ' ' order by r.i)) from r, head
   where case when head.i is not null then r.i >= head.i
     else r.l !~* '[^[:space:]@]+@[^[:space:]@]+\.[a-z]{2,}|\d{3}[-. )]+\d{3}[-. ]\d{4}|linkedin\.com|github\.com'
          and not (r.i = 1 and r.l !~ '\d' and cardinality(regexp_split_to_array(r.l, '\s+')) <= 5) end;
$$;
create or replace function private.matching_profile(p_resume text, p_parsed jsonb) returns jsonb language sql immutable set search_path = '' as $$
  select jsonb_build_object('resume', private.resume_body(p_resume), 'parsed', private.norm_json(jsonb_build_object(
    'experience', p_parsed->'experience', 'education', p_parsed->'education', 'skills', p_parsed->'skills',
    'certifications', p_parsed->'certifications', 'yoe_credits', p_parsed->'yoe_credits', 'yoe_exclude', p_parsed->'yoe_exclude')));
$$;

create or replace function public.bump_profile_version() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if private.matching_profile(new.resume_text, new.parsed_profile) is distinct from private.matching_profile(old.resume_text, old.parsed_profile) then
    new.version := old.version + 1;
  end if;
  if new is distinct from old then new.updated_at := now(); end if;
  return new;
end $$;
drop trigger if exists profiles_bump_version on public.profiles;
create trigger profiles_bump_version before update on public.profiles for each row execute function public.bump_profile_version();

-- would saving this re-grade the signed-in user's jobs? (the same rule the trigger applies)
create or replace function public.web_profile_rechecks(p_resume text, p_parsed jsonb) returns boolean language sql security definer stable set search_path = public as $$
  select coalesce((select private.matching_profile(resume_text, parsed_profile) is distinct from private.matching_profile(p_resume, p_parsed)
                     from public.profiles where user_id = auth.uid()), false);
$$;

-- payload: {uid, exp, version, resume_text, parsed_profile, resume_path, prior_sig}. A matching-relevant change bumps the
-- profile version (matches are re-checked) and counts as today's one edit; a cosmetic one is just saved. No change, no write.
create or replace function public.web_save_profile(p_payload text, p_signature text) returns void
language plpgsql security definer set search_path = public as $$
declare j jsonb := private.verified_payload(p_payload, p_signature); u uuid := auth.uid(); cur public.profiles%rowtype; changed boolean;
begin
  select * into cur from public.profiles where user_id = u for update;
  if coalesce(cur.version, 0) <> (j->>'version')::int then raise exception 'stale_version' using errcode = 'P0001'; end if;
  if cur.user_id is not null and cur.resume_text is not distinct from j->>'resume_text' and cur.parsed_profile is not distinct from j->'parsed_profile' then return; end if;
  changed := cur.user_id is null or private.matching_profile(cur.resume_text, cur.parsed_profile) is distinct from private.matching_profile(j->>'resume_text', j->'parsed_profile');
  if changed and cur.user_id is not null then
    perform private.take_quota(u, 'edit');
    perform private.stamp_sigs(u, j->>'prior_sig');
    perform private.keep_listed(u, j->>'prior_sig');
  end if;
  insert into public.profiles (user_id, resume_text, parsed_profile, resume_file_path, version)
    values (u, j->>'resume_text', j->'parsed_profile', j->>'resume_path', 1)
    on conflict (user_id) do update set resume_text = excluded.resume_text, parsed_profile = excluded.parsed_profile,
      resume_file_path = coalesce(excluded.resume_file_path, profiles.resume_file_path),
      updated_at = now();                                                -- the trigger bumps version when it matters
end $$;

-- payload: {uid, exp, version, config, recheck, prior_sig}. recheck = the enabled categories changed.
create or replace function public.web_save_criteria(p_payload text, p_signature text) returns void
language plpgsql security definer set search_path = public as $$
declare j jsonb := private.verified_payload(p_payload, p_signature); u uuid := auth.uid(); cur public.criteria%rowtype;
begin
  select * into cur from public.criteria where user_id = u for update;
  if coalesce(cur.version, 0) <> (j->>'version')::int then raise exception 'stale_version' using errcode = 'P0001'; end if;
  if (j->>'recheck')::boolean and cur.user_id is not null then
    perform private.take_quota(u, 'edit');
  end if;
  perform private.stamp_sigs(u, j->>'prior_sig');
  if (j->>'recheck')::boolean then perform private.keep_listed(u, j->>'prior_sig'); end if;
  insert into public.criteria (user_id, config, version) values (u, j->'config', 1)
    on conflict (user_id) do update set config = excluded.config, updated_at = now();
end $$;

-- payload: {uid, exp, model, input_tokens, output_tokens, cost_usd}. Web model calls are bounded by the limits above, so they are
-- logged outside the daily pipeline cap (one user's parse never takes another user's verifications).
create or replace function public.web_record_spend(p_payload text, p_signature text) returns void
language plpgsql security definer set search_path = public as $$
declare j jsonb := private.verified_payload(p_payload, p_signature);
begin
  insert into public.llm_ledger (purpose, model, input_tokens, output_tokens, calls, cost_usd, one_time, note)
    values ('onboarding', j->>'model', (j->>'input_tokens')::int, (j->>'output_tokens')::int, 1, (j->>'cost_usd')::numeric, true, 'web');
end $$;

-- ---------- reads ----------
-- tags and how many open postings carry them (aggregate only): the vocabulary a new category is mapped onto
create or replace function public.web_tag_vocabulary() returns table (tag text, n int) language sql security definer stable set search_path = public as $$
  select t, count(*)::int from public.posting_extracts e join public.postings p on p.id = e.posting_id and p.closed_at is null,
         jsonb_array_elements_text(e.facts->'function_tags') t
   where auth.uid() is not null group by t having count(*) >= 10 order by 2 desc, 1;
$$;

-- one compact row per delivered match of the signed-in user (row-level security applies): only what the list needs to decide
-- which jobs to show, the same way the Sheet does. Empty fields are dropped. No descriptions, summaries, evidence or notes on
-- requirements; a requirement's text is included only when p_text_pattern (core LIST_TEXT_PATTERN) says a rule may read it.
-- Closed jobs the user never touched are left out unless the Closed filter asks for them.
drop function if exists public.web_match_index();
drop function if exists public.web_match_index(boolean, text);
create or replace function public.web_match_index(p_include_closed boolean, p_text_pattern text, p_sig text, p_prior_sigs text[]) returns setof jsonb
language sql security invoker stable set search_path = public as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'id', m.posting_id, 's', nullif(m.status, 'new'), 'n', nullif(m.notes, ''), 'at', extract(epoch from m.delivered_at)::bigint, 'pos', m.digest_position,
    'sent', case when m.link_url is not null and m.shown_location is null then true end,
    'stored', case when m.link_url is not null and m.shown_location is not null then true end,
    'url', case when m.link_url is null or m.shown_location is null then p.url end,
    'loc', p.location, 'rc', case when m.verify_sig <> p_sig and m.verify_sig = any(p_prior_sigs) then true end, 'cat', m.verify_result->>'category', 'cf', m.verify_result->>'category_fit',
    'fit', (m.verify_result->>'fit')::numeric, 'co', p.company, 't', p.title, 'posted', p.posted::text,
    'seen', extract(epoch from p.last_seen)::bigint, 'closed', case when p.closed_at is not null then true end,
    'f', jsonb_build_object(
      'seniority', e.facts->'seniority', 'employment_type', e.facts->'employment_type', 'yoe_min', e.facts->'yoe_min', 'yoe_max', e.facts->'yoe_max',
      'pay_min', e.facts->'pay_min', 'pay_max', e.facts->'pay_max', 'pay_period', e.facts->'pay_period', 'pay_currency', e.facts->'pay_currency',
      'workplace', e.facts->'workplace', 'remote_scope', e.facts->'remote_scope', 'deadline', e.facts->'deadline', 'start_date', e.facts->'start_date',
      'locations', (select jsonb_agg(jsonb_build_array(l->'city', l->'state', l->'country') order by i) from jsonb_array_elements(e.facts->'locations') with ordinality t(l, i)),
      'yoe_text', (select max(per) from (select (select min((g[1])::int) from regexp_matches(r->>'text', '(\d{1,2})\s*\+?\s*(?:(?:to|-|–)\s*\d{1,2}\s*\+?\s*)?years?\y', 'gi') as g) per
                     from jsonb_array_elements(e.facts->'requirements') r where coalesce(r->>'kind', '') <> 'soft') q)),
    'r', (select jsonb_agg(
             case when x.r->>'text' ~* p_text_pattern or (x.r->>'status' = 'not_met' and x.r->>'kind' in ('cert', 'yoe', 'license'))
                  then jsonb_build_array(x.code, x.r->>'kind', x.r->>'text') else to_jsonb(x.code) end order by x.i)
            from (select t.r, t.i, case t.r->>'status' when 'met' then 'm' when 'partial' then 'p' when 'not_met' then 'n' else 'u' end code
                    from jsonb_array_elements(m.verify_result->'requirements') with ordinality t(r, i)
                   where t.r->>'type' = 'required' and coalesce(t.r->>'kind', '') <> 'soft') x)))
  from public.matches m join public.postings p on p.id = m.posting_id join public.posting_extracts e on e.posting_id = m.posting_id
  where m.user_id = auth.uid() and m.delivered_at is not null and m.dismissed_at is null
    and (p_include_closed or p.closed_at is null or m.status <> 'new' or coalesce(m.notes, '') <> '')
  order by m.delivered_at desc, m.posting_id;
$$;

-- ---------- grants ----------
revoke all on function private.take_quota(uuid, text), private.verified_payload(text, text), private.keep_listed(uuid, text) from public, anon, authenticated;
do $$
declare f text;
begin
  foreach f in array array['web_take_parse()', 'web_quota_left()', 'web_save_profile(text,text)', 'web_save_criteria(text,text)', 'web_record_spend(text,text)', 'web_tag_vocabulary()', 'web_match_index(boolean,text,text,text[])', 'web_profile_rechecks(text,jsonb)'] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated, service_role', f);
  end loop;
end $$;

-- ---------- private resume bucket: one folder per user (skipped where Supabase Storage is not installed, e.g. the test database) ----------
do $$
begin
  if to_regclass('storage.objects') is null then return; end if;
  insert into storage.buckets (id, name, public, file_size_limit) values ('resumes', 'resumes', false, 4194304) on conflict (id) do nothing;
  drop policy if exists resumes_own on storage.objects;
  create policy resumes_own on storage.objects for all to authenticated
    using (bucket_id = 'resumes' and (storage.foldername(name))[1] = (select auth.uid())::text)
    with check (bucket_id = 'resumes' and (storage.foldername(name))[1] = (select auth.uid())::text);
end $$;
