-- 2026-12-08-03 — solo_sessions: no direct client writes.
--
-- Step 2 of 2: run AFTER the matching app code is deployed.
--
-- Signed-in users could call PostgREST directly and
--   1. rewrite their solo history, including fake "assistant" turns that are
--      sent back to the model (filter bypass);
--   2. set is_waiting = true and empty messages: unlimited unpaid AI replies;
--   3. do the same through append_solo_messages (any content, negative delta).
-- The earlier column-level REVOKEs did nothing: Postgres ignores them while
-- the role holds the table-level privilege. SELECT and DELETE stay (RLS
-- limits both to the owner). Idempotent.

DROP POLICY IF EXISTS "Owner can insert own solo sessions" ON public.solo_sessions;
DROP POLICY IF EXISTS "Owner can update own solo sessions" ON public.solo_sessions;
REVOKE INSERT, UPDATE, TRUNCATE ON public.solo_sessions FROM anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.append_solo_messages(UUID, JSONB, INT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.update_solo_session(UUID, JSONB, INT) FROM PUBLIC, anon, authenticated;
