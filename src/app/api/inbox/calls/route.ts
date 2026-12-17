import { NextResponse } from "next/server";
import { listElisaCalls, syncElisaCalls, transcribeElisaCalls } from "@/lib/shop/elisaCalls";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Owner 17.12: the studio admins' recorded calls (Elisa SFTP) for the PM reviews, read-only (same token as /api/inbox/pm).
 *   ?days=14 (max 120)   ?full=1 (meta + transcripts)   ?sync=1 (pull new files + transcribe a batch now)
 */
export async function GET(request: Request) {
  const u = new URL(request.url).searchParams;
  if (u.get("sync")) {
    await syncElisaCalls().catch((e) => console.error("[elisa-calls] sync", e));
    await transcribeElisaCalls(Number(u.get("n")) || 8).catch((e) => console.error("[elisa-calls] stt", e));
  }
  const days = Math.min(120, Math.max(1, Number(u.get("days")) || 14));
  return NextResponse.json(await listElisaCalls(days, Boolean(u.get("full"))));
}
