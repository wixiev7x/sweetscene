-- 2026-12-08-02 — solo chat RPCs also accept the server (service role).
--
-- Step 1 of 2. Additive and safe with the old app code: run this BEFORE
-- deploying the code that writes solo history with the service role.
-- (The server action checks ownership before calling either function.)
-- Step 2 is 2026-12-08-03. Idempotent.

CREATE OR REPLACE FUNCTION public.append_solo_messages(
  p_session_id UUID,
  p_new_messages JSONB,
  p_token_delta INT
) RETURNS TABLE (success BOOLEAN) AS $$
DECLARE
  rows_affected INT;
  current_len INT;
BEGIN
  SELECT jsonb_array_length(messages) INTO current_len
  FROM solo_sessions
  WHERE id = p_session_id AND (auth.role() = 'service_role' OR user_id = auth.uid())
  FOR UPDATE;

  IF NOT FOUND OR current_len >= 100 THEN
    RETURN QUERY SELECT false;
    RETURN;
  END IF;

  UPDATE solo_sessions
  SET messages = messages || p_new_messages,
      tokens_used = tokens_used + p_token_delta
  WHERE id = p_session_id;

  GET DIAGNOSTICS rows_affected = ROW_COUNT;
  RETURN QUERY SELECT rows_affected > 0;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION public.update_solo_session(
  p_session_id UUID,
  p_messages JSONB,
  p_tokens_used INT
) RETURNS TABLE (success BOOLEAN) AS $$
DECLARE
  rows_affected INT;
BEGIN
  UPDATE solo_sessions
  SET messages = p_messages, tokens_used = p_tokens_used
  WHERE id = p_session_id AND (auth.role() = 'service_role' OR user_id = auth.uid());

  GET DIAGNOSTICS rows_affected = ROW_COUNT;
  RETURN QUERY SELECT rows_affected > 0;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

GRANT EXECUTE ON FUNCTION public.append_solo_messages(UUID, JSONB, INT) TO service_role;
GRANT EXECUTE ON FUNCTION public.update_solo_session(UUID, JSONB, INT) TO service_role;
