-- Trusted recipient (the operator and people who already know the service): digests carry no unsubscribe link or privacy note and are never held for a missing https unsubscribe endpoint. Paid/unknown users stay gated.
alter table public.users add column if not exists trusted_recipient boolean not null default false;
