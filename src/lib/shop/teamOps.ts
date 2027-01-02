/**
 * Team routines in Telegram (owner 06.11, the studio's ones adapted to the shop):
 *  - shift list every day except Sunday at 15:00 Tallinn: who waits for a person, follow-up drafts, collaborations,
 *    paid orders to ship, Deisi's orders waiting for payment, team tasks;
 *  - reminders while the showroom is open: a client waits for a person 60+ min (at most 2 reminders);
 *  - evening summary at 21:00: what happened today.
 */
import { prisma } from "@/lib/prisma";
import { notifyTeam, notifyTeamId, telegramTarget, tg } from "@/lib/notify";
import { admin, adminReady, recentDrafts } from "./shopify";
import { weeklyTeamFeedback } from "./teamFeedback";
import { sameTopic } from "./tools";

const CHANNEL_RU: Record<string, string> = { web: "сайт", instagram: "Instagram", messenger: "Messenger", email: "почта" };

/** Showroom Tatari 64 opening hours (deesse.ee/pages/contact, 06.11): [open, close] in Tallinn time; Sunday by appointment. */
const SHOWROOM: Record<number, [number, number] | null> = { 0: null, 1: [15, 19], 2: [16, 19], 3: [15, 19], 4: [16, 19], 5: [13, 17], 6: [14, 17] };

function tallinn() {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Tallinn", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return { dow, hour: Number(get("hour")), minute: Number(get("minute")), date: `${get("year")}-${get("month")}-${get("day")}` };
}
const LOST_HOLD_ACK = /^(спасибо|спс|благодарю|ок|окей|хорошо|понятно|ясно|поняла|супер|отлично|ait[aä]h|t[aä]nan|selge|okei|thanks|thank you|ok|okay|great|got it|kiitos)[\s!.,)❤️❣️💕💗🙏👍😊🥰🌹🫶]*$/iu;
/** A team pause (api/meta teamHold) that outlived its time: the server restarted while Deisi was waiting, so nobody answered. One card to the team. */
async function lostHolds() {
  const rows = await prisma.setting.findMany({ where: { key: { startsWith: "meta_hold:" } }, take: 20 });
  for (const row of rows) {
    const since = new Date(row.value);
    if (!(Date.now() - since.getTime() > 25 * 60_000)) continue;
    await prisma.setting.delete({ where: { key: row.key } }).catch(() => {});
    const sessionId = row.key.slice("meta_hold:".length);
    if (await prisma.message.findFirst({ where: { sessionId, role: "assistant", createdAt: { gt: since } }, select: { id: true } })) continue;
    // PM 29.12 (IG #1972, 18:05 Tallinn: «⏰ Клиентка ждёт ответа» for her «Спасибо» after the team's answer): a thanks / ok needs no answer - no card
    const last = await prisma.message.findFirst({ where: { sessionId, role: "user" }, orderBy: { createdAt: "desc" }, select: { content: true, attachments: true } });
    if (last && !(Array.isArray(last.attachments) && last.attachments.length) && LOST_HOLD_ACK.test(last.content.trim())) { console.log("[meta-hold] lost hold on a thanks - no card"); continue; }
    const session = await prisma.chatSession.findUnique({ where: { id: sessionId }, select: { channel: true, title: true } });
    await notifyTeam(`⏰ Клиентка ждёт ответа в ${session?.channel === "messenger" ? "Messenger" : "Instagram"} с ${since.toLocaleTimeString("ru-RU", { timeZone: "Europe/Tallinn", hour: "2-digit", minute: "2-digit" })} — ответьте ей, пожалуйста.${process.env.APP_URL ? `\n${process.env.APP_URL}/inbox?chat=${sessionId}` : ""}`);
    console.log("[meta-hold] lost hold reported");
  }
}
export function showroomOpen() {
  const t = tallinn();
  const h = SHOWROOM[t.dow];
  return Boolean(h && t.hour >= h[0] && t.hour < h[1]);
}
function dayStart() {
  const now = new Date();
  const local = new Date(now.toLocaleString("en-US", { timeZone: "Europe/Tallinn" }));
  const off = local.getTime() - now.getTime();
  local.setHours(0, 0, 0, 0);
  return new Date(local.getTime() - off);
}
const ago = (d: Date) => {
  const m = Math.round((Date.now() - d.getTime()) / 60000);
  return m < 60 ? `${m} мин` : m < 48 * 60 ? `${Math.round(m / 60)} ч` : `${Math.round(m / 1440)} дн`;
};
const who = (s: { customerName: string | null; customerEmail: string | null; title: string } | null) => (s ? s.customerName || s.customerEmail || s.title.slice(0, 40) : "клиент");

/**
 * A client got an answer / the question is closed: open handoffs of the conversation are done, «ждёт человека» is cleared,
 * tasks tied to the conversation are done (Юлия 11.11: «Закрой запрос» -> Deisi had no way to close it).
 */
export async function closeWaiting(sessionId: string, by: string): Promise<{ handoffs: number; tasks: number }> {
  // owner 27.12: this chat's request was folded into the client's request in another channel (cases.ts) -> an answer here answers that one too
  const link = await prisma.setting.findUnique({ where: { key: `case:${sessionId}` } }).catch(() => null);
  if (link) {
    await prisma.setting.delete({ where: { key: link.key } }).catch(() => null);
    if (Date.now() - link.updatedAt.getTime() < 14 * 864e5) await closeWaiting(link.value, by);
  }
  const h = await prisma.handoff.updateMany({ where: { sessionId, status: "open" }, data: { status: "done" } });
  const t = await prisma.teamTask.updateMany({ where: { sessionId, status: "open" }, data: { status: "done", doneAt: new Date(), doneBy: by } });
  await prisma.chatSession.update({ where: { id: sessionId }, data: { needsHuman: false, reviewedAt: new Date() } }).catch(() => null);
  return { handoffs: h.count, tasks: t.count };
}

/** Orders the team agreed to hold (Юлия 11.11: «#1845 … ожидаем поставку, с клиентом согласовано»): Setting order_wait:<#name> = note. */
const HOLD = "order_wait:";
export async function orderHolds() {
  const rows = await prisma.setting.findMany({ where: { key: { startsWith: HOLD } } }).catch(() => []);
  return Object.fromEntries(rows.map((r) => [r.key.slice(HOLD.length), r.value]));
}
export async function setOrderHold(order: string, note: string | null) {
  const name = `#${order.replace(/[^0-9A-Za-z-]/g, "")}`;
  if (!note) {
    await prisma.setting.deleteMany({ where: { key: HOLD + name } });
    return { ok: true, order: name, hold: null };
  }
  await prisma.setting.upsert({ where: { key: HOLD + name }, update: { value: note.slice(0, 200) }, create: { key: HOLD + name, value: note.slice(0, 200) } });
  return { ok: true, order: name, hold: note.slice(0, 200) };
}

