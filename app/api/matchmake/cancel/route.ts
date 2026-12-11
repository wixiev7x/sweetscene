import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/server-admin";

/* Cancel only ever flips a WAITING entry. The matcher (join/status/tick)
 * can take the entry between the user's click and this request:
 *   · claimed, room not written yet (status 'matched', no match_id) → mark
 *     it cancelled while it is still in that state; the matcher sees the
 *     lost row when it writes match_id and ends the new room itself.
 *   · room written (match_id set) → end that match for the leaver, so the
 *     partner sees the scene end instead of waiting on someone who left.
 * An unconditional update used to overwrite 'matched' with 'cancelled' and
 * leave the partner alone in an active room. */
export async function POST(req: NextRequest) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  const body = await req.json().catch(() => ({}));
  const { id } = body as { id?: string };

  const admin = createAdminClient();

  if (id) {
    /* Ownership check — a queue entry can only be cancelled by the
     * account that created it. */
    const { data: row } = await admin
      .from("matchmaking_queue")
      .select("user_id")
      .eq("id", id)
      .single();
    const r = row as { user_id: string } | null;
    if (!r || !user || r.user_id !== user.id) {
      return NextResponse.json({ error: "Not your queue entry" }, { status: 403 });
    }

    const { data: flipped } = await admin
      .from("matchmaking_queue")
      .update({ status: "cancelled" })
      .eq("id", id)
      .eq("status", "waiting")
      .select("id");
    if ((flipped ?? []).length > 0) return NextResponse.json({ ok: true });

    /* Claim window: taken by the matcher, room not written yet. */
    const { data: lost } = await admin
      .from("matchmaking_queue")
      .update({ status: "cancelled" })
      .eq("id", id)
      .eq("status", "matched")
      .is("match_id", null)
      .select("id");
    if ((lost ?? []).length > 0) return NextResponse.json({ ok: true });

    const { data: last } = await admin.from("matchmaking_queue").select("status, match_id").eq("id", id).single();
    const fin = last as { status: string; match_id: string | null } | null;
    if (fin?.status === "matched" && fin.match_id) {
      await admin.rpc("end_match", { p_match_id: fin.match_id, p_reason: "instant_disconnect", p_caller_id: user.id } as never);
      return NextResponse.json({ ok: true, ended: fin.match_id });
    }
  } else if (user) {
    await admin
      .from("matchmaking_queue")
      .update({ status: "cancelled" })
      .eq("user_id", user.id)
      .eq("status", "waiting");
  }

  return NextResponse.json({ ok: true });
}
