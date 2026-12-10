-- 2026-12-10-02 — signed-in users can no longer call claim_ai_turn.
--
-- Step 2 of 2: run AFTER the app code that calls claim_ai_turn_as
-- (2026-12-10-01) is deployed. Before that deploy this would stop every AI
-- reply. The old function is kept (not dropped) so a rollback is one GRANT:
--   GRANT EXECUTE ON FUNCTION public.claim_ai_turn(UUID) TO authenticated;
-- Idempotent.

REVOKE EXECUTE ON FUNCTION public.claim_ai_turn(UUID) FROM PUBLIC, anon, authenticated;
