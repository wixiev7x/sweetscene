-- 2026-12-09-02 — last direct client writes on messages, matches.last_activity, character_ratings.
--
-- 1. messages: the old "Participants can insert human messages into active
--    matches" policy + table INSERT grant were still live. The app only sends
--    through send_human_message (SECURITY DEFINER), which refuses a revealed
--    DM when either side blocked the other. The direct REST insert skipped that
--    check, so a blocked user could keep putting rows into the DM (replayed
--    ciphertexts they can read, or junk that shows as "[unreadable]"), with no
--    rate limit and any created_at.
-- 2. matches.last_activity: authenticated keeps UPDATE (last_activity) for the
--    heartbeat (lib/actions/presence.ts), but could write ANY value. A date far
--    in the future means kick_idle_matches never ends the match (now() -
--    last_activity is negative); the policy also allowed ended matches. Now the
--    value is pinned to now() for client roles and only active matches match.
-- 3. character_ratings: own-row INSERT/UPDATE stay (submitCharacterRating
--    upserts with the user client), but an UPDATE could move a like to another
--    character_id (the old character's connection_score was never recounted)
--    and created_at was client-chosen. Client roles now can't change
--    character_id / user_id, and created_at is set by the server.
--
-- No app change needed. Idempotent. Definer functions and the service role
-- run as the function owner / service_role, so the triggers leave them alone.

-- ── 1. messages: RPC / service role only ─────────────────────────────
DROP POLICY IF EXISTS "Participants can insert human messages into active matches" ON public.messages;
DROP POLICY IF EXISTS "Participants can insert human messages" ON public.messages;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.messages FROM anon, authenticated;

-- ── 2. matches.last_activity: heartbeat = now(), active matches only ─
DROP POLICY IF EXISTS "Participants can update last_activity only" ON public.matches;
CREATE POLICY "Participants can update last_activity only" ON public.matches
  FOR UPDATE TO authenticated
  USING ((user_a = (SELECT auth.uid()) OR user_b = (SELECT auth.uid())) AND status = 'active')
  WITH CHECK ((user_a = (SELECT auth.uid()) OR user_b = (SELECT auth.uid())) AND status = 'active');

CREATE OR REPLACE FUNCTION public.matches_client_activity_now()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    NEW.last_activity := now();
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.matches_client_activity_now() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS matches_client_activity_now ON public.matches;
CREATE TRIGGER matches_client_activity_now
  BEFORE UPDATE OF last_activity ON public.matches
  FOR EACH ROW EXECUTE FUNCTION public.matches_client_activity_now();

-- ── 3. character_ratings: a rating stays on its character ───────────
CREATE OR REPLACE FUNCTION public.character_ratings_client_pin()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    IF TG_OP = 'INSERT' THEN
      NEW.created_at := now();
    ELSE
      NEW.character_id := OLD.character_id;
      NEW.user_id := OLD.user_id;
      NEW.created_at := OLD.created_at;
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.character_ratings_client_pin() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS character_ratings_client_pin ON public.character_ratings;
CREATE TRIGGER character_ratings_client_pin
  BEFORE INSERT OR UPDATE ON public.character_ratings
  FOR EACH ROW EXECUTE FUNCTION public.character_ratings_client_pin();
