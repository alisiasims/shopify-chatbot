/**
 * Owner 27.12 (an outside review of the shop chat: «Deisi should manage complete customer cases»): the missing links between
 * «a client asks» and «the case is closed».
 *  1. exchangeQuote  - the exact price difference of a swap, computed from the order itself (not by the model).
 *  2. mergeClientCase - one open request per CLIENT, also when she writes by e-mail, Instagram and phone.
 *  3. sweepCases     - tasks / requests that Shopify itself proves done are closed without a person telling Deisi.
 * No payment is made here and no order is edited: the team swaps the item in Shopify (Edit order) and sends that invoice.
 */
import { prisma } from "@/lib/prisma";
import { telegramTarget, tg } from "@/lib/notify";
import { findVariant, getStock } from "./catalog";
import { admin, adminReady } from "./shopify";

type Money = { shopMoney: { amount: string } };
type Line = {
  title: string; variantTitle: string | null; quantity: number; currentQuantity: number; unfulfilledQuantity: number;
  variant: { legacyResourceId: string } | null; originalUnitPriceSet: Money; discountedUnitPriceAfterAllDiscountsSet: Money;
};
type Order = {
  name: string; email: string | null; displayFinancialStatus: string | null; displayFulfillmentStatus: string | null; cancelledAt: string | null;
  presentmentCurrencyCode: string; fulfillments: { createdAt: string; status: string }[]; lineItems: { nodes: Line[] };
};

const digits = (s: string) => s.replace(/[^0-9A-Za-z-]/g, "");
async function readOrder(number: string): Promise<Order | null> {
  const n = digits(number);
  if (!n) return null;
  const d = await admin<{ orders: { nodes: Order[] } }>(
    `query($q: String!) { orders(first: 3, query: $q) { nodes { name email displayFinancialStatus displayFulfillmentStatus cancelledAt presentmentCurrencyCode
      fulfillments(first: 5) { createdAt status }
      lineItems(first: 30) { nodes { title variantTitle quantity currentQuantity unfulfilledQuantity variant { legacyResourceId }
        originalUnitPriceSet { shopMoney { amount } } discountedUnitPriceAfterAllDiscountsSet { shopMoney { amount } } } } } } }`,
    { q: `name:#${n} OR name:${n}` },
  );
  return d.orders.nodes.find((o) => digits(o.name) === n) ?? null;
}

/** The new item gets the same percentage the old line had (#1971: 35 -> 33.25 = 5 %, so 42 -> 39.90 and the difference is 6.65). In cents. */
export function swapDifference(oldList: number, oldPaid: number, newPrice: number) {
  const c = (n: number) => Math.round(n * 100);
  if (!(c(oldList) > 0) || !(newPrice >= 0) || oldPaid < 0) return null;
  const share = Math.min(1, c(oldPaid) / c(oldList));
  // more than 30 % off = a free 3+1 item, a special deal: the team decides how to count it
  if (share < 0.7) return null;
  const now = Math.round(c(newPrice) * share);
  return { discountPercent: Math.round((1 - share) * 1000) / 10, newTotal: now / 100, difference: (now - c(oldPaid)) / 100 };
}

const words = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\d]{2,}/gu) ?? []);
function pickLine(lines: Line[], wanted: string) {
  const w = [...words(wanted)];
  if (lines.length === 1) return lines[0];
  const scored = lines.map((l) => ({ l, hit: w.filter((x) => words(`${l.title} ${l.variantTitle ?? ""}`).has(x)).length })).sort((a, b) => b.hit - a.hit);
  return scored[0]?.hit && scored[0].hit > (scored[1]?.hit ?? 0) ? scored[0].l : null;
}

