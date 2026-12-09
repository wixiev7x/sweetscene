/** 2026-12-09-03/04 contract. Run: npm test
 *
 * Human chat sends must go through the server action (rate limit, length
 * cap, moderation, PII scrub, encryption). The RPC that inserts them is
 * service-role only; the old user-callable one is revoked in step 2.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const migDir = new URL("../supabase/migrations/", import.meta.url);
const sqlOf = (f: string) => readFileSync(new URL(f, migDir), "utf8");
const S1 = "2026-12-09-03-send-human-message-server.sql";
const S2 = "2026-12-09-04-send-human-message-revoke.sql";

test("send_human_message_as is service-role only and takes the sender from the server", () => {
  const sql = sqlOf(S1);
  assert.match(sql, /REVOKE EXECUTE ON FUNCTION public\.send_human_message_as\(UUID, UUID, TEXT\) FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.send_human_message_as\(UUID, UUID, TEXT\) TO service_role/);
  assert.doesNotMatch(sql.slice(sql.indexOf("BEGIN")), /auth\.uid\(\)/, "service role has no auth.uid()");
  assert.match(sql, /p_sender IS DISTINCT FROM m_row\.user_a AND p_sender IS DISTINCT FROM m_row\.user_b/);
  assert.match(sql, /user_blocks/);
  assert.match(sql, /banned_until IS NULL OR pr\.banned_until > now\(\)/);
});

test("step 2 revokes the user-callable RPC, and nothing later grants it back", () => {
  assert.match(sqlOf(S2), /REVOKE EXECUTE ON FUNCTION public\.send_human_message\(UUID, TEXT\) FROM PUBLIC, anon, authenticated/);
  const later = readdirSync(migDir).filter((f) => f.endsWith(".sql") && f > S2);
  for (const f of later) {
    assert.doesNotMatch(sqlOf(f), /GRANT EXECUTE ON FUNCTION (public\.)?send_human_message(_as)?\s*\([^)]*\) TO (authenticated|anon|PUBLIC)/i, f);
  }
});

test("the server action checks before it calls the RPC", () => {
  const app = readFileSync(new URL("./actions/messages.ts", import.meta.url), "utf8");
  const fn = app.slice(app.indexOf("export async function sendMessage("), app.indexOf("export async function getMatchMessages("));
  const call = fn.indexOf('"send_human_message_as"');
  assert.ok(call > 0);
  for (const step of ["auth.getUser()", "assertNotBanned(", "rateLimit(", "MAX_MESSAGE_LENGTH", "moderateText(", "sanitizeAndScrub(", "encryptMessage("]) {
    const at = fn.indexOf(step);
    assert.ok(at > -1 && at < call, `${step} must run before the RPC`);
  }
  assert.match(fn, /p_sender: user\.id/);
  assert.doesNotMatch(app, /rpc\(\s*"send_human_message"\s*,/);
});
