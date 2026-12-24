-- Cross-source duplicate detection (ATS-direct vs aggregator). dedupe_key includes location text, which differs
-- between sources ("Chicago, Cook County" vs "Chicago, IL"), so aggregator copies match on company stem + title,
-- then a location-overlap check in code.
alter table public.postings add column match_key text;
create index postings_match_key_idx on public.postings (match_key);
