-- 0004_search_similarity.sql: a relevance signal for the "I don't know" guard.
--
-- The RRF score from hybrid_search depends only on rank: the top passage scores
-- between 1/61 and 2/61 whether or not it answers the question, so it cannot
-- tell "no answer in the data" apart from a good match. This migration adds
-- `similarity` (cosine similarity, 1 - cosine distance, between the question and
-- each returned passage) to the result, and logs the best one per request so the
-- threshold in lib/search.ts can be tuned from request_log.
--
-- The return type changes, so the function is dropped and created again, and the
-- grants from 0002 are repeated.

drop function if exists public.hybrid_search(extensions.vector, text, integer);

create function public.hybrid_search(
  query_embedding extensions.vector(1024),
  query_text      text,
  match_count     integer default 6
)
returns table (
  id          bigint,
  source_file text,
  source_ref  text,
  content     text,
  score       double precision,
  similarity  double precision
)
language sql
stable
set search_path = public, extensions
as $$
  with
  q as (
    select public.any_word_tsquery(query_text) as tsq
  ),
  vector_hits as (
    select c.id,
           row_number() over (order by c.embedding <=> query_embedding) as rank_ix
    from public.chunks c
    order by rank_ix
    limit 20
  ),
  text_hits as (
    select c.id,
           row_number() over (order by ts_rank_cd(c.fts, q.tsq) desc, c.id) as rank_ix
    from public.chunks c, q
    where q.tsq is not null and c.fts @@ q.tsq
    order by ts_rank_cd(c.fts, q.tsq) desc, c.id
    limit 20
  ),
  fused as (
    select coalesce(v.id, t.id) as id,
           coalesce(1.0 / (60 + v.rank_ix), 0.0)
         + coalesce(1.0 / (60 + t.rank_ix), 0.0) as score
    from vector_hits v
    full outer join text_hits t on t.id = v.id
  )
  select c.id, c.source_file, c.source_ref, c.content, f.score::double precision,
         -- Computed for every returned row, including full-text-only hits.
         (1 - (c.embedding <=> query_embedding))::double precision as similarity
  from fused f
  join public.chunks c on c.id = f.id
  order by f.score desc, c.id
  limit greatest(match_count, 0);
$$;

revoke execute on function public.hybrid_search(extensions.vector, text, integer) from public, anon, authenticated;
grant execute on function public.hybrid_search(extensions.vector, text, integer) to service_role;

-- What happened to each answer, and the best similarity the guard saw.
--   llm          the primary LLM answered
--   llm_fallback the primary hit a quota or billing error; the other provider answered
--   help_desk    the low-score guard skipped the LLM and gave the fixed Help Desk answer
--   busy         every usable provider was at its limit; the fixed "busy" answer was sent
alter table public.request_log
  add column answer_kind    text check (answer_kind in ('llm', 'llm_fallback', 'help_desk', 'busy')),
  add column top_similarity real;
