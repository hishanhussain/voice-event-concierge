-- 0007_free_limits.sql: stay inside Groq's and Voyage's free limits.
--
-- Adds, and changes nothing that exists except one CHECK constraint (below):
--   query_embedding_cache   query vectors by a hash key, so a repeated question
--                           costs no Voyage call (lib/embed/provider.ts)
--   llm_quota               the last reading of Groq's rate-limit headers per
--                           model, for the kiosk's "answers left today" line
--   keyword_search()        the full-text half of hybrid_search, for when
--                           Voyage is at its per-minute limit
--   request_log columns     llm_retries, cached_input_tokens, embed_source
--
-- The one change: request_log.answer_kind gets two more allowed values,
-- daily_limit and minute_limit. Its CHECK constraint from 0004 is replaced by a
-- wider one; every existing value stays allowed and no row changes.

-- ---------------------------------------------------------------------------
-- Query embedding cache. The key is sha256("<provider>:<model>:<normalised
-- question>") (lib/embed/cacheKey.ts): only the hash is stored, never the
-- question text, and vectors from different models never share a key.

create table public.query_embedding_cache (
  key          text primary key,
  embedding    extensions.vector(1024) not null,
  created_at   timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  hits         integer not null default 0
);

alter table public.query_embedding_cache enable row level security;
-- No policies: only the server (service role) reads and writes.

-- ---------------------------------------------------------------------------
-- Groq quota readings: one row per model, overwritten on every response.
-- Only what Groq's headers said; nothing is estimated.
--   daily_limit / remaining / reset_seconds   x-ratelimit-*-requests (per day)
--   minute_*                                  x-ratelimit-*-tokens (per minute)

create table public.llm_quota (
  model                   text primary key,
  daily_limit             integer,
  remaining               integer,
  reset_seconds           integer,
  minute_token_limit      integer,
  minute_tokens_remaining integer,
  minute_reset_seconds    integer,
  read_at                 timestamptz not null default now()
);

alter table public.llm_quota enable row level security;

-- ---------------------------------------------------------------------------
-- request_log: how each answer dealt with the limits.
--   llm_retries          waits-and-retries after a short Groq per-minute 429 (0 or more, at most one per LLM call)
--   cached_input_tokens  of input_tokens, how many Groq served from its prompt cache; null when not reported
--   embed_source         voyage (or cloudflare), cache, or keyword_only (Voyage was at its limit)

alter table public.request_log
  add column llm_retries         integer not null default 0,
  add column cached_input_tokens integer,
  add column embed_source        text;

do $$
declare
  c record;
begin
  for c in
    select conname
    from pg_constraint
    where conrelid = 'public.request_log'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) like '%answer_kind%'
  loop
    execute format('alter table public.request_log drop constraint %I', c.conname);
  end loop;
end $$;

alter table public.request_log
  add constraint request_log_answer_kind_check check (
    answer_kind in ('llm', 'llm_fallback', 'help_desk', 'busy', 'daily_limit', 'minute_limit')
  );

-- ---------------------------------------------------------------------------
-- keyword_search: only the full-text half of hybrid_search (0004). Same
-- any_word_tsquery helper, same ts_rank_cd order, same columns. score is the
-- RRF score of the text rank alone (1 / (60 + rank)); similarity is null, as
-- there is no question vector.

create function public.keyword_search(
  query_text  text,
  match_count integer default 6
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
  text_hits as (
    select c.id,
           row_number() over (order by ts_rank_cd(c.fts, q.tsq) desc, c.id) as rank_ix
    from public.chunks c, q
    where q.tsq is not null and c.fts @@ q.tsq
    order by ts_rank_cd(c.fts, q.tsq) desc, c.id
    limit 20
  )
  select c.id, c.source_file, c.source_ref, c.content,
         (1.0 / (60 + t.rank_ix))::double precision as score,
         null::double precision as similarity
  from text_hits t
  join public.chunks c on c.id = t.id
  order by t.rank_ix
  limit greatest(match_count, 0);
$$;

revoke execute on function public.keyword_search(text, integer) from public, anon, authenticated;
grant execute on function public.keyword_search(text, integer) to service_role;
