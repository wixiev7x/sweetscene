-- 2026-12-10-05 — signed-in users can no longer call claim_match.
--
-- Step 2 of 2: run AFTER the app code that calls claim_match_as
-- (2026-12-10-04) is deployed. Before that deploy this would stop every
-- lobby join. The old function is kept (not dropped) so a rollback is one
-- GRANT:
--   GRANT EXECUTE ON FUNCTION public.claim_match(UUID) TO authenticated;
-- Idempotent.

REVOKE EXECUTE ON FUNCTION public.claim_match(UUID) FROM PUBLIC, anon, authenticated;
