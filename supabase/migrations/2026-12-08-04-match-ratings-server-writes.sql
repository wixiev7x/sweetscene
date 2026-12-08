-- 2026-12-08-04 — match_ratings: server writes only; reputation comes from ratings RECEIVED.
--
-- Found on a throwaway database built from lib/supabase/schema.sql (with
-- Supabase's default table grants):
--   1. Any signed-in user could INSERT into match_ratings through PostgREST.
--      The policy only checked rater_id = auth.uid(): an outsider could add a
--      rating to someone else's match, and a participant could rate a match
--      that was still active, skipping submit_match_rating's checks.
--   2. recompute_tier scored the ratings a user GAVE (rater_id = the user), not
--      the ones they got. Rating every partner "electric" raised your own tier;
--      earned_tags were the tags you handed out.
--
-- Fix: no client writes (submit_match_rating and end_match are SECURITY
-- DEFINER and keep working). recompute_tier reads the ratings other people
-- left in matches the user was in, and submit_match_rating refreshes the
-- rated partner's tier straight away. The app inserts into match_ratings
-- nowhere else, so this can run before or after any deploy. Idempotent.

DROP POLICY IF EXISTS "Users can insert own match ratings" ON public.match_ratings;
DROP POLICY IF EXISTS "Users can update own match ratings" ON public.match_ratings;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.match_ratings FROM anon, authenticated;

-- Ratings received by p: left by someone else in a match p was part of.
CREATE OR REPLACE FUNCTION public.ratings_received(p_profile_id UUID)
RETURNS SETOF public.match_ratings AS $$
  SELECT r.* FROM public.match_ratings r
  JOIN public.matches m ON m.id = r.match_id
  WHERE (m.user_a = p_profile_id OR m.user_b = p_profile_id)
    AND r.rater_id <> p_profile_id;
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

REVOKE EXECUTE ON FUNCTION public.ratings_received(UUID) FROM PUBLIC, anon, authenticated;

-- Top 3 tags others gave p (most frequent first).
CREATE OR REPLACE FUNCTION public.received_top_tags(p_profile_id UUID)
RETURNS TEXT[] AS $$
  SELECT COALESCE(array_agg(tag ORDER BY freq DESC, tag), ARRAY[]::TEXT[])
  FROM (
    SELECT t AS tag, COUNT(*) AS freq
    FROM public.ratings_received(p_profile_id) r, unnest(r.tags) AS t
    GROUP BY t ORDER BY COUNT(*) DESC, t LIMIT 3
  ) top;
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

REVOKE EXECUTE ON FUNCTION public.received_top_tags(UUID) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.recompute_tier(p_profile_id UUID)
RETURNS VOID AS $$
DECLARE
  v_count INT;
  v_score INT := 0;
  v_tier TEXT;
  v_recent JSONB;
BEGIN
  IF p_profile_id IS NULL THEN RETURN; END IF;

  SELECT COUNT(*) INTO v_count FROM ratings_received(p_profile_id);

  -- Aggregate score from the last 10 ratings received.
  SELECT COALESCE(SUM(
    CASE vibe WHEN 'electric' THEN 2 WHEN 'warm' THEN 1 WHEN 'neutral' THEN 0 WHEN 'cold' THEN -2 ELSE 0 END
  ), 0) INTO v_score
  FROM (SELECT vibe FROM ratings_received(p_profile_id) ORDER BY created_at DESC LIMIT 10) recent;

  IF v_score < 5 THEN v_tier := 'new';
  ELSIF v_score < 15 THEN v_tier := 'regular';
  ELSIF v_score < 30 THEN v_tier := 'trusted';
  ELSE v_tier := 'legendary';
  END IF;

  SELECT COALESCE(jsonb_agg(
    jsonb_build_object('vibe', vibe, 'reason', reason, 'created_at', created_at)
  ), '[]'::jsonb) INTO v_recent
  FROM (SELECT vibe, reason, created_at FROM ratings_received(p_profile_id) ORDER BY created_at DESC LIMIT 10) recent;

  -- Earned tags refresh every 5 ratings received (as before).
  IF v_count > 0 AND v_count % 5 = 0 THEN
    UPDATE profiles
    SET reputation_tier = v_tier, recent_ratings = v_recent, earned_tags = received_top_tags(p_profile_id)
    WHERE id = p_profile_id;
  ELSE
    UPDATE profiles
    SET reputation_tier = v_tier, recent_ratings = v_recent
    WHERE id = p_profile_id;
  END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

REVOKE EXECUTE ON FUNCTION public.recompute_tier(UUID) FROM PUBLIC, anon, authenticated;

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
BEGIN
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
  VALUES (p_match_id, auth.uid(), p_vibe, p_tags, p_reason, p_wants_reveal);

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

-- Existing tiers + tags were built from ratings given: rebuild them for everyone
-- who has a rating or a non-default tier/tags.
SELECT public.recompute_tier(p.id)
FROM public.profiles p
WHERE EXISTS (SELECT 1 FROM public.ratings_received(p.id))
   OR p.reputation_tier IS DISTINCT FROM 'new'
   OR COALESCE(cardinality(p.earned_tags), 0) > 0;

UPDATE public.profiles p
SET earned_tags = CASE WHEN (SELECT COUNT(*) FROM public.ratings_received(p.id)) >= 5
                       THEN public.received_top_tags(p.id) ELSE ARRAY[]::TEXT[] END
WHERE COALESCE(cardinality(p.earned_tags), 0) > 0
   OR EXISTS (SELECT 1 FROM public.ratings_received(p.id));
