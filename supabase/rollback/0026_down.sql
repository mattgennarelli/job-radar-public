-- Undo 0026. Run with: psql -1 -v ON_ERROR_STOP=1 -f
drop function if exists public.web_search_rows(text[], text[]), private.title_pattern(text);
drop index if exists public.posting_extracts_function_tags_idx;
