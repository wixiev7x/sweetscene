-- 2026-12-11-01 — submit_match_rating: check the input in the database too.
--
-- submitMatchRating (lib/actions/ratings.ts) checks vibe and reason and cuts
-- tags to 3 x 20 chars, but authenticated can call the RPC straight through
-- /rest/v1/rpc/submit_match_rating and skip all of that:
--   1. Tags: any number, any length, any text. They are the rated PARTNER's
--      input to earned_tags (top 3 shown on their own profile), so a partner
--      could plant a 1 MB string or abuse on someone else's profile.
--   2. vibe / reason NULL (the CHECKs allow NULL), or reason
--      'instant_disconnect', which only end_match is meant to write.
--
-- Fix: same rules as the app, inside the RPC. Bad vibe/reason → no row,
-- empty result (the app already reads that as "Failed to submit rating").
-- Tags are trimmed, control characters stripped, blanks dropped, first 3 kept,
-- each cut to 20 chars. No app change needed; safe before or after any
-- deploy. Idempotent. Existing rows are not touched.

CREATE OR REPLACE FUNCTION public.submit_match_rating(
  p_match_id UUID,
  p_vibe TEXT,
  p_tags TEXT[],
  p_reason TEXT,
  p_wants_reveal BOOLEAN
) RETURNS TABLE (success BOOLEAN) AS $$
DECLARE
  m_row matches%ROWTYPE;
  existing_count INT;
  partner_id UUID;
  v_tags TEXT[];
BEGIN
  IF p_vibe IS NULL OR p_vibe NOT IN ('electric', 'warm', 'neutral', 'cold') THEN RETURN; END IF;
  IF p_reason IS NULL OR p_reason NOT IN ('partner_afk', 'boring', 'i_left', 'mutual_end', 'good_end') THEN RETURN; END IF;

  v_tags := ARRAY(
    SELECT btrim(left(t, 20))
    FROM (
      SELECT btrim(regexp_replace(u.t, '[[:cntrl:]]', '', 'g')) AS t, u.ord
      FROM unnest(COALESCE(p_tags, ARRAY[]::TEXT[])) WITH ORDINALITY AS u(t, ord)
    ) s
    WHERE t IS NOT NULL AND t <> ''
    ORDER BY ord
    LIMIT 3
  );

  SELECT * INTO m_row FROM matches WHERE id = p_match_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  IF auth.uid() IS DISTINCT FROM m_row.user_a AND auth.uid() IS DISTINCT FROM m_row.user_b THEN RETURN; END IF;
  IF m_row.status NOT IN ('ended', 'revealed') THEN RETURN; END IF;

  -- Already rated?
  SELECT COUNT(*) INTO existing_count
  FROM match_ratings
  WHERE match_id = p_match_id AND rater_id = auth.uid();
  IF existing_count > 0 THEN RETURN; END IF;

  INSERT INTO match_ratings (match_id, rater_id, vibe, tags, reason, wants_reveal)
  VALUES (p_match_id, auth.uid(), p_vibe, v_tags, p_reason, COALESCE(p_wants_reveal, false));

  partner_id := CASE WHEN m_row.user_a = auth.uid() THEN m_row.user_b ELSE m_row.user_a END;

  -- The rating is about the partner: refresh their tier (AI matches have none).
  IF partner_id IS NOT NULL THEN
    PERFORM recompute_tier(partner_id);
  END IF;

  -- Both participants' ratings in → resolve the AFK refund.
  SELECT COUNT(*) INTO existing_count
  FROM match_ratings
  WHERE match_id = p_match_id AND rater_id IN (m_row.user_a, m_row.user_b);
  IF existing_count >= 2 THEN
    PERFORM resolve_refund(p_match_id);
  END IF;

  RETURN QUERY SELECT true;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Check (read-only) for tags planted before this ran:
--   SELECT id, rater_id, cardinality(tags), max(length(t))
--   FROM match_ratings, unnest(tags) t GROUP BY id
--   HAVING cardinality(tags) > 3 OR max(length(t)) > 20;
