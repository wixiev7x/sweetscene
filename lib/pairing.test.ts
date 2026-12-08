/** Pairing guard + the server-only-writes contract. Run: npm test */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pairRefusal, type PairingFacts } from "./pairing.ts";

const facts = (over: Partial<PairingFacts> = {}): PairingFacts => ({
  profiles: new Map(
    (
      [
        ["adult1", "adult", false],
        ["adult2", "adult", false],
        ["minor", "minor", false],
        ["unknown", null, false],
        ["banned", "adult", true],
      ] as const
    ).map(([id, age_cohort, is_banned]) => [id, { id, age_cohort, is_banned }])
  ),
  blocks: new Set(),
  shadowBanned: new Set(),
  ...over,
});

test("same cohort pairs; unrecorded age counts as minor", () => {
  assert.equal(pairRefusal("adult1", "adult2", facts()), null);
  assert.equal(pairRefusal("minor", "unknown", facts()), null);
  assert.equal(pairRefusal("adult1", "minor", facts()), "cohort");
  assert.equal(pairRefusal("unknown", "adult1", facts()), "cohort");
});

test("blocks (either direction), bans, self and missing profiles refuse", () => {
  for (const key of ["adult1:adult2", "adult2:adult1"]) {
    assert.equal(pairRefusal("adult1", "adult2", facts({ blocks: new Set([key]) })), "blocked");
  }
  assert.equal(pairRefusal("adult1", "banned", facts()), "banned");
  assert.equal(
    pairRefusal("adult1", "adult2", facts({ shadowBanned: new Set(["adult2"]) })),
    "banned"
  );
  assert.equal(pairRefusal("adult1", "adult1", facts()), "self");
  assert.equal(pairRefusal("adult1", "ghost", facts()), "missing");
});

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

test("every service-role pairing path asks the guard", () => {
  for (const p of ["./matchmaking-server.ts", "../app/api/invite/join/route.ts"]) {
    assert.match(read(p), /pairRefusal\(/, p);
  }
});

test("app writes matches and reports with the service role only", () => {
  const mm = read("./actions/matchmaking.ts");
  assert.doesNotMatch(mm, /supabase\s*\.from\("matches"\)\s*\.insert/);
  const msg = read("./actions/messages.ts");
  assert.doesNotMatch(msg, /rpc\("report_conversation"/);
  const sql = read("../supabase/migrations/2026-12-08-01-matches-reports-server-writes.sql");
  assert.match(sql, /REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public\.matches/);
  assert.match(sql, /GRANT UPDATE \(last_activity\) ON public\.matches TO authenticated/);
});
