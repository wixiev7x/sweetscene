/**
 * Run: npm test
 *
 * Guards the SB 243 minor break reminder (every <3h of continuous chat).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BREAK_REMINDER_MARKER,
  BREAK_REMINDER_LOOKBACK_MS,
  BREAK_REMINDER_INTERVAL_MS,
  isBreakReminderDue,
  withBreakReminder,
  stripBreakReminder,
  BREAK_REMINDER_NOTICE,
  type TimedMessage,
} from "./break-reminder.ts";

const MIN = 60 * 1000;
const T0 = Date.parse("2026-11-30T10:00:00Z");
const at = (m: number, notice?: string): TimedMessage => ({
  created_at: new Date(T0 + m * MIN).toISOString(),
  ...(notice ? { notice } : {}),
});
/** One message every `step` minutes from 0 to `until`. */
const steady = (until: number, step = 5) =>
  Array.from({ length: Math.floor(until / step) + 1 }, (_, i) => at(i * step));

test("not due early in a session", () => {
  assert.equal(isBreakReminderDue(steady(60), T0 + 62 * MIN), false);
  assert.equal(isBreakReminderDue([], T0), false);
});

test("due after ~2h45m of continuous chat (before the 3h statutory limit)", () => {
  assert.equal(isBreakReminderDue(steady(160), T0 + 164 * MIN), false);
  assert.equal(isBreakReminderDue(steady(165), T0 + 166 * MIN), true);
});

test("a gap over 30 minutes restarts the clock", () => {
  const msgs = [...steady(120), ...[200, 205, 210].map((m) => at(m))];
  assert.equal(isBreakReminderDue(msgs, T0 + 215 * MIN), false);
});

test("a reminder resets the clock, then fires again later", () => {
  const msgs = steady(170).map((m, i) => (i === 33 ? { ...m, notice: BREAK_REMINDER_NOTICE } : m)); // 165 min
  assert.equal(isBreakReminderDue(msgs, T0 + 175 * MIN), false);
  const later = [...msgs, ...Array.from({ length: 34 }, (_, i) => at(175 + i * 5))]; // to 340
  assert.equal(isBreakReminderDue(later, T0 + 331 * MIN), true);
});

test("bad timestamps don't throw or count", () => {
  const msgs = [...steady(30), { created_at: "garbage" }, { created_at: "2099-01-01T00:00:00Z" }];
  assert.equal(isBreakReminderDue(msgs, T0 + 32 * MIN), false);
});

test("notice is stripped back to the exact AI reply for model history", () => {
  const ai = "She smiles.\n\nThen she waves.";
  const shown = withBreakReminder(ai, "Luna");
  assert.match(shown, /Luna is an AI character, not a real person/);
  assert.equal(stripBreakReminder(shown), ai);
  assert.equal(stripBreakReminder(ai), ai);
});

test("marker identifies stored notices; lookback covers interval + gap", () => {
  assert.ok(withBreakReminder("hi", "Luna").includes(BREAK_REMINDER_MARKER));
  assert.ok(BREAK_REMINDER_LOOKBACK_MS > BREAK_REMINDER_INTERVAL_MS);
});

test("window truncated at lookback still fires (stretch older than window)", () => {
  // messages every 5 min covering only the lookback window, no notice
  const n = Math.floor(BREAK_REMINDER_LOOKBACK_MS / (5 * MIN));
  const msgs = Array.from({ length: n }, (_, i) => at(i * 5));
  assert.equal(isBreakReminderDue(msgs, T0 + n * 5 * MIN), true);
});