/**
 * Payment watcher (Юлия 11.11: «сообщи когда он будет оплачен» -> Deisi could only check when asked).
 * Every tick: draft orders that were open and are now completed -> one line in the team chat. State: Setting draft_watch = {id: name}.
 */
export async function watchDraftPayments() {
  if (!adminReady()) return 0;
  const row = await prisma.setting.findUnique({ where: { key: "draft_watch" } }).catch(() => null);
  const first = !row;
  let known: Record<string, string> = {};
  try { known = JSON.parse(row?.value || "{}"); } catch { known = {}; }
  const drafts = await recentDrafts();
  const next: Record<string, string> = {};
  let told = 0;
  for (const d of drafts) {
    const fresh = Date.now() - new Date(d.createdAt).getTime() < 45 * 86400_000;
    if (d.status !== "COMPLETED") {
      if (fresh) next[d.id] = d.name;
      continue;
    }
    if (!known[d.id] || first) continue; // was never seen open (or the first run): nothing to announce
    const paid = d.order?.displayFinancialStatus ?? "";
    const sum = `${Number(d.totalPriceSet.shopMoney.amount).toFixed(2)} €`;
    const whoIs = d.customer?.displayName || d.email || "клиент";
    await notifyTeam(
      /PAID|PARTIALLY_PAID|AUTHORIZED/.test(paid)
        ? `💶 Оплачено: ${whoIs} · ${sum} · счёт ${d.name} стал заказом ${d.order?.name ?? ""}. Можно собирать.`
        : `🧾 Счёт ${d.name} (${whoIs}, ${sum}) оформлен как заказ ${d.order?.name ?? ""}, оплата: ${paid || "не отмечена"}.`,
    );
    told++;
    // PM 12.11: the invoice is paid -> the open "check the payment of ..." tasks about this client are done (the shift list kept showing one)
    if (/PAID|PARTIALLY_PAID|AUTHORIZED/.test(paid)) {
      const keys = [d.name, d.email, ...(d.customer?.displayName || "").split(/\s+/)].map((k) => String(k || "").toLowerCase()).filter((k) => k.length >= 4);
      const open = await prisma.teamTask.findMany({ where: { status: "open" } }).catch(() => []);
      for (const t of open) {
        const text = t.text.toLowerCase();
        if (/оплат|счёт|счет|invoice|payment/.test(text) && keys.some((k) => text.includes(k)))
          await prisma.teamTask.update({ where: { id: t.id }, data: { status: "done", doneAt: new Date(), doneBy: "Дейси (оплата пришла)" } }).catch(() => null);
      }
    }
  }
  // a draft that left the 50 newest keeps being watched only while it is in the list; that is enough for open invoices
  const value = JSON.stringify(next);
  if (first || value !== row?.value) await prisma.setting.upsert({ where: { key: "draft_watch" }, update: { value }, create: { key: "draft_watch", value } });
  return told;
}

async function paidToShip() {
  if (!adminReady()) return [] as string[];
  try {
    const d = await admin<{ orders: { nodes: { name: string; createdAt: string; shippingLine: { title: string } | null; customer: { displayName: string } | null }[] } }>(
      `{ orders(first: 25, sortKey: CREATED_AT, query: "financial_status:paid fulfillment_status:unfulfilled status:open") { nodes { name createdAt shippingLine { title } customer { displayName } } } }`,
    );
    return d.orders.nodes.map((o) => `${o.name} · ${o.customer?.displayName ?? ""} · ${o.shippingLine?.title ?? "без доставки"} · с ${o.createdAt.slice(8, 10)}.${o.createdAt.slice(5, 7)}`);
  } catch (e) {
    console.error("[shift] orders", e);
    return [];
  }
}

async function deisiUnpaid() {
  if (!adminReady()) return [] as string[];
  try {
    const d = await admin<{ draftOrders: { nodes: { name: string; createdAt: string; email: string | null; totalPriceSet: { shopMoney: { amount: string } } }[] } }>(
      `{ draftOrders(first: 20, sortKey: UPDATED_AT, reverse: true, query: "status:open tag:deisi") { nodes { name createdAt email totalPriceSet { shopMoney { amount } } } } }`,
    );
    return d.draftOrders.nodes
      .filter((o) => Date.now() - new Date(o.createdAt).getTime() > 20 * 3600_000)
      .map((o) => `${o.name} · ${o.email ?? ""} · ${Number(o.totalPriceSet.shopMoney.amount).toFixed(2)} € · ждёт оплаты ${ago(new Date(o.createdAt))}`);
  } catch (e) {
    console.error("[shift] drafts", e);
    return [];
  }
}