export async function exchangeQuote(opts: { order: string; email: string; oldItem: string; newVariantId: string; sessionId: string }) {
  if (!adminReady()) return { error: "Orders cannot be read right now: handoff_to_human." };
  const o = await readOrder(opts.order);
  if (!o || !opts.email || (o.email ?? "").toLowerCase() !== opts.email.toLowerCase()) return { error: "No order with this number and e-mail. Ask for both again." };
  if (o.cancelledAt) return { error: "The order is cancelled: no exchange, she can place a new order." };
  const live = o.lineItems.nodes.filter((l) => l.currentQuantity > 0);
  const old = pickLine(live, opts.oldItem);
  if (!old) return { error: "Which item of the order? Ask her.", items: live.map((l) => `${l.title} ${l.variantTitle ?? ""}`.trim()) };
  const found = await findVariant(opts.newVariantId.replace(/^.*\//, ""));
  if (!found) return { error: "Unknown variant_id: take it from get_product." };
  const { product, variant } = found;
  const st = (await getStock().catch(() => null))?.[variant.id];
  const base = {
    order: o.name,
    old_item: `${old.title} ${old.variantTitle ?? ""}`.trim(),
    new_item: `${product.title} ${variant.title}`.trim(),
    stock_showroom_tatari: st?.showroom ?? 0,
    stock_studio_ehitajate: st?.studio ?? 0,
    availability: st ? "in our own stock" : variant.available ? "on order from the supplier (7-21 days)" : "SOLD OUT - offer another size / model",
    old_item_shipped: old.unfulfilledQuantity === 0,
  };
  const unitPaid = Number(old.discountedUnitPriceAfterAllDiscountsSet.shopMoney.amount);
  const d = swapDifference(Number(old.originalUnitPriceSet.shopMoney.amount), unitPaid, variant.price);
  if (!d || o.presentmentCurrencyCode !== "EUR")
    return { ...base, exact: false, note: "The difference cannot be counted automatically (special deal or another currency): name no sum, handoff_to_human - the team confirms it." };
  await prisma.setting
    .upsert({
      where: { key: `exchange:${o.name}` },
      create: { key: `exchange:${o.name}`, value: JSON.stringify({ sessionId: opts.sessionId, old: old.variant?.legacyResourceId ?? "", neu: variant.id }) },
      update: { value: JSON.stringify({ sessionId: opts.sessionId, old: old.variant?.legacyResourceId ?? "", neu: variant.id }) },
    })
    .catch(() => null);
  const eur = (n: number) => `${n.toFixed(2)} €`;
  return {
    ...base,
    exact: true,
    quantity: 1,
    paid_for_old: eur(unitPaid),
    new_price_with_the_same_discount: eur(d.newTotal),
    discount_kept: `${d.discountPercent} %`,
    difference: d.difference > 0 ? `she pays ${eur(d.difference)} more` : d.difference < 0 ? `${eur(-d.difference)} goes back to her (the team decides how)` : "no difference",
    note:
      "These figures are computed from the order: use them exactly, never «approximately» or «please check». Tell her the item, where it is and the difference, and ask her to confirm. After her clear yes: ONE handoff_to_human (no add_team_task besides it) whose «Что сделать» says: «в заказе " +
      o.name +
      " нажать «Изменить», заменить старый товар на новый с той же скидкой" +
      (d.difference > 0 ? `, отправить счёт на ${eur(d.difference)} из Shopify» - she pays on the Shopify page, never give bank details` : "»") +
      ", and where the item lies and where she picks it up. The case closes by itself when Shopify shows the swap and the payment." +
      (base.old_item_shipped ? " The old item is ALREADY SHIPPED: she sends it back first (RETURNS rules), say so and put it into the handoff." : ""),
  };
}

const orderNo = (s: string) => s.match(/#\s?(\d{3,6})(?!\d)/)?.[1] ?? "";

/**
 * One open request per client: the same client (same e-mail, or the same order number with no conflicting e-mail) already waits in another
 * channel -> that request is folded into the new one and its card says so. Returns the line for the new summary.
 */
export async function mergeClientCase(opts: { sessionId: string; email: string | null; order: string; channelRu: (c: string) => string }) {
  const email = opts.email?.toLowerCase() || "";
  const order = digits(opts.order);
  if (!email && !order) return null;
  const others = await prisma.handoff.findMany({
    where: { status: "open", sessionId: { not: opts.sessionId }, createdAt: { gte: new Date(Date.now() - 7 * 864e5) } },
    orderBy: { createdAt: "asc" },
    include: { session: { select: { customerEmail: true } } },
  });
  const same = others.filter((h) => {
    const theirs = (h.session?.customerEmail || h.contact?.match(/[\w.+-]+@[\w.-]+/)?.[0] || "").toLowerCase();
    if (email && theirs) return email === theirs;
    return Boolean(order) && (orderNo(h.summary) === order || new RegExp(`order #?${order}(?!\\d)`).test(h.contact ?? ""));
  });
  if (!same.length) return null;
  const target = await telegramTarget().catch(() => null);
  for (const h of same) {
    await prisma.handoff.update({ where: { id: h.id }, data: { status: "merged" } });
    if (h.sessionId) {
      await prisma.chatSession.update({ where: { id: h.sessionId }, data: { needsHuman: false } }).catch(() => null);
      await prisma.setting.upsert({ where: { key: `case:${h.sessionId}` }, create: { key: `case:${h.sessionId}`, value: opts.sessionId }, update: { value: opts.sessionId } }).catch(() => null);
    }
    if (h.tgMessageId && target)
      await tg("editMessageText", { chat_id: target.chatId, message_id: h.tgMessageId, text: `➡️ Объединено: клиент написал ещё и в другой канал, смотрите новую карточку ниже.\n\n${h.summary}`.slice(0, 3900), disable_web_page_preview: true }).catch(() => null);
  }
  console.log(`[case] merged ${same.length}`);
  return {
    since: same[0].createdAt,
    line: same.map((h) => `Тот же клиент уже ждёт (${opts.channelRu(h.channel)}): ${h.summary.replace(/^🔴\s*/, "").slice(0, 350)}`).join("\n"),
  };
}

/** A task that is finished the moment the order leaves us; letters, calls and returns still need a person. */
export function closesWhenShipped(text: string) {
  return /отправ|собра|упаков|отлож|подготов|замен|выда|забер|забр/i.test(text) && !/возврат|верн[уё]|обмен|брак|ответить|связаться|позвон|перезвон|уточн|написать|сообщить/i.test(text);
}

const ymd = (d: Date) => d.toLocaleDateString("sv-SE", { timeZone: "Europe/Tallinn" });
/** The day of a showroom visit named in a task («сегодня», «завтра», «23.12»); null = no visit or no clear day. */
export function visitDay(text: string, created: Date): string | null {
  if (!/шоурум|примерк|примерить|мерить|придёт|придет|приехать|визит/i.test(text)) return null;
  const days: string[] = [];
  const year = Number(ymd(created).slice(0, 4));
  for (const m of text.matchAll(/(?<![\d.])(\d{1,2})\.(\d{2})(?![\d])/g)) {
    if (Number(m[1]) < 1 || Number(m[1]) > 31 || Number(m[2]) < 1 || Number(m[2]) > 12) continue;
    const mk = (y: number) => `${y}-${m[2]}-${m[1].padStart(2, "0")}`;
    days.push(mk(year) < ymd(new Date(created.getTime() - 60 * 864e5)) ? mk(year + 1) : mk(year));
  }
  if (/(^|[^а-яё])сегодня(?![а-яё])/i.test(text)) days.push(ymd(created));
  if (/(^|[^а-яё])завтра(?![а-яё])/i.test(text)) days.push(ymd(new Date(created.getTime() + 864e5)));
  return days.sort().pop() ?? null;
}

/** Every 30 min (teamOps). Closes only what is proven; «expired» is not counted as work done. */
export async function sweepCases() {
  let shipped = 0, expired = 0, swapped = 0;
  const tasks = await prisma.teamTask.findMany({ where: { status: "open" }, orderBy: { createdAt: "asc" } });
  const today = ymd(new Date());
  for (const t of tasks) {
    // the day after the visit the shift list shows the task once more with «⌛ дата прошла?»; two days after it is only noise
    const day = visitDay(t.text, t.createdAt);
    if (day && ymd(new Date(new Date(`${day}T12:00:00Z`).getTime() + 2 * 864e5)) <= today) {
      expired += (await prisma.teamTask.updateMany({ where: { id: t.id, status: "open" }, data: { status: "expired", doneBy: "Дейси (дата визита прошла)" } })).count;
      continue;
    }
    const n = orderNo(t.text);
    if (!n || !adminReady() || !closesWhenShipped(t.text)) continue;
    const o = await readOrder(n).catch(() => null);
    if (o && /^FULFILLED$/i.test(o.displayFulfillmentStatus ?? "") && o.fulfillments.some((f) => f.status === "SUCCESS" && new Date(f.createdAt) > t.createdAt))
      shipped += (await prisma.teamTask.updateMany({ where: { id: t.id, status: "open" }, data: { status: "done", doneAt: new Date(), doneBy: "Дейси (заказ отправлен)" } })).count;
  }
  if (adminReady()) {
    const rows = await prisma.setting.findMany({ where: { key: { startsWith: "exchange:" } } });
    for (const r of rows) {
      if (Date.now() - r.updatedAt.getTime() > 45 * 864e5) { await prisma.setting.delete({ where: { key: r.key } }).catch(() => null); continue; }
      const v = JSON.parse(r.value) as { sessionId: string; old: string; neu: string };
      const o = await readOrder(r.key.slice("exchange:".length)).catch(() => null);
      if (!o || !swapVerified(o, v.old, v.neu)) continue;
      const { closeWaiting } = await import("./teamOps");
      await closeWaiting(v.sessionId, "Дейси (замена и оплата видны в Shopify)");
      await prisma.setting.delete({ where: { key: r.key } }).catch(() => null);
      swapped++;
    }
  }
  if (shipped + expired + swapped) console.log(`[case] closed: shipped ${shipped}, visit past ${expired}, exchange ${swapped}`);
}

/** The old item left the order, the new one is in it and nothing is owed. */
export function swapVerified(o: { displayFinancialStatus: string | null; lineItems: { nodes: { currentQuantity: number; variant: { legacyResourceId: string } | null }[] } }, old: string, neu: string) {
  const qty = (id: string) => o.lineItems.nodes.filter((l) => l.variant?.legacyResourceId === id).reduce((a, l) => a + l.currentQuantity, 0);
  return /^(PAID|PARTIALLY_REFUNDED)$/.test(o.displayFinancialStatus ?? "") && old !== neu && qty(neu) > 0 && qty(old) === 0;
}
