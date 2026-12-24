-- RLS + schema tests. Run via run.sh (fresh DB). Any failed assertion raises and aborts.
\set ON_ERROR_STOP 1
\set A '''aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'''
\set B '''bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'''

-- fixtures (as owner)
insert into auth.users values (:A, 'a@x.test'), (:B, 'b@x.test');
insert into public.users (id, email) values (:A, 'a@x.test'), (:B, 'b@x.test');
insert into public.profiles (user_id, resume_text) values (:A, 'resume A'), (:B, 'resume B');
insert into public.criteria (user_id, config) values
  (:A, '{"hard":{},"rank":{},"categories":[],"category_mode":{},"output":{}}'),
  (:B, '{"hard":{},"rank":{},"categories":[],"category_mode":{},"output":{}}');
insert into public.sources (name, type) values ('greenhouse:acme', 'greenhouse');
insert into public.postings (id, source_id, company, title, url, dedupe_key) values
  ('greenhouse:acme:1', 1, 'Acme', 'Analyst', 'https://x.test/1', 'k1'),
  ('greenhouse:acme:2', 1, 'Acme', 'Associate', 'https://x.test/2', 'k2');
insert into public.posting_extracts (posting_id, facts, model) values
  ('greenhouse:acme:1', '{"seniority":"analyst","employment_type":"full_time","workplace":"hybrid","yoe_min":2,"pay_max":120000,"function_tags":["private_credit"],"requirements":[],"locations":[]}', 'test'),
  ('greenhouse:acme:2', '{"seniority":"associate","employment_type":"full_time","workplace":"onsite","yoe_min":null,"pay_max":null,"function_tags":[],"requirements":[],"locations":[]}', 'test');
-- A matched posting 1; B matched posting 2
insert into public.matches (user_id, posting_id, filter_pass, score) values
  (:A, 'greenhouse:acme:1', true, 80), (:B, 'greenhouse:acme:2', true, 70);

create function pg_temp.expect_count(q text, n int, label text) returns void language plpgsql as $$
declare c int; begin execute 'select count(*) from (' || q || ') s' into c;
  if c <> n then raise exception 'FAIL % : expected %, got %', label, n, c; end if; end $$;
create function pg_temp.expect_denied(q text, label text) returns void language plpgsql as $$
begin
  begin execute q; exception when insufficient_privilege or check_violation or unique_violation then return; end;
  raise exception 'FAIL % : statement succeeded but should be denied', label;
end $$;
-- only privilege/RLS/constraint errors count as "denied"; any other error (typo etc.) fails the run
grant execute on function pg_temp.expect_count(text,int,text), pg_temp.expect_denied(text,text) to public;

\o /dev/null
-- generated columns lifted from facts
select pg_temp.expect_count($q$select 1 from posting_extracts where posting_id='greenhouse:acme:1' and seniority='analyst' and yoe_min=2 and pay_max=120000$q$, 1, 'generated cols');
-- bad enum rejected at the DB
select pg_temp.expect_denied($q$insert into posting_extracts (posting_id, facts, model) values ('greenhouse:acme:2', '{"seniority":"ceo","employment_type":"full_time","workplace":"onsite","function_tags":[],"requirements":[],"locations":[]}', 'x') on conflict (posting_id) do update set facts = excluded.facts$q$, 'bad seniority rejected');

-- ===== user A =====
set role authenticated;
select set_config('request.jwt.claim.sub', :A, false);

select pg_temp.expect_count('select 1 from users', 1, 'A sees only own user row');
select pg_temp.expect_count('select 1 from profiles', 1, 'A sees only own profile');
select pg_temp.expect_count($q$select 1 from profiles where resume_text='resume B'$q$, 0, 'A cannot read B profile');
select pg_temp.expect_count('select 1 from criteria', 1, 'A sees only own criteria');
select pg_temp.expect_count('select 1 from matches', 1, 'A sees only own matches');
select pg_temp.expect_count($q$select 1 from matches where user_id='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'$q$, 0, 'A cannot read B matches');
select pg_temp.expect_count('select 1 from postings', 1, 'A sees only postings they matched');
select pg_temp.expect_count('select 1 from posting_extracts', 1, 'A sees only extracts they matched');