/** The shift list (15:00 Mon-Sat). */
export async function shiftList() {
  const [handoffs, drafts, collabs, tasks, ship, unpaid] = await Promise.all([
    prisma.handoff.findMany({ where: { status: "open" }, orderBy: { createdAt: "asc" }, include: { session: { select: { customerName: true, customerEmail: true, title: true, channel: true, topic: true } } } }),
    prisma.followUp.findMany({ where: { status: { in: ["draft", "failed"] } }, include: { session: { select: { customerName: true, customerEmail: true, title: true } } } }),
    prisma.chatSession.findMany({ where: { topic: "collab", reviewedAt: null, createdAt: { gte: new Date(Date.now() - 10 * 86400e3) } }, select: { customerName: true, customerEmail: true, title: true, channel: true, _count: { select: { messages: { where: { role: "user" } } } } } }),
    prisma.teamTask.findMany({ where: { status: "open" }, orderBy: { createdAt: "asc" } }),
    paidToShip(),
    deisiUnpaid(),
  ]);
  // PM 21.11 (Юлия: «заявка Elina Lehtsalu, её ещё никто не открыл - что ты имеешь ввиду?»): Arina had answered the collaboration from Gmail,
  // but skipped (collab) threads are not watched for our replies, so reviewedAt stayed empty and the line came back every shift.
  // A collaborator who wrote again = we answered her; only a first, unanswered offer of the last 10 days is listed.
  collabs.splice(0, collabs.length, ...collabs.filter((c) => c._count.messages <= 1));
  const seenSession = new Set<string>();
  const people = handoffs
    .filter((h) => h.session?.topic == null)
    .filter((h) => (h.sessionId ? !seenSession.has(h.sessionId) && Boolean(seenSession.add(h.sessionId)) : true))
    .sort((a, b) => Number(/^🔴/.test(b.summary)) - Number(/^🔴/.test(a.summary)));
  const holds = await orderHolds();
  const held = ship.filter((s) => holds[s.split(" · ")[0]]);
  ship.splice(0, ship.length, ...ship.filter((s) => !holds[s.split(" · ")[0]]));
  const lines: string[] = [];
  if (people.length) lines.push("🙋 Ждут ответа человека:\n" + people.map((h, i) => `${String.fromCharCode(65 + (i % 26))}. ${/^🔴/.test(h.summary) ? "🔴 СРОЧНО · " : ""}${who(h.session)} · ${CHANNEL_RU[h.channel] ?? h.channel} · ждёт ${ago(h.createdAt)}\n  ${h.summary.replace(/^🔴\s*/, "").slice(0, 160)}`).join("\n"));
  if (ship.length) lines.push("📦 Оплачены, отправить:\n" + ship.map((s) => `• ${s}`).join("\n"));
  if (held.length) lines.push("⏳ Ждут поставку / согласовано с клиентом:\n" + held.map((s) => `• ${s} — ${holds[s.split(" · ")[0]]}`).join("\n"));
  // PM 21.12: the 21.12 shift list showed two Sunday 20.12 visit tasks as «хочет сегодня (воскресенье)» - a «сегодня / завтра» of an older task
  // is now written as its real date, with a hint to check that it is still current.
  const tlnYmd = (d: Date) => d.toLocaleDateString("sv-SE", { timeZone: "Europe/Tallinn" });
  const dm = (d: Date) => d.toLocaleDateString("ru-RU", { timeZone: "Europe/Tallinn", day: "2-digit", month: "2-digit" });
  const taskText = (t: { text: string; createdAt: Date }) => {
    const c = new Date(t.createdAt);
    if (tlnYmd(c) === tlnYmd(new Date()) || !/(^|[^а-яё])(сегодня|завтра)(?![а-яё])/i.test(t.text)) return t.text;
    const next = new Date(c.getTime() + 86400e3);
    const txt = t.text.replace(/(^|[^а-яё])сегодня(?![а-яё])/gi, `$1${dm(c)}`).replace(/(^|[^а-яё])завтра(?![а-яё])/gi, `$1${dm(next)}`);
    const past = /(^|[^а-яё])сегодня(?![а-яё])/i.test(t.text) || tlnYmd(next) < tlnYmd(new Date());
    return past ? `⌛ ${txt} — дата прошла? уточните, актуально ли` : txt;
  };
  if (tasks.length) lines.push("📝 Задачи:\n" + tasks.map((t, i) => `${i + 1}. ${taskText(t)}${t.by ? ` (${t.by})` : ""} · открыта ${ago(t.createdAt)} назад`).join("\n") );
  if (drafts.length) lines.push("🔁 Фоллоу-апы, отправьте сами:\n" + drafts.map((f) => `• ${who(f.session)}: ${f.text.slice(0, 100)}`).join("\n"));
  if (unpaid.length) lines.push("🧾 Заказы Дейси не оплачены:\n" + unpaid.map((s) => `• ${s}`).join("\n"));
  // PM 15.12: a partner we already talk to wrote at night «our trainer comes tomorrow, until when can she come?» - the silent 05:39 card was the
  // only trace and the 21.11 rule above kept it out of the list. Letters of the last 24 h are listed once, with what they ask.
  const again = await prisma.message.findMany({
    where: { role: "assistant", createdAt: { gte: new Date(Date.now() - 24 * 3600_000) }, meta: { path: ["skip", "category"], equals: "collaboration" }, session: { topic: "collab", reviewedAt: null } },
    orderBy: { createdAt: "desc" },
    select: { sessionId: true, meta: true, session: { select: { customerName: true, customerEmail: true, title: true, _count: { select: { messages: { where: { role: "user" } } } } } } },
  }).catch(() => []);
  const wrote = again.filter((m, i) => m.session._count.messages > 1 && again.findIndex((x) => x.sessionId === m.sessionId) === i);
  if (wrote.length) lines.push("🤝 Партнёры написали снова (если ещё не ответили — ответьте из Gmail):\n" + wrote.map((m) => `• ${who(m.session)}: ${String((m.meta as { skip?: { reason?: string } } | null)?.skip?.reason ?? "").slice(0, 350)}`).join("\n"));
  if (collabs.length) lines.push(`🤝 Сотрудничество, не просмотрено: ${collabs.map((c) => who({ ...c, title: c.title })).join(", ")}`);
  const done = (tasks.length || people.length) ? "\n\nСделали — нажмите кнопку под этим сообщением (✅ 1 — задача 1, ✅ A — клиент A получил ответ)." : "";
  const text = lines.length ? `🗒 Задачи смены на ${new Date().toLocaleDateString("ru-RU", { timeZone: "Europe/Tallinn", day: "2-digit", month: "2-digit" })}\n\n${lines.join("\n\n")}${done}\n\nВсё в Shopify → Приложения → Deisi.` : "🗒 Задачи смены: всё сделано, никто не ждёт ✨";
  // owner 06.11 (like the studio): tasks are ticked with buttons under the list
  const buttons = [
    ...tasks.slice(0, 20).map((t, i) => ({ text: `✅ ${i + 1}`, callback_data: `td:${t.id}` })),
    ...people.slice(0, 20).map((h, i) => ({ text: `✅ ${String.fromCharCode(65 + (i % 26))}`, callback_data: `hd:${h.id}` })),
  ];
  const keyboard: { text: string; callback_data: string }[][] = [];
  for (let i = 0; i < buttons.length; i += 5) keyboard.push(buttons.slice(i, i + 5));
  return { text, keyboard };
}

