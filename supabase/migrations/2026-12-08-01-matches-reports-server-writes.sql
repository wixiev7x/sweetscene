-- 2026-12-08-01 — matches + reports: no direct client writes.
--
-- Found on a local replay of schema.sql: signed-in users could call PostgREST
-- directly and
--   1. INSERT a match naming ANY other profile as user_b, already
--      status='revealed' — an open DM to a stranger, adult → minor included
--      (the cohort trigger only looks at user_a), with any shared_pool and no
--      token charge;
--   2. UPDATE every column of their own matches (pool, status, reveal flags).
--      The earlier column-level REVOKEs did nothing: Postgres ignores them
--      while the role holds the table-level privilege;
--   3. file reports with invented evidence (INSERT policy on reports, and the
--      report_conversation RPC took p_evidence from the caller).
--
-- Deploy the matching app code FIRST (match inserts and reports use the
-- service role there), then run this. Idempotent.

DROP POLICY IF EXISTS "Users can insert own matches" ON public.matches;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.matches FROM anon, authenticated;
-- The chat heartbeat (lib/actions/presence.ts) is the one client write left.
GRANT UPDATE (last_activity) ON public.matches TO authenticated;

DROP POLICY IF EXISTS "Users can file reports" ON public.reports;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.reports FROM anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.report_conversation(UUID, TEXT, JSONB)
  FROM PUBLIC, anon, authenticated;
