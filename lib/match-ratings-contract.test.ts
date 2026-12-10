/** match_ratings contract. Run: npm test
 *
 * Ratings are written only by the submit_match_rating / end_match SECURITY
 * DEFINER RPCs, and a user's reputation is built from ratings OTHER people left
 * about them (2026-12-08-04). Guards against a later migration reverting either.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const migDir = new URL("../supabase/migrations/", import.meta.url);
const files = readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
const sqlOf = (f: string) => readFileSync(new URL(f, migDir), "utf8");

function latest(fn: string): { file: string; body: string } {
  for (const file of [...files].reverse()) {
    const sql = sqlOf(file);
    const start = sql.search(new RegExp(`CREATE OR REPLACE FUNCTION (public\\.)?${fn}\\s*\\(`));
    if (start === -1) continue;
    return { file, body: sql.slice(start, sql.indexOf("$$ LANGUAGE", start + 20)) };
  }
  throw new Error(`no migration defines ${fn}`);
}

test("no client write path into match_ratings", () => {
  const sql = sqlOf("2026-12-08-04-match-ratings-server-writes.sql");
  assert.match(sql, /DROP POLICY IF EXISTS "Users can insert own match ratings"/);
  assert.match(sql, /REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public\.match_ratings FROM anon, authenticated/);
  for (const f of files.filter((f) => f.slice(0, 13) > "2026-12-08-04")) {
    assert.doesNotMatch(sqlOf(f), /(CREATE POLICY[^;]*ON (public\.)?match_ratings[^;]*FOR (INSERT|UPDATE|ALL))|GRANT[^;]*(INSERT|UPDATE)[^;]*match_ratings/i, f);
  }
  const app = readFileSync(new URL("./actions/ratings.ts", import.meta.url), "utf8");
  assert.doesNotMatch(app, /from\("match_ratings"\)\s*\.(insert|upsert|update)/);
});

test("tier is computed from ratings received, partner refreshed on submit", () => {
  const tier = latest("recompute_tier");
  assert.doesNotMatch(tier.body, /WHERE rater_id = p_profile_id/, `${tier.file}: scores ratings the user gave`);
  assert.match(tier.body, /ratings_received\(p_profile_id\)/, tier.file);
  const recv = latest("ratings_received");
  assert.match(recv.body, /rater_id <> p_profile_id/, recv.file);
  const submit = latest("submit_match_rating");
  assert.match(submit.body, /PERFORM recompute_tier\(partner_id\)/, submit.file);
  assert.doesNotMatch(submit.body, /PERFORM recompute_tier\(auth\.uid\(\)\)/, `${submit.file}: own rating bumps own tier`);
  assert.match(submit.body, /IF m_row\.status NOT IN \('ended', 'revealed'\) THEN RETURN/, submit.file);
});

test("submit_match_rating checks vibe/reason and caps tags in the DB (2026-12-11-01)", () => {
  const submit = latest("submit_match_rating");
  assert.match(submit.body, /p_vibe IS NULL OR p_vibe NOT IN \('electric', 'warm', 'neutral', 'cold'\)/, submit.file);
  assert.match(submit.body, /p_reason IS NULL OR p_reason NOT IN \('partner_afk', 'boring', 'i_left', 'mutual_end', 'good_end'\)/, submit.file);
  assert.doesNotMatch(submit.body, /NOT IN \([^)]*instant_disconnect/, `${submit.file}: client may claim instant_disconnect`);
  assert.match(submit.body, /left\(t, 20\)/, submit.file);
  assert.match(submit.body, /LIMIT 3/, submit.file);
  assert.match(submit.body, /VALUES \(p_match_id, auth\.uid\(\), p_vibe, v_tags,/, `${submit.file}: raw p_tags stored`);
});
