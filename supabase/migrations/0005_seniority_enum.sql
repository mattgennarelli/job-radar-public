-- seniority enum gains senior_ic and staff_principal_ic (engineering/GTM ladders are not finance ladders).
alter table public.posting_extracts drop constraint facts_enums;
alter table public.posting_extracts add constraint facts_enums check (
  (facts ->> 'seniority') in ('intern','entry','analyst','associate','senior_associate','senior_ic','staff_principal_ic','manager','vp','director','md_partner','unknown')
  and (facts ->> 'employment_type') in ('full_time','internship','contract','part_time','unknown')
  and (facts ->> 'workplace') in ('onsite','hybrid','remote','unknown')
  and jsonb_typeof(facts -> 'function_tags') = 'array'
  and jsonb_typeof(facts -> 'requirements') = 'array'
  and jsonb_typeof(facts -> 'locations') = 'array'
);