/** The evening summary (21:00 every day). */
export async function eveningDigest() {
  const since = dayStart();
  const [sessions, deisi, team, handoffsNew, handoffsDone, followUps, orders, collabs, spam, tasksDone, rules, mentions] = await Promise.all([
    prisma.chatSession.findMany({ where: { createdAt: { gte: since }, channel: { not: "app" } }, select: { channel: true, topic: true } }),
    prisma.message.count({ where: { createdAt: { gte: since }, role: "assistant", NOT: { content: "SKIP" }, session: { channel: { not: "app" } } } }),
    prisma.message.count({ where: { createdAt: { gte: since }, role: "assistant", OR: [{ meta: { path: ["by"], equals: "team" } }, { meta: { path: ["engine"], equals: "team" } }] } }),
    prisma.handoff.count({ where: { createdAt: { gte: since } } }),
    prisma.handoff.count({ where: { createdAt: { gte: since }, status: "done" } }),
    prisma.followUp.groupBy({ by: ["status"], where: { createdAt: { gte: since }, status: { not: "skipped" } }, _count: true }),
    prisma.message.findMany({ where: { createdAt: { gte: since }, role: "assistant" }, select: { meta: true } }),
    prisma.chatSession.count({ where: { topic: "collab", updatedAt: { gte: since } } }),
    prisma.chatSession.count({ where: { topic: "spam", updatedAt: { gte: since } } }),
    prisma.teamTask.count({ where: { doneAt: { gte: since } } }),
    prisma.rule.count({ where: { createdAt: { gte: since } } }),
    prisma.message.count({ where: { createdAt: { gte: since }, meta: { path: ["storyMention"], equals: true } } }),
  ]);
  const byCh: Record<string, number> = {};
  sessions.filter((s) => s.topic !== "spam").forEach((s) => (byCh[s.channel] = (byCh[s.channel] ?? 0) + 1));
  const fu = Object.fromEntries(followUps.map((g) => [g.status, g._count]));
  const orderNames = [...new Set(orders.map((o) => String((o.meta as { order?: string } | null)?.order ?? "")).filter(Boolean))];
  const open = await prisma.handoff.count({ where: { status: "open" } });
  const longWait = await prisma.handoff.findMany({ where: { status: "open", createdAt: { lte: new Date(Date.now() - 86400_000) }, session: { topic: null } }, include: { session: { select: { customerName: true, customerEmail: true, title: true } } }, orderBy: { createdAt: "asc" } });
  const viaGmail = await prisma.message.count({ where: { createdAt: { gte: since }, role: "assistant", meta: { path: ["via"], equals: "gmail" } } });
  const lines = [
    `🌙 Итоги дня в магазине`,
    `💬 Новые переписки: ${Object.entries(byCh).map(([c, n]) => `${CHANNEL_RU[c] ?? c} ${n}`).join(", ") || "нет"}`,
    `🤖 Ответов Дейси: ${deisi} · ответов команды: ${team}`,
    `🙋 Передано человеку: ${handoffsNew} (закрыто ${handoffsDone}) · сейчас ждут: ${open}`,
    viaGmail ? `✉️ Из них ответов команды из Gmail: ${viaGmail}` : "",
    longWait.length ? `⏳ Ждут дольше суток (${longWait.length}): ${[...new Set(longWait.map((h) => `${/^🔴/.test(h.summary) ? "🔴 " : ""}${who(h.session)} — ${ago(h.createdAt)}`))].join("; ")}` : "",
    orderNames.length ? `🧾 Заказы через Дейси: ${orderNames.join(", ")}` : "",
    fu.sent || fu.draft ? `🔁 Фоллоу-апы: отправлено ${fu.sent ?? 0}, черновиков ${fu.draft ?? 0}` : "",
    mentions ? `📸 Отметки в сторис: ${mentions}` : "",
    collabs ? `🤝 Сотрудничество: ${collabs}` : "",
    spam ? `🗑 Спам и рассылки: ${spam}` : "",
    tasksDone ? `✅ Задач выполнено: ${tasksDone}` : "",
    rules ? `📝 Новых правил для Дейси: ${rules}` : "",
  ].filter(Boolean);
  return lines.join("\n");
}

/** PM 26.12: the reminder cut the card summary at 140 chars mid-word («…Финляндия): » - what the client wants was lost).
 *  Now: the «Что сделать» part when the card has one, else the first sentence(s), cut at a word with «…». */
export function shortSummary(summary: string, max = 220): string {
  const s = summary.replace(/^🔴\s*/, "").replace(/\s+/g, " ").trim();
  const todo = s.match(/Что сделать:\s*([^👤]+)/);
  const base = todo ? `Что сделать: ${todo[1].trim()}` : s.split(/\s*👤/)[0];
  if (base.length <= max) return base;
  const cut = base.slice(0, max);
  const at = cut.lastIndexOf(" ");
  return (at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,.:;(—–-]+$/, "") + "…";
}

/**
 * During showroom hours: clients who wait for a person 60+ min -> ONE grouped reminder (PM 11.11: six separate «⏰» messages
 * came in the same minute as the shift list). Each request is reminded at most twice (after 1 h, then 3+ h later), urgent ones first;
 * nothing is sent within an hour after the shift list, which already shows everybody who waits.
 */
// PM 30.12: the weekly feedback (17:32) told the team to answer 4 «open» questions (India shipping, 3 HCR winners) that the team had already
// answered IN the Instagram chats on 29.12 before the in-chat closing (meta route) went live -> any question still «asked» whose chat has a
// team message after it counts as answered, also for messages saved before that fix. Run before every reminder / feedback count.
export async function closeAnsweredInChat(days = 14): Promise<number> {
  const asked = await prisma.staffQuestion.findMany({ where: { status: "asked", createdAt: { gte: new Date(Date.now() - days * 86400_000) } }, select: { id: true, sessionId: true, createdAt: true } }).catch(() => []);
  let n = 0;
  for (const q of asked) {
    const team = await prisma.message.findFirst({ where: { sessionId: q.sessionId, role: "assistant", createdAt: { gt: q.createdAt }, OR: [{ meta: { path: ["engine"], equals: "team" } }, { meta: { path: ["by"], equals: "team" } }] }, orderBy: { createdAt: "asc" }, select: { content: true, createdAt: true } }).catch(() => null);
    if (!team) continue;
    await prisma.staffQuestion.update({ where: { id: q.id }, data: { status: "answered", answer: team.content.slice(0, 2000), by: "команда в чате", answeredAt: team.createdAt } }).catch(() => {});
    n++;
  }
  if (n) console.log(`[team] questions answered in the chat closed ${n}`);
  return n;
}

