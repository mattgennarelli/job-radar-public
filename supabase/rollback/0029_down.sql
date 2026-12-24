drop function if exists public.web_take_assist();
create or replace function private.take_quota(p_user uuid, p_kind text) returns void language plpgsql security definer set search_path = public as $$
declare lim int := case p_kind when 'parse' then 5 when 'edit' then 1 end; ok int;
begin
  if p_user is null or lim is null then raise insufficient_privilege; end if;
  insert into public.user_quota (user_id, day, kind, n) values (p_user, (now() at time zone 'America/New_York')::date, p_kind, 1)
    on conflict (user_id, day, kind) do update set n = user_quota.n + 1 where user_quota.n < lim
    returning n into ok;
  if ok is null then raise exception 'quota_exceeded' using errcode = 'P0001'; end if;
end $$;
delete from public.user_quota where kind = 'assist';
alter table public.user_quota drop constraint if exists user_quota_kind_check;
alter table public.user_quota add constraint user_quota_kind_check check (kind in ('parse', 'edit'));
