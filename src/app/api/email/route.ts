import { mailSafe } from "@/lib/shop/mailSafe";
import { withSeason } from "@/lib/shop/seasonGreeting";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { parseFiles } from "@/lib/files";
import { runAgent } from "@/lib/shop/agent";
import { SHOP_PERSONA_NAME } from "@/lib/default-prompts";
import { notifyTeam, notifyTeamId } from "@/lib/notify";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Gmail bridge (integrations/gmail-bridge.gs) posts each new customer e-mail here and gets back a reply text.
 * The script saves it as a Gmail DRAFT by default, so a person reviews and sends it.
 * Auth: header "Authorization: Bearer <EMAIL_BRIDGE_TOKEN>".
 */
export async function POST(request: Request) {
  const token = process.env.EMAIL_BRIDGE_TOKEN;
  if (!token) return NextResponse.json({ error: "EMAIL_BRIDGE_TOKEN is not set" }, { status: 503 });
  if (request.headers.get("authorization") !== `Bearer ${token}`) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  try {
    const b = await request.json().catch(() => ({}));
    // the script reports how it unsubscribed (one-click / mailto / link / none)
    if (b.op === "unsub") return NextResponse.json(await unsubResult(String(b.threadId || ""), String(b.method || "none")));
    // the team answered the client straight from Gmail (Юлия 11.11: Deisi kept the chat as «ждёт человека» and sent reminders)
    if (b.op === "replied") return NextResponse.json(await teamReplied(String(b.threadId || ""), String(b.messageId || ""), String(b.text || "")));
    // owner 20.11: e-mails the shop sends itself (answers to web-chat clients who left the site) - the script sends them and acks
    if (b.op === "outbox") {
      const rows = await prisma.setting.findMany({ where: { key: { startsWith: "outbox:" } }, take: 20, orderBy: { updatedAt: "asc" } });
      return NextResponse.json({ mails: rows.map((r) => { const m = JSON.parse(r.value); return { id: r.key.slice(7), ...m, text: mailSafe(withSeason(String(m.text || ""))), subject: mailSafe(String(m.subject || ""), true) }; }) });
    }
    // owner 27.11 («Дейси не видит черновики в Gmail»): the bridge reports reply drafts, deletes the ones the team asked to drop
    if (b.op === "drafts") { const { syncDrafts } = await import("@/lib/shop/gmailDrafts"); return NextResponse.json(await syncDrafts(b.drafts)); }
    if (b.op === "drafts_dropped") { const { draftsDropped } = await import("@/lib/shop/gmailDrafts"); return NextResponse.json(await draftsDropped(b.ids, b.failed)); }
    if (b.op === "outbox_done") {
      const ids: string[] = Array.isArray(b.ids) ? b.ids.map(String) : [];
      for (const id of ids) {
        const row = await prisma.setting.findUnique({ where: { key: `outbox:${id}` } });
        if (!row) continue;
        await prisma.setting.delete({ where: { key: row.key } });
      }
      return NextResponse.json({ ok: true });
    }
    const threadId = String(b.threadId || "").slice(0, 100);
    const from = String(b.from || "").toLowerCase();
    const fromEmail = (from.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/) || [""])[0];
    const subject = String(b.subject || "").slice(0, 300);
    const text = cleanBody(String(b.text || "")).slice(0, 8000);
    if (!threadId || !fromEmail) return NextResponse.json({ error: "threadId and from are required" }, { status: 400 });

    // cheap filters first: newsletters, robots, our own mail
    const own = (process.env.SHOP_EMAIL || "info@deesse.ee").toLowerCase();
    // mass mail (owner 06.11: «обучи Дейси самостоятельно отписываться от рассылок»): unsubscribe, except the domains we keep
    if (b.listUnsubscribe) {
      // kept: our services, suppliers, carriers, and anyone we wrote to ourselves (a supplier we order from)
      if (b.weWroteTo || (await keepNewsletter(fromEmail))) return NextResponse.json({ action: "skip", category: "newsletter_kept" });
      await prisma.chatSession.upsert({
        where: { channel_externalId: { channel: "email", externalId: threadId } },
        update: { topic: "spam", updatedAt: new Date() },
        create: {
          channel: "email", externalId: threadId, title: subject || "(рассылка)", model: "claude", temperature: 0.4, topP: 1, topic: "spam",
          customerEmail: fromEmail, customerName: String(b.fromName || "").slice(0, 80) || null,
          messages: { create: [
            { role: "user", content: `Subject: ${subject}\nFrom: ${b.fromName ? `${b.fromName} ` : ""}<${fromEmail}>\n\n${text.slice(0, 1500)}` },
            { role: "assistant", content: "SKIP", meta: { skip: { category: "newsletter", reason: "рассылка: Дейси отписывается" } } },
          ] },
        },
      });
      return NextResponse.json({ action: "unsubscribe", category: "newsletter" });
    }
    const robot = /(^|[._-])(no-?reply|mailer-daemon|postmaster|notifications?|bounce)/.test(fromEmail.split("@")[0]);
    // invoices from robots (no-reply-invoice@…) go to the accountant without asking Deisi
    if (robot && INVOICE_RE.test(`${subject} ${(b.attachmentNames ?? []).join(" ")}`)) return NextResponse.json(await invoice(b, fromEmail, subject, ""));
    if (robot || fromEmail === own) return NextResponse.json({ action: "skip", category: "notification" });

    const files = parseFiles(Array.isArray(b.attachments) ? b.attachments.slice(0, 3) : []);
    const okFiles = typeof files === "string" ? [] : files;

    let session = await prisma.chatSession.findUnique({ where: { channel_externalId: { channel: "email", externalId: threadId } } });
    if (!session)
      session = await prisma.chatSession.create({
        data: {
          channel: "email",
          externalId: threadId,
          title: subject || "(no subject)",
          model: "claude",
          temperature: 0.4,
          topP: 1,
          customerEmail: fromEmail,
          customerName: String(b.fromName || "").slice(0, 80) || null,
        },
      });
    const messageId = String(b.messageId || "");
    // the same Gmail message again (script retry): return the reply made last time
    if (messageId) {
      const seen = await prisma.message.findFirst({ where: { sessionId: session.id, role: "user", meta: { path: ["gmailMessageId"], equals: messageId } } });
      if (seen) {
        const answer = await prisma.message.findFirst({ where: { sessionId: session.id, role: "assistant", createdAt: { gte: seen.createdAt } }, orderBy: { createdAt: "asc" } });
        if (answer) return NextResponse.json(answer.content === "SKIP" ? { action: "skip", category: "seen" } : { action: "draft", text: mailSafe(answer.content) });
      }
    }

    // PM 10.12 (#1960): a client answered OUR letter sent from Gmail outside Deisi's chat («I'm taking the blue seamless version»);
    // the quoted letter was cut, so Deisi guessed the item / shade / price in the draft. New chat -> keep our quoted letter as context.
    const hadAnswer = await prisma.message.count({ where: { sessionId: session.id, role: "assistant" } });
    const quote = hadAnswer ? "" : ourQuotedLetter(String(b.text || ""));
    // PM 21.12 (cmxxh6wsn): the client answered our Gmail letter «… kaitsed» with «I'd buy that last pair», the thread had no quote, and Deisi
    // told the team «модель не знаю» - while the same e-mail had asked about that exact item in the site chat 3 h before. A NEW e-mail chat
    // without our quoted letter gets the client's other chats of the last 14 days (same e-mail) as context.
    const earlier = hadAnswer || quote ? "" : await otherChatsOf(fromEmail, session.id);
    await prisma.message.create({
      data: {
        sessionId: session.id,
        role: "user",
        content: `Subject: ${subject}\nFrom: ${b.fromName ? `${b.fromName} ` : ""}<${fromEmail}>\n\n${text}${quote ? `\n\n[Our earlier letter that the client quoted - context only, written by our team:]\n${quote}` : ""}${earlier ? `\n\n[The same client's other recent chats with us (same e-mail) - context only, the item she means may be here:]\n${earlier}` : ""}`,
        meta: { gmailMessageId: messageId },
        ...(okFiles.length ? { attachments: okFiles.map((f) => ({ name: f.name, type: f.type, size: f.size })) } : {}),
      },
    });

    const persona = await prisma.systemPrompt.findUnique({ where: { name: SHOP_PERSONA_NAME } });
    const reply = await runAgent({ ...session, systemPrompt: persona ? { name: persona.name, content: persona.content } : null }, okFiles);
    // PM 26.12 (#2059, 18:04): Deisi's answer failed, the mail got no draft AND no open request - so no reminder and not in the shift list.
    // A failed answer is now an open request with a card; nothing is stored as if we had answered.
    const offline = reply.meta.engine !== "claude" && !reply.meta.skip;
    await prisma.message.create({ data: { sessionId: session.id, role: "assistant", content: offline ? "SKIP" : reply.text, meta: reply.meta } });
    await prisma.chatSession.update({ where: { id: session.id }, data: { updatedAt: new Date(), ...(offline ? { needsHuman: true } : {}) } });
    if (offline) {
      await failedAnswer(session.id, `${b.fromName || ""} <${fromEmail}>`.trim(), subject, text);
      return NextResponse.json({ action: "skip", category: "assistant_offline" });
    }

    if (reply.meta.skip?.category === "invoice") return NextResponse.json(await invoice(b, fromEmail, subject, reply.meta.skip.reason));
    if (reply.meta.skip || reply.text.trim() === "SKIP") return NextResponse.json({ action: "skip", category: reply.meta.skip?.category ?? "other" });
    return NextResponse.json({ action: "draft", text: mailSafe(reply.text), handoff: Boolean(reply.meta.handoff) });
  } catch (e) {
    console.error("[email]", e);
    return NextResponse.json({ error: "failed" }, { status: 500 });
  }
}

