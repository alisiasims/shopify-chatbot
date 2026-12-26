/**
 * Return requests (owner 04.12: «научим Дейси видеть запросы на возврат … Return request» + «сразу автоматическое письмо с уточнением причины,
 * мы всегда пишем одно и то же на разных языках»).
 * - order_status shows the order's returns (status, items, reason, the client's note) -> Deisi answers a «where is my return» herself.
 * - every 10 min (teamOps): a NEW request (Shopify status REQUESTED, created after returns_since) -> one team Telegram card +
 *   the team's standard letter to the client in her language (Gmail bridge outbox, from info@deesse.ee). Her reply comes to the
 *   shop Gmail like any client letter, so Deisi / the team continue there.
 * - team tool return_requests: the open requests (also old ones nobody approved).
 * Needs the app scope read_returns; without it the queries fail and the log says «[returns] … access».
 */
import { prisma } from "@/lib/prisma";
import { notifyTeam } from "@/lib/notify";
import { admin } from "./shopify";

type RetItem = { quantity: number; returnReasonDefinition?: { name: string } | null; returnReasonNote?: string | null; customerNote?: string | null; fulfillmentLineItem?: { lineItem?: { name: string; product?: { productType?: string | null } | null } | null } | null };
type Ret = { id: string; name: string; status: string; createdAt: string; requestApprovedAt?: string | null; returnLineItems: { nodes: RetItem[] } };
type RetOrder = { name: string; email: string | null; customerLocale: string | null; createdAt: string; customer?: { firstName?: string | null } | null; billingAddress?: { firstName?: string | null } | null; returns: { nodes: Ret[] } };

const RET_FIELDS = `returns(first: 5) { nodes { id name status createdAt requestApprovedAt returnLineItems(first: 15) { nodes { quantity ... on ReturnLineItem { returnReasonDefinition { name } returnReasonNote customerNote fulfillmentLineItem { lineItem { name product { productType } } } } } } } }`;
const ORDER = `name email customerLocale createdAt customer { firstName } billingAddress { firstName } ${RET_FIELDS}`;

const dmy = (s: string) => { const d = new Date(s); return `${String(d.getUTCDate()).padStart(2, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}.${d.getUTCFullYear()}`; };
const STATUS_RU: Record<string, string> = { REQUESTED: "запрос, ждёт решения", OPEN: "одобрен, ждём посылку", CLOSED: "закрыт", DECLINED: "отклонён", CANCELED: "отменён" };

function itemsOf(r: Ret) {
  return r.returnLineItems.nodes.map((i) => ({
    item: i.fulfillmentLineItem?.lineItem?.name ?? "?",
    quantity: i.quantity,
    reason: i.returnReasonDefinition?.name ?? null,
    client_note: [i.returnReasonNote, i.customerNote].filter((x) => x && x.trim()).join(" · ") || null,
    shoes: isShoe(i),
  }));
}
function isShoe(i: RetItem) {
  const t = `${i.fulfillmentLineItem?.lineItem?.product?.productType ?? ""} ${i.fulfillmentLineItem?.lineItem?.name ?? ""}`;
  return /shoe|heel|pump|boot|sandal|stiletto|platform|sneaker|kinga|saapa|туфл|сапог|ботил|босонож|кроссов/i.test(t);
}

/** For order_status: the order's returns (empty when none; null when the scope is missing). */
export async function returnsForOrder(orderName: string) {
  const n = orderName.replace(/[^0-9A-Za-z-]/g, "");
  try {
    const d = await admin<{ orders: { nodes: RetOrder[] } }>(`query($q: String!) { orders(first: 3, query: $q) { nodes { name ${RET_FIELDS} } } }`, { q: `name:#${n} OR name:${n}` });
    const o = d.orders.nodes.find((x) => x.name.replace("#", "") === n.replace("#", ""));
    return (o?.returns.nodes ?? []).map((r) => ({ return: r.name, status: r.status, requested: dmy(r.createdAt), approved: r.requestApprovedAt ? dmy(r.requestApprovedAt) : null, items: itemsOf(r).map(({ shoes, ...x }) => x) }));
  } catch (e) {
    console.error("[returns] order", String(e).slice(0, 200));
    return null;
  }
}

