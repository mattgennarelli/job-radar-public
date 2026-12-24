-- Job Radar v2 core schema.
create extension if not exists vector;

-- ---------- users ----------
create table public.users (
  id                  uuid primary key references auth.users (id) on delete cascade,
  email               text not null unique,
  timezone            text not null default 'America/New_York',
  plan                text not null default 'free' check (plan in ('free', 'paid')),
  stripe_customer_id  text,
  status              text not null default 'active' check (status in ('active', 'paused', 'deleted')),
  created_at          timestamptz not null default now()
);

-- ---------- profiles (per user; private) ----------
create table public.profiles (
  user_id          uuid primary key references public.users (id) on delete cascade,
  resume_text      text not null,
  parsed_profile   jsonb not null default '{}'::jsonb,   -- ParsedProfile (incl. yoe_credits)
  embedding        vector,                               -- dimension depends on provider (TBD)
  embedding_model  text,
  version          integer not null default 1,
  updated_at       timestamptz not null default now()
);

-- ---------- criteria (per user; generic config) ----------
create table public.criteria (
  user_id     uuid primary key references public.users (id) on delete cascade,
  config      jsonb not null,                            -- validated by CriteriaConfig (Zod) in code
  version     integer not null default 1,
  updated_at  timestamptz not null default now(),
  constraint criteria_config_shape check (
    jsonb_typeof(config) = 'object'
    and config ? 'hard' and config ? 'rank' and config ? 'categories'
    and config ? 'category_mode' and config ? 'output'
  )
);

-- version bump on edit so matches can detect staleness (re-verify on change)
create function public.bump_version() returns trigger language plpgsql as $$
begin
  if new is distinct from old then
    new.version := old.version + 1;
    new.updated_at := now();
  end if;
  return new;
end $$;
create trigger profiles_bump_version before update on public.profiles
  for each row execute function public.bump_version();
create trigger criteria_bump_version before update on public.criteria
  for each row execute function public.bump_version();

-- ---------- sources (shared) ----------
create table public.sources (
  id                    bigint generated always as identity primary key,
  name                  text not null unique,
  type                  text not null check (type in ('workday', 'greenhouse', 'lever', 'ashby', 'paylocity', 'adzuna')),
  config                jsonb not null default '{}'::jsonb,
  tags                  text[] not null default '{}',
  consecutive_zero_runs integer not null default 0,
  last_error            text,
  enabled               boolean not null default true,   -- per-source kill switch
  created_at            timestamptz not null default now()
);
create index sources_tags_idx on public.sources using gin (tags);

-- ---------- postings (shared; url written by fetchers only) ----------
create table public.postings (
  id                text primary key,                    -- "source:native_id"
  source_id         bigint not null references public.sources (id),
  company           text not null,
  title             text not null,
  location          text,
  url               text not null,                       -- the ONLY origin of any link in any output
  description       text,
  detail_cached_at  timestamptz,                           -- detail page fetched once per posting
  first_seen        timestamptz not null default now(),
  last_seen         timestamptz not null default now(),
  closed_at         timestamptz,
  dedupe_key        text not null
);
create index postings_source_idx on public.postings (source_id);
create index postings_dedupe_idx on public.postings (dedupe_key);
create index postings_open_idx on public.postings (first_seen) where closed_at is null;