/** Deisi could not write an answer: the letter waits for a person (card + reminders + shift list), unless a request is already open. */
async function failedAnswer(sessionId: string, contact: string, subject: string, text: string) {
  const open = await prisma.handoff.findFirst({ where: { sessionId, status: "open" } });
  if (open) return;
  const summary = `Что сделать: ответить клиенту самим из Gmail, черновика от Дейси нет. Письмо «${subject.slice(0, 100)}»: ${text.replace(/\s+/g, " ").slice(0, 500)}`;
  const h = await prisma.handoff.create({ data: { sessionId, channel: "email", reason: "other", summary, contact: contact.slice(0, 200) } });
  const id = await notifyTeamId(`🛍 Магазин DEESSE · почта\n${summary}\n👤 ${contact}`, undefined, [[{ text: "✅ Ответили / готово", callback_data: `hd:${h.id}` }]]);
  if (id) await prisma.handoff.update({ where: { id: h.id }, data: { notified: true, tgMessageId: id } });
}

async function otherChatsOf(email: string, exceptId: string): Promise<string> {
  if (!email) return "";
  const since = new Date(Date.now() - 14 * 864e5);
  const chats = await prisma.chatSession.findMany({
    where: { customerEmail: email, id: { not: exceptId }, updatedAt: { gte: since }, OR: [{ topic: null }, { topic: { not: "spam" } }] },
    orderBy: { updatedAt: "desc" }, take: 2,
    include: { messages: { orderBy: { createdAt: "desc" }, take: 8, select: { role: true, content: true, createdAt: true } } },
  }).catch(() => []);
  return chats.map((c) => `-- ${c.channel} chat ${c.updatedAt.toISOString().slice(0, 10)}:\n` + c.messages.reverse()
    .filter((m) => m.content && m.content !== "SKIP")
    .map((m) => `${m.role === "user" ? "CLIENT" : "US"}: ${m.content.replace(/\s+/g, " ").slice(0, 300)}`).join("\n")).join("\n").slice(0, 2500);
}

