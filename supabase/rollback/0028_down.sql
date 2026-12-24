-- back to reading live (run before the 0027 rollback)
do $$ begin
  if to_regnamespace('cron') is not null then perform cron.unschedule(jobname) from cron.job where jobname in ('job-radar-search-rows', 'job-radar-search-rebuild'); end if;
end $$;
create or replace function public.web_search_rows(p_tags text[], p_titles text[]) returns jsonb language plpgsql security definer stable set search_path = public as $$
declare rx text; result jsonb;
begin
  if auth.uid() is null then return null; end if;
  if coalesce(cardinality(p_tags), 0) > 18 or coalesce(cardinality(p_titles), 0) > 12 or exists (select 1 from unnest(p_titles) t where length(t) > 60) then raise exception 'bad_search'; end if;
  select string_agg(private.title_pattern(t), '|') into rx from unnest(p_titles) t;
  if rx is null and coalesce(cardinality(p_tags), 0) = 0 then return jsonb_build_object('total', 0, 'rows', '[]'::jsonb); end if;
  with hit as (
    select p.id, p.title from public.postings p join public.posting_extracts e on e.posting_id = p.id
     where p.closed_at is null and (coalesce(cardinality(p_tags), 0) = 0 or e.facts->'function_tags' ?| p_tags) and (rx is null or p.title ~* rx)),
  picked as (select id, title from hit order by md5(id) limit 1500),
  sample as (select k.title, e.facts f from picked k join public.posting_extracts e on e.posting_id = k.id)
  select jsonb_build_object('total', (select count(*) from hit), 'rows', coalesce(jsonb_agg(jsonb_build_object('title', title, 'facts', jsonb_build_object(
      'seniority', coalesce(f->>'seniority', 'unknown'), 'employment_type', coalesce(f->>'employment_type', 'unknown'), 'workplace', coalesce(f->>'workplace', 'unknown'),
      'remote_scope', f->'remote_scope', 'locations', coalesce(f->'locations', '[]'::jsonb), 'deadline', f->'deadline',
      'pay_min', f->'pay_min', 'pay_max', f->'pay_max', 'pay_period', f->'pay_period', 'pay_currency', f->'pay_currency',
      'yoe_min', f->'yoe_min', 'function_tags', coalesce(f->'function_tags', '[]'::jsonb),
      'yoe_text', (select max(per) from (select (select min((g[1])::int) from regexp_matches(r->>'text', '(\d{1,2})\s*\+?\s*(?:(?:to|-|–)\s*\d{1,2}\s*\+?\s*)?years?\y', 'gi') as g) per
                     from jsonb_array_elements(f->'requirements') r where coalesce(r->>'kind', '') <> 'soft') q)))), '[]'::jsonb))
    into result from sample;
  return result;
end $$;
drop function if exists private.refresh_search_postings(boolean), private.search_facts(jsonb);
drop table if exists private.search_postings;
