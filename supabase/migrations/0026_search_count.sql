-- The open postings a new category would search, so the criteria review step can say how many pass the user's own filters
-- (the web server runs the same filter code as matching). Titles and filter facts only: no company, link or description.
-- total counts every match; rows are a fixed pseudo-random sample of at most 1,500 of them (more would pass the 8 second limit on a user's query).
-- Takes plain job-title phrases, never patterns. Builds the same expression as core titlePattern().

-- so a tag search reads only the postings carrying a tag, not every extract
create index if not exists posting_extracts_function_tags_idx on public.posting_extracts using gin ((facts->'function_tags'));

create or replace function private.title_pattern(p_title text) returns text language sql immutable as $$
  with w as (select t.w, t.i, count(*) over () n from regexp_split_to_table(lower(p_title), '[^a-z0-9+#]+') with ordinality t(w, i) where t.w <> ''),
  s as (select i, case when i = max(i) over () then case when length(w) > 3 and w ~ '[^s]s$' then left(w, -1) else w end else w end stem, i = max(i) over () last from w)
  select '(?<![a-z0-9])' || string_agg(replace(stem, '+', '\+') || case when last and stem !~ 's$' then 's?' else '' end, '[^a-z0-9+#]*' order by i) || '(?![a-z0-9])' from s;
$$;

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

revoke all on function private.title_pattern(text) from public, anon, authenticated;
revoke all on function public.web_search_rows(text[], text[]) from public, anon;
grant execute on function public.web_search_rows(text[], text[]) to authenticated, service_role;
