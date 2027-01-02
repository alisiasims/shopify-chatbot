/**
 * ElevenLabs post-call webhook (owner 17.11: a card about EVERY call Deisi answered, also when the caller hung up).
 * Workspace webhook (ElevenLabs dashboard -> Settings -> Webhooks): URL <APP_URL>/api/voice/postcall, auth HMAC;
 * its signing secret = Railway Variable ELEVENLABS_WEBHOOK_SECRET. Then Agents settings -> post-call webhook = this webhook,
 * event «transcript». Header «ElevenLabs-Signature: t=<unix>,v0=<hex hmac_sha256(secret, `${t}.${rawBody}`)>».
 * Only calls of the shop agent are reported; other agents / events are ignored.
 */
import { createHmac, timingSafeEqual } from "crypto";
import { callActions, callText, wantsCallback, claimCall, dropHangups, markCallSidDone, notePhoneDay, mergeIntoHandoffCard, queueHangup, releaseCall, reportCall, toRussian } from "@/lib/shop/callReport";
import { notifyTeam } from "@/lib/notify";
import { parcelOrders } from "@/lib/shop/tools";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SHOP_AGENT = "agent_3701m7dmc803f28raxgq5vpd97ck";
// owner 17.11: the studio phone agent (number +372 5898 9356, the studio number forwards to it when the admins do not answer).
// One post-call webhook per ElevenLabs workspace -> its card goes on to the STUDIO admins' chat (Wix /_functions/phonestudio).
const STUDIO_AGENT = "agent_6601m7n421e5f5bbxmm1rsstxs3v";
// owner 24.11 («голосовая Дейси на сайте студии: хотелось бы видеть, когда используют»): the website voice agent reports like the studio phone
const WEB_AGENT = "agent_5601m7nn5q8nej48saw6y96jj3yh";

function verify(raw: string, header: string, secret: string) {
  const parts = Object.fromEntries(header.split(",").map((p) => p.trim().split("=", 2) as [string, string]));
  const t = Number(parts.t || 0);
  const v0 = parts.v0 || "";
  if (!t || !v0 || Math.abs(Date.now() / 1000 - t) > 30 * 60) return false;
  const want = createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex");
  return want.length === v0.length && timingSafeEqual(Buffer.from(want), Buffer.from(v0));
}

type Payload = {
  type?: string;
  data?: {
    agent_id?: string;
    conversation_id?: string;
    status?: string;
    metadata?: {
      start_time_unix_secs?: number;
      call_duration_secs?: number;
      termination_reason?: string;
      main_language?: string;
      phone_call?: { external_number?: string; direction?: string; call_sid?: string };
      sms?: { sms_user_phone_number?: string; agent_phone_number?: string };
      conversation_initiation_source?: string;
    };
    analysis?: { transcript_summary?: string; call_summary_title?: string };
    conversation_initiation_client_data?: { dynamic_variables?: Record<string, unknown> };
  };
};

