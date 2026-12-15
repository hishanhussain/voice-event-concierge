-- 0003_chunks_unique_ref.sql: one row per passage, so ingest/ can upsert.
-- ingest.py upserts on (source_file, source_ref) (e.g. agenda.csv + D1-09,
-- faqs.md + FAQ 16, venue-guide.pdf + "page 2: Safety"). Re-running ingest
-- updates rows in place instead of adding duplicates, and chunks.id stays stable.

alter table public.chunks
  add constraint chunks_source_file_ref_key unique (source_file, source_ref);
