/** DM send contract. Run: npm test
 *
 * sendDMMessage (lib/actions/messages.ts) only sends on revealed matches and
 * delegates to the send_human_message RPC. The RPC used to accept only
 * status='active', so every DM failed. The newest migration that defines the
 * RPC must keep accepting 'revealed', and must refuse blocked pairs there.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const migDir = new URL("../supabase/migrations/", import.meta.url);
const actions = readFileSync(new URL("./actions/messages.ts", import.meta.url), "utf8");

function latestRpcBody(): { file: string; body: string } {
  const files = readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files.reverse()) {
    const sql = readFileSync(new URL(file, migDir), "utf8");
    const start = sql.search(/CREATE OR REPLACE FUNCTION (public\.)?send_human_message(_as)?\s*\(/);
    if (start === -1) continue;
    const end = sql.indexOf("LANGUAGE plpgsql", start);
    return { file, body: sql.slice(start, end) };
  }
  throw new Error("no migration defines send_human_message");
}

test("sendDMMessage requires a revealed match and goes through sendMessage", () => {
  const fn = actions.slice(actions.indexOf("export async function sendDMMessage("));
  assert.match(fn, /\.eq\("status", "revealed"\)/);
  assert.match(fn, /await sendMessage\(matchId, content\)/);
});

test("latest send_human_message accepts revealed matches", () => {
  const { file, body } = latestRpcBody();
  assert.doesNotMatch(body, /status\s*<>\s*'active'\s*THEN\s*RETURN/, `${file} rejects revealed`);
  assert.match(body, /status\s+NOT IN\s*\(\s*'active'\s*,\s*'revealed'\s*\)/, file);
});

test("revealed branch refuses blocked pairs and skips the AI-turn gate", () => {
  const { file, body } = latestRpcBody();
  const revealed = body.slice(body.indexOf("IF m_row.status = 'revealed' THEN"));
  const branch = revealed.slice(0, revealed.indexOf("-- status = 'active'"));
  assert.match(branch, /user_blocks/, `${file}: no block check`);
  assert.doesNotMatch(branch, /ai_turn_due\s*=\s*true/, `${file}: DM gated on stale AI turn`);
  assert.match(body, /is_current_user_banned\(\)|pr\.is_banned IS TRUE/, `${file}: ban guard lost`);
  assert.match(body, /IS DISTINCT FROM m_row\.user_a/, `${file}: NULL-safe participant guard lost`);
});
