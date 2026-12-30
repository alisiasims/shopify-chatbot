import { storyProducts } from "@/lib/shop/smm";
import crypto from "node:crypto";
import { after, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { notifyTeam } from "@/lib/notify";
import { runAgent, type IncomingFile } from "@/lib/shop/agent";
import { SHOP_PERSONA_NAME } from "@/lib/default-prompts";
import { saveExample } from "@/lib/shop/learning";
import { metaAutoSend, sendMeta } from "@/lib/shop/meta";
import { emojiOnly, handleStoryMention } from "@/lib/shop/stories";
import { logReviewEvents } from "@/lib/shop/metaReview";
import { showroomOpen } from "@/lib/shop/teamOps";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Instagram and Facebook Messenger webhook (Meta app → Webhooks → callback URL https://<app>/api/meta).
 * Variables: META_VERIFY_TOKEN, META_APP_SECRET (signature check), META_PAGE_TOKEN (to send),
 * META_AUTO_REPLY=on to send answers directly. Without it the answer goes to Telegram as a draft.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const token = process.env.META_VERIFY_TOKEN;
  if (token && url.searchParams.get("hub.mode") === "subscribe" && url.searchParams.get("hub.verify_token") === token)
    return new NextResponse(url.searchParams.get("hub.challenge") ?? "", { status: 200 });
  return NextResponse.json({ error: "forbidden" }, { status: 403 });
}

type MetaEvent = {
  sender?: { id: string };
  recipient?: { id: string };
  message?: { mid?: string; text?: string; is_echo?: boolean; app_id?: number | string; reply_to?: { mid?: string; story?: { id?: string; url?: string } }; attachments?: { type: string; payload?: { url?: string } }[] };
};

export async function POST(request: Request) {
  const secret = process.env.META_APP_SECRET;
  const raw = await request.text();
  if (!secret) return NextResponse.json({ error: "META_APP_SECRET is not set" }, { status: 503 });
  const sig = request.headers.get("x-hub-signature-256") || "";
  const expected = "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex");
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected)))
    return NextResponse.json({ error: "bad signature" }, { status: 401 });

  let body: { object?: string; entry?: { messaging?: MetaEvent[] }[] };
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "bad json" }, { status: 400 });
  }
  await logReviewEvents(body as Parameters<typeof logReviewEvents>[0]).catch((e) => console.error("[meta] review log", e));
  const channel = body.object === "instagram" ? "instagram" : "messenger";
  const events = (body.entry ?? []).flatMap((e) => e.messaging ?? []).filter((e) => e.message && !e.message.is_echo && e.sender?.id);
  // replies our team writes by hand in Instagram / Messenger (echoes not sent by this app): Deisi learns from them
  const appId = String(process.env.META_APP_ID || "1640472837550030");
  const teamEchoes = (body.entry ?? [])
    .flatMap((e) => e.messaging ?? [])
    .filter((e) => e.message?.is_echo && e.message.text && String(e.message.app_id ?? "") !== appId && e.recipient?.id);
  // answer Meta at once; the replies are made after the response
  after(async () => {
    for (const ev of teamEchoes) await learnFromTeam(channel, ev).catch((e) => console.error("[meta] team echo", e));
    for (const ev of events) {
      try {
        await handle(channel, ev);
      } catch (e) {
        console.error("[meta] event failed", e);
      }
    }
  });
  return NextResponse.json({ ok: true });
}

/**
 * A person from our team answered a client by hand (owner 05.11: Deisi learns from our Instagram / Messenger answers).
 * The answer goes into the conversation history and becomes an example for similar questions.
 */
async function learnFromTeam(channel: "instagram" | "messenger", ev: MetaEvent) {
  const session = await prisma.chatSession.findUnique({ where: { channel_externalId: { channel, externalId: ev.recipient!.id } } });
  if (!session) return;
  const text = ev.message!.text!.slice(0, 2000);
  // PM 25.12 (first real client DMs): the echo of Deisi's OWN answer arrives before that answer is saved (it is saved after the send), and its
  // app_id is not always ours on Instagram -> her answers were stored a second time as «team» and learnt as team examples. Wait for the save,
  // compare without whitespace, and a part of a long answer (sent in 950-char parts) is hers too.
  await sleep(8000);
  const norm = (t: string) => t.replace(/\s+/g, " ").trim();
  const recent = await prisma.message.findMany({ where: { sessionId: session.id }, orderBy: { createdAt: "desc" }, take: 10 });
  if (recent.some((m) => m.role === "assistant" && (m.meta as { engine?: string } | null)?.engine !== "team" && norm(m.content).includes(norm(text)))) return; // our own reply
  await prisma.message.create({ data: { sessionId: session.id, role: "assistant", content: text, meta: { engine: "team" } } });
  // PM 29.12 (HCR winners x3, India shipping): the team answered the clients in the chat itself, Deisi's ask_team questions stayed «asked» ->
  // a later reply to the old card would make Deisi write to the client again and the weekly feedback counts them as unanswered.
  const closed = await prisma.staffQuestion.updateMany({ where: { sessionId: session.id, status: "asked" }, data: { status: "answered", answer: text.slice(0, 2000), by: "команда в чате", answeredAt: new Date() } }).catch(() => ({ count: 0 }));
  if (closed.count) console.log(`[meta] team answered in the chat, questions closed ${closed.count}`);
  const question = recent
    .reverse()
    .filter((m) => m.role === "user")
    .slice(-3)
    .map((m) => m.content)
    .join("\n");
  if (question) await saveExample(question, text, `${channel}_team`, null, `${channel}:${ev.message!.mid ?? Date.now()}`);
}

