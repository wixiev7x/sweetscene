-- 2026-11-30-02 — safety_referrals: SB 243 crisis-referral counter.
--
-- California SB 243 requires companion chatbot operators to report, yearly
-- from 2027-07-01, how many crisis-service referral notifications they
-- issued. lib/safety/referral-log.ts inserts one row per notice shown
-- (solo chats + AI replies in matches). No user id and no text are stored:
-- the report is an aggregate and must not contain personal data.
--
-- Written only by the service-role client. Clients get no access at all.
-- Idempotent.

CREATE TABLE IF NOT EXISTS public.safety_referrals (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  surface     text NOT NULL CHECK (surface IN ('solo', 'match')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS safety_referrals_created_at_idx
  ON public.safety_referrals (created_at);

ALTER TABLE public.safety_referrals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.safety_referrals FROM anon, authenticated;

-- Report query (example):
--   SELECT surface, count(*) FROM public.safety_referrals
--   WHERE created_at >= '2026-07-01' AND created_at < '2027-07-01'
--   GROUP BY surface;