const INVOICE_RE = /\b(arve|invoice|счёт|счет|lasku|faktura|rechnung|arved)\b/i;

/**
 * Invoices (owner 06.11, like the studio): forwarded to the accountant (Setting invoice_to, default arved@deesse.ee)
 * only when Gmail confirmed the sender (SPF/DKIM), the sender wrote to us before and nothing looks suspicious.
 * Otherwise the team gets a Telegram notice and the e-mail stays in the inbox with the label Deisi/needs-person.
 */
async function invoice(b: { authOk?: boolean; knownSender?: boolean; fromName?: string }, fromEmail: string, subject: string, reason: string) {
  const to = (await prisma.setting.findUnique({ where: { key: "invoice_to" } }).catch(() => null))?.value?.trim() || "arved@deesse.ee";
  // PM 02.12: our own invoice sent from the accountant's address (arved@deesse.ee, «Re: Palun teha arve») got a «НЕ переслан» card
  // telling the team to forward it to that same address -> a letter from invoice_to / our own domains is not an incoming bill: no forward, no card
  const own = fromEmail.toLowerCase();
  if (own === to.toLowerCase() || /@(deesse\.ee|deessestudio\.ee)$/.test(own)) {
    console.log("[email] invoice from our own address - skipped", JSON.stringify({ from: own.split("@")[1] }));
    return { action: "skip", category: "invoice_own" };
  }
  const doubts: string[] = [];
  if (!b.authOk) doubts.push("Gmail не подтвердил отправителя");
  if (!b.knownSender) doubts.push("новый отправитель: раньше писем от него не было");
  // «ничего подозрительного нет» / «nothing suspicious» is not a doubt (PM 02.12: the negation matched «подозр»)
  const reasonPlain = reason.replace(/(ничего|нет никаких|не выглядит)\s+подозр\S*(\s+нет)?|nothing\s+(looks\s+)?suspicious|not\s+suspicious|no\s+signs?\s+of\s+phishing/gi, "");
  if (/suspicious|подозр|phish|фишинг|другой IBAN|new bank|changed bank|сменил/i.test(reasonPlain)) doubts.push(reason);
  if (!doubts.length) {
    console.log("[email] invoice forwarded", JSON.stringify({ from: fromEmail.split("@")[1], to }));
    return { action: "forward", to, category: "invoice" };
  }
  await notifyTeam(`📄 Счёт на почте info@ НЕ переслан бухгалтеру: ${b.fromName || ""} <${fromEmail}> · «${subject.slice(0, 120)}»\nПочему: ${doubts.join("; ")}.\nЕсли всё в порядке — перешлите вручную на ${to}.`);
  return { action: "handoff_mail", category: "invoice" };
}

