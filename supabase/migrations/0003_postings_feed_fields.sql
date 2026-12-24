-- Fields the fetchers write alongside each posting. feed_meta holds structured values the feed itself
-- states (pay range, employment type, workplace type); extraction receives them as stated facts.
alter table public.postings
  add column posted           text,
  add column via_aggregator   boolean not null default false,
  add column feed_meta        jsonb   not null default '{}'::jsonb;
