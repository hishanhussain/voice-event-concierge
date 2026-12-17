-- M10: first_audio_ms arrives after the answer, from the kiosk (navigator.sendBeacon
-- to /api/log). /api/chat gives every row a random request_id and sends it to the
-- kiosk in its `done` event; /api/log fills first_audio_ms on the row with that id.
-- A random uuid, not the identity id, so a caller cannot guess other rows.
alter table public.request_log add column request_id uuid;

create unique index request_log_request_id_idx on public.request_log (request_id);
