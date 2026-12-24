-- A digest sent to a redirected address (test run) is not a real send: still-open selection and "delivered" status ignore matches whose last digest was one.
alter table public.digests add column if not exists redirected_to text;
