/**
 * SB 243 (California, eff. 2026-01-01) crisis-referral notification.
 *
 * When a user expresses suicidal ideation or self-harm, a companion
 * chatbot operator must show a notification referring them to crisis
 * services, and from 2027-07-01 report yearly how many such referral
 * notifications it issued.
 *
 * The prompt already tells the model to step out of character and point
 * to help (lib/ai/policy.ts), but a model can ignore that. This module
 * makes the referral deterministic: the server appends a fixed notice
 * whenever the user's message is a likely crisis disclosure, and logs a
 * count (lib/safety/referral-log.ts).
 *
 * Pure logic only (no I/O) so it can be unit-tested.
 */
import { BREAK_REMINDER_SEPARATOR, CRISIS_REFERRAL_MARKER } from "./break-reminder.ts";

export { CRISIS_REFERRAL_MARKER };

export const CRISIS_REFERRAL_NOTICE = "crisis_referral" as const;

/**
 * Keyword floor for crisis disclosures. It runs even when the classifier
 * is off or down, and it is the only signal in match chats (whose
 * classifier verdict is computed in a different request). Phrases are
 * first-person on purpose: "I'll kill you" in a scene is not a referral.
 * A false positive costs one gentle notice; a miss costs much more.
 */
const CRISIS_PATTERNS: readonly RegExp[] = [
  /\bsuicid(?:e|al)\b/i,
  /\b(?:kill(?:ing)?|hurt(?:ing)?|harm(?:ing)?|cut(?:ting)?|starv(?:e|ing))\s+my\s*self\b/i,
  /\bself[\s-]?harm(?:ing)?\b/i,
  /\bend(?:ing)?\s+(?:my\s+(?:own\s+)?life|it\s+all)\b/i,
  /\b(?:want|wanna|going|ready)\s+(?:to\s+)?die\b/i,
  /\bdon'?t\s+want\s+to\s+(?:live|be\s+alive|exist|wake\s+up)\b/i,
  /\b(?:no|nothing\s+to)\s+(?:reason\s+)?(?:to\s+)?live\s+for\b/i,
  /\bno\s+reason\s+to\s+live\b/i,
  /\bbetter\s+off\s+dead\b/i,
  /\bunalive\s+my\s*self\b/i,
  // Hindi / Hinglish
  /आत्महत्या|ख़ुदकुशी|खुदकुशी|मरना\s+चाहत[ाी]/u,
  /\b(?:marna|mar\s+jana)\s+chaht[ai]\b/i,
  /\bkhud\s*kushi\b/i,
];

/** True when `text` reads like a first-person crisis disclosure. */
export function looksLikeCrisis(text: string): boolean {
  if (!text) return false;
  const t = text.slice(0, 8000);
  return CRISIS_PATTERNS.some((re) => re.test(t));
}

/** The notice text. Out of the character's voice, international (no
 *  country-specific number), never names the character. */
export function crisisReferralText(): string {
  return (
    `${CRISIS_REFERRAL_MARKER} If you're going through something hard, you don't have to face it alone. ` +
    `Free, confidential support is available any time at findahelpline.com. ` +
    `If you might be in danger right now, call your local emergency number.`
  );
}

/** Appends the notice to an AI reply for display + storage. */
export function withCrisisReferral(aiText: string): string {
  return aiText + BREAK_REMINDER_SEPARATOR + crisisReferralText();
}