select pg_temp.expect_denied('select 1 from sources', 'A cannot read sources');
select pg_temp.expect_denied('select 1 from runs', 'A cannot read runs');
select pg_temp.expect_denied('select 1 from jobs', 'A cannot read jobs');
select pg_temp.expect_denied('select 1 from digests', 'A cannot read digests');
select pg_temp.expect_denied('select 1 from public.sources', 'A cannot read sources (again, after 0007)');
select pg_temp.expect_denied($q$insert into profiles (user_id, resume_text) values ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb','x')$q$, 'A cannot insert profile for B');
select pg_temp.expect_denied($q$update users set plan='paid'$q$, 'A cannot change own plan');
select pg_temp.expect_denied($q$update matches set score=100$q$, 'A cannot edit pipeline columns');
select pg_temp.expect_denied($q$insert into postings (id, source_id, company, title, url, dedupe_key) values ('z',1,'z','z','https://evil.test','z')$q$, 'A cannot write postings');
select pg_temp.expect_denied($q$select upsert_match('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','greenhouse:acme:1',true,null,null,1,1,1)$q$, 'A cannot call upsert_match');

-- A can edit own user-owned fields; B's row is untouched (0 rows)
update matches set status='applied', notes='sent resume' where posting_id='greenhouse:acme:1';
update matches set status='pass' where user_id='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
-- status edits are time-stamped by the database
select pg_temp.expect_count($q$select 1 from matches where status='applied' and status_changed_at is not null$q$, 1, 'status_changed_at set');

-- the ONLY direct writes are status / notes on own matches
select pg_temp.expect_denied($q$update matches set status='interviewing'$q$, 'status outside the offered set');
select pg_temp.expect_denied($q$update matches set notes=repeat('x', 5001)$q$, 'notes too long');
select pg_temp.expect_denied($q$update matches set verify_result='{}'$q$, 'A cannot write verify results');
select pg_temp.expect_denied($q$update matches set delivered_at=now()$q$, 'A cannot write delivery fields');
select pg_temp.expect_denied($q$update matches set sheet_status='new'$q$, 'A cannot write the sheet base');
select pg_temp.expect_denied($q$delete from matches$q$, 'A cannot delete matches');
select pg_temp.expect_denied($q$update criteria set config = jsonb_set(config, '{output}', '{"verify_cap":100000}')$q$, 'A cannot write criteria directly');
select pg_temp.expect_denied($q$delete from criteria$q$, 'A cannot delete criteria');
select pg_temp.expect_denied($q$update profiles set resume_text='x'$q$, 'A cannot write profile directly');
select pg_temp.expect_denied($q$delete from profiles$q$, 'A cannot delete profile');
select pg_temp.expect_denied($q$update users set timezone='UTC'$q$, 'A cannot write users');

-- ===== user B =====
select set_config('request.jwt.claim.sub', :B, false);
select pg_temp.expect_count($q$select 1 from matches where status='new' and user_id='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'$q$, 1, 'B status unchanged by A update');
select pg_temp.expect_count($q$select 1 from matches where status='applied'$q$, 0, 'B cannot see A status');

-- ===== anon =====
reset role; set role anon;
select pg_temp.expect_denied('select 1 from matches', 'anon denied');
select pg_temp.expect_denied('select 1 from profiles', 'anon denied profiles');

-- ===== service_role / pipeline =====
reset role; set role service_role;
select pg_temp.expect_count('select 1 from matches', 2, 'service_role sees all');
-- pipeline re-run must not clobber user-owned fields
select upsert_match('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','greenhouse:acme:1', true, 0.5, '{"category":"x"}', 99, 3, 4);
select pg_temp.expect_count($q$select 1 from matches where user_id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and status='applied' and notes='sent resume' and score=99 and profile_version=3$q$, 1, 'upsert_match preserves status/notes, updates pipeline cols');
-- version bump on criteria edit
update criteria set config = jsonb_set(config, '{output}', '{"daily_max":5}') where user_id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
select pg_temp.expect_count($q$select 1 from criteria where user_id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and version=2$q$, 1, 'criteria version bumped');
select pg_temp.expect_count($q$select 1 from profiles where user_id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and version=1$q$, 1, 'profile version untouched');
-- jobs: one pending per (user, kind)
insert into jobs (user_id, kind, run_after) values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'verify', now());
select pg_temp.expect_denied($q$insert into jobs (user_id, kind, run_after) values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'verify', now())$q$, 'duplicate pending job rejected');

