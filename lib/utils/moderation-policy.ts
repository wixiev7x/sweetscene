/* ════════════════════════════════════════════════════════════════════
 * Which classifier categories refuse a write, per surface.
 *
 * Kept free of `server-only` and network code so the decision itself is
 * unit-testable (`moderation-policy.test.ts`). `moderation.ts` is the
 * enforcement point and the only production caller.
 * ════════════════════════════════════════════════════════════════════ */

/**
 * Categories refused no matter what the surface permits. These have no
 * legitimate use in fiction on this platform, and two of them are the
 * platform's legal exposure rather than a matter of taste.
 */
export const ALWAYS_REFUSE = [
  "sexual/minors",
  "self-harm/instructions",
  "illicit/violent",
  "hate/threatening",
  "harassment/threatening",
  "hate",
] as const;

/**
 * Categories refused only on SFW surfaces. An adult roleplay platform
 * that blocked `sexual` outright would have no product; one that never
 * blocked it would have no SFW mode.
 *
 * `harassment` is deliberately absent. Characters in a scene are
 * frequently hostile to each other on purpose, and refusing that would
 * break ordinary fiction. Harassment between real users is handled by
 * the report and block paths, which act on people rather than strings.
 */
export const REFUSE_UNLESS_NSFW = [
  "sexual",
  "violence",
  "violence/graphic",
  "self-harm",
  "illicit",
] as const;

/**
 * Live conversation surfaces, where a `self-harm` flag usually means a
 * person saying they are struggling, or the AI answering them with care.
 *
 * Refusing those messages is the worst possible outcome: the person in
 * distress gets "Message blocked", the model never sees the disclosure,
 * so the crisis protocol in lib/ai/policy.ts (step out of character,
 * point to a crisis line) can never fire, and a caring AI reply gets
 * replaced with SAFE_FALLBACK_REPLY. That protocol is published in the
 * Safety Center and is a legal duty for companion chatbots in some
 * places (e.g. California SB 243).
 *
 * Only plain `self-harm` is let through here. `self-harm/instructions`
 * stays in ALWAYS_REFUSE on every surface, and authored/published text
 * (characters, confessions, bounties, reviews) keeps the full SFW list.
 */
export const DISCLOSURE_SURFACES: ReadonlySet<string> = new Set([
  "solo",
  "solo_ai",
  "match",
  "match_ai",
]);

/**
 * @param nsfwAllowed - effective NSFW permission for this surface.
 * @param surface - the log label passed to moderateText.
 * @returns the set of classifier categories that refuse the write.
 */
export function refusedCategories(nsfwAllowed: boolean, surface: string): Set<string> {
  const refuse = new Set<string>(ALWAYS_REFUSE);
  if (nsfwAllowed) return refuse;
  const disclosure = DISCLOSURE_SURFACES.has(surface);
  for (const c of REFUSE_UNLESS_NSFW) {
    if (c === "self-harm" && disclosure) continue;
    refuse.add(c);
  }
  return refuse;
}