async function openRequests() {
  const d = await admin<{ orders: { nodes: RetOrder[] } }>(
    `query { orders(first: 30, sortKey: UPDATED_AT, reverse: true, query: "return_status:return_requested") { nodes { ${ORDER} } } }`,
  );
  return d.orders.nodes.flatMap((o) => o.returns.nodes.filter((r) => r.status === "REQUESTED").map((r) => ({ o, r })));
}

/** Team tool: the open return requests (oldest last). */
export async function returnRequestsForTeam() {
  try {
    const list = await openRequests();
    return {
      open_requests: list.map(({ o, r }) => ({ order: o.name, return: r.name, requested: dmy(r.createdAt), days_waiting: Math.floor((Date.now() - new Date(r.createdAt).getTime()) / 864e5), items: itemsOf(r).map(({ shoes, ...x }) => x) })),
      note: "Approve / decline in Shopify admin › Orders › the order › Returns. Never quote a client's e-mail or name in the team chat beyond what is needed.",
    };
  } catch (e) {
    console.error("[returns] list", String(e).slice(0, 200));
    return { error: `Shopify returns are not readable: ${String(e).slice(0, 160)}` };
  }
}

const LANG = (loc: string | null | undefined) => { const l = (loc ?? "").slice(0, 2).toLowerCase(); return l === "et" || l === "ru" || l === "fi" ? l : "en"; };

/** The team's standard letter (owner's template 04.12, Russian; the same meaning in ET / EN / FI). */
export function returnMail(lang: string, firstName: string, order: string, items: ReturnType<typeof itemsOf>) {
  const shoes = items.some((i) => i.shoes);
  const said = items.map((i) => [i.reason, i.client_note].filter(Boolean).join(" — ")).filter(Boolean).join("; ");
  const n = firstName.trim();
  if (lang === "ru") return {
    subject: `Ваш запрос на возврат — заказ ${order}`,
    text: `Здравствуйте${n ? `, ${n}` : ""}!\n\nМы получили Ваш запрос на возврат ${shoes ? "туфель" : "товара"} и хотели бы уточнить, что именно Вам не подошло.${said ? ` В запросе указано: «${said}».` : ""}\n\nВозможно, дело в размере или посадке${shoes ? " обуви" : ""}? Если это так, мы с удовольствием поможем Вам подобрать более подходящий размер или предложим альтернативную модель.\n\nПодскажите, пожалуйста, с чем связана причина возврата? Нам важно понять ситуацию, чтобы мы могли предложить Вам наиболее удобное решение.\n\nБудем рады Вашему ответу!\n\nС уважением,\nкоманда DEESSE\nDEESSE OÜ`,
  };
  if (lang === "et") return {
    subject: `Teie tagastustaotlus — tellimus ${order}`,
    text: `Tere${n ? `, ${n}` : ""}!\n\nSaime Teie tagastustaotluse ${shoes ? "kingade" : "toote"} kohta ja sooviksime täpsustada, mis täpsemalt ei sobinud.${said ? ` Taotluses on märgitud: „${said}“.` : ""}\n\nVõib-olla on asi suuruses või istuvuses? Kui nii, aitame meelsasti valida sobivama suuruse või pakume mõne teise mudeli.\n\nPalun andke teada, mis on tagastamise põhjus — nii saame pakkuda Teile kõige mugavama lahenduse.\n\nOotame Teie vastust!\n\nLugupidamisega\nDEESSE meeskond\nDEESSE OÜ`,
  };
  if (lang === "fi") return {
    subject: `Palautuspyyntösi — tilaus ${order}`,
    text: `Hei${n ? ` ${n}` : ""}!\n\nSaimme palautuspyyntösi ${shoes ? "kengistä" : "tuotteesta"} ja haluaisimme tarkentaa, mikä ei sopinut.${said ? ` Pyynnössä mainitaan: ”${said}”.` : ""}\n\nOnko kyse ehkä koosta tai istuvuudesta? Jos näin on, autamme mielellämme löytämään sopivamman koon tai ehdotamme toista mallia.\n\nKertoisitko, mikä on palautuksen syy? Näin voimme tarjota sinulle sopivimman ratkaisun.\n\nOdotamme vastaustasi!\n\nYstävällisin terveisin\nDEESSE-tiimi\nDEESSE OÜ`,
  };
  return {
    subject: `Your return request — order ${order}`,
    text: `Hello${n ? ` ${n}` : ""}!\n\nWe have received your return request for the ${shoes ? "shoes" : "item"} and would like to understand what exactly did not suit you.${said ? ` The request says: “${said}”.` : ""}\n\nCould it be the size or the fit? If so, we will gladly help you choose a better size or suggest an alternative model.\n\nCould you please tell us the reason for the return? It helps us offer you the most convenient solution.\n\nWe look forward to your reply!\n\nKind regards,\nthe DEESSE team\nDEESSE OÜ`,
  };
}