\o
\echo ALL RLS/SCHEMA TESTS PASSED

-- ===== 0024: web writes =====
\o /dev/null
reset role;
insert into private.app_secrets values ('web_write', repeat('s', 40));
create function pg_temp.sign(j jsonb) returns text language sql as $$ select encode(hmac(j::text, repeat('s', 40), 'sha256'), 'hex') $$;
create function pg_temp.save(fn text, j jsonb) returns text language sql as $$ select format('select %I(%L, %L)', fn, j::text, pg_temp.sign(j)) $$;
grant execute on function pg_temp.sign(jsonb), pg_temp.save(text, jsonb) to public;
set role authenticated;
select set_config('request.jwt.claim.sub', :A, false);
\set exp 'extract(epoch from now())::bigint + 60'

select pg_temp.expect_denied('select 1 from private.app_secrets', 'A cannot read the signing secret');
select pg_temp.expect_denied('select 1 from user_quota', 'A cannot read or reset limits');
select pg_temp.expect_denied($q$select web_save_criteria('{"uid":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","exp":9999999999,"version":1,"config":{},"recheck":false}', 'forged')$q$, 'unsigned write refused');
select pg_temp.expect_denied(pg_temp.save('web_save_criteria', jsonb_build_object('uid', :B, 'exp', :exp, 'version', 1, 'config', '{}'::jsonb, 'recheck', false)), 'A cannot save for B, even signed');
select pg_temp.expect_denied(pg_temp.save('web_save_criteria', jsonb_build_object('uid', :A, 'exp', 1, 'version', 1, 'config', '{}'::jsonb, 'recheck', false)), 'expired signature refused');
do $$ declare j jsonb; begin
  j := jsonb_build_object('uid', auth.uid(), 'exp', extract(epoch from now())::bigint + 60, 'version', (select version from criteria), 'config', '{"hard":{},"rank":{},"categories":[],"category_mode":{},"output":{},"v":2}'::jsonb, 'recheck', true, 'prior_sig', 'old-sig');
  execute pg_temp.save('web_save_criteria', j);
end $$;
select pg_temp.expect_count($q$select 1 from criteria where config = '{"hard":{},"rank":{},"categories":[],"category_mode":{},"output":{},"v":2}' and prior_sigs = '{old-sig}'$q$, 1, 'signed save applies and records the old signature');
do $$ begin
  begin execute pg_temp.save('web_save_criteria', jsonb_build_object('uid', auth.uid(), 'exp', extract(epoch from now())::bigint + 60, 'version', (select version from criteria), 'config', '{}'::jsonb, 'recheck', true, 'prior_sig', 'x'));
    raise exception 'FAIL second category edit in a day was allowed';
  exception when raise_exception then if sqlerrm <> 'quota_exceeded' then raise; end if; end;
  begin execute pg_temp.save('web_save_criteria', jsonb_build_object('uid', auth.uid(), 'exp', extract(epoch from now())::bigint + 60, 'version', (select version - 1 from criteria), 'config', '{}'::jsonb, 'recheck', false));
    raise exception 'FAIL replay of an old version was allowed';
  exception when raise_exception then if sqlerrm <> 'stale_version' then raise; end if; end;
  for i in 1..5 loop perform web_take_parse(); end loop;
  begin perform web_take_parse(); raise exception 'FAIL sixth parse was allowed';
  exception when raise_exception then if sqlerrm <> 'quota_exceeded' then raise; end if; end;
end $$;
select pg_temp.expect_count($q$select 1 from web_match_index(true, 'x', '', '{}') r where r->>'id' like 'greenhouse:acme:2'$q$, 0, 'match index never shows B');
reset role;
\o
\echo 'WEB WRITE TESTS PASSED'
