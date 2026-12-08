"use server";

import "server-only";
import { createClient } from "@/lib/supabase/server";
import { rateLimit } from "@/lib/utils/ratelimit";
import { notifyRatingReceived } from "@/lib/notifications/dispatch";
import { logger } from "@/lib/utils/logger";
import { awardPoints, isEstablished, POINTS } from "@/lib/community/points";

/* ════════════════════════════════════════════════════════════════════
 * Phase 6 — Vibe Check + reputation actions.
 *
 * After a match ends (or is revealed), both participants are asked to
 * rate the experience via the FadeToBlack Vibe Check overlay. The
 * submitMatchRating action wraps the submit_match_rating SECURITY
 * DEFINER RPC — it verifies the caller is a participant, the match is
 * ended/revealed, and no rating exists yet for this (match, rater).
 *
 * Each rating refreshes the rated partner's reputation_tier + earned_tags
 * via recompute_tier (reputation = ratings received). When both ratings
 * exist, the RPC also calls resolve_refund (credits tokens to the wronged
 * party based on AFK rules).
 * ════════════════════════════════════════════════════════════════════ */

export type Vibe = "electric" | "warm" | "neutral" | "cold";

export type RatingReason =
  | "partner_afk"
  | "boring"
  | "i_left"
  | "mutual_end"
  | "good_end";

type SubmitRatingParams = {
  vibe: Vibe;
  tags: string[];
  reason: RatingReason;
  wantsReveal: boolean;
};

type SubmitRatingResult = { success: true } | { error: string };

/**
 * Submits a Vibe Check rating for a match. Wraps the
 * submit_match_rating SECURITY DEFINER RPC. The RPC:
 *   1. Verifies the caller is a participant of the match.
 *   2. Verifies the match status is 'ended' or 'revealed'.
 *   3. Verifies no rating exists yet for this (match, rater).
 *   4. Inserts the rating.
 *   5. Recomputes the partner's tier; if both ratings exist, calls
 *      resolve_refund for the match.
 */
export async function submitMatchRating(
  matchId: string,
  params: SubmitRatingParams
): Promise<SubmitRatingResult> {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Not authenticated" };

  if (!(await rateLimit(user.id))) {
    return { error: "Slow down" };
  }

  /* Validate vibe. */
  const validVibes: Vibe[] = ["electric", "warm", "neutral", "cold"];
  if (!validVibes.includes(params.vibe)) {
    return { error: "Invalid vibe rating" };
  }

  /* Validate reason. */
  const validReasons: RatingReason[] = [
    "partner_afk",
    "boring",
    "i_left",
    "mutual_end",
    "good_end",
  ];
  if (!validReasons.includes(params.reason)) {
    return { error: "Invalid reason" };
  }

  /* Sanitize tags: max 3, each max 20 chars, alphanumeric + spaces. */
  const cleanTags = (params.tags ?? [])
    .filter((t) => typeof t === "string" && t.trim().length > 0)
    .slice(0, 3)
    .map((t) => t.trim().slice(0, 20));

  const { data, error } = await supabase.rpc("submit_match_rating", {
    p_match_id: matchId,
    p_vibe: params.vibe,
    p_tags: cleanTags,
    p_reason: params.reason,
    p_wants_reveal: params.wantsReveal,
  });

  if (error || !data || !Array.isArray(data) || data.length === 0) {
    return { error: "Failed to submit rating" };
  }

  /* Phase 11: notify the other participant of the rating. Best-effort. */
  const { data: matchRow } = await supabase
    .from("matches")
    .select("user_a, user_b, is_ai_match, human_message_count")
    .eq("id", matchId)
    .single();
  if (matchRow) {
    const { user_a, user_b, is_ai_match, human_message_count } = matchRow as {
      user_a: string;
      user_b: string | null;
      is_ai_match: boolean | null;
      human_message_count: number | null;
    };
    const partnerId = user_a === user.id ? user_b : user_a;
    /* Community points: only real human-vs-human scenes that actually
       happened (both talked a bit, not abandoned). Idempotent per match. */
    if (partnerId && !is_ai_match && (human_message_count ?? 0) >= 6 && params.reason !== "partner_afk" && params.reason !== "i_left" && (await isEstablished(user.id)) && (await isEstablished(partnerId))) {
      await awardPoints(user.id, POINTS.match_completed, "match_completed", matchId);
    }
    if (partnerId) {
      await notifyRatingReceived(partnerId, matchId, params.vibe).catch(
        (err) =>
          logger.error("notify_failed", {
            kind: "rating_received",
            matchId,
            err,
          })
      );
    }
  }

  return { success: true };
}

/* getMyReputation was removed here. It returned reputation_tier and
   earned_tags via get_own_profile — exactly the subset getMyProfile
   already returns — and had zero callers. Every export in a
   "use server" file is a public HTTP endpoint, so a duplicate with no
   consumer is attack surface bought for nothing. The profile page reads
   these fields off getMyProfile. */
