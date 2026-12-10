-- 2026-12-10-01 — guards on the match RPCs a signed-in user can still call.
--
-- Step 1 of 2. Additive and safe with the old app code: run this BEFORE
-- deploying the code that calls claim_ai_turn_as. Step 2 is 2026-12-10-02
-- (run AFTER the deploy). Idempotent.
--
-- Holes (each reachable with a direct /rest/v1/rpc call and the user's own
-- session, skipping the server action):
--
-- 1. reveal_self had no ban check (requestReveal calls assertNotBanned
--    first; the RPC did not), no block check and no status check. A user who
--    was banned or blocked after the partner had revealed could still reveal
--    and flip the match to 'revealed', which shows the partner's identity
--    and opens the DM. It also worked on any status.
--    Now: caller banned → nothing; status must be active/ended; if either
--    side blocked the other → nothing; the match only turns 'revealed' when
--    neither participant is banned.
--
-- 2. claim_ai_turn could be called by either participant to clear
--    ai_turn_due without any AI reply being made: the AI never speaks and
--    the scene stalls for the partner. It is only meant for
--    generateAIResponse. New claim_ai_turn_as (service_role only) takes the
--    participant id from the server; 2026-12-10-02 revokes the old one.
--
-- 3. request_direct_turn forced a paid AI turn (subtracted from the match's
--    shared_pool) whenever none was due. The server action rate-limits it,
--    the RPC did not, and nothing checked that a message had been sent. Now
--    the newest message in the match must be a human message from the caller
--    (one forced turn per own message; human sends are rate-limited in
--    send_human_message_as).
--
-- 4. update_profile_username stored the name untrimmed: "  " or a name made
--    only of zero-width characters passed the 2–20 length check and showed
--    as blank. Now trims whitespace and refuses names with fewer than 2
--    visible characters. (No content moderation: that is an open decision.)

-- ── 1. reveal_self ───────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.reveal_self(p_match_id UUID)
RETURNS TABLE(
  own_revealed BOOLEAN,
  partner_revealed BOOLEAN,
  partner_moved_on BOOLEAN,
  status TEXT
) AS $$
DECLARE
  m_row matches%ROWTYPE;
  is_a BOOLEAN;
  me UUID := auth.uid();
BEGIN
  IF me IS NULL THEN RETURN; END IF;

  SELECT * INTO m_row FROM matches WHERE id = p_match_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  IF m_row.user_a = me THEN
    is_a := true;
  ELSIF m_row.user_b IS NOT DISTINCT FROM me THEN
    is_a := false;
  ELSE
    RETURN;
  END IF;

  -- Already revealed: report the state, write nothing (a repeat click
  -- must not look like an error).
  IF m_row.status = 'revealed' THEN
    RETURN QUERY
    SELECT
      (CASE WHEN is_a THEN m_row.user_a_revealed ELSE m_row.user_b_revealed END),
      (CASE WHEN is_a THEN m_row.user_b_revealed ELSE m_row.user_a_revealed END),
      (CASE WHEN is_a THEN m_row.user_b_moved_on ELSE m_row.user_a_moved_on END),
      m_row.status;
    RETURN;
  END IF;
  IF m_row.status NOT IN ('active', 'ended') THEN RETURN; END IF;

  IF EXISTS (
    SELECT 1 FROM profiles pr
     WHERE pr.id = me AND pr.is_banned IS TRUE
       AND (pr.banned_until IS NULL OR pr.banned_until > now())
  ) THEN RETURN; END IF;

  IF m_row.user_b IS NOT NULL AND EXISTS (
    SELECT 1 FROM user_blocks b
     WHERE (b.blocker_id = m_row.user_a AND b.blocked_id = m_row.user_b)
        OR (b.blocker_id = m_row.user_b AND b.blocked_id = m_row.user_a)
  ) THEN RETURN; END IF;

  IF is_a THEN
    UPDATE matches
    SET user_a_revealed = true,
        user_b_moved_on = COALESCE(user_b_moved_on, false),
        last_activity = now()
    WHERE id = p_match_id;
  ELSE
    UPDATE matches
    SET user_b_revealed = true,
        user_a_moved_on = COALESCE(user_a_moved_on, false),
        last_activity = now()
    WHERE id = p_match_id;
  END IF;

  SELECT * INTO m_row FROM matches WHERE id = p_match_id;

  IF m_row.user_a_revealed AND m_row.user_b_revealed
     AND NOT EXISTS (
       SELECT 1 FROM profiles pr
        WHERE pr.id IN (m_row.user_a, m_row.user_b)
          AND pr.is_banned IS TRUE
          AND (pr.banned_until IS NULL OR pr.banned_until > now())
     ) THEN
    UPDATE matches
    SET status = 'revealed', last_activity = now()
    WHERE id = p_match_id;
    m_row.status := 'revealed';
  END IF;

  RETURN QUERY
  SELECT
    (CASE WHEN is_a THEN m_row.user_a_revealed ELSE m_row.user_b_revealed END),
    (CASE WHEN is_a THEN m_row.user_b_revealed ELSE m_row.user_a_revealed END),
    (CASE WHEN is_a THEN m_row.user_b_moved_on ELSE m_row.user_a_moved_on END),
    m_row.status;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

