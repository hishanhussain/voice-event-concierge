-- 0002_functions.sql: hybrid_search, confirm_booking, hit_rate_limit.
-- All three are called only by the server with the service role key; execute
-- is revoked from the public roles at the end of this file.

-- ---------------------------------------------------------------------------
-- any_word_tsquery(text): helper for hybrid_search.
-- Turns a question into an OR query over its words ("where can I park" ->
-- 'where' | 'can' | 'i' | 'park'). plainto_tsquery would AND every word, and a
-- spoken question almost never has all its words in one passage. Each word goes
-- through plainto_tsquery, so quotes or operators in the input cannot cause a
-- syntax error. Returns null when the text has no words.
-- ---------------------------------------------------------------------------
create or replace function public.any_word_tsquery(query_text text)
returns tsquery
language plpgsql
immutable
set search_path = public, extensions
as $$
declare
  word   text;
  result tsquery;
begin
  foreach word in array tsvector_to_array(to_tsvector('simple', coalesce(query_text, ''))) loop
    if result is null then
      result := plainto_tsquery('simple', word);
    else
      result := result || plainto_tsquery('simple', word);
    end if;
  end loop;
  return result;
end;
$$;

-- ---------------------------------------------------------------------------
-- hybrid_search(query_embedding, query_text, match_count)
-- Finds the passages for a question with two searches and merges them:
--   1. vector: the 20 chunks nearest to the question embedding (cosine, HNSW index),
--   2. full text: the 20 chunks with the best ts_rank_cd for any word of the question,
--   3. reciprocal rank fusion: score = sum over both lists of 1 / (60 + rank).
-- A chunk found by both searches gets both terms, so it rises to the top. Ties
-- break on id so results are stable. Returns the top match_count chunks.
-- ---------------------------------------------------------------------------
create or replace function public.hybrid_search(
  query_embedding extensions.vector(1024),
  query_text      text,
  match_count     integer default 6
)
returns table (
  id          bigint,
  source_file text,
  source_ref  text,
  content     text,
  score       double precision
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
    -- A single ORDER BY on the distance lets Postgres use the HNSW index.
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
  select c.id, c.source_file, c.source_ref, c.content, f.score::double precision
  from fused f
  join public.chunks c on c.id = f.id
  order by f.score desc, c.id
  limit greatest(match_count, 0);
$$;

-- ---------------------------------------------------------------------------
-- confirm_booking(proposal_id) -> booking code
-- The only way a booking is written, called by /api/bookings/confirm after the
-- visitor says yes. In one transaction it:
--   1. locks the proposal row and checks it exists, is pending and has not expired,
--   2. locks the session row so two confirms for the same session queue up,
--   3. counts confirmed bookings and refuses when seat_limit is reached,
--   4. inserts the booking with a fresh 6-char code and marks the proposal confirmed.
-- Errors are raised with a stable machine-readable message (the route maps it to
-- a visitor-friendly sentence) and a human-readable detail:
--   proposal_not_found, proposal_not_pending, proposal_expired,
--   session_not_bookable, session_full.
-- Because an error rolls the transaction back, an expired proposal keeps its
-- 'pending' status here; expiry is decided by expires_at, not by the status.
-- ---------------------------------------------------------------------------
create or replace function public.confirm_booking(proposal_id uuid)
returns text
language plpgsql
volatile
set search_path = public, extensions
as $$
declare
  -- 31 characters: A-Z and 2-9 without 0, O, 1, I, L.
  alphabet   constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  prop       public.booking_proposals%rowtype;
  seats      integer;
  taken      integer;
  code       text;
  rand_bytes bytea;
begin
  select * into prop
  from public.booking_proposals bp
  where bp.id = confirm_booking.proposal_id
  for update;

  if not found then
    raise exception 'proposal_not_found'
      using detail = format('No booking proposal with id %s.', proposal_id),
            errcode = 'P0001';
  end if;

  if prop.status <> 'pending' then
    raise exception 'proposal_not_pending'
      using detail = format('Proposal %s is %s, not pending.', prop.id, prop.status),
            errcode = 'P0001';
  end if;

  if prop.expires_at <= now() then
    raise exception 'proposal_expired'
      using detail = format('Proposal %s expired at %s.', prop.id, prop.expires_at),
            errcode = 'P0001';
  end if;

  select s.seat_limit into seats
  from public.sessions s
  where s.session_id = prop.session_id
  for update;

  if seats is null then
    raise exception 'session_not_bookable'
      using detail = format('Session %s does not take bookings.', prop.session_id),
            errcode = 'P0001';
  end if;

  select count(*) into taken
  from public.bookings b
  where b.session_id = prop.session_id;

  if taken >= seats then
    raise exception 'session_full'
      using detail = format('Session %s is full (%s of %s seats).', prop.session_id, taken, seats),
            errcode = 'P0001';
  end if;

  -- Draw codes from gen_random_uuid() (a strong random source, no pgcrypto
  -- needed) until one is unused. Collisions are very unlikely (31^6 ~ 887M).
  loop
    rand_bytes := uuid_send(gen_random_uuid());
    code := '';
    for i in 0..5 loop
      code := code || substr(alphabet, (get_byte(rand_bytes, i) % 31) + 1, 1);
    end loop;

    begin
      insert into public.bookings (session_id, booking_code)
      values (prop.session_id, code);
      exit;
    exception when unique_violation then
      -- code already used; draw again
    end;
  end loop;

  update public.booking_proposals
  set status = 'confirmed'
  where id = prop.id;

  return code;
end;
$$;

-- ---------------------------------------------------------------------------
-- hit_rate_limit(key, window_seconds, max_hits) -> true if allowed
-- Fixed-window counter. Each call adds one hit for the key. When the key's
-- window is older than window_seconds, a new window starts at now() with a
-- count of 1. Returns true while the count is at most max_hits, false once the
-- limit is passed. The upsert takes a row lock, so concurrent requests from
-- the same key are counted correctly.
-- ---------------------------------------------------------------------------
create or replace function public.hit_rate_limit(
  key            text,
  window_seconds integer,
  max_hits       integer
)
returns boolean
language plpgsql
volatile
set search_path = public, extensions
as $$
declare
  hits integer;
begin
  insert into public.rate_limits as rl (key, window_start, count)
  values (hit_rate_limit.key, now(), 1)
  on conflict on constraint rate_limits_pkey do update
  set window_start = case
        when rl.window_start <= now() - make_interval(secs => window_seconds) then now()
        else rl.window_start
      end,
      count = case
        when rl.window_start <= now() - make_interval(secs => window_seconds) then 1
        else rl.count + 1
      end
  returning rl.count into hits;

  return hits <= max_hits;
end;
$$;

-- ---------------------------------------------------------------------------
-- Only the service role may call these functions (Supabase exposes public
-- functions over its REST API, so the anon key must not reach them).
-- ---------------------------------------------------------------------------
revoke execute on function public.any_word_tsquery(text) from public, anon, authenticated;
revoke execute on function public.hybrid_search(extensions.vector, text, integer) from public, anon, authenticated;
revoke execute on function public.confirm_booking(uuid) from public, anon, authenticated;
revoke execute on function public.hit_rate_limit(text, integer, integer) from public, anon, authenticated;

grant execute on function public.any_word_tsquery(text) to service_role;
grant execute on function public.hybrid_search(extensions.vector, text, integer) to service_role;
grant execute on function public.confirm_booking(uuid) to service_role;
grant execute on function public.hit_rate_limit(text, integer, integer) to service_role;
