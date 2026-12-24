-- Undo 0023 (after 0024_down). Run with: psql -1 -v ON_ERROR_STOP=1 -f
drop trigger if exists matches_status_changed on public.matches;
drop function if exists public.touch_status_changed_at();
alter table public.matches drop column if exists sheet_status, drop column if exists sheet_notes;   -- only the Sheet sync's last-seen values
drop policy if exists profiles_select_own on public.profiles;
drop policy if exists criteria_select_own on public.criteria;
grant insert, update, delete on public.profiles to authenticated;
grant insert, update, delete on public.criteria to authenticated;
grant update (timezone) on public.users to authenticated;
create policy profiles_own on public.profiles for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy criteria_own on public.criteria for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy users_update_own on public.users for update to authenticated using (id = auth.uid()) with check (id = auth.uid());
