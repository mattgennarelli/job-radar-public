-- A match stays valid while the PROFILE and the enabled CATEGORIES (name + description) are unchanged — those are the
-- only inputs to the verify call. Rank weights and hard filters are applied in code at delivery time, so editing them
-- needs no re-verification. verify_sig = hash(profile_version, enabled categories); null = legacy row (falls back to criteria_version).
alter table public.matches add column verify_sig text;

drop function public.upsert_match(uuid, text, boolean, real, jsonb, numeric, integer, integer);
create function public.upsert_match(
  p_user uuid, p_posting text, p_filter_pass boolean, p_similarity real,
  p_verify jsonb, p_score numeric, p_profile_version integer, p_criteria_version integer, p_sig text default null
) returns void language sql as $$
  insert into public.matches (user_id, posting_id, filter_pass, similarity, verify_result, score, profile_version, criteria_version, verify_sig)
  values (p_user, p_posting, p_filter_pass, p_similarity, p_verify, p_score, p_profile_version, p_criteria_version, p_sig)
  on conflict (user_id, posting_id) do update set
    filter_pass = excluded.filter_pass,
    similarity = excluded.similarity,
    verify_result = excluded.verify_result,
    score = excluded.score,
    profile_version = excluded.profile_version,
    criteria_version = excluded.criteria_version,
    verify_sig = excluded.verify_sig;
$$;
revoke all on function public.upsert_match(uuid, text, boolean, real, jsonb, numeric, integer, integer, text) from public, anon, authenticated;
grant execute on function public.upsert_match(uuid, text, boolean, real, jsonb, numeric, integer, integer, text) to service_role;
