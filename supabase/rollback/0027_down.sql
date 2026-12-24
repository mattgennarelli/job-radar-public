-- back to counting live (run before the 0024 rollback)
do $$ begin
  if to_regnamespace('cron') is not null then perform cron.unschedule(jobname) from cron.job where jobname = 'job-radar-tag-counts'; end if;
end $$;
create or replace function public.web_tag_vocabulary() returns table (tag text, n int) language sql security definer stable set search_path = public as $$
  select t, count(*)::int from public.posting_extracts e join public.postings p on p.id = e.posting_id and p.closed_at is null,
         jsonb_array_elements_text(e.facts->'function_tags') t
   where auth.uid() is not null group by t having count(*) >= 10 order by 2 desc, 1;
$$;
drop function if exists private.refresh_tag_counts(), private.open_tag_counts();
drop table if exists private.tag_counts;
