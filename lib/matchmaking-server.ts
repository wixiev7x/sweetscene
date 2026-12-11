import "server-only";
import { createAdminClient } from "@/lib/supabase/server-admin";
import { MATCHMAKING_TIMEOUT_MS, type QueueRow } from "@/lib/matchmaking";
import { cohortOf, pairRefusal } from "@/lib/pairing";
import { loadPairingFacts } from "@/lib/pairing-server";

function genderCompatible(a: QueueRow, b: QueueRow): boolean {
  const pa = a.preferred_gender ?? null;
  const pb = b.preferred_gender ?? null;
  if (!pa || !pb) return true;
  if (pa === "other" || pb === "other") return true;
  return (pa === "male" && pb === "female") || (pa === "female" && pb === "male");
}

export async function findAndCreateMatches(): Promise<number> {
  const admin = createAdminClient();
  const { data: waiting } = await admin
    .from("matchmaking_queue")
    .select("*")
    .eq("status", "waiting")
    .order("created_at", { ascending: true })
    .limit(50);

  if (!waiting || waiting.length < 2) return 0;

  /* Same refusals as claim_match: age cohort, blocks, bans. */
  const userIds = [...new Set(waiting.map((w) => (w as QueueRow).user_id))];
  const facts = await loadPairingFacts(admin, userIds);
  if (!facts) return 0;

  let matched = 0;
  const matchedIds = new Set<string>();

  for (let i = 0; i < waiting.length; i++) {
    if (matchedIds.has(waiting[i].id)) continue;
    for (let j = i + 1; j < waiting.length; j++) {
      if (matchedIds.has(waiting[j].id)) continue;
      const a = waiting[i] as QueueRow;
      const b = waiting[j] as QueueRow;

      if (pairRefusal(a.user_id, b.user_id, facts)) continue;

      if (a.mode === "quick" || b.mode === "quick") {
        if (!genderCompatible(a, b)) continue;
      }
      const tagsOverlap =
        a.mode === "blind_date" ||
        b.mode === "blind_date" ||
        a.kink_tags.length === 0 ||
        b.kink_tags.length === 0 ||
        a.kink_tags.some((t) => b.kink_tags.includes(t));
      if (tagsOverlap) {
        const tier = a.mode === "blind_date" || b.mode === "blind_date" ? "deep" : "quick";
        /* Privacy: only the OVERLAP is stored on the match — each
         * side's remaining picks stay private. Empty for blind/empty
         * queues by construction. */
        const sharedTags = a.kink_tags.filter((t) => b.kink_tags.includes(t));

        /* Take both entries before creating the room. join, status and
         * tick all run this matcher, so two runs can see the same pair;
         * only one gets both rows back. */
        const { data: claimed } = await admin
          .from("matchmaking_queue")
          .update({ status: "matched", matched_at: new Date().toISOString() })
          .in("id", [a.id, b.id])
          .eq("status", "waiting")
          .select("id");
        const claimedIds = ((claimed ?? []) as { id: string }[]).map((r) => r.id);
        /* Only rows still in our claim go back to waiting: one the user
         * cancelled in the meantime stays cancelled (cancel route). */
        const release = () =>
          admin
            .from("matchmaking_queue")
            .update({ status: "waiting", matched_at: null })
            .in("id", claimedIds)
            .eq("status", "matched")
            .is("match_id", null);
        if (claimedIds.length !== 2) {
          if (claimedIds.length > 0) await release();
          if (!claimedIds.includes(a.id)) break;
          continue;
        }

        const { data: matchRow } = await admin
          .from("matches")
          .insert({
            user_a: a.user_id,
            user_b: b.user_id,
            is_ai_match: false,
            status: "active",
            tier,
            cohort: cohortOf(facts.profiles.get(a.user_id)!),
            scenario_tags: sharedTags,
            shared_pool: tier === "deep" ? 10000 : 2000,
          })
          .select("id")
          .single();

        const matchId = matchRow?.id;
        if (!matchId) {
          await release();
          continue;
        }

        /* match_id exists in the live schema (verified) but not yet
         * in the generated DB types — narrow cast, no behavior lie.
         * Conditional on our claim: if either user cancelled while the
         * room was being written, end the room for them so the other one
         * isn't left waiting in an active match with nobody. */
        const link = (row: QueueRow, other: QueueRow) =>
          admin
            .from("matchmaking_queue")
            .update({ matched_with_user_id: other.user_id, match_id: matchId } as never)
            .eq("id", row.id)
            .eq("status", "matched")
            .select("id");
        const [la, lb] = await Promise.all([link(a, b), link(b, a)]);
        /* A failed request (error) is not a cancel: only "0 rows, no error" is. */
        const lost = (r: { data: unknown[] | null; error: unknown }) => !r.error && !(r.data?.length);
        const gone = [lost(la) ? a : null, lost(lb) ? b : null].filter(Boolean) as QueueRow[];
        if (gone.length > 0) {
          await admin.rpc("end_match", { p_match_id: matchId, p_reason: "instant_disconnect", p_caller_id: gone[0].user_id } as never);
          /* The one who stayed keeps the link and lands on the ended
           * scene. Not re-queued: their client may already be in the room,
           * and a waiting row nobody polls would be matched again. */
          matchedIds.add(a.id);
          matchedIds.add(b.id);
          break;
        }

        matchedIds.add(a.id);
        matchedIds.add(b.id);
        matched++;
        break;
      }
    }
  }
  return matched;
}

export async function expireOldEntries(): Promise<number> {
  const admin = createAdminClient();
  const cutoff = new Date(Date.now() - MATCHMAKING_TIMEOUT_MS).toISOString();
  const { data } = await admin
    .from("matchmaking_queue")
    .update({ status: "timeout" })
    .eq("status", "waiting")
    .lt("created_at", cutoff)
    .select("id");
  return data?.length ?? 0;
}
