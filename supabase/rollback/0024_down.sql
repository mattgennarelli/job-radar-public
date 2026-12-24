-- Undo 0024. Run only AFTER the code that reads criteria.prior_sigs is off main. Run with: psql -1 -v ON_ERROR_STOP=1 -f
-- The 'resumes' bucket and its files are left in place (Supabase blocks deleting storage rows by SQL): remove them in the dashboard.
drop function if exists public.web_take_parse(), public.web_quota_left(), public.web_save_profile(text,text), public.web_save_criteria(text,text),
  public.web_record_spend(text,text), public.web_tag_vocabulary(), public.web_match_index(boolean,text,text,text[]), public.web_profile_rechecks(text,jsonb);
drop trigger if exists profiles_bump_version on public.profiles;
drop function if exists public.bump_profile_version();
create trigger profiles_bump_version before update on public.profiles for each row execute function public.bump_version();
drop schema if exists private cascade;                 -- created by 0024: app_secrets and helper functions
drop table if exists public.user_quota;
alter table public.criteria drop column if exists prior_sigs;
alter table public.profiles drop column if exists resume_file_path;
do $$ begin
  if to_regclass('storage.objects') is not null then drop policy if exists resumes_own on storage.objects; end if;
end $$;
