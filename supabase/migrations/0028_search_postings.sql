-- The criteria review's job count read every matching posting's full record: fine warm (0.4 s), over the 8 s limit on a
-- signed-in user's query when those pages weren't cached. The few fields it needs are now stored compactly and refreshed
-- hourly (rebuilt daily, to pick up facts changed in place). Apply after 0027.
create table if not exists private.search_postings (posting_id text primary key, title text not null, tags text[] not null, facts jsonb not null, extracted_at timestamptz not null);
create index if not exists search_postings_tags_idx on private.search_postings using gin (tags);
drop index if exists public.posting_extracts_function_tags_idx;      -- 0026 added a second copy of posting_extracts_tags_idx

-- what the filters read of one posting's facts
create or replace function private.search_facts(f jsonb) returns jsonb language sql immutable as $$
  select jsonb_build_object(
      'seniority', coalesce(f->>'seniority', 'unknown'), 'employment_type', coalesce(f->>'employment_type', 'unknown'), 'workplace', coalesce(f->>'workplace', 'unknown'),
      'remote_scope', f->'remote_scope', 'locations', coalesce(f->'locations', '[]'::jsonb), 'deadline', f->'deadline',
      'pay_min', f->'pay_min', 'pay_max', f->'pay_max', 'pay_period', f->'pay_period', 'pay_currency', f->'pay_currency',
      'yoe_min', f->'yoe_min', 'function_tags', coalesce(f->'function_tags', '[]'::jsonb),
      'yoe_text', (select max(per) from (select (select min((g[1])::int) from regexp_matches(r->>'text', '(\d{1,2})\s*\+?\s*(?:(?:to|-|–)\s*\d{1,2}\s*\+?\s*)?years?\y', 'gi') as g) per
                     from jsonb_array_elements(f->'requirements') r where coalesce(r->>'kind', '') <> 'soft') q));
$$;

create or replace function private.refresh_search_postings(p_full boolean default false) returns void language plpgsql set search_path = public as $$
begin
  if p_full then delete from private.search_postings where true; end if;
  delete from private.search_postings s where not exists (
    select 1 from public.postings p join public.posting_extracts e on e.posting_id = p.id
     where p.id = s.posting_id and p.closed_at is null and p.title = s.title and e.extracted_at = s.extracted_at);
  insert into private.search_postings (posting_id, title, tags, facts, extracted_at)
    select p.id, p.title, array(select jsonb_array_elements_text(coalesce(e.facts->'function_tags', '[]'::jsonb))), private.search_facts(e.facts), e.extracted_at
      from public.postings p join public.posting_extracts e on e.posting_id = p.id
     where p.closed_at is null and not exists (select 1 from private.search_postings s where s.posting_id = p.id);
end $$;
revoke all on function private.search_facts(jsonb), private.refresh_search_postings(boolean) from public, anon, authenticated;

-- stored rows when there are any, else read live (local and test databases have no scheduler)
create or replace function public.web_search_rows(p_tags text[], p_titles text[]) returns jsonb language plpgsql security definer stable set search_path = public as $$
declare rx text; result jsonb; tagged boolean := coalesce(cardinality(p_tags), 0) > 0;
begin
  if auth.uid() is null then return null; end if;
  if coalesce(cardinality(p_tags), 0) > 18 or coalesce(cardinality(p_titles), 0) > 12 or exists (select 1 from unnest(p_titles) t where length(t) > 60) then raise exception 'bad_search'; end if;
  select string_agg(private.title_pattern(t), '|') into rx from unnest(p_titles) t;
  if rx is null and not tagged then return jsonb_build_object('total', 0, 'rows', '[]'::jsonb); end if;
  if exists (select 1 from private.search_postings) then
    with hit as (select s.posting_id id, s.title, s.facts from private.search_postings s where (not tagged or s.tags && p_tags) and (rx is null or s.title ~* rx)),
    picked as (select title, facts from hit order by md5(id) limit 1500)
    select jsonb_build_object('total', (select count(*) from hit), 'rows', coalesce(jsonb_agg(jsonb_build_object('title', title, 'facts', facts)), '[]'::jsonb)) into result from picked;
  else
    with hit as (select p.id, p.title from public.postings p join public.posting_extracts e on e.posting_id = p.id
                  where p.closed_at is null and (not tagged or e.facts->'function_tags' ?| p_tags) and (rx is null or p.title ~* rx)),
    picked as (select id, title from hit order by md5(id) limit 1500)
    select jsonb_build_object('total', (select count(*) from hit), 'rows', coalesce(jsonb_agg(jsonb_build_object('title', k.title, 'facts', private.search_facts(e.facts))), '[]'::jsonb))
      into result from picked k join public.posting_extracts e on e.posting_id = k.id;
  end if;
  return result;
end $$;

do $$ begin
  if to_regnamespace('cron') is not null then
    perform private.refresh_search_postings(true);
    perform cron.schedule('job-radar-search-rows', '25 * * * *', 'select private.refresh_search_postings()');
    perform cron.schedule('job-radar-search-rebuild', '45 11 * * *', 'select private.refresh_search_postings(true)');
  end if;
end $$;