const TEST_MAIL = /@deesse\.ee$|@deessestudio\.ee$|alisia|test/i;

/** Every 10 min: new requests -> team card + the clarifying letter (once per return). */
export async function sweepReturnRequests() {
  // PM 04.12: the first run waits for the read_returns scope (an access error must not start the clock and skip the list)
  let since = (await prisma.setting.findUnique({ where: { key: "returns_since2" } }))?.value;
  if (!since) {
    // first run: older requests are not mailed (the team may have answered them); they are listed once for the team
    const old = await returnRequestsForTeam();
    if ("error" in old) { console.error("[returns] first run", old.error); return; }
    since = new Date().toISOString();
    await prisma.setting.create({ data: { key: "returns_since2", value: since } });
    const openOld = "open_requests" in old ? old.open_requests ?? [] : [];
    if (openOld.length)
      await notifyTeam(`↩️ Открытые запросы на возврат в Shopify (не одобрены и не отклонены):\n${openOld.map((x) => `• ${x.return} от ${x.requested} (${x.days_waiting} дн.): ${x.items.map((i) => `${i.item}${i.reason ? ` — ${i.reason}` : ""}`).join("; ")}`).join("\n")}\nРешение: Shopify › Заказы › заказ › Returns. Новые запросы Дейси теперь показывает здесь сразу и пишет клиентке письмо с уточнением причины.`);
    return;
  }
  let list: Awaited<ReturnType<typeof openRequests>>;
  try { list = await openRequests(); } catch (e) { console.error("[returns] sweep", String(e).slice(0, 200)); return; }
  for (const { o, r } of list) {
    if (new Date(r.createdAt) <= new Date(since)) continue;
    const key = `return_seen:${r.id}`;
    if (await prisma.setting.findUnique({ where: { key } })) continue;
    await prisma.setting.create({ data: { key, value: new Date().toISOString() } });
    const items = itemsOf(r);
    const lang = LANG(o.customerLocale);
    const first = o.customer?.firstName || o.billingAddress?.firstName || "";
    let mailed = "";
    // PM 26.12 (#2059-R1): the client had explained the reason in her e-mail the day before (handoff open) AND in the request note -> the
    // clarifying letter asked her again. No letter when her own note already explains it or she wrote to us about it in the last 7 days.
    const explained = items.some((i) => (i.client_note || "").replace(/\s+/g, " ").trim().length >= 20);
    const talked = o.email ? await prisma.chatSession.findFirst({ where: { customerEmail: { equals: o.email, mode: "insensitive" }, updatedAt: { gte: new Date(Date.now() - 7 * 864e5) } }, select: { id: true } }).catch(() => null) : null;
    if (explained || talked) {
      mailed = `\n✉️ Письмо с уточнением не отправлено: клиентка уже объяснила причину${talked ? " (переписка с ней уже идёт в почте)" : ""}.`;
    } else if (o.email && !TEST_MAIL.test(o.email)) {
      const m = returnMail(lang, first, o.name, items);
      const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      await prisma.setting.create({ data: { key: `outbox:${id}`, value: JSON.stringify({ to: o.email, subject: m.subject, text: m.text, sessionId: `return:${r.name}`, at: new Date().toISOString() }) } });
      mailed = `\n✉️ Клиентке ушло письмо с уточнением причины (${lang.toUpperCase()}); её ответ придёт в почту магазина.`;
    } else mailed = "\n✉️ Письмо не отправлено (нет e-mail или тестовый адрес).";
    console.log(`[returns] new ${r.name} mailed=${Boolean(mailed.includes("ушло"))}`);
    await notifyTeam(`↩️ Новый запрос на возврат ${r.name} (заказ ${o.name} от ${dmy(o.createdAt)}):\n${items.map((i) => `• ${i.quantity} × ${i.item}${i.reason ? ` — причина: ${i.reason}` : ""}${i.client_note ? ` — «${i.client_note}»` : ""}`).join("\n")}${mailed}\nОдобрить / отклонить: Shopify › Заказы › ${o.name} › Returns.`);
  }
}

export const RETURN_STATUS_RU = STATUS_RU;
