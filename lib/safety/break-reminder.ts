/**
 * SB 243 (California, eff. 2026-01-01) break reminder for minors.
 *
 * For a user the operator knows is a minor, a companion chatbot must, by
 * default, show a clear notice at least every 3 hours of continuing
 * interaction: take a break, and the chatbot is AI, not a human.
 *
 * Pure logic only (no I/O) so it can be unit-tested. solo.ts decides who
 * counts as a minor (anything but age_cohort='adult') and persists the
 * notice inside the assistant message, flagged with `notice`.
 */

/** Statute says "at least every 3 hours". The check only runs when the
 *  user sends a message, so fire a bit early to stay under 3h in practice. */
export const BREAK_REMINDER_INTERVAL_MS = 2.75 * 60 * 60 * 1000;

/** A silence longer than this ends a "continuing interaction". */
export const CONTINUITY_GAP_MS = 30 * 60 * 1000;

export const BREAK_REMINDER_NOTICE = "break_reminder" as const;

/** Minimal shape of a stored solo message this module needs. */
export type TimedMessage = {
  created_at: string;
  notice?: string;
};

/**
 * True when a break reminder is due at `nowMs`, given the session's stored
 * messages (oldest first). The clock starts at the beginning of the current
 * continuous stretch (no gap > CONTINUITY_GAP_MS), or at the last reminder
 * shown inside that stretch, whichever is later.
 */
export function isBreakReminderDue(messages: readonly TimedMessage[], nowMs: number): boolean {
  let anchor = nowMs;
  let next = nowMs;
  for (let i = messages.length - 1; i >= 0; i--) {
    const t = Date.parse(messages[i].created_at);
    if (!Number.isFinite(t) || t > next) continue; // skip bad/clock-skewed rows
    if (next - t > CONTINUITY_GAP_MS) break;
    if (messages[i].notice === BREAK_REMINDER_NOTICE) {
      anchor = t;
      break;
    }
    anchor = t;
    next = t;
  }
  return nowMs - anchor >= BREAK_REMINDER_INTERVAL_MS;
}

/** The notice text. Kept out of the character's voice on purpose. */
export function breakReminderText(characterName: string): string {
  const name = characterName.trim().slice(0, 60) || "This character";
  return (
    `[SweetScene notice] You've been chatting for a while. Time for a break? ` +
    `Reminder: ${name} is an AI character, not a real person.`
  );
}

export const BREAK_REMINDER_SEPARATOR = "\n\n";

/** Prefix that identifies a stored notice (used where no `notice` flag
 * can be stored, e.g. encrypted match messages). */
export const BREAK_REMINDER_MARKER = "[SweetScene notice]";

/** How far back a caller must load messages to decide correctly:
 * one full interval plus one continuity gap. */
export const BREAK_REMINDER_LOOKBACK_MS = BREAK_REMINDER_INTERVAL_MS + CONTINUITY_GAP_MS;

/** Appends the notice to an AI reply for display + storage. */
export function withBreakReminder(aiText: string, characterName: string): string {
  return aiText + BREAK_REMINDER_SEPARATOR + breakReminderText(characterName);
}

/** Marker of the crisis-referral notice (lib/safety/crisis-referral.ts).
 *  Deliberately different from BREAK_REMINDER_MARKER: match chats detect a
 *  past break reminder by marker, and a crisis notice must not reset that
 *  3h clock. Defined here so stripping needs no import cycle. */
export const CRISIS_REFERRAL_MARKER = "[SweetScene support]";

const PLATFORM_MARKERS = [BREAK_REMINDER_MARKER, CRISIS_REFERRAL_MARKER] as const;

/** Removes every platform notice (break reminder, crisis referral) from a
 *  stored reply before it goes back to the model, so the character never
 *  "sees" or imitates platform text. Notices are always appended after the
 *  AI text, so everything from the first one onward is cut. */
export function stripBreakReminder(content: string): string {
  let cut = -1;
  for (const marker of PLATFORM_MARKERS) {
    const i = content.indexOf(BREAK_REMINDER_SEPARATOR + marker);
    if (i !== -1 && (cut === -1 || i < cut)) cut = i;
  }
  return cut === -1 ? content : content.slice(0, cut);
}
