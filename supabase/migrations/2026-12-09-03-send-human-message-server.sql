-- 2026-12-09-03 — human chat sends go through the server (service role).
--
-- Step 1 of 2. Additive and safe with the old app code: run this BEFORE
-- deploying the code that calls send_human_message_as. Step 2 is
-- 2026-12-09-04 (run AFTER the deploy). Idempotent.
--
-- Hole: send_human_message(match, ciphertext) was executable by every
-- signed-in user, so a direct PostgREST call skipped everything the server
-- action does first: the rate limit, the 2000-char cap, moderateText (minor
-- cohort NSFW filter), the PII scrub and encryption. Any text (or a copied
-- ciphertext, e.g. an AI line replayed as "human") could be stored, as fast
-- as the caller liked, and each call bumped human_message_count, forcing
-- paid AI turns.
--
-- send_human_message_as is the same logic (2026-11-30-03: NULL-safe
-- participant guard, ban guard, revealed = plain DM refused on blocks,
-- active = AI-turn gate + counter), with the sender passed in by the server
-- after it checked the session. Only service_role may call it.

CREATE OR REPLACE FUNCTION public.send_human_message_as(
  p_sender UUID,
  p_match_id UUID,
  p_encrypted_content TEXT
) RETURNS TABLE (
  success BOOLEAN,
  message_id UUID,
  human_message_count INT,
  ai_turn_due BOOLEAN
) AS $$
DECLARE
  m_row matches%ROWTYPE;
  msg_id UUID;
  new_count INT;
  should_ai BOOLEAN;
BEGIN
  IF p_sender IS NULL OR p_encrypted_content IS NULL OR length(p_encrypted_content) = 0 THEN RETURN; END IF;

  SELECT * INTO m_row FROM matches WHERE id = p_match_id FOR UPDATE;

  IF NOT FOUND THEN RETURN; END IF;
  IF p_sender IS DISTINCT FROM m_row.user_a AND p_sender IS DISTINCT FROM m_row.user_b THEN RETURN; END IF;
  IF m_row.status NOT IN ('active', 'revealed') THEN RETURN; END IF;
  -- ban guard (same rule as is_current_user_banned, for the passed-in sender)
  IF EXISTS (
    SELECT 1 FROM profiles pr
     WHERE pr.id = p_sender AND pr.is_banned IS TRUE
       AND (pr.banned_until IS NULL OR pr.banned_until > now())
  ) THEN RETURN; END IF;

  IF m_row.status = 'revealed' THEN
    IF EXISTS (
      SELECT 1 FROM user_blocks b
       WHERE (b.blocker_id = m_row.user_a AND b.blocked_id = m_row.user_b)
          OR (b.blocker_id = m_row.user_b AND b.blocked_id = m_row.user_a)
    ) THEN RETURN; END IF;

    INSERT INTO messages (match_id, sender_type, sender_id, character_id, content, tokens_used)
    VALUES (p_match_id, 'human', p_sender, NULL, p_encrypted_content, 0)
    RETURNING id INTO msg_id;

    UPDATE matches SET last_activity = now() WHERE id = p_match_id;

    RETURN QUERY SELECT true, msg_id, m_row.human_message_count, false;
    RETURN;
  END IF;

  -- status = 'active' (in-scene)
  IF m_row.ai_turn_due = true THEN RETURN; END IF;

  new_count := m_row.human_message_count + 1;
  should_ai := new_count >= m_row.ai_interval;

  INSERT INTO messages (match_id, sender_type, sender_id, character_id, content, tokens_used)
  VALUES (p_match_id, 'human', p_sender, NULL, p_encrypted_content, 0)
  RETURNING id INTO msg_id;

  UPDATE matches
  SET human_message_count = new_count,
      ai_turn_due = should_ai,
      last_human_message_at = now(),
      last_activity = now()
  WHERE id = p_match_id;

  RETURN QUERY SELECT true, msg_id, new_count, should_ai;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

REVOKE EXECUTE ON FUNCTION public.send_human_message_as(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.send_human_message_as(UUID, UUID, TEXT) TO service_role;
