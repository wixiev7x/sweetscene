-- 2026-12-10-03 — request_ai_nudge and move_on, called directly.
--
-- Additive and safe with the current app code: run any time (before or
-- after the 2026-12-10-01/02 deploy). Idempotent.
--
-- Holes (direct /rest/v1/rpc call with the user's own session):
--
-- 1. request_ai_nudge only checked "no human message for 15 s" and "no AI
--    turn already due". It never checked whether the silence had already
--    been nudged. The chat page nudges once per silence (nudgeFiredRef),
--    but a script could call the RPC again after every AI reply: one AI
--    turn every ~15 s with nobody typing. Each AI turn is subtracted from
--    the match's shared_pool (tokens BOTH people paid), and the match ends
--    when the pool hits 0. So one participant could burn the partner's
--    tokens and end the scene. The server action's rate limit is skipped
--    by a direct call.
--    Now: at most one nudge per human message (new matches.ai_nudged_at,
--    server-written only; clients can only update last_activity), the
--    caller must be signed in and not banned.
--
-- 2. move_on worked on any status, including matches that were already
--    'revealed' (flag shows the partner "moved on" after both revealed).
--    Now: active or ended only, row locked like reveal_self.

ALTER TABLE public.matches ADD COLUMN IF NOT EXISTS ai_nudged_at TIMESTAMPTZ;

-- ── 1. request_ai_nudge ──────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.request_ai_nudge(p_match_id UUID)
RETURNS TABLE (success BOOLEAN) AS $$
DECLARE
  m_row matches%ROWTYPE;
  me UUID := auth.uid();
BEGIN
  IF me IS NULL THEN RETURN; END IF;

  SELECT * INTO m_row FROM matches WHERE id = p_match_id FOR UPDATE;

  IF NOT FOUND THEN RETURN; END IF;
  IF me IS DISTINCT FROM m_row.user_a AND me IS DISTINCT FROM m_row.user_b THEN RETURN; END IF;
  IF m_row.status <> 'active' THEN RETURN; END IF;
  IF m_row.ai_turn_due = true THEN RETURN; END IF;
  IF m_row.last_human_message_at IS NULL THEN RETURN; END IF;
  IF now() - m_row.last_human_message_at < INTERVAL '15 seconds' THEN RETURN; END IF;

  -- One nudge per silence: a nudge already made after the newest human
  -- message means this silence was answered.
  IF m_row.ai_nudged_at IS NOT NULL
     AND m_row.ai_nudged_at >= m_row.last_human_message_at THEN
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM profiles pr
     WHERE pr.id = me AND pr.is_banned IS TRUE
       AND (pr.banned_until IS NULL OR pr.banned_until > now())
  ) THEN RETURN; END IF;

  UPDATE matches
  SET ai_turn_due = true, ai_nudged_at = now(), last_activity = now()
  WHERE id = p_match_id;

  RETURN QUERY SELECT true;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

-- ── 2. move_on ───────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.move_on(p_match_id UUID)
RETURNS VOID AS $$
DECLARE
  m_row matches%ROWTYPE;
  me UUID := auth.uid();
BEGIN
  IF me IS NULL THEN RETURN; END IF;

  SELECT * INTO m_row FROM matches WHERE id = p_match_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF m_row.status NOT IN ('active', 'ended') THEN RETURN; END IF;

  IF m_row.user_a = me THEN
    UPDATE matches SET user_a_moved_on = true, last_activity = now()
    WHERE id = p_match_id;
  ELSIF m_row.user_b IS NOT DISTINCT FROM me THEN
    UPDATE matches SET user_b_moved_on = true, last_activity = now()
    WHERE id = p_match_id;
  END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

-- CREATE OR REPLACE keeps existing grants; restate them so the file is
-- correct on its own (both are on the browser allowlist in schema.sql).
REVOKE ALL ON FUNCTION public.request_ai_nudge(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.move_on(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.request_ai_nudge(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.move_on(UUID) TO authenticated, service_role;
