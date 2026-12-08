/** Community tables contract. Run: npm test
 *
 * bots / confessions / bounties are written only by lib/actions/community.ts
 * with the service role, after moderation, rate limits and the NSFW gate
 * (2026-12-09-01). Guards against a later migration reopening a client write.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const migDir = new URL("../supabase/migrations/", import.meta.url);
const files = readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
const sqlOf = (f: string) => readFileSync(new URL(f, migDir), "utf8");
const TABLES = ["bots", "confessions", "bounties"];

test("no client write path into community tables", () => {
  const sql = sqlOf("2026-12-09-01-community-server-writes.sql");
  for (const p of ["anyone can post confessions", "authenticated can post bounties", "authenticated can create bots"]) {
    assert.match(sql, new RegExp(`DROP POLICY IF EXISTS "${p}"`), p);
  }
  for (const t of TABLES) {
    assert.match(sql, new RegExp(`REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public\\.${t} FROM anon, authenticated`), t);
    for (const f of files.filter((f) => f.slice(0, 13) > "2026-12-09-01")) {
      assert.doesNotMatch(sqlOf(f), new RegExp(`(CREATE POLICY[^;]*ON (public\\.)?${t}\\b[^;]*FOR (INSERT|UPDATE|ALL))|GRANT[^;]*(INSERT|UPDATE)[^;]*\\b${t}\\b`, "i"), `${f}: ${t}`);
    }
  }
});

test("community actions insert with the service role, not the user client", () => {
  const app = readFileSync(new URL("./actions/community.ts", import.meta.url), "utf8");
  for (const t of TABLES) {
    assert.doesNotMatch(app, new RegExp(`supabase\\s*\\.from\\("${t}"\\)\\s*\\.(insert|upsert|update)`), t);
    assert.match(app, new RegExp(`createAdminClient\\(\\)\\s*\\.from\\("${t}"\\)\\s*\\.insert`), t);
  }
});
