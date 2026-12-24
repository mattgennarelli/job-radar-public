-- Web app. NOTE: 0007 re-grants writes on profiles / criteria / users.timezone, so never re-run it after this file.

-- ---------- what the Google Sheet held at its last sync (pipeline-owned) ----------
-- Status / Notes are editable in two places (dashboard and Sheet). The sync compares both against this base: only the side
-- that changed since the last sync wins. null = never synced (read as New / empty).
alter table public.matches
  add column if not exists sheet_status text,
  add column if not exists sheet_notes  text;
-- existing rows: the Sheet and the database agree as of the last sync
update public.matches set
  sheet_status = case status when 'pass' then 'not_interested' when 'interviewing' then 'applied' else status end,
  sheet_notes  = coalesce(notes, '')
where delivered_at is not null and sheet_status is null;

-- ---------- status timestamp for edits made through the API (users cannot write the column) ----------
create or replace function public.touch_status_changed_at() returns trigger language plpgsql set search_path = public as $$
begin
  if new.status is distinct from old.status then
    if current_user = 'authenticated' and new.status not in ('new', 'interested', 'applied', 'not_interested') then
      raise check_violation using message = 'status not allowed';
    end if;
    new.status_changed_at := now();
  end if;
  if current_user = 'authenticated' and new.notes is distinct from old.notes and char_length(new.notes) > 5000 then
    raise check_violation using message = 'notes too long';
  end if;
  return new;
end $$;
drop trigger if exists matches_status_changed on public.matches;
create trigger matches_status_changed before update of status, notes on public.matches
  for each row execute function public.touch_status_changed_at();

-- ---------- write rules ----------
-- A signed-in user's token reaches the Data API directly, so anything granted here can be done without the web app.
-- The only direct write left is status / notes on their own matches. Profile and criteria writes go through server actions.
revoke insert, update, delete, truncate on public.profiles from authenticated;
revoke insert, update, delete, truncate on public.criteria from authenticated;
revoke update on public.users from authenticated;
revoke update (timezone) on public.users from authenticated;
drop policy if exists profiles_own on public.profiles;
drop policy if exists criteria_own on public.criteria;
drop policy if exists users_update_own on public.users;
create policy profiles_select_own on public.profiles for select to authenticated using (user_id = (select auth.uid()));
create policy criteria_select_own on public.criteria for select to authenticated using (user_id = (select auth.uid()));