export async function remindWaiting() {
  if (!showroomOpen()) return 0;
  const now = Date.now();
  const t = tallinn();
  const list = await prisma.setting.findUnique({ where: { key: `shift_list:${t.date}` } }).catch(() => null);
  if (list && now - new Date(list.value).getTime() < 60 * 60_000) return 0;
  if (t.dow !== 0 && t.hour === 15 && t.minute < 30 && !list) return 0; // the shift list goes out in this tick
  // PM 18.11: Deisi's questions to the team (ask_team) stayed unanswered for a day (a fitting time for 23.11, «hooks or eyelets?»)
  // while the client waited in the chat -> one reminder per question, sent as a new message: a reply to it answers the question.
  await closeAnsweredInChat(3);
  const asked = await prisma.staffQuestion.findMany({
    where: { status: "asked", createdAt: { lte: new Date(now - 60 * 60_000), gte: new Date(now - 3 * 86400_000) } },
    orderBy: { createdAt: "asc" },
    take: 5,
  }).catch(() => []);
  // PM 29.12: questions of several chats about the same thing (three HCR winners) = ONE reminder; a reply to it answers them all
  // (questionsFor finds every question with that tgMessageId).
  const groups: { id: string; question: string; createdAt: Date }[][] = [];
  for (const q of asked) {
    const g = groups.find((x) => x.some((y) => sameTopic(y.question, q.question)));
    if (g) g.push(q); else groups.push([q]);
  }
  for (const g of groups) {
    const fresh: typeof g = [];
    for (const q of g) if (await once(`sq_remind:${q.id}`)) fresh.push(q);
    if (!fresh.length) continue;
    const q = g[0];
    const more = g.length > 1 ? `\n➕ Тот же вопрос ещё в ${g.length - 1} ${g.length - 1 === 1 ? "чате" : "чатах"} — один ответ закроет все.` : "";
    const id = await notifyTeamId(`⏰ Клиент ждёт ответа на вопрос Дейси (${ago(q.createdAt)}). Ответьте на ЭТО сообщение — Дейси сама напишет клиенту:\n${q.question.slice(0, 700)}${more}`);
    if (id) await prisma.staffQuestion.updateMany({ where: { id: { in: g.map((x) => x.id) } }, data: { tgMessageId: id } }).catch(() => {});
  }
  const open = await prisma.handoff.findMany({
    // PM 26.12: two handoffs 14 min apart gave two «⏰» messages 15 min apart -> requests waiting 30+ min ride along with one that
    // waits 60+ min (one message); nothing is sent until at least one request waits an hour.
    where: { status: "open", reminders: { lt: 2 }, createdAt: { lte: new Date(now - 30 * 60_000), gte: new Date(now - 5 * 86400_000) } },
    orderBy: { createdAt: "asc" },
    include: { session: { select: { id: true, customerName: true, customerEmail: true, title: true, topic: true, messages: { orderBy: { createdAt: "desc" }, take: 1, select: { role: true, meta: true, createdAt: true } } } } },
  });
  const due = open.filter((h) => {
    if (h.session?.topic) return false;
    const last = h.session?.messages[0];
    const meta = (last?.meta ?? {}) as { by?: string; engine?: string };
    if (last && last.role === "assistant" && (meta.by === "team" || meta.engine === "team") && last.createdAt > h.createdAt) return false; // the team answered
    return !(h.remindedAt && now - h.remindedAt.getTime() < 3 * 3600_000);
  });
  // PM 09.12: Deisi's team answer at 16:50 Tallinn listed «Ждёт ответа: Annika …» and the «⏰» reminder repeated the same client 30 s
  // later. A client Deisi named in her own team message of the last 15 min is not reminded again in this tick.
  const recentOut = await prisma.teamLog.findMany({
    where: { dir: "out", createdAt: { gte: new Date(now - 15 * 60_000) } },
    select: { text: true },
  }).catch(() => [] as { text: string }[]);
  const said = recentOut.map((r) => r.text).join("\n");
  const fresh = due.filter((h) => {
    const name = who(h.session);
    return !(name && name.length > 3 && said.includes(name));
  });
  if (!fresh.length) return 0;
  if (!fresh.some((h) => now - h.createdAt.getTime() >= 60 * 60_000)) return 0;
  due.length = 0;
  due.push(...fresh);
  due.sort((a, b) => Number(/^🔴/.test(b.summary)) - Number(/^🔴/.test(a.summary)));
  const lines = due.map((h) => `${/^🔴/.test(h.summary) ? "🔴" : "•"} ${who(h.session)} · ${CHANNEL_RU[h.channel] ?? h.channel} · ждёт ${ago(h.createdAt)}\n  ${shortSummary(h.summary)}`);
  await notifyTeam(`⏰ Ждут ответа человека (${due.length}):\n${lines.join("\n")}\n\nОтветили — напишите мне «ответили …» или ответьте из Gmail, закрою сама.`);
  await prisma.handoff.updateMany({ where: { id: { in: due.map((h) => h.id) } }, data: { reminders: { increment: 1 }, remindedAt: new Date() } });
  return due.length;
}

/** PM 04.12: team_tasks action=remind -> Setting task_remind:<taskId> = YYYY-MM-DD; on that day one «⏰ Напоминание» (closed tasks: dropped). */
async function taskReminders(today: string) {
  const rows = await prisma.setting.findMany({ where: { key: { startsWith: "task_remind:" } } });
  for (const r of rows) {
    // PM 20.12: a value with a time (ISO, same-day tasks) is due from that moment, a plain date from 10:00 of that day
    if (r.value.includes("T") ? new Date(r.value).getTime() > Date.now() : r.value > today) continue;
    const id = r.key.slice("task_remind:".length);
    await prisma.setting.delete({ where: { key: r.key } }).catch(() => null);
    if (r.value.includes("T") && new Date(r.value).toLocaleDateString("en-CA", { timeZone: "Europe/Tallinn" }) < today) continue;   // a same-day reminder that missed its day = stale, dropped
    const task = await prisma.teamTask.findUnique({ where: { id } });
    if (task?.status === "open") await notifyTeam(`⏰ Напоминание (просили ${task.by ? task.by + ", " : ""}${task.createdAt.toLocaleDateString("ru-RU", { timeZone: "Europe/Tallinn", day: "2-digit", month: "2-digit" })}): ${task.text}`);
  }
}

async function once(key: string) {
  try {
    await prisma.setting.create({ data: { key, value: new Date().toISOString() } });
    return true;
  } catch {
    return false; // already done today
  }
}

