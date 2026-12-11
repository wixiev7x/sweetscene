/** matchmaking_queue state contract. Run: npm test
 *
 * join, status and tick all run the matcher, so a queue row can move from
 * 'waiting' to 'matched' between any route's read and its write
 * (2026-12-11 audit). Every write that leaves 'waiting' or 'matched' must be
 * conditional on the state it expects, or a cancel / timeout overwrites a
 * fresh match and the partner sits alone in an active room.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const cancel = src("../app/api/matchmake/cancel/route.ts");
const status = src("../app/api/matchmake/status/route.ts");
const matcher = src("./matchmaking-server.ts");

/** Every `.update({ status: "<to>" ...})` chain in the file, up to its terminating `;`. */
function updates(code: string, to: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`\\.update\\(\\{ status: "${to}"`, "g");
  for (let m; (m = re.exec(code)); ) out.push(code.slice(m.index, code.indexOf(";", m.index)));
  return out;
}

test("cancel never overwrites a row that isn't waiting or in the claim window", () => {
  const ups = updates(cancel, "cancelled");
  assert.ok(ups.length >= 2);
  for (const u of ups) {
    assert.ok(/\.eq\("status", "waiting"\)/.test(u) || (/\.eq\("status", "matched"\)/.test(u) && /\.is\("match_id", null\)/.test(u)), u);
  }
});

test("cancel after the room exists ends it for the leaver (partner not left alone)", () => {
  assert.match(cancel, /rpc\("end_match", \{ p_match_id: fin\.match_id, p_reason: "instant_disconnect", p_caller_id: user\.id \}/);
  // the end_match path is only reached once both conditional flips missed
  assert.ok(cancel.indexOf('rpc("end_match"') > cancel.lastIndexOf('.is("match_id", null)'));
});

test("status times out only a row that is still waiting", () => {
  const ups = updates(status, "timeout");
  assert.equal(ups.length, 1);
  assert.match(ups[0], /\.eq\("status", "waiting"\)/);
  assert.match(ups[0], /\.select\("id"\)/);
});

test("matcher: release and link are conditional on its own claim; a lost row ends the room", () => {
  const rel = updates(matcher, "waiting");
  assert.ok(rel.length >= 1);
  for (const u of rel) assert.match(u, /\.eq\("status", "matched"\)[\s\S]*\.is\("match_id", null\)/, u);
  const link = matcher.slice(matcher.indexOf("const link ="), matcher.indexOf("const [la, lb]"));
  assert.match(link, /\.eq\("status", "matched"\)/);
  assert.match(link, /\.select\("id"\)/);
  assert.match(matcher, /rpc\("end_match", \{ p_match_id: matchId, p_reason: "instant_disconnect"/);
  assert.match(matcher, /!r\.error && !\(r\.data\?\.length\)/, "a failed request must not read as a cancel");
});

test("expireOldEntries times out waiting rows only and reports a real count", () => {
  const ups = updates(matcher, "timeout");
  assert.equal(ups.length, 1);
  assert.match(ups[0], /\.eq\("status", "waiting"\)/);
  assert.match(ups[0], /\.select\("id"\)/);
});
