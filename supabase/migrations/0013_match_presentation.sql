-- what a digest actually showed for a match (apply link after the live check + the location of that link): the Sheet reads the same values
alter table public.matches add column if not exists link_url text;
alter table public.matches add column if not exists shown_location text;
