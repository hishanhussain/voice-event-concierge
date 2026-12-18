-- Test-only transcript log (decided 18 Dec 2026, during M11 phone testing).
--
-- request_log never holds what a visitor said (CLAUDE.md). This table does, so
-- voice tests can be checked word by word: what Whisper heard, its language
-- scores, the question and the full answer. lib/debugLog.ts writes it only when
-- DEBUG_LOG=1 and never on a Vercel production deployment. Rows older than
-- 7 days are deleted by a trigger on every insert.
create table public.debug_log (
  id              bigint      generated always as identity primary key,
  created_at      timestamptz not null default now(),
  kind            text        not null check (kind in ('stt', 'chat')),
  lang            text        check (lang in ('en', 'ar')),
  -- stt rows
  heard           text,        -- what Whisper wrote (after the language check)
  detected        text,        -- Whisper's own language guess
  hint            text,        -- the screen language the kiosk sent
  scores          jsonb,       -- e.g. {"en": -0.11, "ar": -1.88} when compared
  stt_ms          integer,
  -- chat rows
  request_id      uuid,        -- the matching request_log row
  question        text,
  answer          text,        -- the full streamed text, [n] markers included
  answer_kind     text,
  top_similarity  real,
  sources         jsonb,       -- [{"n": 1, "file": "agenda.csv", "ref": "D1-07"}]
  error           text
);

create index debug_log_created_at_idx on public.debug_log (created_at);

-- Server only (service role), like every other table.
alter table public.debug_log enable row level security;

create function public.debug_log_prune() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.debug_log where created_at < now() - interval '7 days';
  return null;
end;
$$;

create trigger debug_log_prune
after insert on public.debug_log
for each statement execute function public.debug_log_prune();
