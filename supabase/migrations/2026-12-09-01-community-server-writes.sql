-- 2026-12-09-01 — community tables (bots, confessions, bounties): no direct client writes.
--
-- lib/actions/community.ts moderates, rate-limits, scrubs and NSFW-gates every
-- post, but its header noted the database still took direct PostgREST inserts:
--   1. confessions: "anyone can post" (anon too, WITH CHECK (true)). Anyone with
--      the public anon key could post unmoderated text to the public wall that
--      16-17 accounts see, with any likes / created_at (pinned to the top).
--   2. bounties: any signed-in user, any author_id / anonymous_author (posting
--      as someone else) and any responses count, unmoderated.
--   3. bots: any signed-in user could create a host with is_nsfw = false and an
--      explicit personality. The SELECT policy trusts that flag, so the bot
--      showed to minors and its personality became the solo-chat prompt —
--      skipping the VIP + adult/ID gate, moderation and injection scrubbing.
--
-- Deploy the matching app code FIRST (the three actions now insert with the
-- service role), then run this. Idempotent. Reads are unchanged.

DROP POLICY IF EXISTS "anyone can post confessions" ON public.confessions;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.confessions FROM anon, authenticated;

DROP POLICY IF EXISTS "authenticated can post bounties" ON public.bounties;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.bounties FROM anon, authenticated;

DROP POLICY IF EXISTS "authenticated can create bots" ON public.bots;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.bots FROM anon, authenticated;
