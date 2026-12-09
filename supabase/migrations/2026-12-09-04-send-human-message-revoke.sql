-- 2026-12-09-04 — signed-in users can no longer call send_human_message.
--
-- Step 2 of 2: run AFTER the app code that calls send_human_message_as
-- (2026-12-09-03) is deployed. Before that deploy this would break chat.
-- The old function is kept (not dropped) so a rollback is one GRANT:
--   GRANT EXECUTE ON FUNCTION public.send_human_message(UUID, TEXT) TO authenticated;
-- Idempotent.

REVOKE EXECUTE ON FUNCTION public.send_human_message(UUID, TEXT) FROM PUBLIC, anon, authenticated;
