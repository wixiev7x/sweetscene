/** Who may be put in a room together. claim_match enforces these in SQL for
 * the lobby; the queue matcher and invite rooms insert with the service role,
 * so they have to ask here. Keep the two in step. */

export type PairProfile = { id: string; age_cohort: string | null; is_banned: boolean | null };

export type PairingFacts = {
  profiles: Map<string, PairProfile>;
  /** "blockerId:blockedId" */
  blocks: Set<string>;
  shadowBanned: Set<string>;
};

export type PairRefusal = "self" | "missing" | "banned" | "cohort" | "blocked";

/** Unrecorded age resolves to 'minor', matching the database trigger. */
export function cohortOf(p: { age_cohort: string | null }): "minor" | "adult" {
  return p.age_cohort === "adult" ? "adult" : "minor";
}

export function pairRefusal(a: string, b: string, facts: PairingFacts): PairRefusal | null {
  if (a === b) return "self";
  const pa = facts.profiles.get(a);
  const pb = facts.profiles.get(b);
  if (!pa || !pb) return "missing";
  if (pa.is_banned || pb.is_banned) return "banned";
  if (facts.shadowBanned.has(a) || facts.shadowBanned.has(b)) return "banned";
  if (cohortOf(pa) !== cohortOf(pb)) return "cohort";
  if (facts.blocks.has(`${a}:${b}`) || facts.blocks.has(`${b}:${a}`)) return "blocked";
  return null;
}
