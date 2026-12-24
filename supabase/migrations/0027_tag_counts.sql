-- The category setup lists every search tag with its open-posting count. Counting live reads every posting's facts (8+ s on
-- the hosted database, over the 8 s limit on a signed-in user's query), so the counts are stored and refreshed hourly.
-- Apply after 0026.
create table if not exists private.tag_counts (tag text primary key, n int not null, counted_at timestamptz not null default now());

create or replace function private.open_tag_counts() returns table (tag text, n int) language sql stable set search_path = public as $$
  select t, count(*)::int from public.posting_extracts e join public.postings p on p.id = e.posting_id and p.closed_at is null,
         jsonb_array_elements_text(e.facts->'function_tags') t
   group by t having count(*) >= 10;
$$;

create or replace function private.refresh_tag_counts() returns void language plpgsql set search_path = public as $$
begin
  delete from private.tag_counts where true;
  insert into private.tag_counts (tag, n) select c.tag, c.n from private.open_tag_counts() c;
end $$;
revoke all on function private.open_tag_counts(), private.refresh_tag_counts() from public, anon, authenticated;

-- stored counts when there are any, else counted live (local and test databases have no scheduler)
create or replace function public.web_tag_vocabulary() returns table (tag text, n int) language plpgsql security definer stable set search_path = public as $$
begin
  if auth.uid() is null then return; end if;
  if exists (select 1 from private.tag_counts) then return query select c.tag, c.n from private.tag_counts c order by c.n desc, c.tag;
  else return query select c.tag, c.n from private.open_tag_counts() c order by c.n desc, c.tag;
  end if;
end $$;

do $$ begin
  if to_regnamespace('cron') is not null then
    perform private.refresh_tag_counts();
    perform cron.schedule('job-radar-tag-counts', '20 * * * *', 'select private.refresh_tag_counts()');
  end if;
end $$;
