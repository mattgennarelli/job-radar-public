-- Everything a browser can do with its own token is exactly this list. Run after rls.test.sql (same database).
-- A new grant, table or function fails here until it is added on purpose.
\set ON_ERROR_STOP 1
\o /dev/null
reset role;

create function pg_temp.expect_set(label text, got text[], want text[]) returns void language plpgsql as $$
declare extra text[]; missing text[];
begin
  select coalesce(array_agg(x order by x), '{}') into extra from (select unnest(got) x except select unnest(want)) s;
  select coalesce(array_agg(x order by x), '{}') into missing from (select unnest(want) x except select unnest(got)) s;
  if extra <> '{}' or missing <> '{}' then raise exception 'FAIL %: unexpected %, missing %', label, extra, missing; end if;
end $$;

-- every column a signed-in or signed-out visitor can write (table-level grants show up on each column)
select pg_temp.expect_set('writable columns',
  (select coalesce(array_agg(r || ':' || c.table_schema || '.' || c.table_name || '.' || c.column_name || ':' || p), '{}')
     from information_schema.columns c, unnest(array['anon', 'authenticated']) r, unnest(array['INSERT', 'UPDATE']) p
    where c.table_schema in ('public', 'private')
      and has_column_privilege(r, format('%I.%I', c.table_schema, c.table_name), c.column_name, p)),
  array['authenticated:public.matches.notes:UPDATE', 'authenticated:public.matches.status:UPDATE']);

select pg_temp.expect_set('delete or truncate',
  (select coalesce(array_agg(r || ':' || schemaname || '.' || tablename || ':' || p), '{}')
     from pg_tables, unnest(array['anon', 'authenticated']) r, unnest(array['DELETE', 'TRUNCATE']) p
    where schemaname in ('public', 'private') and has_table_privilege(r, format('%I.%I', schemaname, tablename), p)),
  '{}');

select pg_temp.expect_set('readable tables',
  (select coalesce(array_agg(r || ':' || schemaname || '.' || tablename), '{}')
     from pg_tables, unnest(array['anon', 'authenticated']) r
    where schemaname in ('public', 'private') and has_table_privilege(r, format('%I.%I', schemaname, tablename), 'SELECT')),
  array['authenticated:public.users', 'authenticated:public.profiles', 'authenticated:public.criteria', 'authenticated:public.matches',
        'authenticated:public.postings', 'authenticated:public.posting_extracts']);

select pg_temp.expect_set('tables without row-level security',
  (select coalesce(array_agg(tablename::text), '{}') from pg_tables where schemaname = 'public' and not rowsecurity), '{}');

select pg_temp.expect_set('private schema usage',
  (select coalesce(array_agg(r), '{}') from unnest(array['anon', 'authenticated']) r where has_schema_privilege(r, 'private', 'USAGE')), '{}');

-- security definer functions run as the owner, so each one a visitor can call is listed
select pg_temp.expect_set('security definer functions callable by visitors',
  (select coalesce(array_agg(r || ':' || p.proname), '{}')
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace, unnest(array['anon', 'authenticated']) r
    where n.nspname = 'public' and p.prosecdef and p.prorettype <> 'trigger'::regtype and has_function_privilege(r, p.oid, 'EXECUTE')),
  array['authenticated:web_take_assist', 'authenticated:web_take_parse', 'authenticated:web_quota_left', 'authenticated:web_save_profile', 'authenticated:web_save_criteria',
        'authenticated:web_record_spend', 'authenticated:web_tag_vocabulary', 'authenticated:web_profile_rechecks', 'authenticated:web_search_rows',
        'authenticated:web_redeem_invite', 'authenticated:web_queue_first_matches', 'authenticated:web_first_matches_status',
        -- the one thing a signed-out visitor can call: it answers only to a 24-byte invite code
        'anon:web_invite_check', 'authenticated:web_invite_check']);

\o
\echo 'GRANT ALLOWLIST TESTS PASSED'