/** Domains whose newsletters we keep: Setting keep_newsletters (comma separated) + services we need. */
const KEEP_DEFAULT = [
  // services we need (06.11: developers.facebook.com alerts were unsubscribed by mistake - Meta App Review news come there)
  "shopify.com", "shopifyemail.com", "google.com", "facebook.com", "facebookmail.com", "meta.com", "instagram.com", "railway.app", "github.com",
  "stripe.com", "wise.com", "lhv.ee", "seb.ee", "swedbank.ee", "montonio.com", "deesse.ee", "deessestudio.ee",
  // suppliers (owner 06.11: «от поставщиков вроде pleaser оставь»)
  "pleaserusa.com", "pleaser.com", "lupitpole.com", "alibaba.com", "aliexpress.com", "xpole.com", "xpole.eu",
  // carriers: notices about our parcels (owner 06.11)
  "omniva.ee", "omniva.lv", "omniva.lt", "dpd.ee", "dpd.com", "dpdgroup.com", "itella.ee", "smartpost.ee", "posti.fi", "posti.com",
  "dhl.com", "dhl.ee", "dhl.de", "fedex.com", "ups.com", "venipak.ee", "venipak.com", "unisend.ee", "gls-group.eu", "gls-group.com",
  "packeta.com", "parcelyapp.com", "17track.net", "aftership.com",
];
async function keepNewsletter(email: string) {
  const extra = (await prisma.setting.findUnique({ where: { key: "keep_newsletters" } }).catch(() => null))?.value ?? "";
  const keep = [...KEEP_DEFAULT, ...extra.split(/[\s,;]+/)].map((d) => d.trim().toLowerCase().replace(/^@/, "")).filter(Boolean);
  const dom = email.split("@")[1] ?? "";
  return keep.some((k) => email === k || dom === k || dom.endsWith(`.${k}`));
}

