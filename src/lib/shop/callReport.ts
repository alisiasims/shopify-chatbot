/**
 * Owner 17.11: «хочу получать информацию о всех звонках, на которые ответила Дейси».
 * Every phone call -> one message to the shop TEAM chat (owner 17.11 17:40: «лучше не мне, а в общий чат магазина, чтобы админы
 * магазина тоже видели» - this overrides the 10.11 «admins do not hear about new abilities» for call cards).
 *
 * Two sources, one card per call (Setting call_report:<conversation id> = sent):
 *  1. ElevenLabs post-call webhook -> /api/voice/postcall (all calls, also when the caller hung up). Needs the workspace webhook
 *     (ElevenLabs dashboard -> Settings -> Webhooks, URL <APP_URL>/api/voice/postcall, HMAC) and its signing secret in Railway
 *     Variable ELEVENLABS_WEBHOOK_SECRET (typed by the owner).
 *  2. Fallback while 1 is not set up: save_call_note from the agent (calls that ended normally).
 */
import { prisma } from "@/lib/prisma";
import { notifyTeam, telegramTarget, tg } from "@/lib/notify";
import { callClaude, hasApiKey, type ContentBlock } from "@/lib/llm";

const setting = async (key: string) => (await prisma.setting.findUnique({ where: { key } }).catch(() => null))?.value ?? null;

/** ElevenLabs writes its call summary in English: the owner reads Russian. */
export async function toRussian(text: string, kind: "summary" | "title" = "summary") {
  // PM 18.12 (studio card conv_6001ma4g: English summary that only QUOTED the Russian greeting was kept in English): translate unless mostly Cyrillic
  const cyr = (text.match(/[а-яё]/gi) || []).length, lat = (text.match(/[a-z]/gi) || []).length;
  if (!text.trim() || cyr >= lat || !hasApiKey()) return text;
  // PM 12.12 (shop admin 14:25 Tallinn «что это значит Silent user engagement»): the 21:00 phone summary showed ElevenLabs' ENGLISH call titles
  const system = kind === "title"
    ? "Translate this short title of a phone call / SMS into plain Russian for the shop team (2-6 words, what happened in the call, e.g. «Silent user engagement» -> «Звонивший молчал», «Courier notification» -> «Уведомление курьера»). Keep names, product names, order numbers. Answer with ONE line: the translation only, no comments, no second try."
    : "Translate the phone call summary into natural, short Russian for the shop team. Keep names, numbers, product names, order numbers. " +
      // PM 28.12 (studio card conv 28.12 09:35: «перенести занятие…, так как она заболела» went to the admins' chat): GDPR - no health details in cards
      "GDPR: never write health details (illness, injury, pregnancy, symptoms, diagnoses, medication): write only «не может прийти» / «по личной причине». " +
      "Answer with the translation only.";
  const res = await callClaude({
    system,
    messages: [{ role: "user", content: text.slice(0, 3000) }],
    model: "claude-haiku-5-5", maxTokens: kind === "title" ? 100 : 800, temperature: 0,
  }).catch(() => null);
  const out = res?.content.filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text").map((b) => b.text).join("").trim();
  return cleanTranslation(out || "", text, kind);
}

/** PM 20.12 (shop 21:00 phone summary showed «Wait, that's too long for 2-6 words…» = the model's own self-correction):
 *  keep only the translation - first line for a title, drop English meta lines; fall back to the original. */