const THANKS_ONLY = /^(спасибо( большое| огромное)?|спс|благодарю|ок|окей|хорошо|понятно|ясно|поняла|супер|отлично|ait[aä]h( teile)?|t[aä]nan|selge|okei|thanks|thank you|ok|okay|great|got it|kiitos)[\s!.,)❤️❣️💕💗🙏👍😊🥰🌹🫶]*$/iu;

async function teamHold(sessionId: string, messageId: string, since: Date): Promise<"go" | "team" | "newer"> {
  if (!showroomOpen()) return "go";
  const set = await prisma.setting.findUnique({ where: { key: "meta_team_pause_min" } }).catch(() => null);
  const minutes = set ? Number(set.value) : 15;
  if (!(minutes > 0) || minutes > 60) return "go";
  const lastTeam = await prisma.message.findFirst({ where: { sessionId, role: "assistant", meta: { path: ["engine"], equals: "team" }, createdAt: { gt: new Date(Date.now() - 3 * 3600_000) } }, select: { id: true } });
  if (!lastTeam) return "go";
  const key = `meta_hold:${sessionId}`;
  await prisma.setting.upsert({ where: { key }, update: { value: since.toISOString() }, create: { key, value: since.toISOString() } }).catch(() => {});
  const until = Date.now() + minutes * 60_000;
  while (Date.now() < until) {
    await sleep(20_000);
    if (await prisma.message.findFirst({ where: { sessionId, role: "assistant", createdAt: { gt: since } }, select: { id: true } })) {
      await prisma.setting.delete({ where: { key } }).catch(() => {});
      return "team"; // a person answered (the team's echo is stored ~8 s after it is sent)
    }
    if (await prisma.message.findFirst({ where: { sessionId, role: "user", id: { not: messageId }, createdAt: { gt: since } }, select: { id: true } })) return "newer"; // her next message waits and answers for both
    if (!showroomOpen()) break; // the shift ended: nobody will answer by hand
  }
  await prisma.setting.delete({ where: { key } }).catch(() => {});
  return "go";
}

/** The shop's own Instagram account id (recipient of Instagram DMs); kept for the start check and read once with instagram_basic. */
let igSaved = false;
async function rememberInstagramAccount(id: string) {
  if (igSaved) return;
  igSaved = true;
  await prisma.setting.upsert({ where: { key: "ig_account_id" }, update: { value: id }, create: { key: "ig_account_id", value: id } });
  if (!process.env.META_PAGE_TOKEN) return;
  const res = await fetch(`https://graph.facebook.com/v21.0/${id}?fields=id,username&access_token=${encodeURIComponent(process.env.META_PAGE_TOKEN)}`);
  console.log(`[meta] instagram account: ${res.ok ? "ok" : `HTTP ${res.status}`}`);
}

async function claimMessage(mid: string) {
  try {
    await prisma.setting.create({ data: { key: `meta_mid:${mid}`.slice(0, 190), value: new Date().toISOString() } });
  } catch {
    return false; // already taken by an earlier delivery
  }
  if (Math.random() < 0.02) {
    // forget message ids older than 7 days
    const old = new Date(Date.now() - 7 * 86400_000).toISOString();
    await prisma.setting.deleteMany({ where: { key: { startsWith: "meta_mid:" }, value: { lt: old } } }).catch(() => {});
  }
  return true;
}

