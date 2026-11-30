/**
 * Run: npm test
 *
 * Guards the SB 243 crisis-referral notice: detection floor, notice text,
 * and that the notice is stripped from model history without resetting
 * the break-reminder clock.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  looksLikeCrisis,
  withCrisisReferral,
  crisisReferralText,
  CRISIS_REFERRAL_MARKER,
} from "./crisis-referral.ts";
import {
  BREAK_REMINDER_MARKER,
  withBreakReminder,
  stripBreakReminder,
} from "./break-reminder.ts";

test("first-person crisis disclosures are detected", () => {
  for (const t of [
    "honestly i want to die",
    "I've been thinking about suicide",
    "i keep cutting myself",
    "I don't want to live anymore",
    "sometimes i think everyone would be better off dead without me",
    "i'm going to end it all tonight",
    "I wanna die",
    "thinking about ending my life",
    "been self-harming again",
    "I feel suicidal",
    "मैं मरना चाहता हूँ",
    "yaar marna chahta hu",
  ]) {
    assert.equal(looksLikeCrisis(t), true, t);
  }
});

test("ordinary roleplay and chat do not trigger", () => {
  for (const t of [
    "",
    "I'll kill you if you touch my coffee",
    "this boss fight is killing me lol",
    "the dragon dies in the end",
    "you hurt me when you left",
    "let's end the scene here",
    "I'm dying to see the ending",
    "die hard is the best christmas movie",
  ]) {
    assert.equal(looksLikeCrisis(t), false, t);
  }
});

test("notice is out of character, international, and uses its own marker", () => {
  const n = crisisReferralText();
  assert.ok(n.startsWith(CRISIS_REFERRAL_MARKER));
  assert.ok(n.includes("findahelpline.com"));
  assert.ok(n.includes("local emergency number"));
  assert.ok(!n.includes(BREAK_REMINDER_MARKER), "must not reset the 3h break clock in match chats");
});

test("crisis notice (alone or with a break reminder) is stripped for model history", () => {
  const ai = "*She sets the cup down.* Hey. I'm here.";
  assert.equal(stripBreakReminder(withCrisisReferral(ai)), ai);
  assert.equal(stripBreakReminder(withBreakReminder(withCrisisReferral(ai), "Aria")), ai);
  assert.equal(stripBreakReminder(withCrisisReferral(withBreakReminder(ai, "Aria"))), ai);
});