const SKILLS_1111 = `✨ Дейси: что я теперь умею (по сегодняшнему разговору с Юлей)

• Закрываю запросы сама. Напишите «закрой запрос Анны» или «я ответила Negin» — закрою, кнопки нажимать не нужно.
• Вижу ответы из Gmail. Ответили клиенту прямо из почты — в течение ~5 минут запрос закроется сам, напоминаний «клиент ждёт» не будет.
• Слежу за оплатой счетов. Когда клиент оплатит счёт (draft #D…), сама напишу сюда «💶 Оплачено: …». Просить «сообщи, когда оплатит» больше не нужно.
• Вижу черновики и ищу заказы по имени и e-mail: «проверь #D516», «заказ Роличевой», «заказы на anna@…».
• Помню договорённости по заказам. Напишите «#1845 ждём поставку, с клиентом согласовано» — заказ уйдёт из «отправить» в отдельную строку и я перестану о нём напоминать. Когда можно отправлять: «#1845 можно отправлять».
• Письма от наших поставщиков и партнёров вношу в список задач.
• Отвечаю короче: одной строкой «Готово: …» или что именно нужно от вас.

Если что-то из этого не сработает — напишите здесь, поправлю.`;

const FEEDBACK_1811 = `📋 Обратная связь по работе магазина за неделю (11–18.11)

Спасибо, девочки 💛
• Шоурум: 19 продаж за неделю оформлены заказами в Shopify — всё учтено, так и продолжаем.
• Онлайн-заказы уходят быстро, обычно в тот же или на следующий день.
• Арина сама проверила у покупательницы подарочной карты, дошло ли письмо с картой. Это и есть хороший сервис 👏

Что улучшить:
1. Вопросы Дейси в этом чате. Когда Дейси спрашивает про клиентку (время примерки, наличие, детали товара), клиентка в это время ждёт ответа в чате на сайте. Отвечайте ответом (reply) на сообщение Дейси, лучше в течение часа — она сама напишет клиентке. Сейчас без ответа:
   • примерка Camilla в понедельник 23.11 (просила после 10:00, а шоурум в понедельник открыт с 15:00 — предложите ей время);
   • на чём шнуровка у сапог Flamingo-1020 и 1021FS: крючки или люверсы?
2. Предзаказы старше 10 дней: #1839 (5.11), #1844 (6.11), #1862 (9.11), #1867 (10.11). Проверьте поставку и напишите клиенткам ориентировочную дату, чтобы они не волновались.`;

async function closeGiftCardChat2111() {
  const re = /подарочн|gift ?card|kinkekaar/i;
  const waiting = await prisma.chatSession.findMany({
    where: { needsHuman: true, updatedAt: { gte: new Date("2026-11-17T00:00:00Z") } },
    select: { id: true, title: true, handoffs: { where: { status: "open" }, select: { summary: true } }, messages: { where: { role: "user" }, orderBy: { createdAt: "desc" }, take: 6, select: { content: true } } },
  });
  const hits = waiting.filter((w) => re.test(`${w.title} ${w.handoffs.map((h) => h.summary).join(" ")} ${w.messages.map((m) => m.content).join(" ")}`));
  let text: string;
  if (hits.length === 1) {
    await closeWaiting(hits[0].id, "Юлия");
    text = "Юлия, готово: закрыла чат «не проходит код подарочной карты».";
  } else if (!hits.length) text = "Юлия, чат «не проходит код подарочной карты» уже закрыт, в ожидании его нет.";
  else text = `Юлия, по подарочной карте ждут ${hits.length} чата: ${hits.map((h) => `«${h.title.slice(0, 50)}»`).join(", ")}. Какой закрыть?`;
  const [target, topic] = await Promise.all([telegramTarget(), prisma.setting.findUnique({ where: { key: "tg_bot_thread_id" } })]);
  if (!target) return;
  const thread = Number(topic?.value) || target.threadId;
  const res = await tg("sendMessage", { chat_id: target.chatId, text, ...(thread ? { message_thread_id: thread } : {}) });
  console.log("[team] giftcard chat", hits.length, Boolean(res.ok));
}