// PM 09.11: clients often send 2-3 messages in a row; every webhook ran its own answer in parallel (two answers).
// Now: wait a moment for the rest of the burst, one answer at a time per conversation, and the answer covers all messages.
const busy = new Set<string>();
const carried = new Map<string, Awaited<ReturnType<typeof downloadImages>>>(); // photos of a burst message answered by a later one
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function handle(channel: "instagram" | "messenger", ev: MetaEvent) {
  const senderId = ev.sender!.id;
  if (channel === "instagram" && ev.recipient?.id) await rememberInstagramAccount(ev.recipient.id).catch((e) => console.error("[meta] ig account", e));
  const mid = ev.message!.mid ?? "";
  // Meta sometimes delivers the same message twice within seconds (05.11: two replies to one DM).
  // Claim the message id atomically: only the first delivery gets an answer.
  if (mid && !(await claimMessage(mid))) return;
  const text = (ev.message!.text ?? "").slice(0, 2000);
  // owner 06.11: a mention in a story -> notice with the story + Deisi's assessment, gift code for a good one
  const story = (ev.message!.attachments ?? []).find((a) => a.type === "story_mention" && a.payload?.url);
  if (story) return handleStoryMention(channel, senderId, story.payload!.url!, mid);
  const files = await downloadImages(ev.message!.attachments ?? []);
  if (!text && !files.length) return;

  let session = await prisma.chatSession.findUnique({ where: { channel_externalId: { channel, externalId: senderId } } });
  if (!session)
    session = await prisma.chatSession.create({
      data: { channel, externalId: senderId, title: (text || "Photo").slice(0, 40), model: "claude", temperature: 0.5, topP: 1 },
    });
  if (mid && (await prisma.message.findFirst({ where: { sessionId: session.id, meta: { path: ["mid"], equals: mid } } }))) return;
  const storyItems = ev.message!.reply_to?.story ? await storyProducts(ev.message!.reply_to.story.id) : null;
  const mine = await prisma.message.create({
    data: {
      sessionId: session.id,
      role: "user",
      content: text,
      meta: { mid, ...(ev.message!.reply_to?.story ? { storyReply: true } : {}), ...(storyItems ? { storyItems } : {}) },
      ...(files.length ? { attachments: files.map((f) => ({ name: f.name, type: f.type })) } : {}),
    },
  });
  if (files.length) {   // owner 20.11: keep the files for the inbox (only names were saved)
    const saved = await Promise.all(files.map((f) => prisma.messageFile.create({ data: { messageId: mine.id, name: f.name, type: f.type, data: Buffer.from(f.data, "base64") }, select: { id: true } }).catch(() => null)));
    await prisma.message.update({ where: { id: mine.id }, data: { attachments: files.map((f, k) => ({ name: f.name, type: f.type, fileId: saved[k]?.id ?? null })) } }).catch(() => {});
  }

  // «❤️», «🙏» only: saved, no answer (the studio's rule)
  if (!files.length && emojiOnly(text)) {
    await prisma.chatSession.update({ where: { id: session.id }, data: { updatedAt: new Date() } });
    return;
  }
  // the client sees «typing…» while Deisi checks the catalog (answers take 10-30 s)
  if (metaAutoSend()) void senderAction(senderId, "typing_on");
  await sleep(4000);
  const later = await prisma.message.findMany({ where: { sessionId: session.id, role: "user", createdAt: { gt: mine.createdAt } }, select: { content: true, attachments: true, meta: true } });
  const answeredLater = later.some((m) => {
    const meta = (m.meta ?? {}) as { storyMention?: boolean; internal?: boolean };
    const hasFiles = Array.isArray(m.attachments) && m.attachments.length > 0;
    return !meta.storyMention && !meta.internal && (hasFiles || !emojiOnly(m.content)); // «❤️» alone gets no answer, so it must not swallow this one
  });
  if (answeredLater) {
    if (files.length) carried.set(session.id, [...(carried.get(session.id) ?? []), ...files]);
    return; // a later message of the same burst answers everything
  }
  for (let i = 0; busy.has(session.id) && i < 120; i++) await sleep(1000);
  // PM 27.12 (IG cmy5plb8: text + photos + the SAME text again + a screenshot in 1 min -> 4 answers, «name and e-mail?» asked 3 times):
  // (1) after waiting for the answer in progress, a newer message of the burst answers everything; (2) a text she already sent in the last
  // 15 min that got an answer is a resend - no new answer for it (photos of it are carried to the next answer).
  const newer = await prisma.message.findFirst({ where: { sessionId: session.id, role: "user", createdAt: { gt: mine.createdAt } }, select: { content: true, attachments: true, meta: true } });
  if (newer && !((newer.meta ?? {}) as { storyMention?: boolean }).storyMention && ((Array.isArray(newer.attachments) && newer.attachments.length > 0) || !emojiOnly(newer.content))) {
    if (files.length) carried.set(session.id, [...(carried.get(session.id) ?? []), ...files]);
    return;
  }
  if (!files.length && text.trim().length >= 20) {
    const same = await prisma.message.findFirst({ where: { sessionId: session.id, role: "user", id: { not: mine.id }, content: text, createdAt: { gt: new Date(Date.now() - 15 * 60000) } }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
    if (same && (await prisma.message.findFirst({ where: { sessionId: session.id, role: "assistant", createdAt: { gt: same.createdAt, lt: mine.createdAt } }, select: { id: true } }))) {
      console.log("[meta] resent text, already answered - no new answer");
      return;
    }
  }
  // Owner 28.12 (Yuliia: «поставь Дейзи паузу на ответ в Инстаграм, чтобы когда мы на смене, мы имели возможность продолжить переписку …
  // 15 минут достаточно»; the studio's rule since 18.11): a chat where a person of the team wrote in the last 3 h, during showroom hours ->
  // Deisi waits (Setting meta_team_pause_min, default 15; 0 = off). The team answers -> she stays silent; nobody answers -> she answers.
  const held = await teamHold(session.id, mine.id, mine.createdAt);
  // PM 30.12 (IG #1972: the team wrote «компенсация отправлена», the client «Спасибо», Deisi answered it 15 min later and the team was still
  // talking): a bare thanks / ok to a TEAM message in a chat the team leads needs no answer from Deisi.
  if (held === "go" && !files.length && THANKS_ONLY.test(text.trim())) {
    const prev = await prisma.message.findFirst({ where: { sessionId: session.id, role: "assistant", createdAt: { lt: mine.createdAt } }, orderBy: { createdAt: "desc" }, select: { meta: true, createdAt: true } });
    if ((prev?.meta as { engine?: string } | null)?.engine === "team" && Date.now() - prev!.createdAt.getTime() < 6 * 3600_000) {
      console.log("[meta] thanks to the team - no answer");
      return;
    }
  }
  if (held !== "go") {
    if (files.length && held === "newer") carried.set(session.id, [...(carried.get(session.id) ?? []), ...files]);
    console.log(`[meta] team pause: ${held}`);
    return;
  }
  busy.add(session.id);
  try {
    const all = [...(carried.get(session.id) ?? []), ...files];
    carried.delete(session.id);
    await answer(channel, session, senderId, text, all);
  } finally {
    busy.delete(session.id);
  }
}

async function answer(
  channel: "instagram" | "messenger",
  session: NonNullable<Awaited<ReturnType<typeof prisma.chatSession.findUnique>>>,
  senderId: string,
  text: string,
  files: Awaited<ReturnType<typeof downloadImages>>,
) {
  // already answered (the previous answer was written after this message)? - nothing to do
  const lastMsg = await prisma.message.findFirst({ where: { sessionId: session.id }, orderBy: { createdAt: "desc" }, select: { role: true } });
  if (lastMsg?.role !== "user") return;
  const startedAt = new Date();
  const persona = await prisma.systemPrompt.findUnique({ where: { name: SHOP_PERSONA_NAME } });
  const reply = await runAgent({ ...session, systemPrompt: persona ? { name: persona.name, content: persona.content } : null }, files);
  // spam: no answer at all (owner 06.11: spam goes to its own inbox section)
  if (reply.meta.skip || /^SKIP\b/.test(reply.text.trim())) {
    await prisma.message.create({ data: { sessionId: session.id, role: "assistant", content: "SKIP", createdAt: startedAt, meta: { ...reply.meta, sent: false } } });
    return;
  }
  const auto = metaAutoSend() && reply.meta.engine === "claude";
  let sent = false;
  if (auto) sent = await sendMeta(senderId, reply.text);
  await prisma.message.create({
    data: { sessionId: session.id, role: "assistant", content: reply.text, createdAt: startedAt, meta: { ...reply.meta, sent, draft: !sent } },
  });
  await prisma.chatSession.update({ where: { id: session.id }, data: { updatedAt: new Date() } });
  if (!sent)
    await notifyTeam(`💬 ${channel === "instagram" ? "Instagram" : "Messenger"} · черновик ответа (не отправлен)\nКлиент: ${text.slice(0, 400)}\n\nДейси: ${reply.text.slice(0, 1500)}`);
}

async function senderAction(recipientId: string, action: "typing_on" | "mark_seen") {
  await fetch(`https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(process.env.META_PAGE_TOKEN!)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ recipient: { id: recipientId }, sender_action: action }),
  }).catch(() => null);
}

async function downloadImages(atts: { type: string; payload?: { url?: string } }[]): Promise<IncomingFile[]> {
  const out: IncomingFile[] = [];
  for (const a of atts.slice(0, 2)) {
    if (a.type !== "image" || !a.payload?.url) continue;
    try {
      const res = await fetch(a.payload.url);
      const type = (res.headers.get("content-type") || "image/jpeg").split(";")[0];
      const buf = Buffer.from(await res.arrayBuffer());
      if (res.ok && buf.length < 5 * 1024 * 1024 && /^image\/(jpeg|png|gif|webp)$/.test(type))
        out.push({ name: "photo", type, data: buf.toString("base64") });
    } catch (e) {
      console.error("[meta] image download failed", e);
    }
  }
  return out;
}
