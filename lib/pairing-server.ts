import "server-only";
import type { createAdminClient } from "@/lib/supabase/server-admin";
import type { PairingFacts, PairProfile } from "@/lib/pairing";

/** Returns null when any lookup fails: callers must then pair nobody. */
export async function loadPairingFacts(
  admin: ReturnType<typeof createAdminClient>,
  userIds: string[]
): Promise<PairingFacts | null> {
  const [profiles, blocks, shadow] = await Promise.all([
    admin.from("profiles").select("id, age_cohort, is_banned").in("id", userIds),
    admin
      .from("user_blocks")
      .select("blocker_id, blocked_id")
      .in("blocker_id", userIds)
      .in("blocked_id", userIds),
    admin
      .from("bans")
      .select("user_id, expires_at")
      .in("user_id", userIds)
      .eq("type", "shadow")
      .eq("active", true),
  ]);
  if (profiles.error || blocks.error || shadow.error) return null;

  const now = Date.now();
  return {
    profiles: new Map(
      ((profiles.data ?? []) as PairProfile[]).map((p) => [p.id, p])
    ),
    blocks: new Set(
      ((blocks.data ?? []) as { blocker_id: string; blocked_id: string }[]).map(
        (r) => `${r.blocker_id}:${r.blocked_id}`
      )
    ),
    shadowBanned: new Set(
      ((shadow.data ?? []) as { user_id: string; expires_at: string | null }[])
        .filter((r) => !r.expires_at || new Date(r.expires_at).getTime() > now)
        .map((r) => r.user_id)
    ),
  };
}