/** Every 5 minutes: shift list at 15:00 (Mon-Sat), evening summary at 21:00, reminders while the showroom is open. */
export function startTeamTimer() {
  const tick = async () => {
    try {
      const t = tallinn();
      if (t.dow !== 0 && t.hour === 15 && t.minute < 30 && (await once(`shift_list:${t.date}`))) {
        const v = await shiftList();
        await notifyTeamId(v.text, undefined, v.keyboard);
      }
      if (t.hour === 21 && t.minute < 30 && (await once(`digest:${t.date}`))) await notifyTeam(await eveningDigest());
      // Юлия 11.11 16:21: «#1845 Edgar Kurm … ожидаем поставку, с клиентом согласовано» (said before order_hold existed)
      if (await once("seed:order_wait_1845")) await setOrderHold("1845", "ждём поставку, с клиентом согласовано (Юлия 11.11)");
      // owner 11.11: «пошли отчет в чат магазина о новых навыках» (once)
      if (await once("report:skills_2026-11-11")) await notifyTeam(SKILLS_1111);
      if (await once("fix:paid_task_1871")) await prisma.teamTask.updateMany({ where: { status: "open", text: { contains: "Роличев" } }, data: { status: "done", doneAt: new Date(), doneBy: "Дейси (оплата пришла, #1871)" } });   // PM 12.11: #D516 was paid 11.11, the task stayed in the shift list
      // owner 18.11: «отправь админам магазина в телеграм обратную связь о их работе» (once)
      if (await once("report:team_feedback_2026-11-18")) await notifyTeam(FEEDBACK_1811);
      // owner 18.11 «отправляй такую обратную связь еженедельно»: every Wednesday ~19:30 Tallinn (the first one was sent by hand on 18.11)
      if (t.dow === 3 && t.hour === 19 && t.minute >= 30 && t.date !== "2026-11-18" && (await once(`report:team_feedback_week:${t.date}`))) await notifyTeam(await weeklyTeamFeedback());
      // owner 18.11: the hold task from Julia's TEST call (Pole Grip + Seamless shorts L/XL, 18.11 ~17:19) is a test -> close it
      if (await once("fix:test_task_julia_1811")) await prisma.teamTask.updateMany({ where: { status: "open", createdAt: { gte: new Date("2026-11-18T15:00:00Z"), lte: new Date("2026-11-18T15:40:00Z") } }, data: { status: "done", doneAt: new Date(), doneBy: "тест (Алисия 18.11)" } });
      // owner 21.11 «ответь сама Юле»: Юлия 16:57-16:59 asked twice to close the chat «не проходит код подарочной карты» (client ordered) and got
      // «Слишком сложный вопрос…» -> close it and answer her in the «Бот» topic (once)
      if (await once("fix:close_giftcard_chat_2026-11-21")) await closeGiftCardChat2111().catch((e) => console.error("[team] giftcard chat", e));
      await remindWaiting();
      if (await once("fix:remind_queen_task_2026-12-04")) {   // Юлия 04.12 13:31 «Напомни через неделю о 7м пункте» (Deisi could not then)
        const q = await prisma.teamTask.findFirst({ where: { status: "open", text: { contains: "QUEEN", mode: "insensitive" } }, orderBy: { createdAt: "desc" } });
        if (q) await prisma.setting.upsert({ where: { key: `task_remind:${q.id}` }, create: { key: `task_remind:${q.id}`, value: "2026-12-11" }, update: { value: "2026-12-11" } });
        // the same answer left her task 6 open (numbering bug): she asked to close 1-6 = every open task older than the QUEEN one
        if (q) { const r = await prisma.teamTask.updateMany({ where: { status: "open", createdAt: { lt: q.createdAt } }, data: { status: "done", doneAt: new Date(), doneBy: "Юлия (закрой 1-6, 04.12)" } }); console.log("[team] closed left task", r.count); }
        console.log("[team] queen reminder", Boolean(q));
      }
      // PM 20.12: the open showroom-visit task of 20.12 13:32 Tallinn (client wants to come TODAY 19-20, Sunday = no shift list) gets its reminder now
      if (await once("fix:remind_sunday_visit_2026-12-20")) {
        const v = await prisma.teamTask.findFirst({ where: { status: "open", createdAt: { gte: new Date("2026-12-20T11:30:00Z"), lte: new Date("2026-12-20T11:35:00Z") } } });
        if (v) await prisma.setting.upsert({ where: { key: `task_remind:${v.id}` }, create: { key: `task_remind:${v.id}`, value: new Date().toISOString() }, update: { value: new Date().toISOString() } });
        console.log("[team] sunday visit reminder", Boolean(v));
      }
      if (t.hour >= 10 && t.hour < 20) await taskReminders(t.date).catch((e) => console.error("[team] task reminders", e));   // PM 04.12 (Юлия «напомни через неделю о 7м пункте»)
      await import("./callReport").then((m) => m.missedCalls()).catch((e) => console.error("[missed-call]", e));   // PM 21.11
      await lostHolds().catch((e) => console.error("[meta-hold]", e));   // 28.12: a team pause cut by a restart must not leave a client without an answer
      await watchDraftPayments().catch((e) => console.error("[draft watch]", e));
      // owner 27.12: tasks and exchanges that Shopify proves done close by themselves
      if (tallinn().minute % 30 < 5) await import("./cases").then((m) => m.sweepCases()).catch((e) => console.error("[case] sweep", e));
      // owner 25.11 «серверная передача покупок с сайта - настрой»: paid web orders -> Meta Conversions API (off without META_CAPI_TOKEN)
      if (tallinn().minute % 10 < 5) await import("./capi").then((m) => m.sendServerPurchases()).catch((e) => console.error("[capi]", e));
      // owner 04.12: new Shopify return requests -> team card + the team's clarifying letter to the client
      if (tallinn().minute % 10 >= 5) await import("./returns").then((m) => m.sweepReturnRequests()).catch((e) => console.error("[returns]", e));
      // owner 26.11 «добавь себестоимость в шопифай ко всем моделям»: Pleaser landed cost on 581 products, once
      // PM 01.12: client threads moved to spam by a Gmail emoji reaction («notification» skip) go back to the normal inbox (once)
      // owner 11.12: studio phone option B - Twilio «primary handler fails» -> /api/voice/fallback rings the admins (insurance)
      if (await once("fix:questions_answered_in_chat_2026-12-30")) void closeAnsweredInChat(30).catch((e) => console.error("[team] close answered", e));
      if (await once("fix:studio_voice_fallback_2026-12-11")) void setVoiceFallback("+37258989356").catch((e) => console.error("[voice-fallback] set", e));
      if (await once("fix:spam_client_threads_2026-12-01")) void (async () => {
        const rows = await prisma.chatSession.findMany({ where: { topic: "spam", updatedAt: { gte: new Date(Date.now() - 30 * 864e5) } }, select: { id: true } });
        let n = 0;
        for (const r of rows) {
          const answered = await prisma.message.count({ where: { sessionId: r.id, role: "assistant", NOT: { content: { startsWith: "SKIP" } } } });
          if (answered > 0) { await prisma.chatSession.update({ where: { id: r.id }, data: { topic: null } }); n++; }
        }
        console.log(`[team] spam client threads restored ${n} of ${rows.length}`);
      })().catch((e) => console.error("[team] spam fix", e));
      // PM 25.12: Deisi's own Instagram / Messenger answers were stored a second time as «team» (echo before the save) and learnt as team examples -> remove the copies (once)
      if (await once("fix:meta_own_echo_2026-12-25")) void (async () => {
        const norm = (x: string) => x.replace(/\s+/g, " ").trim();
        const since = new Date("2026-12-23T00:00:00Z");
        const sessions = await prisma.chatSession.findMany({ where: { channel: { in: ["instagram", "messenger"] }, updatedAt: { gte: since } }, select: { id: true, channel: true } });
        let dup = 0, ex = 0;
        for (const s of sessions) {
          const msgs = await prisma.message.findMany({ where: { sessionId: s.id, role: "assistant", createdAt: { gte: since } }, orderBy: { createdAt: "asc" } });
          const own = msgs.filter((m) => (m.meta as { engine?: string } | null)?.engine !== "team");
          for (const m of msgs) {
            if ((m.meta as { engine?: string } | null)?.engine !== "team") continue;
            const mine = own.some((o) => Math.abs(o.createdAt.getTime() - m.createdAt.getTime()) < 10 * 60_000 && norm(o.content).includes(norm(m.content)));
            if (!mine) continue;
            const r = await prisma.example.updateMany({ where: { source: `${s.channel}_team`, createdAt: { gte: new Date(m.createdAt.getTime() - 60_000), lte: new Date(m.createdAt.getTime() + 60_000) } }, data: { approved: false } });
            ex += r.count;
            await prisma.message.delete({ where: { id: m.id } });
            dup++;
          }
        }
        console.log(`[team] meta own echoes: copies removed ${dup}, examples switched off ${ex}, chats ${sessions.length}`);
      })().catch((e) => console.error("[team] meta echo fix", e));
      // owner 25.12 («акция с open закончилась, больше Дейси не нужно это знание»): the team's Advent-calendar answers learnt as examples are switched off (once)
      if (await once("fix:advent_examples_off_2026-12-25")) void prisma.example.updateMany({
        where: { approved: true, createdAt: { gte: new Date("2026-11-25T00:00:00Z") }, OR: ["advent", "адвент", "advendi", "окошк"].flatMap((w) => [{ answer: { contains: w, mode: "insensitive" as const } }, { question: { contains: w, mode: "insensitive" as const } }]) },
        data: { approved: false },
      }).then((r) => console.log(`[team] advent examples switched off ${r.count}`)).catch((e) => console.error("[team] advent examples", e));
      // PM 02.01: the Pleaser QC letter task («компенсации за брак не будет») got the «архивируйте FLAMINGO-808G / 808GF» list by mistake
      if (await once("fix:pleaser_qc_gone_list_2027-01-02")) void (async () => {
        const tasks = await prisma.teamTask.findMany({ where: { status: "open", text: { contains: "Эта модель ещё на сайте" } } });
        let n = 0;
        for (const t of tasks) {
          if (!/брак/i.test(t.text) || /discontinu|снят\w* с производства|больше не/i.test(t.text)) continue;
          await prisma.teamTask.update({ where: { id: t.id }, data: { text: t.text.split("\nЭта модель ещё на сайте")[0] } });
          n++;
        }
        console.log(`[team] QC task gone list removed ${n}`);
      })().catch((e) => console.error("[team] QC task gone list", e));
      // PM 26.12: the #2059 letter of 18:04 (failed answer) had no open request -> one without a new message (the team was told at 18:12);
      // it now gets the usual reminders and stands in the next shift list, unless the team has answered from Gmail meanwhile.
      if (await once("fix:open_request_2059_2026-12-26")) void (async () => {
        const sessionId = "cmy2ut0vn003hn31yzm3kney2";
        const since = new Date("2026-12-26T16:04:00Z");
        const answered = await prisma.message.count({ where: { sessionId, role: "assistant", createdAt: { gte: since }, meta: { path: ["engine"], equals: "team" } } });
        const open = await prisma.handoff.count({ where: { sessionId, status: "open" } });
        if (!answered && !open) {
          await prisma.handoff.create({ data: { sessionId, channel: "email", reason: "return_exchange", notified: true, summary: "Что сделать: ответить на письмо от 26.12 18:04 по заказу #2059. Клиентка выбрала другие вещи (куртка M, леггинсы M) и спрашивает про разницу 11 €. Она пишет, что поняла нас так, будто деньги мы не вернём, хотя 25.12 просила возврат: напишите ей ясно, можно ли вернуть деньги, и ответьте про обмен." } });
          await prisma.chatSession.update({ where: { id: sessionId }, data: { needsHuman: true } });
        }
        console.log(`[team] #2059 request: team answers ${answered}, open ${open}`);
      })().catch((e) => console.error("[team] #2059 request", e));
      if (await once("fix:smm_bag_swap_2026-12-01")) void import("./smm").then((m) => m.fixBagSwap0112()).catch((e) => console.error("[smm] bag swap", e));
      if (await once("fix:cost_sync_2026-11-26")) void import("./costSync").then((m) => m.costSyncOnce()).catch((e) => console.error("[cost-sync]", e));
      // owner 16.12: Pleaser supplier stock -> which sizes can be ordered on the site (Pleaser updates ~22:00 / 02:00 Tallinn); first run 3 min after start
      // PM 17.12: once per slot, any minute of the hour - a deploy at 11:00-11:05 no longer loses the run
      if (((t.hour === 3 || t.hour === 11 || t.hour === 23) && (await once(`pleaser_sync:${t.date}:${t.hour}`))) || (await once("pleaser_sync_first:2026-12-17a"))) void import("./pleaserSync").then((m) => m.pleaserSync()).catch((e) => console.error("[pleaser-sync]", e));
      // owner 17.12: Elisa call recordings of the studio admins (SFTP) -> metadata, transcripts, reviews; hourly, once per hour slot
      if (await once(`elisa_calls:${t.date}:${t.hour}:v4`)) void import("./elisaCalls").then(async (m) => { await m.syncElisaCalls(); await m.transcribeElisaCalls(25); }).catch((e) => console.error("[elisa-calls]", e));
      // owner 24.11: one daily line-up of Deisi's phone calls and SMS conversations (shop -> team chat, studio -> studio admins), ~21:00 Tallinn
      { const now = tallinn(); if (now.hour === 21 && (await once(`report:phone_day:${now.date}`))) await phoneDaySend().catch((e) => console.error("[phone-day]", e)); }
    } catch (e) {
      console.error("[team timer]", e);
    }
  };
  setTimeout(() => void tick(), 90_000);
  setInterval(() => void tick(), 5 * 60_000);
}