-- ── 2. claim_ai_turn_as (server only) ────────────────────────────────
CREATE OR REPLACE FUNCTION public.claim_ai_turn_as(p_user UUID, p_match_id UUID)
RETURNS TABLE (shared_pool INT) AS $$
DECLARE
  m_row matches%ROWTYPE;
BEGIN
  IF p_user IS NULL THEN RETURN; END IF;

  SELECT * INTO m_row FROM matches WHERE id = p_match_id FOR UPDATE;

  IF NOT FOUND THEN RETURN; END IF;
  IF p_user IS DISTINCT FROM m_row.user_a AND p_user IS DISTINCT FROM m_row.user_b THEN RETURN; END IF;
  IF m_row.status <> 'active' THEN RETURN; END IF;
  IF m_row.ai_turn_due IS NOT TRUE THEN RETURN; END IF;

  UPDATE matches SET ai_turn_due = false WHERE id = p_match_id;

  RETURN QUERY SELECT m_row.shared_pool;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

REVOKE EXECUTE ON FUNCTION public.claim_ai_turn_as(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_ai_turn_as(UUID, UUID) TO service_role;

-- ── 3. request_direct_turn ───────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.request_direct_turn(p_match_id UUID)
RETURNS TABLE (success BOOLEAN) AS $$
DECLARE
  m_row matches%ROWTYPE;
  last_msg RECORD;
BEGIN
  SELECT * INTO m_row FROM matches WHERE id = p_match_id FOR UPDATE;

  IF NOT FOUND THEN RETURN; END IF;
  IF auth.uid() IS NULL THEN RETURN; END IF;
  IF auth.uid() IS DISTINCT FROM m_row.user_a AND auth.uid() IS DISTINCT FROM m_row.user_b THEN RETURN; END IF;
  IF m_row.status <> 'active' THEN RETURN; END IF;
  IF m_row.ai_turn_due = true THEN RETURN; END IF;

  -- One forced turn per own message: the newest message must be the
  -- caller's human line (an AI reply in between means it was answered).
  SELECT sender_type, sender_id INTO last_msg
    FROM messages
   WHERE match_id = p_match_id
   ORDER BY created_at DESC, id DESC
   LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  IF last_msg.sender_type IS DISTINCT FROM 'human' OR last_msg.sender_id IS DISTINCT FROM auth.uid() THEN RETURN; END IF;

  UPDATE matches SET ai_turn_due = true, last_activity = now()
  WHERE id = p_match_id;

  RETURN QUERY SELECT true;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

-- ── 4. update_profile_username ───────────────────────────────────────
CREATE OR REPLACE FUNCTION public.update_profile_username(p_username TEXT)
RETURNS VOID AS $$
DECLARE
  v_name TEXT := btrim(p_username, E' \t\r\n 　');
BEGIN
  IF v_name IS NULL THEN RETURN; END IF;
  -- visible characters only: no controls, no zero-width / BOM / soft hyphen
  IF length(regexp_replace(v_name, E'[\\s\\u0000-\\u001F\\u007F\\u00AD\\u200B-\\u200F\\u2060-\\u2064\\uFEFF]', '', 'g')) < 2 THEN
    RETURN;
  END IF;
  IF v_name ~ E'[\\u0000-\\u001F\\u007F]' THEN RETURN; END IF;

  UPDATE profiles
  SET anonymous_username = v_name
  WHERE id = auth.uid()
    AND length(v_name) BETWEEN 2 AND 20;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;
