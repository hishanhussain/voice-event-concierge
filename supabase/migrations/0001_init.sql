-- 0001_init.sql: tables, indexes and Row Level Security for the kiosk.
-- Data model: see "Data model (Supabase)" in CLAUDE.md.
-- Only the server (service role) reads and writes; RLS is on with no public policies.

-- pgvector lives in the `extensions` schema, as Supabase recommends.
create schema if not exists extensions;
create extension if not exists vector with schema extensions;

-- ---------------------------------------------------------------------------
-- chunks: passages from data/, embedded for hybrid search (filled by ingest/ in M3)
-- ---------------------------------------------------------------------------
create table public.chunks (
  id          bigint generated always as identity primary key,
  source_file text        not null,                  -- e.g. agenda.csv, faqs.md, venue-guide.pdf
  source_ref  text        not null,                  -- row id, FAQ number or PDF page
  lang        text        not null check (lang in ('en', 'ar')),
  content     text        not null,
  embedding   extensions.vector(1024) not null,      -- voyage-4 or bge-m3; never mix models
  -- 'simple' config: lowercases and splits on words, no stemming, so Arabic is not
  -- mangled by an English stemmer.
  fts         tsvector generated always as (to_tsvector('simple', content)) stored,
  created_at  timestamptz not null default now()
);

create index chunks_embedding_hnsw_idx on public.chunks
  using hnsw (embedding extensions.vector_cosine_ops);
create index chunks_fts_gin_idx on public.chunks using gin (fts);
create index chunks_source_file_idx on public.chunks (source_file);

-- ---------------------------------------------------------------------------
-- sessions: the agenda (loaded from data/agenda.csv by scripts/load_sessions.ts)
-- Dates and times are local event time, Gulf Standard Time (UTC+4).
-- ---------------------------------------------------------------------------
create table public.sessions (
  session_id  text     primary key check (session_id ~ '^D[0-9]+-[0-9]{2}$'),  -- e.g. D1-09
  day         smallint not null check (day >= 1),
  date        date     not null,
  start_time  time     not null,
  end_time    time     not null,
  title       text     not null,
  track       text     not null,
  room        text     not null,
  speaker_ids text[]   not null default '{}',     -- e.g. {S01,S10}; empty for breaks
  description text     not null default '',
  seat_limit  integer  check (seat_limit > 0),    -- null = no booking needed; 30 for the workshops
  check (end_time > start_time)
);

-- ---------------------------------------------------------------------------
-- booking_proposals: written when the model calls propose_booking.
-- A proposal is only an offer; nothing is booked until confirm_booking runs.
-- ---------------------------------------------------------------------------
create table public.booking_proposals (
  id          uuid        primary key default gen_random_uuid(),
  session_id  text        not null references public.sessions (session_id),
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null default (now() + interval '2 minutes'),
  status      text        not null default 'pending'
                          check (status in ('pending', 'confirmed', 'expired'))
);

-- ---------------------------------------------------------------------------
-- bookings: confirmed seats. Written only by confirm_booking().
-- ---------------------------------------------------------------------------
create table public.bookings (
  id           bigint      generated always as identity primary key,
  session_id   text        not null references public.sessions (session_id),
  -- 6 chars, no look-alikes (no 0/O, 1/I/L).
  booking_code text        not null unique check (booking_code ~ '^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$'),
  created_at   timestamptz not null default now()
);

create index bookings_session_id_idx on public.bookings (session_id);

-- ---------------------------------------------------------------------------
-- request_log: one row per request, for latency and cost figures.
-- No audio, no transcript text, no IP.
-- ---------------------------------------------------------------------------
create table public.request_log (
  id             bigint      generated always as identity primary key,
  created_at     timestamptz not null default now(),
  lang           text        check (lang in ('en', 'ar')),
  provider       text,
  model          text,
  input_tokens   integer,
  output_tokens  integer,
  stt_ms         integer,
  embed_ms       integer,
  search_ms      integer,
  first_token_ms integer,
  total_ms       integer,
  first_audio_ms integer,
  tool_calls     text[]      not null default '{}',   -- tool names only, no arguments
  error          text
);

create index request_log_created_at_idx on public.request_log (created_at);

-- ---------------------------------------------------------------------------
-- rate_limits: one fixed-window counter per key (see hit_rate_limit()).
-- The key should be a hash of the IP plus the route, never the raw IP.
-- ---------------------------------------------------------------------------
create table public.rate_limits (
  key          text        primary key,
  window_start timestamptz not null default now(),
  count        integer     not null default 0
);

-- ---------------------------------------------------------------------------
-- Row Level Security: on everywhere, no policies. The service role bypasses
-- RLS; the anon and authenticated roles get nothing. Revoking table grants as
-- well means a leaked anon key cannot even see the tables.
-- ---------------------------------------------------------------------------
alter table public.chunks            enable row level security;
alter table public.sessions          enable row level security;
alter table public.booking_proposals enable row level security;
alter table public.bookings          enable row level security;
alter table public.request_log       enable row level security;
alter table public.rate_limits       enable row level security;

revoke all on table
  public.chunks, public.sessions, public.booking_proposals,
  public.bookings, public.request_log, public.rate_limits
from anon, authenticated;
