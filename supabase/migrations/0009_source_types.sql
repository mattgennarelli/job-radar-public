-- Phenom (BCG) and SuccessFactors (EY) career-site connectors.
alter table sources drop constraint if exists sources_type_check;
alter table sources add constraint sources_type_check check (type in ('workday', 'greenhouse', 'lever', 'ashby', 'paylocity', 'phenom', 'successfactors', 'adzuna'));
