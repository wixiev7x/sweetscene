import "server-only";
import type { createAdminClient } from "@/lib/supabase/server-admin";
import { logger } from "@/lib/utils/logger";

/**
 * Counts one SB 243 crisis-referral notification for the yearly report
 * (due from 2027-07-01). Stores only the surface and a timestamp: no
 * user id, no text, since the report must not contain personal data.
 *
 * Never throws and never blocks the reply: if the table is missing
 * (migration 2026-11-30-02 not applied yet) the notice is still shown
 * and the failure is logged.
 */
export async function logCrisisReferral(
  admin: ReturnType<typeof createAdminClient>,
  surface: "solo" | "match"
): Promise<void> {
  try {
    const { error } = await admin.from("safety_referrals").insert({ surface } as never);
    if (error) logger.warn("crisis_referral_log_failed", { surface, code: error.code });
  } catch (err) {
    logger.warn("crisis_referral_log_failed", { surface, err });
  }
}
