/** 2026-12-10-01/02 contract. Run: npm test
 *
 * The match RPCs a signed-in user can call directly must enforce the same
 * rules as the server actions in front of them: reveal refuses banned /
 * blocked callers and finished-for-good matches, AI turns are claimed by the
 * server only, a forced AI turn needs a fresh own message, and usernames are
 * trimmed + need visible characters.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const migDir = new URL("../supabase/migrations/", import.meta.url);
const sqlOf = (f: string) => readFileSync(new URL(f, migDir), "utf8");
const S1 = "2026-12-10-01-match-rpcs-guards.sql";
const S2 = "2026-12-10-02-claim-ai-turn-revoke.sql";

const fnBody = (sql: string, name: string) => {
  const start = sql.indexOf(`FUNCTION public.${name}(`);
  assert.ok(start > -1, `${name} defined`);
  return sql.slice(start, sql.indexOf("$$ LANGUAGE", start));
};

test("reveal_self: ban, block and status guards before any write", () => {
  const body = fnBody(sqlOf(S1), "reveal_self");
  const firstWrite = body.indexOf("UPDATE matches");
  for (const guard of [
    "status NOT IN ('active', 'ended')",
    "banned_until IS NULL OR pr.banned_until > now()",
    "user_blocks",
  ]) {
    const at = body.indexOf(guard);
    assert.ok(at > -1 && at < firstWrite, `${guard} must come before the first UPDATE`);
  }
  // final flip to 'revealed' re-checks both participants for bans
  const flip = body.indexOf("SET status = 'revealed'");
  assert.ok(body.lastIndexOf("pr.id IN (m_row.user_a, m_row.user_b)", flip) > firstWrite);
});

test("claim_ai_turn_as is service-role only and takes the user from the server", () => {
  const sql = sqlOf(S1);
  assert.match(sql, /REVOKE EXECUTE ON FUNCTION public\.claim_ai_turn_as\(UUID, UUID\) FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.claim_ai_turn_as\(UUID, UUID\) TO service_role/);
  const body = fnBody(sql, "claim_ai_turn_as");
  assert.doesNotMatch(body, /auth\.uid\(\)/, "service role has no auth.uid()");
  assert.match(body, /p_user IS DISTINCT FROM m_row\.user_a AND p_user IS DISTINCT FROM m_row\.user_b/);
});

test("step 2 revokes claim_ai_turn, and nothing later grants either back", () => {
  assert.match(sqlOf(S2), /REVOKE EXECUTE ON FUNCTION public\.claim_ai_turn\(UUID\) FROM PUBLIC, anon, authenticated/);
  const later = readdirSync(migDir).filter((f) => f.endsWith(".sql") && f > S2);
  for (const f of later) {
    assert.doesNotMatch(sqlOf(f), /GRANT EXECUTE ON FUNCTION (public\.)?claim_ai_turn(_as)?\s*\([^)]*\) TO (authenticated|anon|PUBLIC)/i, f);
  }
});

test("request_direct_turn needs the caller's own message as the newest one", () => {
  const body = fnBody(sqlOf(S1), "request_direct_turn");
  const write = body.indexOf("UPDATE matches");
  const check = body.indexOf("last_msg.sender_id IS DISTINCT FROM auth.uid()");
  assert.ok(check > -1 && check < write);
  assert.match(body, /ORDER BY created_at DESC/);
});

test("update_profile_username trims and needs 2 visible characters", () => {
  const body = fnBody(sqlOf(S1), "update_profile_username");
  assert.match(body, /btrim\(p_username/);
  assert.match(body, /u200B/);
  assert.match(body, /SET anonymous_username = v_name/);
});

test("generateAIResponse claims through the admin client with the session user", () => {
  const app = readFileSync(new URL("./actions/ai_wrapper.ts", import.meta.url), "utf8");
  const fn = app.slice(app.indexOf("export async function generateAIResponse("));
  const call = fn.indexOf('admin.rpc("claim_ai_turn_as"');
  assert.ok(call > 0);
  for (const step of ["auth.getUser()", "rateLimit(", "match.user_a !== user.id", "match.status !== \"active\""]) {
    const at = fn.indexOf(step);
    assert.ok(at > -1 && at < call, `${step} must run before the claim`);
  }
  assert.match(fn.slice(call, call + 120), /p_user: user\.id/);
  assert.doesNotMatch(app, /rpc\(\s*"claim_ai_turn"\s*,/);
});
