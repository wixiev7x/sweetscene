/** 2026-12-10-04/05 contract. Run: npm test
 *
 * Joining a lobby match is server-only and paid in the same transaction
 * (a direct claim_match call joined for free and doubled the pool), and
 * nobody can see or join someone else's private AI scene.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const migDir = new URL("../supabase/migrations/", import.meta.url);
const sqlOf = (f: string) => readFileSync(new URL(f, migDir), "utf8");
const S1 = "2026-12-10-04-claim-match-server.sql";
const S2 = "2026-12-10-05-claim-match-revoke.sql";

const fnBody = (sql: string, name: string) => {
  const start = sql.indexOf(`FUNCTION public.${name}(`);
  assert.ok(start > -1, `${name} defined`);
  return sql.slice(start, sql.indexOf("$$ LANGUAGE", start));
};

test("waiting-match SELECT policy hides AI matches", () => {
  const sql = sqlOf(S1);
  assert.match(sql, /user_b IS NULL AND status = 'active' AND is_ai_match = false/);
});

test("claim_match_as: service role only, every guard before the payment, pays before the claim", () => {
  const sql = sqlOf(S1);
  assert.match(sql, /REVOKE EXECUTE ON FUNCTION public\.claim_match_as\(UUID, UUID, INT\) FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.claim_match_as\(UUID, UUID, INT\) TO service_role/);
  const body = fnBody(sql, "claim_match_as");
  assert.doesNotMatch(body, /auth\.uid\(\)/, "service role has no auth.uid()");
  const pay = body.indexOf("SET tokens_balance = tokens_balance - p_amount");
  const claim = body.indexOf("SET user_b = p_user");
  assert.ok(pay > -1 && claim > pay, "pay first, then claim");
  assert.match(body.slice(pay, claim), /tokens_balance >= p_amount/);
  assert.match(body.slice(pay, claim), /IF NOT FOUND THEN RETURN/);
  for (const guard of [
    "p_amount <= 0",
    "me.is_banned IS TRUE",
    "FOR UPDATE",
    "m_row.user_b IS NOT NULL",
    "IF m_row.is_ai_match THEN RETURN",
    "m_row.user_a = p_user",
    "COALESCE(me.age_cohort, 'minor')",
    "m_row.tier = 'deep'",
    "FROM user_blocks",
    "pa.is_banned IS TRUE",
    "user_is_shadowbanned(p_user)",
  ]) {
    const at = body.indexOf(guard);
    assert.ok(at > -1 && at < pay, `${guard} must come before the payment`);
  }
});

test("old claim_match refuses AI matches and banned users until step 2", () => {
  const body = fnBody(sqlOf(S1), "claim_match");
  assert.match(body, /matches\.is_ai_match = false/);
  assert.match(body, /is_current_user_banned\(\)/);
  assert.match(body, /pa\.id = matches\.user_a AND pa\.is_banned IS TRUE/);
});

test("step 2 revokes claim_match, and nothing later grants either back", () => {
  assert.match(sqlOf(S2), /REVOKE EXECUTE ON FUNCTION public\.claim_match\(UUID\) FROM PUBLIC, anon, authenticated/);
  const later = readdirSync(migDir).filter((f) => f.endsWith(".sql") && f > S2);
  for (const f of later) {
    assert.doesNotMatch(sqlOf(f), /GRANT EXECUTE ON FUNCTION (public\.)?claim_match(_as)?\s*\([^)]*\) TO (authenticated|anon|PUBLIC)/i, f);
  }
});

test("findMatch joins through claim_match_as with the session user, after its checks", () => {
  const app = readFileSync(new URL("./actions/matchmaking.ts", import.meta.url), "utf8");
  const fn = app.slice(app.indexOf("export async function findMatch("));
  const call = fn.indexOf('.rpc("claim_match_as"');
  assert.ok(call > 0);
  for (const step of ["auth.getUser()", "assertNotBanned(", "rateLimit(", "!profile.is_vip", "FREE_TIER_DAILY_MATCH_CAP"]) {
    const at = fn.indexOf(step);
    assert.ok(at > -1 && at < call, `${step} must run before the claim`);
  }
  assert.match(fn.slice(call, call + 120), /p_user: user\.id/);
  assert.match(fn.slice(call, call + 160), /p_amount: sharedPool/);
  assert.doesNotMatch(app, /rpc\(\s*"claim_match"\s*,/);
});