-- ---------- posting_extracts (shared; facts extracted once) ----------
create table public.posting_extracts (
  posting_id       text primary key references public.postings (id) on delete cascade,
  facts            jsonb not null,                         -- validated by PostingFacts (Zod) in code
  embedding        vector,
  embedding_model  text,
  model            text not null,                          -- extraction model
  extracted_at     timestamptz not null default now(),
  -- scalar columns lifted from facts for SQL hard filters (always in sync; generated)
  seniority        text generated always as (facts ->> 'seniority') stored,
  employment_type  text generated always as (facts ->> 'employment_type') stored,
  workplace        text generated always as (facts ->> 'workplace') stored,
  yoe_min          numeric generated always as ((facts ->> 'yoe_min')::numeric) stored,
  pay_max          numeric generated always as ((facts ->> 'pay_max')::numeric) stored,
  constraint facts_enums check (
    (facts ->> 'seniority') in ('intern','entry','analyst','associate','senior_associate','manager','vp','director','md_partner','unknown')
    and (facts ->> 'employment_type') in ('full_time','internship','contract','part_time','unknown')
    and (facts ->> 'workplace') in ('onsite','hybrid','remote','unknown')
    and jsonb_typeof(facts -> 'function_tags') = 'array'
    and jsonb_typeof(facts -> 'requirements') = 'array'
    and jsonb_typeof(facts -> 'locations') = 'array'
  )
);
create index posting_extracts_tags_idx on public.posting_extracts using gin ((facts -> 'function_tags'));
create index posting_extracts_filter_idx on public.posting_extracts (employment_type, seniority);

-- ---------- matches (per user × posting) ----------
create table public.matches (
  user_id           uuid not null references public.users (id) on delete cascade,
  posting_id        text not null references public.postings (id) on delete cascade,
  filter_pass       boolean not null,
  similarity        real,                                  -- stored for analysis; never gates below the cap
  verify_result     jsonb,                                 -- category, requirement checks, summary
  score             numeric,
  profile_version   integer,
  criteria_version  integer,
  delivered_at      timestamptz,
  created_at        timestamptz not null default now(),
  -- user-owned: the pipeline never writes these after insert
  status            text not null default 'new' check (status in ('new','interested','applied','interviewing','pass')),
  notes             text,
  primary key (user_id, posting_id)
);
create index matches_user_idx on public.matches (user_id, delivered_at);

-- Pipeline upsert: touches ONLY pipeline-owned columns. status/notes can never be overwritten.
create function public.upsert_match(
  p_user uuid, p_posting text, p_filter_pass boolean, p_similarity real,
  p_verify jsonb, p_score numeric, p_profile_version integer, p_criteria_version integer
) returns void language sql as $$
  insert into public.matches (user_id, posting_id, filter_pass, similarity, verify_result, score, profile_version, criteria_version)
  values (p_user, p_posting, p_filter_pass, p_similarity, p_verify, p_score, p_profile_version, p_criteria_version)
  on conflict (user_id, posting_id) do update set
    filter_pass = excluded.filter_pass,
    similarity = excluded.similarity,
    verify_result = excluded.verify_result,
    score = excluded.score,
    profile_version = excluded.profile_version,
    criteria_version = excluded.criteria_version;
$$;

-- ---------- runs (cost tracking + alerts) ----------
create table public.runs (
  id             bigint generated always as identity primary key,
  stage          text not null check (stage in ('ingest','extract','match','verify','deliver')),
  user_id        uuid references public.users (id) on delete set null,
  source_id      bigint references public.sources (id) on delete set null,
  dry_run        boolean not null default false,
  stats          jsonb not null default '{}'::jsonb,
  model          text,
  input_tokens   integer not null default 0,
  output_tokens  integer not null default 0,
  cache_read_tokens integer not null default 0,
  calls          integer not null default 0,
  error          text,
  started_at     timestamptz not null default now(),
  finished_at    timestamptz
);
create index runs_stage_idx on public.runs (stage, started_at desc);
create index runs_user_idx on public.runs (user_id, started_at desc);

-- ---------- jobs (per-user verify/deliver queue; FOR UPDATE SKIP LOCKED) ----------
create table public.jobs (
  id          bigint generated always as identity primary key,
  user_id     uuid not null references public.users (id) on delete cascade,
  kind        text not null check (kind in ('verify', 'deliver')),
  run_after   timestamptz not null,
  status      text not null default 'queued' check (status in ('queued','running','done','failed')),
  attempts    integer not null default 0,
  locked_at   timestamptz,
  last_error  text,
  created_at  timestamptz not null default now()
);
create index jobs_due_idx on public.jobs (run_after) where status = 'queued';
create unique index jobs_one_pending on public.jobs (user_id, kind) where status in ('queued','running');
