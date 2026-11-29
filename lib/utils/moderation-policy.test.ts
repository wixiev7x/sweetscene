/**
 * Run: npm test
 *
 * Guards the self-harm disclosure carve-out. If someone "tidies" it away,
 * a teen typing "I want to kill myself" in an SFW chat goes back to
 * getting "Message blocked" instead of the crisis-line response.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { refusedCategories, ALWAYS_REFUSE } from "./moderation-policy.ts";

test("self-harm disclosure is not refused in SFW chat surfaces", () => {
  for (const s of ["solo", "solo_ai", "match", "match_ai"]) {
    assert.equal(refusedCategories(false, s).has("self-harm"), false, s);
  }
});

test("self-harm instructions are refused on every surface and mode", () => {
  for (const s of ["solo", "solo_ai", "match", "match_ai", "character", "confession", "unknown"]) {
    for (const nsfw of [true, false]) {
      assert.equal(refusedCategories(nsfw, s).has("self-harm/instructions"), true, `${s} nsfw=${nsfw}`);
    }
  }
});

test("published/authored SFW text still refuses self-harm", () => {
  for (const s of ["character", "bot_create", "confession", "bounty", "review", "hover_card", "unknown"]) {
    assert.equal(refusedCategories(false, s).has("self-harm"), true, s);
  }
});

test("other SFW categories are unchanged in chat surfaces", () => {
  const r = refusedCategories(false, "solo");
  for (const c of ["sexual", "violence", "violence/graphic", "illicit"]) assert.equal(r.has(c), true, c);
});

test("NSFW surfaces refuse exactly the always-refuse list", () => {
  assert.deepEqual([...refusedCategories(true, "solo")].sort(), [...ALWAYS_REFUSE].sort());
});
