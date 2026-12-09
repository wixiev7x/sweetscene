/** messages / matches.last_activity / character_ratings contract. Run: npm test
 *
 * 2026-12-09-02: human messages go in only through send_human_message (it
 * refuses a revealed DM when either side blocked the other); the heartbeat can
 * only set last_activity to now() on an active match; a rating can't be moved
 * to another character. Guards against a later migration reopening these.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const migDir = new URL("../supabase/migrations/", import.meta.url);
const files = readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
const sqlOf = (f: string) => readFileSync(new URL(f, migDir), "utf8");
const MIG = "2026-12-09-02-messages-activity-ratings.sql";
const later = files.filter((f) => f > MIG);

test("no direct client insert into messages", () => {
  const sql = sqlOf(MIG);
  assert.match(sql, /DROP POLICY IF EXISTS "Participants can insert human messages into active matches" ON public\.messages/);
  assert.match(sql, /REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public\.messages FROM anon, authenticated/);
  for (const f of later) {
    assert.doesNotMatch(sqlOf(f), /(CREATE POLICY[^;]*ON (public\.)?messages\b[^;]*FOR (INSERT|UPDATE|ALL))|GRANT[^;]*(INSERT|UPDATE)[^;]*\bmessages\b/i, f);
  }
});

test("app sends human messages through the RPC, never a table insert", () => {
  const app = readFileSync(new URL("./actions/messages.ts", import.meta.url), "utf8");
  assert.match(app, /createAdminClient\(\)\.rpc\(\s*"send_human_message_as"/);
  assert.doesNotMatch(app, /from\("messages"\)\s*\.(insert|upsert|update)/);
});

test("heartbeat pinned to now() on active matches; ratings pinned to their character", () => {
  const sql = sqlOf(MIG);
  assert.match(sql, /NEW\.last_activity := now\(\)/);
  assert.match(sql, /BEFORE UPDATE OF last_activity ON public\.matches/);
  assert.match(sql, /FOR UPDATE TO authenticated\s+USING \([^;]*status = 'active'\)/);
  assert.match(sql, /NEW\.character_id := OLD\.character_id/);
  assert.match(sql, /BEFORE INSERT OR UPDATE ON public\.character_ratings/);
  for (const f of later) {
    assert.doesNotMatch(sqlOf(f), /DROP TRIGGER[^;]*(matches_client_activity_now|character_ratings_client_pin)/i, f);
  }
});