async function teamReplied(threadId: string, messageId: string, text: string) {
  const s = await prisma.chatSession.findUnique({ where: { channel_externalId: { channel: "email", externalId: threadId } } });
  if (!s) return { ok: false };
  if (messageId) {
    const seen = await prisma.message.findFirst({ where: { sessionId: s.id, meta: { path: ["gmailMessageId"], equals: messageId } } });
    if (seen) return { ok: true, seen: true };
  }
  await prisma.message.create({
    data: { sessionId: s.id, role: "assistant", content: cleanBody(text).slice(0, 4000) || "(ответ отправлен из Gmail)", meta: { engine: "team", by: "team", via: "gmail", gmailMessageId: messageId } },
  });
  const { closeWaiting } = await import("@/lib/shop/teamOps");
  const closed = await closeWaiting(s.id, "Gmail");
  // growth 29.11 (#1921, 28.11): the team answered in Gmail «Black Shoe Stockings Latex have pole grip and built-in knee pads» after Deisi
  // could not confirm it - such product facts were learnt only from ask_team answers. Now a team Gmail reply teaches them too (best effort).
  try {
    const lastClient = await prisma.message.findFirst({ where: { sessionId: s.id, role: "user" }, orderBy: { createdAt: "desc" }, select: { content: true } });
    if (lastClient?.content) {
      const { learnProductFact } = await import("@/lib/shop/productFacts");
      learnProductFact(`The client's e-mail: ${lastClient.content.slice(0, 2500)}`, cleanBody(text), s.id).catch(() => {});
    }
  } catch {}
  return { ok: true, closed };
}

async function unsubResult(threadId: string, method: string) {
  const s = await prisma.chatSession.findUnique({ where: { channel_externalId: { channel: "email", externalId: threadId } } });
  if (!s) return { ok: false };
  const label = method === "none" ? "⚠️ не получилось отписаться автоматически (нет ссылки) — отпишитесь вручную" : `✅ Дейси отписалась от рассылки (${method})`;
  await prisma.message.create({ data: { sessionId: s.id, role: "assistant", content: label, meta: { engine: "claude", unsubscribed: method, skip: { category: "newsletter", reason: label } } } });
  return { ok: true };
}

/** Our own earlier letter quoted under the client's reply (attribution line names DEESSE / our address), max 2000 chars. */
function ourQuotedLetter(raw: string) {
  const t = raw.replace(/\r/g, "");
  const m = t.match(/\n([^\n]{0,200}(?:deesse|info@deesse\.ee)[^\n]{0,120}(?:wrote|a écrit|kirjutas|kirjoitti|написал\(а\)|написала|написал|пишет|schrieb|escribió|rakstīja|ha scritto)[^\n]{0,10}:?)[ \t]*\n/i);
  if (!m || m.index === undefined) return "";
  const rest = t.slice(m.index + m[0].length).split("\n");
  const lines: string[] = [];
  for (const l of rest) {
    if (/^>/.test(l)) lines.push(l.replace(/^>+ ?/, ""));
    else if (lines.length && l.trim()) break;
  }
  return lines.filter((l) => !/^>/.test(l)).join("\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, 2000);
}

/** Keeps only the newest part of an e-mail (cuts quoted history and long signatures). */
function cleanBody(text: string) {
  const cut = text.replace(/\r/g, "").search(/\n(On .{5,120} wrote:|-----Original Message-----|_{8,}\n|From: .+\nSent: |Kirjutas .{3,80}:|\d{1,2}\.\d{1,2}\.\d{2,4}.{0,60}(kirjutas|пишет|wrote)|.{0,160}(написал\(а\)|написала|написал|пишет):[ \t]*\n|[^\n]{0,60}\d[^\n]{0,120}<[^\s<>@]+@[^\s<>]+>:[ \t]*(?:\n|$))/i);   // PM 12.12: Gmail RU «Пт, 11 дек. … <info@deesse.ee>:»
  text = text.replace(/\r/g, "");
  const body = (cut > 20 ? text.slice(0, cut) : text).split("\n").filter((l) => !/^>/.test(l)).join("\n");
  return body.replace(/\n{3,}/g, "\n\n").trim();
}