export function cleanTranslation(out: string, original: string, kind: "summary" | "title") {
  const meta = /^\s*(wait\b|note\b|actually\b|hmm\b|let me\b|i should\b|i'll\b|okay,? |ok,? |translation:)/i;
  const isRu = (t: string) => (t.match(/[а-яё]/gi) || []).length > (t.match(/[a-z]/gi) || []).length;
  let lines = out.split(/\n+/).map((l) => l.trim()).filter((l) => l && !meta.test(l) && isRu(l));
  // PM 30.12 (call card: «…Кристи planned to visit the showroom…» + «Исправление последней фразы: …»): the translator's own correction
  // replaces the line before it and is never shown as a line of its own
  const fixed: string[] = [];
  for (const l of lines) {
    const m = l.match(/^(?:исправлени[ея]|поправка|уточнение)[^:]{0,40}:\s*(.+)$/i);
    if (m) { if (fixed.length) fixed.pop(); fixed.push(m[1]); } else fixed.push(l);
  }
  lines = fixed;
  if (!lines.length) return original;
  if (kind === "title") {
    const t = lines[0].replace(/^[«"'“]+|[»"'”]+$/g, "").replace(/\s*\(.*$/, "").trim();
    return t && t.length <= 60 ? t : original;
  }
  return lines.join("\n");
}

export const postCallWebhookOn = () => !!process.env.ELEVENLABS_WEBHOOK_SECRET;

function mmss(sec: number) {
  const s = Math.max(0, Math.round(sec || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
function tallinnTime(d: Date) {
  return d.toLocaleString("ru-RU", { timeZone: "Europe/Tallinn", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

export type CallInfo = {
  conversationId: string;
  caller?: string;
  startedAt?: Date;
  durationSec?: number;
  language?: string;
  summary?: string;
  clientName?: string;
  ended?: string;          // who ended / why
  actions?: string[];      // what Deisi did (tools)
  todo?: string;           // what the team must do («перезвонить клиенту»)
};

// PM 15.12 (studio conv_2401m9w7: the caller asked «перезвоните мне» and hung up after 23 s): the card only retold the talk, with
// «язык et» for a Russian call and an English «Call ended by remote party» - nothing said that somebody has to call back.
const ENDED_RU: [RegExp, string][] = [[/end_call/i, "Дейси попрощалась и закончила звонок"], [/silence|inactiv/i, "тишина в трубке"], [/max(imum)?[^.]*duration/i, "предел длины звонка"], [/remote party/i, "клиент положил трубку"],
  // PM 02.01 (website voice conv_4201mbbk: card «Окончание: Client disconnected: 1000»): a website session closed by the visitor
  [/client disconnected/i, "клиентка закрыла голосовой чат"]];
// anything else unknown stays out of the card rather than in English
const ENDED_EN = /^[\x20-\x7e]+$/;
export const endedRu = (e: string) => ENDED_RU.find(([re]) => re.test(e))?.[1] || (ENDED_EN.test(e) ? "" : e);
/** The caller asked to be called back (ElevenLabs' English summary). */
export const wantsCallback = (summary: string) =>
  /\b(call(ed|ing)?[ -]?back|callback|return (the|their|his|her) call|call (him|her|them) (back|on|at))\b/i.test(summary);
/** main_language is the agent's start language; the summary tells when the caller spoke another one. */
// PM 18.12 (report Yuliia, conv_8601ma4t: «requested to switch the language to Russian» from a misheard word, the caller spoke only
// Estonian -> the card said «язык ru»): a REQUEST to switch is not the spoken language; then the card names no language.
const switchOnly = (s: string, lang: string) =>
  new RegExp(`\\b(request|ask)\\w*[^.]{0,50}\\bto ${lang}\\b`, "i").test(s) && !new RegExp(`\\b(in|speaks?|spoke|continued in) ${lang}\\b`, "i").test(s);
export const spokenLanguage = (main: string, summary: string) =>
  switchOnly(summary, "Russian") ? (main === "et" ? "" : main)
  : /\b(in|to|speaks?|spoke) Russian\b/i.test(summary) ? "ru" : /\b(in|to|speaks?|spoke) English\b/i.test(summary) ? "en"
    // PM 17.12 (conv_4901ma1m, conv_4401ma2g: both callers spoke Russian, the cards said «язык et», the admins call back in the wrong language):
    // «et» is only the start language of every call -> named only when the summary really says Estonian
    : main === "et" && !/\bEstonian\b/i.test(summary) ? "" : main;

/** The card text (Russian). title: «📞 Звонок в магазин» / «📞 Звонок в студию». */
export async function callText(c: CallInfo, title = "📞 Звонок в магазин"): Promise<string> {
  const lang = c.language ? spokenLanguage(c.language, c.summary || "") : "";
  const lines = [
    `${title}${c.startedAt ? ` · ${tallinnTime(c.startedAt)}` : ""}${c.durationSec ? ` · ${mmss(c.durationSec)}` : ""}`,
    `Кто: ${c.caller || "номер скрыт"}${c.clientName ? ` · ${c.clientName}` : ""}${lang ? ` · язык ${lang}` : ""}`,
  ];
  if (c.summary) lines.push("", (await toRussian(c.summary.trim())).slice(0, 1500));
  if (c.actions?.length) lines.push("", `Дейси сделала: ${c.actions.join(", ")}`);
  if (c.ended && endedRu(c.ended)) lines.push(`Окончание: ${endedRu(c.ended)}`);
  if (c.todo) lines.push(`Сделать: ${c.todo}`);
  return lines.join("\n");
}

/** Once per call (Setting call_report:<id>); false = already sent. */
export async function claimCall(conversationId: string): Promise<boolean> {
  try {
    await prisma.setting.create({ data: { key: `call_report:${conversationId}`, value: new Date().toISOString() } });
    return true;
  } catch {
    return false;
  }
}
export async function releaseCall(conversationId: string) {
  await prisma.setting.delete({ where: { key: `call_report:${conversationId}` } }).catch(() => {});
}

/** Sends the call card to the shop team chat once per call. */
export async function reportCall(c: CallInfo): Promise<boolean> {
  if (!(await claimCall(c.conversationId))) return true;   // already sent
  const ok = await notifyTeam(await callText(c), "Deisi (телефон)");
  if (!ok) await releaseCall(c.conversationId);   // not sent -> the fallback may try again
  return ok;
}

/**
 * PM 22.12 (shop 17:19 conv_6701maf5, courier: a handoff card «🛍 Магазин DEESSE · звонок» and 14 s later the call card «📞 Звонок в магазин»
 * about the same call - two messages where one does): when Deisi handed the call over and its card is < 60 min old and still open, the call
 * report is APPENDED to that card (editMessageText, same ✅ button) instead of a new message. false = not merged (send the normal card).
 */
export async function mergeIntoHandoffCard(c: CallInfo): Promise<boolean> {
  try {
    const session = await prisma.chatSession.findUnique({ where: { channel_externalId: { channel: "phone", externalId: c.conversationId } } });
    if (!session) return false;
    const h = await prisma.handoff.findFirst({ where: { sessionId: session.id, status: "open", tgMessageId: { not: null } }, orderBy: { createdAt: "desc" } });
    if (!h?.tgMessageId || Date.now() - h.createdAt.getTime() > 60 * 60e3) return false;
    const card = await prisma.teamLog.findFirst({
      where: { dir: "out", text: { contains: `chat=${session.id}` }, createdAt: { gte: new Date(Date.now() - 70 * 60e3) } },
      orderBy: { createdAt: "desc" },
    });
    const target = await telegramTarget().catch(() => null);
    if (!card || !target) return false;
    if (!(await claimCall(c.conversationId))) return true;
    const call = (await callText(c)).split("\n").filter((l) => !/^Кто: /.test(l)).join("\n");
    const text = `${card.text}\n\n${call}`.slice(0, 3900);
    const r = await tg("editMessageText", {
      chat_id: target.chatId, message_id: h.tgMessageId, text, disable_web_page_preview: true,
      reply_markup: { inline_keyboard: [[{ text: "✅ Ответили / готово", callback_data: `hd:${h.id}` }]] },
    }).catch(() => null);
    if (!r?.ok) { await releaseCall(c.conversationId); return false; }
    await prisma.teamLog.update({ where: { id: card.id }, data: { text: text.slice(0, 4000) } }).catch(() => {});
    console.log(`[call-report] merged into handoff card ${c.conversationId.slice(0, 12)}`);
    return true;
  } catch (e) {
    console.error("[call-report] merge", e);
    return false;
  }
}

/** Remembers which tools Deisi used in a call (Setting call_tools:<conversation id>, comma list). */
export async function noteCallTool(conversationId: string, tool: string) {
  const key = `call_tools:${conversationId}`;
  const cur = (await setting(key)) || "";
  if (cur.split(",").includes(tool)) return;
  const value = cur ? `${cur},${tool}` : tool;
  await prisma.setting.upsert({ where: { key }, update: { value }, create: { key, value } }).catch(() => {});
}

/** What Deisi did during the call, in Russian words. */
export async function callActions(conversationId: string): Promise<string[]> {
  const tools = ((await setting(`call_tools:${conversationId}`)) || "").split(",").filter(Boolean);
  const names: Record<string, string> = {
    create_order: "оформила заказ (ссылка на оплату ушла клиентке)", handoff_to_human: "передала команде", add_team_task: "поставила задачу команде",
    order_status: "проверила заказ", search_products: "искала товары", get_product: "смотрела товар", delivery_options: "считала доставку",
  };
  return tools.filter((t) => t !== "save_call_note").map((t) => names[t] || t);
}

/**
 * PM 21.11: an inbound call that never became a conversation (12:06 Tallinn: «initiated», 0 s, no transcript - the caller hung up
 * before Deisi answered or the stream did not start) produced NO card at all, so nobody called the client back.
 * Every 5 min (teamOps timer): Twilio calls to our two numbers in the last 3 h that have ENDED > 3 min ago and got no post-call
 * webhook (Setting call_sid_done:<CallSid>) -> ONE card «пропущенный звонок» (Setting missed_call:<CallSid>), shop -> shop team chat,
 * studio number -> studio admins (Wix /_functions/phonestudio call_report). Skipped when the same number later had a real call.
 */
export async function markCallSidDone(callSid: string) {
  const key = `call_sid_done:${callSid.slice(0, 64)}`;
  await prisma.setting.upsert({ where: { key }, update: {}, create: { key, value: new Date().toISOString() } }).catch(() => {});
}

type TwCall = { sid: string; from: string; to: string; status: string; direction: string; start_time?: string; end_time?: string; duration?: string };
const SHOP_NO = "+37258989535";
const STUDIO_NO = "+37258989356";

/**
 * PM 03.12 (shop 16:50 conv_1101m8y6: a caller hung up on the greeting, called back 2 min later and talked - the team still got
 * «положил трубку… Перезвоните»): a hang-up card waits 5 min (Setting hangup_pending:<conversation id>) and is dropped when the
 * same number has a real conversation in the meantime (dropHangups from the post-call webhook).
 */
type Hangup = { line: "shop" | "studio"; caller: string; at: string; text: string };
export async function queueHangup(conversationId: string, h: Hangup) {
  const key = `hangup_pending:${conversationId.slice(0, 80)}`;
  await prisma.setting.upsert({ where: { key }, update: {}, create: { key, value: JSON.stringify(h) } }).catch(() => {});
}
export async function dropHangups(caller: string) {
  if (!caller) return;
  const rows = await prisma.setting.findMany({ where: { key: { startsWith: "hangup_pending:" } } }).catch(() => []);
  for (const r of rows) {
    let h: Hangup | null = null;
    try { h = JSON.parse(r.value); } catch { h = null; }
    if (h && h.caller === caller) {
      await prisma.setting.delete({ where: { key: r.key } }).catch(() => {});
      console.log(`[call-report] hang-up card dropped: ${r.key.slice(15, 30)} called back`);
    }
  }
}
export async function sendHangups() {
  const rows = await prisma.setting.findMany({ where: { key: { startsWith: "hangup_pending:" } } }).catch(() => []);
  for (const r of rows) {
    let h: Hangup | null = null;
    try { h = JSON.parse(r.value); } catch { h = null; }
    if (!h) { await prisma.setting.delete({ where: { key: r.key } }).catch(() => {}); continue; }
    if (Date.now() - new Date(h.at).getTime() < 5 * 60e3) continue;
    const conv = r.key.slice("hangup_pending:".length);
    await prisma.setting.delete({ where: { key: r.key } }).catch(() => {});
    if (!(await claimCall(conv))) continue;
    let ok = false;
    if (h.line === "shop") ok = await notifyTeam(h.text, "Deisi (телефон)");
    else {
      const res = await fetch("https://www.deessestudio.ee/_functions/phonestudio", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-voice-secret": process.env.STUDIO_PHONE_SECRET || "" },
        body: JSON.stringify({ tool: "call_report", text: h.text }),
      }).catch(() => null);
      ok = !!res?.ok;
    }
    if (!ok) { await releaseCall(conv); await queueHangup(conv, h); }
  }
}

export async function missedCalls() {
  await sendHangups().catch((e) => console.error("[call-report] hangups", e));
  const sid = process.env.TWILIO_ACCOUNT_SID || "";
  const token = process.env.TWILIO_AUTH_TOKEN || "";
  if (!sid || !token || !postCallWebhookOn()) return;
  const since = Date.now() - 3 * 3600e3;
  for (const to of [SHOP_NO, STUDIO_NO]) {
    const q = new URLSearchParams({ To: to, PageSize: "50" });
    q.set("StartTime>", new Date(since - 864e5).toISOString().slice(0, 10));
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls.json?${q.toString()}`, {
      headers: { Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}` },
    }).catch(() => null);
    if (!res?.ok) { console.error("[missed-call] twilio", res?.status); continue; }
    const calls = (((await res.json().catch(() => ({}))) as { calls?: TwCall[] }).calls || []).filter((c) => c.direction === "inbound");
    for (const c of calls) {
      const start = new Date(c.start_time || 0).getTime();
      if (!start || start < since) continue;
      if (["queued", "ringing", "in-progress"].includes(c.status)) continue;
      const end = c.end_time ? new Date(c.end_time).getTime() : start;
      if (Date.now() - end < 3 * 60e3) continue;                                    // the post-call webhook may still come
      if (await setting(`call_sid_done:${c.sid}`)) continue;
      // the same number got through later -> nobody needs to call back
      const later = calls.filter((x) => x.from === c.from && new Date(x.start_time || 0).getTime() > start);
      let answeredLater = false;
      for (const x of later) if (await setting(`call_sid_done:${x.sid}`)) answeredLater = true;
      if (answeredLater) continue;
      if (!(await claimCall(`missed:${c.sid}`))) continue;                            // one card per call
      const caller = String(c.from || "").replace(/[^\d+]/g, "");
      const shop = to === SHOP_NO;
      const text = [
        `📞 Пропущенный звонок ${shop ? "в магазин" : "в студию"} · ${tallinnTime(new Date(start))}`,
        `Кто: ${caller && caller !== "+266696687" ? caller : "номер скрыт"}`,
        "Разговор с Дейси не состоялся (положили трубку до ответа или связь не установилась). Перезвоните, пожалуйста.",
      ].join("\n");
      let ok = false;
      if (shop) ok = await notifyTeam(text, "Deisi (телефон)");
      else {
        const r = await fetch("https://www.deessestudio.ee/_functions/phonestudio", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-voice-secret": process.env.STUDIO_PHONE_SECRET || "" },
          body: JSON.stringify({ tool: "call_report", text }),
        }).catch(() => null);
        ok = !!r?.ok;
      }
      console.log(`[missed-call] ${shop ? "shop" : "studio"} ${c.sid.slice(0, 10)} status=${c.status} card=${ok}`);
      if (!ok) await releaseCall(`missed:${c.sid}`);
    }
  }
}

/**
 * Owner 24.11 («включи смс в ежедневную сводку», «карточки хочу»): every reported phone / SMS conversation of both lines is noted in
 * Setting phone_day:<YYYY-MM-DD> (JSON [{line, kind, at, title}], no numbers, no names); phoneDigest() sends ONE line-per-day summary at ~21:00.
 */
function tallinnDay(d = new Date()) {
  return d.toLocaleDateString("en-CA", { timeZone: "Europe/Tallinn" });
}
export async function notePhoneDay(line: "shop" | "studio", kind: "call" | "sms" | "web", title: string, at = new Date()) {
  const key = `phone_day:${tallinnDay(at)}`;
  const row = await prisma.setting.findUnique({ where: { key } }).catch(() => null);
  let list: { line: string; kind: string; at: string; title: string }[] = [];
  try { list = JSON.parse(row?.value || "[]"); } catch { list = []; }
  list.push({ line, kind, at: at.toISOString(), title: title.replace(/\+?\d[\d\s-]{6,}/g, "…").slice(0, 90) });
  await prisma.setting.upsert({ where: { key }, create: { key, value: JSON.stringify(list.slice(-200)) }, update: { value: JSON.stringify(list.slice(-200)) } }).catch(() => {});
}
export async function phoneDigest(): Promise<{ shop: string; studio: string }> {
  const row = await prisma.setting.findUnique({ where: { key: `phone_day:${tallinnDay()}` } }).catch(() => null);
  let list: { line: string; kind: string; at: string; title: string }[] = [];
  try { list = JSON.parse(row?.value || "[]"); } catch { list = []; }
  const text = (line: string, name: string) => {
    const mine = list.filter((x) => x.line === line);
    // PM 15.12: «звонков 0 … авто-SMS: Уведомление курьера» next to «🌙 Итоги дня» told nobody anything -> no summary on a day with only automatic SMS
    // PM 20.12: «звонков 0, SMS 0, голосовой чат 1 · открыли голосовой чат, без разговора» (19.12) - same: nothing to act on
    if (mine.every((x) => (x.kind === "sms" && x.title.startsWith("авто-SMS")) || (x.kind === "web" && x.title.startsWith("открыли голосовой чат")))) return "";
    const calls = mine.filter((x) => x.kind === "call"), sms = mine.filter((x) => x.kind === "sms"), web = mine.filter((x) => x.kind === "web");
    const hm = (iso: string) => new Date(iso).toLocaleTimeString("ru-RU", { timeZone: "Europe/Tallinn", hour: "2-digit", minute: "2-digit" });
    return [`📊 Телефон Дейси за сегодня (${name}): звонков ${calls.length}, SMS-переписок ${sms.length}${web.length ? `, голосовой чат на сайте ${web.length}` : ""}`,
      ...mine.map((x) => `${x.kind === "sms" ? "💬" : x.kind === "web" ? "🎙" : "📞"} ${hm(x.at)} · ${x.title || "без темы"}`)].join("\n").slice(0, 3500);
  };
  return { shop: text("shop", "магазин"), studio: text("studio", "студия") };
}