async function phoneDaySend() {
  const { phoneDigest } = await import("./callReport");
  const d = await phoneDigest();
  if (d.shop) await notifyTeam(d.shop, "Deisi (телефон)");
  if (d.studio) await fetch("https://www.deessestudio.ee/_functions/phonestudio", {
    method: "POST", headers: { "Content-Type": "application/json", "x-voice-secret": process.env.STUDIO_PHONE_SECRET || "" },
    body: JSON.stringify({ tool: "call_report", text: d.studio }),
  }).catch(() => null);
}


/** Sets the Twilio VoiceFallbackUrl of one of our numbers to <APP_URL>/api/voice/fallback (owner 11.12, studio option B). */
async function setVoiceFallback(number: string) {
  const sid = process.env.TWILIO_ACCOUNT_SID || "", token = process.env.TWILIO_AUTH_TOKEN || "";
  const app = (process.env.APP_URL || "").replace(/\/+$/, "");
  if (!sid || !token || !app) { console.error("[voice-fallback] missing Twilio keys or APP_URL"); return; }
  const auth = `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`;
  const list = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(number)}`, { headers: { Authorization: auth } });
  const pn = (((await list.json().catch(() => ({}))) as { incoming_phone_numbers?: { sid: string; voice_url?: string }[] }).incoming_phone_numbers || [])[0];
  if (!pn) { console.error("[voice-fallback] number not found", list.status); return; }
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/IncomingPhoneNumbers/${pn.sid}.json`, {
    method: "POST", headers: { Authorization: auth, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ VoiceFallbackUrl: `${app}/api/voice/fallback`, VoiceFallbackMethod: "POST" }).toString(),
  });
  const j = (await res.json().catch(() => ({}))) as { voice_fallback_url?: string; voice_url?: string; message?: string };
  console.log(`[voice-fallback] ${number} status ${res.status} fallback=${j.voice_fallback_url} primary=${j.voice_url} ${j.message || ""}`);
}
