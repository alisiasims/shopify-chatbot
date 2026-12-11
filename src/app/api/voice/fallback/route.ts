/**
 * Owner 11.12 (studio phone option B: every call of the Elisa group goes straight to Deisi, the admins' phones do not ring):
 * INSURANCE. This is the Twilio «primary handler fails» URL (VoiceFallbackUrl) of the studio number +37258989356: when ElevenLabs
 * cannot take the call (error, timeout, no capacity), Twilio asks us and we ring the admins' studio phones one after the other
 * (602 Elisaveta Studio 56287247, then 603 Polina Studio 56852812, 15 s each). Answered -> marked done (no «missed call» card);
 * nobody -> a short message, and the 5-min missed-call sweep sends the admins a «перезвоните» card.
 * Only requests carrying our own Twilio AccountSid are served.
 */
import { NextRequest } from "next/server";
import { markCallSidDone } from "@/lib/shop/callReport";

export const dynamic = "force-dynamic";

const ADMINS = ["+37256287247", "+37256852812"];

function xml(body: string) {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`, { headers: { "Content-Type": "text/xml" } });
}

export async function POST(req: NextRequest) {
  const form = await req.formData().catch(() => null);
  const p = (k: string) => String(form?.get(k) ?? "");
  const sid = process.env.TWILIO_ACCOUNT_SID || "";
  if (!sid || p("AccountSid") !== sid) return new Response("forbidden", { status: 403 });
  const step = Number(req.nextUrl.searchParams.get("step") || "0");
  const callSid = p("CallSid");
  const base = req.nextUrl.pathname;
  console.log(`[voice-fallback] step ${step} call ${callSid.slice(0, 10)}… dial ${p("DialCallStatus") || "-"} err ${p("ErrorCode") || "-"}`);
  if (step > 0 && p("DialCallStatus") === "completed") {
    if (callSid) await markCallSidDone(callSid);
    return xml("<Hangup/>");
  }
  if (step < ADMINS.length) {
    return xml(`<Dial timeout="15" action="${base}?step=${step + 1}" method="POST"><Number>${ADMINS[step]}</Number></Dial>`);
  }
  return xml(
    `<Say language="et-EE">Vabandame, praegu ei saa keegi vastata. Helistame teile peagi tagasi.</Say>` +
    `<Say language="ru-RU">Извините, сейчас никто не может ответить. Мы скоро вам перезвоним.</Say><Hangup/>`,
  );
}
