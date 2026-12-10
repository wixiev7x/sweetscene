/** 2026-12-10-03 contract. Run: npm test
 *
 * request_ai_nudge: one nudge per human message (a script calling it after
 * every AI reply drained the shared pool both people paid into), signed-in,
 * not banned. move_on: active/ended matches only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const migDir = new URL("../supabase/migrations/", import.meta.url);
const S3 = "2026-12-10-03-ai-nudge-move-on-guards.sql";
const sql = readFileSync(new URL(S3, migDir), "utf8");

const fnBody = (name: string) => {
  const start = sql.indexOf(`FUNCTION public.${name}(`);
  assert.ok(start > -1, `${name} defined`);
  return sql.slice(start, sql.indexOf("$$ LANGUAGE", start));
};

test("request_ai_nudge: one nudge per human message, guards before the write", () => {
  const body = fnBody("request_ai_nudge");
  const write = body.indexOf("UPDATE matches");
  for (const guard of [
    "IF me IS NULL THEN RETURN",
    "m_row.ai_nudged_at >= m_row.last_human_message_at",
    "INTERVAL '15 seconds'",
    "pr.is_banned IS TRUE",
  ]) {
    const at = body.indexOf(guard);
    assert.ok(at > -1 && at < write, `${guard} must come before the UPDATE`);
  }
  assert.match(body.slice(write), /ai_nudged_at = now\(\)/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS ai_nudged_at TIMESTAMPTZ/);
});

test("move_on: only active or ended matches", () => {
  const body = fnBody("move_on");
  const at = body.indexOf("status NOT IN ('active', 'ended')");
  assert.ok(at > -1 && at < body.indexOf("UPDATE matches"));
});

test("both stay closed to anon; no later file grants ai_nudged_at to clients", () => {
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.request_ai_nudge\(UUID\) FROM PUBLIC, anon/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.move_on\(UUID\) FROM PUBLIC, anon/);
  for (const f of readdirSync(migDir).filter((f) => f.endsWith(".sql"))) {
    assert.doesNotMatch(readFileSync(new URL(f, migDir), "utf8"), /GRANT UPDATE\s*\([^)]*ai_nudged_at/i, f);
  }
});
