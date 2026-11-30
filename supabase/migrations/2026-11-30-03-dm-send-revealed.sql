-- 2026-11-30-03 — send_human_message: allow DM sends on revealed matches.
--
-- Bug: DMs could never be sent. lib/actions/messages.ts sendDMMessage
-- only proceeds when matches.status = 'revealed', then delegates to
-- sendMessage → send_human_message. Every version of that RPC returned
-- early unless status = 'active', so each DM send came back as
-- "Failed to send message". (The messages INSERT policy already allows
-- 'revealed' — only the RPC was wrong.)
--
-- Fix:
--   * status 'active'   → unchanged in-scene behaviour (ai_turn_due gate,
--                         human counter, ai_turn_due flip).
--   * status 'revealed' → plain DM insert: no AI-turn gate, counter and
--                         ai_turn_due left alone (the scene is over, a
--                         stale ai_turn_due must not lock the DM), only
--                         last_activity bumped. Refused when either
--                         participant has blocked the other — the RPC is
--                         SECURITY DEFINER, so the matches RLS block
--                         filter does not apply to direct REST calls.
--   * anything else     → soft no-op, as before.
-- Keeps the 2026-11-10 NULL-safe participant guard and the Phase 17
-- ban guard. Idempotent (CREATE OR REPLACE, same signature + grants).

CREATE OR REPLACE FUNCTION public.send_human_message(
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
  SELECT * INTO m_row FROM matches WHERE id = p_match_id FOR UPDATE;

  IF NOT FOUND THEN RETURN; END IF;
  IF auth.uid() IS DISTINCT FROM m_row.user_a AND auth.uid() IS DISTINCT FROM m_row.user_b THEN RETURN; END IF;
  IF m_row.status NOT IN ('active', 'revealed') THEN RETURN; END IF;
  IF public.is_current_user_banned() THEN RETURN; END IF;

  IF m_row.status = 'revealed' THEN
    IF EXISTS (
      SELECT 1 FROM user_blocks b
       WHERE (b.blocker_id = m_row.user_a AND b.blocked_id = m_row.user_b)
          OR (b.blocker_id = m_row.user_b AND b.blocked_id = m_row.user_a)
    ) THEN RETURN; END IF;

    INSERT INTO messages (match_id, sender_type, sender_id, character_id, content, tokens_used)
    VALUES (p_match_id, 'human', auth.uid(), NULL, p_encrypted_content, 0)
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
  VALUES (p_match_id, 'human', auth.uid(), NULL, p_encrypted_content, 0)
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

REVOKE EXECUTE ON FUNCTION public.send_human_message(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.send_human_message(UUID, TEXT) TO authenticated;
