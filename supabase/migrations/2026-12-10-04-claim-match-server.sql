-- 2026-12-10-04 — joining a lobby match: server-only, paid in the same
-- transaction, never into someone's private AI scene.
--
-- Step 1 of 2: safe to run BEFORE deploying the code that calls
-- claim_match_as. Step 2 is 2026-12-10-05 (run AFTER the deploy).
-- Idempotent.
--
-- Holes (each reachable with a direct /rest/v1/rpc call and the user's own
-- session, skipping findMatch):
--
-- 1. Private AI scenes could be joined by a stranger. createAIMatch stores
--    solo AI matches with user_b NULL and status 'active'. The matches
--    SELECT policy shows every such row to every signed-in user
--    (`user_b IS NULL AND status = 'active'` has no is_ai_match filter), so
--    `GET /rest/v1/matches?is_ai_match=eq.true&user_b=is.null` listed every
--    running solo scene with its owner's id and scenario tags. claim_match
--    had no is_ai_match check either: calling it on one of those ids made
--    the caller user_b, i.e. a participant who can read the whole scene and
--    write into it. Only the age cohort had to match.
--    Now: the policy hides AI matches from non-owners, and both claim
--    functions refuse them.
--
-- 2. Joining was free. findMatch calls claim_match first and deduct_tokens
--    second. A direct claim_match call skipped the payment but still
--    doubled shared_pool, so the creator's scene got a free partner and
--    the AI turns were paid with tokens nobody spent. The same call also
--    skipped findMatch's hard-ban check (claim_match only checked shadow
--    bans), the Deep Dive VIP gate, the free daily match cap and the
--    rate limit.
--    Now: claim_match_as (service_role only) checks everything and takes
--    the tokens from the joiner in the same transaction; no tokens, no
--    claim. findMatch calls it with the admin client after its own
--    checks. 2026-12-10-05 revokes claim_match from signed-in users.
--    Until then claim_match itself refuses AI matches and banned users
--    (either side).

-- ── 1. SELECT policy: waiting lobby matches only ──────────────────────
DROP POLICY IF EXISTS "Participants and waiting matches can be viewed" ON public.matches;
CREATE POLICY "Participants and waiting matches can be viewed"
  ON public.matches FOR SELECT
  USING (
    user_a = auth.uid()
    OR user_b = auth.uid()
    OR (user_b IS NULL AND status = 'active' AND is_ai_match = false)
  );

-- ── 2. claim_match (old, user-callable until step 2) ──────────────────
CREATE OR REPLACE FUNCTION public.claim_match(p_match_id UUID)
RETURNS TABLE(id UUID) AS $$
BEGIN
  IF auth.uid() IS NULL THEN RETURN; END IF;
  IF public.is_current_user_banned() THEN RETURN; END IF;

  RETURN QUERY
  UPDATE matches
  SET user_b = auth.uid(),
      shared_pool = matches.shared_pool * 2,
      last_activity = now()
  WHERE matches.id = p_match_id
    AND matches.user_b IS NULL
    AND matches.status = 'active'
    AND matches.is_ai_match = false
    AND matches.user_a <> auth.uid()
    AND matches.cohort = COALESCE(
      (SELECT age_cohort FROM profiles WHERE profiles.id = auth.uid()), 'minor')
    AND NOT EXISTS (
      SELECT 1 FROM user_blocks
      WHERE (user_blocks.blocker_id = auth.uid()
             AND user_blocks.blocked_id = matches.user_a)
         OR (user_blocks.blocker_id = matches.user_a
             AND user_blocks.blocked_id = auth.uid())
    )
    AND NOT EXISTS (
      SELECT 1 FROM profiles pa
      WHERE pa.id = matches.user_a AND pa.is_banned IS TRUE
        AND (pa.banned_until IS NULL OR pa.banned_until > now())
    )
    AND NOT public.user_is_shadowbanned(matches.user_a)
    AND NOT public.user_is_shadowbanned(auth.uid())
  RETURNING matches.id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

-- ── 3. claim_match_as (server only): claim + pay in one transaction ───
CREATE OR REPLACE FUNCTION public.claim_match_as(
  p_user UUID,
  p_match_id UUID,
  p_amount INT
) RETURNS TABLE(id UUID, new_balance INT) AS $$
DECLARE
  m_row matches%ROWTYPE;
  me profiles%ROWTYPE;
  bal INT;
BEGIN
  IF p_user IS NULL OR p_match_id IS NULL THEN RETURN; END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN RETURN; END IF;

  SELECT * INTO me FROM profiles WHERE profiles.id = p_user;
  IF NOT FOUND THEN RETURN; END IF;
  IF me.is_banned IS TRUE AND (me.banned_until IS NULL OR me.banned_until > now()) THEN
    RETURN;
  END IF;

  SELECT * INTO m_row FROM matches WHERE matches.id = p_match_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF m_row.user_b IS NOT NULL OR m_row.status <> 'active' THEN RETURN; END IF;
  IF m_row.is_ai_match THEN RETURN; END IF;
  IF m_row.user_a = p_user THEN RETURN; END IF;
  IF m_row.cohort IS DISTINCT FROM COALESCE(me.age_cohort, 'minor') THEN RETURN; END IF;

  -- Deep Dive is VIP only (findMatch checks too; this is the enforcement).
  IF m_row.tier = 'deep' AND NOT (me.is_vip IS TRUE
      AND (me.vip_expires_at IS NULL OR me.vip_expires_at > now())) THEN
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM user_blocks ub
    WHERE (ub.blocker_id = p_user AND ub.blocked_id = m_row.user_a)
       OR (ub.blocker_id = m_row.user_a AND ub.blocked_id = p_user)
  ) THEN RETURN; END IF;

  IF EXISTS (
    SELECT 1 FROM profiles pa
    WHERE pa.id = m_row.user_a AND pa.is_banned IS TRUE
      AND (pa.banned_until IS NULL OR pa.banned_until > now())
  ) THEN RETURN; END IF;

  IF public.user_is_shadowbanned(m_row.user_a) OR public.user_is_shadowbanned(p_user) THEN
    RETURN;
  END IF;

  -- Pay first; no tokens, no claim (the match row stays locked and open).
  UPDATE profiles
     SET tokens_balance = tokens_balance - p_amount
   WHERE profiles.id = p_user AND tokens_balance >= p_amount
  RETURNING tokens_balance INTO bal;
  IF NOT FOUND THEN RETURN; END IF;

  UPDATE matches
     SET user_b = p_user,
         shared_pool = matches.shared_pool * 2,
         last_activity = now()
   WHERE matches.id = p_match_id;

  RETURN QUERY SELECT p_match_id, bal;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

REVOKE EXECUTE ON FUNCTION public.claim_match_as(UUID, UUID, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_match_as(UUID, UUID, INT) TO service_role;
