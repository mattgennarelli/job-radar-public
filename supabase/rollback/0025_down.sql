-- Undo 0025. First turn OFF "Allow new users to sign up" and the before-user-created hook in Supabase Auth.
-- Accounts already created by invite stay (delete them from Auth if unwanted).
drop function if exists public.web_first_matches_status();
drop function if exists public.web_queue_first_matches();
drop function if exists public.web_redeem_invite(text);
drop function if exists public.hook_before_user_created(jsonb);
drop function if exists public.web_invite_check(text);
drop function if exists private.pending_invite(text);
drop function if exists private.users_full();
drop table if exists private.settings;
drop table if exists public.invites;
delete from public.jobs where kind = 'first_matches';
alter table public.jobs drop constraint if exists jobs_kind_check;
alter table public.jobs add constraint jobs_kind_check check (kind in ('verify', 'deliver'));