export async function POST(req: Request) {
  const secret = process.env.ELEVENLABS_WEBHOOK_SECRET || "";
  const raw = await req.text();
  if (!secret || !verify(raw, req.headers.get("elevenlabs-signature") || "", secret)) return Response.json({ error: "unauthorized" }, { status: 401 });
  let p: Payload = {};
  try { p = JSON.parse(raw); } catch { return Response.json({ error: "bad json" }, { status: 400 }); }
  const d = p.data || {};
  if (p.type !== "post_call_transcription" || ![SHOP_AGENT, STUDIO_AGENT, WEB_AGENT].includes(String(d.agent_id)) || !d.conversation_id) return Response.json({ ok: true, ignored: true });
  const md = d.metadata || {};
  if (md.phone_call?.call_sid) await markCallSidDone(md.phone_call.call_sid);   // PM 21.11: the missed-call sweep skips this Twilio call
  const dv = d.conversation_initiation_client_data?.dynamic_variables || {};
  // owner 24.11: an SMS conversation with Deisi gets its own card («💬 SMS …») and a line in the daily phone summary
  const isSms = md.conversation_initiation_source === "twilio_sms" || !!md.sms;
  const title = (await toRussian(String(d.analysis?.call_summary_title || "").slice(0, 90), "title").catch(() => String(d.analysis?.call_summary_title || ""))).slice(0, 90);   // PM 12.12: Russian titles in the daily phone summary
  const caller = String(md.phone_call?.external_number || md.sms?.sms_user_phone_number || dv.system__caller_id || "").replace(/[^\d+]/g, "").slice(0, 20);
  const ended = md.termination_reason ? String(md.termination_reason).slice(0, 120) : "";
  // growth 02.12 (studio 01.12: 4 of 5 calls hung up during Deisi's greeting, 0-11 s; the card read like a normal answered call
  // «Deisi introduced herself» - nobody called back): a short phone call where the caller said nothing = a lost caller -> «перезвоните»
  const sumAll = String(d.analysis?.transcript_summary || "");
  // PM 02.01 (shop conv_4901, 17 s): «The user then switched to Russian, expressing frustration about not being able to reach a human» got
  // «Разговора не было — положил трубку сразу после приветствия»: speaking / complaining / switching language counts as speaking
  const callerSpoke = /\b(user|caller|client|customer|she|he)\b[^.]{0,80}\b(ask|want|request|said|inquir|need|tri|call(ed)? (to|about)|book|change|express|complain|switch|spoke|speak|mention|explain|repl|respond)/i.test(sumAll);
  // PM 20.12 (shop conv_1301maa0, 49 s): the caller stayed silent, the agent ended the call, the same number called back 2 min later with
  // a real talk -> a full «📞 Звонок» card nobody needed. A silent call (up to 90 s) is handled like a hang-up: waits 5 min, dropped on a call-back.
  const silentCall = /\b(remained|was|stayed|kept) (silent|unresponsive)|\bdid(n't| not) (respond|speak|say anything|answer)|\bno (response|input|reply) (from|was)|\b(prolonged|continued|extended) silence|\bsilence (from|of) the (user|caller)/i.test(sumAll);
  const hungUpEarly = !isSms && ((Number(md.call_duration_secs) || 0) <= 20 && !callerSpoke || (Number(md.call_duration_secs) || 0) <= 90 && silentCall);
  // PM 02.12 (shop SMS conv_7701m8vk): a courier's automatic «pickup request created» SMS came to Deisi's number -> a team card nobody needs.
  // An automated / system SMS (by the summary; the webhook has no transcript) -> only the daily-summary line, no card.
  const autoSms = (isSms && /\b(automat\w*|system (message|notification)|not a (customer|client)|no customer (query|request)|verification code|one-time code|courier (service )?notification|delivery notification|marketing|advert)/i.test(sumAll)
      // PM 03.12 (conv_1401m8xb: courier SMS «Kuller saabub täna … pealevõtmiseks», summary «notified the agent about an incoming courier delivery for shipment …»)
      || isSms && /\b(notif\w*|inform\w*)\b[^.]{0,60}\b(courier|parcel|shipment|package)\b/i.test(sumAll) && /\b(shipment|parcel|tracking)\b[^.]{0,30}\b[A-Z]{2,5}\d{6,}\b|\b[A-Z]{2,5}\d{8,}\b/.test(sumAll))
    && !/\b(customer|client|user) (ask|want|request|inquir|need)/i.test(sumAll);
  // PM 03.12 (shop conv_2601m8y9): the caller's reply to Deisi's own «send your name + e-mail» SMS during a call became a separate SMS
  // conversation -> a «💬 SMS» card next to the call card. A reply within 60 min after send_caller_sms to that number = part of the call.
  const askedAt = isSms && caller ? (await prisma.setting.findUnique({ where: { key: `sms_asked:${caller}` } }).catch(() => null))?.value : null;
  const smsReply = !!askedAt && Date.now() - new Date(askedAt).getTime() < 60 * 60_000;
  const hangNote = silentCall && (Number(md.call_duration_secs) || 0) > 20
    ? "Разговора не было — клиент молчал на линии, Дейси закончила звонок. Перезвоните, пожалуйста."
    : "Разговора не было — клиент положил трубку сразу после приветствия Дейси. Перезвоните, пожалуйста.";
  if (d.agent_id === WEB_AGENT) {
    // a visitor who opened the voice chat and said nothing (0-2 s) -> only a line in the daily summary, no card
    // the webhook excludes the transcript (17.11), so «she spoke» = a real summary or a call of 5+ s
    const sum = String(d.analysis?.transcript_summary || "");
    const spoke = (Number(md.call_duration_secs) || 0) >= 5 && !/couldn.t be generated/i.test(sum);
    await notePhoneDay("studio", "web", spoke ? title : "открыли голосовой чат, без разговора");
    if (!spoke) return Response.json({ ok: true, web: "empty" });
    if (!(await claimCall(d.conversation_id))) return Response.json({ ok: true, dup: true });
    const text = await callText({
      conversationId: d.conversation_id, caller: "", ended,
      startedAt: md.start_time_unix_secs ? new Date(md.start_time_unix_secs * 1000) : undefined,
      durationSec: md.call_duration_secs, language: md.main_language, summary: d.analysis?.transcript_summary || "",
    }, "🎙 Голосовая Дейси на сайте студии");
    const r = await fetch("https://www.deessestudio.ee/_functions/phonestudio", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-voice-secret": process.env.STUDIO_PHONE_SECRET || "" },
      body: JSON.stringify({ tool: "call_report", text }),
    }).catch(() => null);
    if (!r?.ok) { await releaseCall(d.conversation_id); return Response.json({ error: "studio" }, { status: 502 }); }
    return Response.json({ ok: true, web: true });
  }
  // PM 03.12: a hang-up card waits 5 min and is dropped when the same number gets through (callReport.queueHangup / dropHangups)
  if (caller && !hungUpEarly && !isSms) await dropHangups(caller);
  if (hungUpEarly && d.agent_id !== WEB_AGENT) {
    const studio = d.agent_id === STUDIO_AGENT;
    const text = await callText({
      conversationId: d.conversation_id, caller, ended,
      startedAt: md.start_time_unix_secs ? new Date(md.start_time_unix_secs * 1000) : undefined,
      durationSec: md.call_duration_secs, summary: hangNote,   // PM 15.12: no «язык» (a Russian client got «язык et» from the agent's start language)
      clientName: studio ? undefined : String(dv.caller_first_name || "") || undefined,   // the studio adds the full name itself (call_report)
    }, studio ? "📞 Звонок в студию — положили трубку, перезвоните" : "📞 Звонок в магазин");
    await notePhoneDay(studio ? "studio" : "shop", "call", "положили трубку на приветствии");
    await queueHangup(d.conversation_id, { line: studio ? "studio" : "shop", caller, at: new Date().toISOString(), text });
    return Response.json({ ok: true, hangup: "queued" });
  }
  if (smsReply) {
    await notePhoneDay(d.agent_id === STUDIO_AGENT ? "studio" : "shop", "sms", `ответ на SMS Дейси во время звонка: ${title}`);
    return Response.json({ ok: true, sms: "reply_in_call" });
  }
  if (d.agent_id === STUDIO_AGENT) {
    if (autoSms) { await notePhoneDay("studio", "sms", `авто-SMS: ${title}`); return Response.json({ ok: true, sms: "automated" }); }
    if (!(await claimCall(d.conversation_id))) return Response.json({ ok: true, dup: true });
    const text = await callText({
      conversationId: d.conversation_id, caller, ended,
      startedAt: md.start_time_unix_secs ? new Date(md.start_time_unix_secs * 1000) : undefined,
      durationSec: isSms ? undefined : md.call_duration_secs, language: md.main_language, summary: hungUpEarly ? hangNote : d.analysis?.transcript_summary || "",
    }, isSms ? "💬 SMS на номер Дейси (студия)" : hungUpEarly ? "📞 Звонок в студию — положили трубку, перезвоните" : "📞 Звонок в студию (ответила Дейси)");
    await notePhoneDay("studio", isSms ? "sms" : "call", hungUpEarly ? "положили трубку на приветствии" : title);
    const r = await fetch("https://www.deessestudio.ee/_functions/phonestudio", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-voice-secret": process.env.STUDIO_PHONE_SECRET || "" },
      // PM 15.12: the studio adds «Сделать: перезвонить клиенту» unless Deisi already handed this caller over in the call
      body: JSON.stringify({ tool: "call_report", text, caller, callback: !isSms && wantsCallback(sumAll) }),
    }).catch(() => null);
    if (!r?.ok) { await releaseCall(d.conversation_id); console.error("[call-report] studio forward failed", r?.status); return Response.json({ error: "studio" }, { status: 502 }); }
    return Response.json({ ok: true, studio: true });
  }
  await notePhoneDay("shop", isSms ? "sms" : "call", hungUpEarly ? "положили трубку на приветствии" : autoSms ? `авто-SMS: ${title}` : title);
  // PM 28.12 (shop SMS conv_6401maxz: Smartpost «delivery failed, call 6011000 or the parcel goes back to the sender») - an automatic SMS,
  // so no card, but somebody must act. A courier SMS about a FAILED delivery / return to sender -> ONE team card with the order (once per code).
  if (autoSms && /\b(fail\w*|unsuccessful|could ?n[o']t be|not) (to )?deliver|\breturn\w* to (the )?sender|storage (period|time)|will be (sent |returned )?back/i.test(sumAll)) {
    const code = (sumAll.match(/\b(?:[A-Z]{2,4}\d{8,18}[A-Z]{0,2}|\d{12,14})\b/) || [""])[0];
    const key = `parcel_sms:${code || d.conversation_id}`;
    const seen = await prisma.setting.findUnique({ where: { key } }).catch(() => null);
    if (!seen) {
      await prisma.setting.create({ data: { key, value: new Date().toISOString() } }).catch(() => null);
      const order = code ? await parcelOrders(code).catch(() => "") : "";
      const sumRu = await toRussian(sumAll.slice(0, 600), "summary").catch(() => sumAll.slice(0, 600));
      await notifyTeam(`📦 Курьер: посылка не доставлена${code ? ` (${code})` : ""}\n${sumRu}${order}\nСвяжитесь, пожалуйста, с клиенткой / курьерской службой, пока посылка не ушла обратно.`);
    }
    return Response.json({ ok: true, sms: "parcel_failed" });
  }
  if (autoSms) return Response.json({ ok: true, sms: "automated" });
  if (isSms) {
    if (await claimCall(d.conversation_id)) {
      const ok = await notifyTeam(await callText({ conversationId: d.conversation_id, caller, ended,
        startedAt: md.start_time_unix_secs ? new Date(md.start_time_unix_secs * 1000) : undefined, language: md.main_language,
        summary: d.analysis?.transcript_summary || "" }, "💬 SMS на номер Дейси (магазин)"), "Deisi (SMS)");
      if (!ok) await releaseCall(d.conversation_id);
    }
    return Response.json({ ok: true, sms: true });
  }
  const actions = await callActions(d.conversation_id);
  const tools = (await prisma.setting.findUnique({ where: { key: `call_tools:${d.conversation_id}` } }).catch(() => null))?.value || "";
  const info = {
    conversationId: d.conversation_id,
    caller,
    startedAt: md.start_time_unix_secs ? new Date(md.start_time_unix_secs * 1000) : undefined,
    durationSec: md.call_duration_secs,
    language: md.main_language,
    summary: hungUpEarly ? hangNote : d.analysis?.transcript_summary || "",
    actions,
    ended,
    todo: wantsCallback(sumAll) && !/handoff_to_human|add_team_task/.test(tools) ? "перезвонить клиенту." : undefined,
  };
  // PM 22.12: a call Deisi handed over -> appended to its fresh handoff card, no second message
  const merged = /handoff_to_human/.test(tools) && !hungUpEarly ? await mergeIntoHandoffCard(info) : false;
  if (!merged) await reportCall(info).catch((e) => console.error("[call-report]", e));
  return Response.json({ ok: true });
}
