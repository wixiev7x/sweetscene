-- 2026-11-30-01 — moderation_queue: no direct client inserts.
--
-- All reports are written server-side via the service-role client
-- (lib/actions/character-social.ts, characters.ts, admin.ts). The old
-- `mod_queue_user_insert` policy (WITH CHECK true) let any signed-in user
-- insert rows straight through PostgREST with a forged reported_by,
-- a pre-set status ('approved'/'rejected') or a fake reviewed_by, and
-- flood the admin queue without the server-side rate limits.
-- Idempotent.

DROP POLICY IF EXISTS mod_queue_user_insert ON public.moderation_queue;
REVOKE INSERT, UPDATE, DELETE ON public.moderation_queue FROM anon, authenticated;
