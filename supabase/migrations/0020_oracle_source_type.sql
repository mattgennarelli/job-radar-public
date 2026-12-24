-- Oracle Recruiting Cloud (Oracle Cloud HCM candidate experience) connector: Grant Thornton, BDO, CBIZ.
alter table sources drop constraint if exists sources_type_check;
alter table sources add constraint sources_type_check check (type in ('workday', 'greenhouse', 'lever', 'ashby', 'paylocity', 'phenom', 'successfactors', 'oracle', 'adzuna'));
