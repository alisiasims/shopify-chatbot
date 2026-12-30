import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { appUrl, notifyTeam, notifyTeamId, telegramTarget, tg } from "@/lib/notify";
import type { ToolDef } from "@/lib/llm";
import { brief, findVariant, getCatalog, getExtras, getProduct, getStock, searchProducts } from "./catalog";
import { SHOP_URL, type Channel } from "./knowledge";
import { paymentSmsText, sendSms, smsReady } from "./sms";
import { productFacts } from "./productFacts";
import { exchangeQuote, mergeClientCase } from "./cases";
import { admin, adminReady, createOrder, deliveryOptions, orderByNumber, orderByTracking, orderForTeam, ordersByEmail, shippingCountryCode, parseShippingQuote, type ShippingQuote, type OrderItem } from "./shopify";

/** Team notices are in Russian (owner 06.11: Yulia does not read Estonian). */
const CHANNEL_RU: Record<string, string> = { phone: "звонок", web: "чат на сайте", instagram: "Instagram", messenger: "Messenger", email: "почта", app: "тест" };
const REASON_RU: Record<string, string> = {
  complaint: "жалоба", defect: "брак", return: "возврат / обмен", exchange: "обмен", wholesale: "опт", custom: "индивидуальный заказ",
  custom_order: "индивидуальный заказ", unknown_answer: "нет ответа в базе", asks_for_human: "клиент просит человека", other: "другое",
  defect_or_wrong_item: "брак / не тот товар", return_exchange: "возврат / обмен", order_question: "вопрос по заказу", payment_proof: "скрин оплаты — проверьте поступление",
};

export type ToolContext = {
  sessionId: string;
  channel: Channel;
  discountGiven: boolean;
  /** e-mail confirmed by the channel (Gmail sender) - allows order lookup without an order number */
  verifiedEmail?: string | null;
  /** phone calls: the caller's number (ElevenLabs system__caller_id) - the payment link can go there by SMS (owner 18.11) */
  callerPhone?: string | null;
  /** collected while the agent runs; saved in Message.meta */
  out: {
    products: string[];
    cartUrl?: string;
    order?: string;
    discount?: string;
    handoff?: string;
    skip?: { category: string; reason: string };
    tools: string[];
    /** PM 10.11: real tracking links from order_status - guardLinks keeps them (it replaced a DPD link with deesse.ee) */
    links?: string[];
  };
};

/** the tracking URLs of orders (shipments[].tracking[].url) */
export function trackingUrls(orders: unknown[]): string[] {
  const out: string[] = [];
  for (const o of orders as { shipments?: { tracking?: { url?: string | null }[] }[] }[])
    for (const sh of o?.shipments ?? []) for (const t of sh?.tracking ?? []) if (t?.url && /^https?:\/\//.test(t.url)) out.push(t.url);
  return out;
}

export const discountCode = () => process.env.DISCOUNT_CODE?.trim() || "";
export const discountLabel = () => process.env.DISCOUNT_LABEL?.trim() || "10%";
export const orderLookupReady = adminReady;

export function toolDefs(channel: Channel): ToolDef[] {
  const tools: ToolDef[] = [
    {
      name: "search_products",
      description:
        "Search the live DEESSE catalog. Write the query in ENGLISH keywords as products are named in English (e.g. 'pleaser platform sandal black', 'boots', 'knee pads', 'shoe protector', 'grip', 'bodysuit glitter'). Pass the client's size in `size`. Returns up to 8 products with price, heel/platform height, which sizes are in our own stock now (Showroom Tatari 64 / Studio Ehitajate tee 114b) and which sizes are only on order. Products with the client's size in our stock come first.",
      input_schema: {
        type: "object",
        properties: {
          query: { type: "string" },
          max_price: { type: "number", description: "EUR" },
          min_price: { type: "number", description: "EUR" },
          size: { type: "string", description: "only products with this size available, e.g. '38' or 'M'" },
          in_stock_only: { type: "boolean", description: "only products in the Tallinn stock" },
        },
        required: ["query"],
      },
    },
    {
      name: "get_product",
      description: "Full details of one product: description, all variants with variant_id, size and availability. Use before making a cart link.",
      input_schema: {
        type: "object",
        properties: { handle: { type: "string", description: "product handle or product URL" } },
        required: ["handle"],
      },
    },
    {
      name: "make_cart_link",
      description:
        "Create a checkout link that puts the chosen variants into the client's deesse.ee cart. Use only variant_ids from get_product. The client pays at the Shopify checkout.",
      input_schema: {
        type: "object",
        properties: {
          items: {
            type: "array",
            items: {
              type: "object",
              properties: { variant_id: { type: "string" }, quantity: { type: "integer", minimum: 1, maximum: 10 } },
              required: ["variant_id"],
            },
          },
        },
        required: ["items"],
      },
    },
    ...(adminReady()
      ? [
          {
            name: "delivery_options",
            description:
              "Real delivery options and prices for the chosen items to the client's address: local pickup in Tallinn (free), parcel lockers nearest to the address (Omniva, DPD, SmartPosti, Unisend…) and couriers. Needs at least the country; city and/or postcode give the nearest lockers.",
            input_schema: {
              type: "object",
              properties: {
                items: { type: "array", items: { type: "object", properties: { variant_id: { type: "string" }, quantity: { type: "integer" } }, required: ["variant_id"] } },
                country: { type: "string", description: "Exact two-letter destination country/territory code, e.g. EE, IN, AT, AU; never a country name or a guessed default" },
                city: { type: "string" },
                zip: { type: "string" },
                address1: { type: "string", description: "street address, for couriers" },
              },
              required: ["items", "country"],
            },
          },
          {
            name: "create_order",
            description:
              "Create the client's order with the chosen delivery and get the payment link (secure Shopify checkout, card / bank link / Apple Pay). Only after the client confirmed products, sizes and delivery, and gave name + e-mail (+ phone for parcel lockers and couriers). The order becomes paid and real when the client pays.",
            input_schema: {
              type: "object",
              properties: {
                items: { type: "array", items: { type: "object", properties: { variant_id: { type: "string" }, quantity: { type: "integer" } }, required: ["variant_id"] } },
                delivery_title: { type: "string", description: "exact title from delivery_options" },
                delivery_quote: { type: "string", description: "Exact price from the selected delivery_options result, e.g. 12.30 EUR, when available. Do not invent it." },
                first_name: { type: "string" },
                last_name: { type: "string" },
                email: { type: "string" },
                phone: { type: "string" },
                country: { type: "string", description: "Exact two-letter destination code used in delivery_options" },
                city: { type: "string" },
                zip: { type: "string" },
                address1: { type: "string" },
                note: { type: "string", description: "short note for the shop team, e.g. gift wrapping" },
                discount_code: { type: "string", description: "a discount code the client gave (influencer / gift code)" },
              },
              required: ["items", "delivery_title", "first_name", "email", "country"],
            },
          },
        ]
      : []),
    {
      name: "handoff_to_human",
      description:
        "Pass the conversation to a DEESSE colleague (complaint, defect, return/exchange of an order, wholesale, custom order, unknown answer, the client asks for a person). The team gets a message with your summary.",
      input_schema: {
        type: "object",
        properties: {
          reason: { type: "string", enum: ["complaint", "defect_or_wrong_item", "return_exchange", "order_question", "payment_proof", "wholesale", "custom_order", "unknown_answer", "asks_for_human", "other"] },
          summary: { type: "string", description: "2-4 sentences for the colleague, ALWAYS IN RUSSIAN whatever the client's language (owner 06.11: the team reads Russian, Yulia does not read Estonian): what the client wants, products, order number. Quote the client's key words in the original language only if needed. No health details END with a separate line «Что сделать: …» - ONE concrete action for the colleague (e.g. «Что сделать: приложить счёт по заказу #1796 и отправить черновик», «Что сделать: проверить, ушёл ли возврат 263,70 €, и написать клиентке дату»)." },
          urgent: { type: "boolean", description: "true when the client must not wait for the normal queue: we owe the client money (a refund she did not receive), she writes AGAIN about the same unsolved problem, she has waited more than 3 days, or she mentions a dispute / chargeback / the bank / a public review." },
          client_name: { type: "string" },
          client_email: { type: "string" },
          order_number: { type: "string" },
        },
        required: ["reason", "summary"],
      },
    },
  ];
  if (channel !== "app")
    tools.push({
      name: "gift_card_help",
      description:
        "A client's DEESSE gift card code is refused at checkout (owner 18.11: «пусть Дейси решит сама»). Ask ONLY the LAST 4 characters of the code (never the whole code). action 'check' says whether such a shop gift card exists, is active and has money on it; action 'resend' e-mails the gift card again to the address it was bought with, so she can copy the code exactly (most refusals are typos: 0/O, 1/I, spaces). Studio gift cards are not shop cards.",
      input_schema: {
        type: "object",
        properties: {
          last4: { type: "string", description: "the last 4 characters of the code" },
          action: { type: "string", enum: ["check", "resend"] },
        },
        required: ["last4", "action"],
      },
    });
  if (channel !== "app" && channel !== "email")
    tools.push({
      name: "ask_team",
      description:
        "Ask the DEESSE team in Telegram a short question you cannot answer from the tools (e.g. can we hold a size until Friday, is a colour coming back, can the client pick up today at 18:00). The team answers in Telegram and you answer the client yourself as soon as they reply. Tell the client in one line that you are checking with a colleague and will write back here. Do not use for complaints, returns or defects (handoff_to_human).",
      input_schema: {
        type: "object",
        properties: { question: { type: "string", description: "IN RUSSIAN, one or two sentences, with the product / size / order it is about" } },
        required: ["question"],
      },
    });
  if (channel === "web" || channel === "instagram" || channel === "messenger")
    tools.push({
      name: "save_contact",
      description:
        "Owner 20.11: the client gave her phone and / or e-mail so a DEESSE manager can contact her directly (or so the answer reaches her if she closes the site). Saves it on the chat and tells the team in Telegram (next to the open question). Call it as soon as she gives a contact.",
      input_schema: {
        type: "object",
        properties: {
          phone: { type: "string" },
          email: { type: "string" },
          name: { type: "string" },
          prefers: { type: "string", enum: ["phone", "email", "chat"], description: "how she wants the manager to contact her" },
        },
      },
    });
  if (channel !== "app")
    tools.push({
      name: "add_team_task",
      description:
        "Add a task for the shop team (shown in the shift list at 15:00): something a person must do physically or later - hold / reserve a size for a client, prepare an order for pickup at the showroom at a time, check if an item is in the studio, call back. Not for questions (ask_team) or complaints (handoff_to_human).",
      input_schema: {
        type: "object",
        properties: { text: { type: "string", description: "IN RUSSIAN: what to do, for whom (name), product and size, by when" } },
        required: ["text"],
      },
    });
  if (discountCode())
    tools.push({
      name: "offer_discount",
      description: "Only when the client hesitates because of the price and is ready to buy. Returns a discount code (once per conversation).",
      input_schema: { type: "object", properties: { why: { type: "string" } }, required: ["why"] },
    });
  if (orderLookupReady())
    tools.push({
      name: "order_status",
      description:
        "Status, delivery method and tracking of the client's order. Needs the order number AND the e-mail used for the order (details only if both match). On e-mail the sender's address is already verified: then the order number may be omitted to get the latest orders.",
      input_schema: {
        type: "object",
        properties: { order_number: { type: "string" }, email: { type: "string" } },
      },
    });
  if (orderLookupReady() && channel !== "app" && channel !== "phone")
    tools.push({
      name: "exchange_quote",
      description:
        "Owner 27.12: a client wants ANOTHER item / size / colour instead of one in her order. Returns the exact price difference (what she paid for the old line, the new item with the same discount), the real stock at both our locations and whether the old item is already shipped. Call it BEFORE you name any difference; get new_variant_id from get_product.",
      input_schema: {
        type: "object",
        properties: {
          order_number: { type: "string" },
          email: { type: "string", description: "the e-mail of the order (on e-mail the sender is used)" },
          old_item: { type: "string", description: "title and size of the item she gives back" },
          new_variant_id: { type: "string" },
        },
        required: ["order_number", "old_item", "new_variant_id"],
      },
    });
  if (channel === "email")
    tools.push({
      name: "skip_email",
      description:
        "The e-mail is not from a customer who needs an answer: advert, newsletter, invoice, cold sales / supplier offer, spam, automatic notification - or a letter from OUR OWN supplier / partner / service we already work with (category=partner: prices, our order, a delivery, a question to us - the team must answer it, so it goes into the team's task list; say in reason who writes and what they want) - or a COLLABORATION offer (influencer, blogger, photographer, brand, media, event, sponsorship, barter); collaborations go to the owner's «Сотрудничество» list. No reply will be drafted.",
      input_schema: {
        type: "object",
        properties: {
          category: { type: "string", enum: ["advert", "newsletter", "invoice", "supplier", "partner", "spam", "notification", "collaboration", "other"] },
          reason: { type: "string", description: "in Russian, one sentence for the team; for an invoice say if anything looks suspicious (changed bank details / IBAN, unknown company, pressure to pay urgently)" },
        },
        required: ["category", "reason"],
      },
    });
  else if (channel !== "app")
    tools.push({
      name: "mark_conversation",
      description:
        "The message is not from a buying client. type=spam: bots, «promote your page / get followers», phishing, «your account violates…», crypto, nonsense - you will not answer at all. type=collaboration: an influencer, blogger, photographer, brand, media, event or sponsorship offer, barter request - the owner decides; reply with ONE short polite line in the client's language (thank you, the team will look at the offer and answer), never promise free products, discounts or barter.",
      input_schema: {
        type: "object",
        properties: {
          type: { type: "string", enum: ["spam", "collaboration"] },
          summary: { type: "string", description: "in Russian, 1-2 sentences for the team: who and what they offer" },
        },
        required: ["type", "summary"],
      },
    });
  return tools;
}

type Input = Record<string, unknown>;
/** A task about something that happens tomorrow before the 15:00 shift list («завтра … до 15:00», «завтра в 13:00», «завтра утром»). */
/** PM 20.12 (call 20.12 13:30: a showroom visit TODAY 19-20 on a Sunday sat 2 h+ with no reminder - no shift list on Sundays):
 *  a task for TODAY -> one «⏰ Напоминание» 90 min later if it is still open. */
export const taskToday = (t: string) => /сегодня/i.test(t) && !/завтра/i.test(t);
export const taskTomorrowMorning = (t: string) => /завтра(?!к)/i.test(t) && (/(^|\D)(0?[7-9]|1[0-4]):[0-5]\d/.test(t) || /до\s*15:00|утр(ом|а)\b|утром/i.test(t));
const str = (v: unknown) => (typeof v === "string" ? v.trim() : v == null ? "" : String(v));

// Hash the normalized destination into the idempotency key; never put the address in a setting key or log.
function shippingOrderKey(session: string, items: OrderItem[], title: string, country: string, input: Input): string {
  const clean = (v: unknown) => str(v).normalize("NFC").replace(/\s+/gu, " ").toLowerCase();
  const identity = JSON.stringify([session, items.map((i) => `${str(i.variant_id)}x${Number(i.quantity) || 1}`).sort(),
    clean(title), country, clean(input.city), clean(input.zip).replace(/\s+/gu, ""), clean(input.address1)]);
  return `order_once:${session}:destination:${createHash("sha256").update(identity).digest("hex")}`;
}

// An optional quoted amount must never create a second draft when a retry omitted it.
// Check its exact cents/currency against the previously created draft rather than vary the idempotency key.
function reuseShippingOrder(value: string, quote: ShippingQuote | null): string {
  if (!quote) return value;
  try {
    const delivery = JSON.parse(value).delivery;
    const match = typeof delivery === "string" ? /\(([^()]*)\)$/.exec(delivery) : null;
    const previous = parseShippingQuote(match?.[1]);
    if (previous?.cents === quote.cents && previous.currency === quote.currency) return value;
  } catch { /* do not reuse an unverifiable draft price */ }
  return JSON.stringify({ error: "An existing draft for this destination has a different or unverified delivery price. Ask the team to review it; do not make a second draft or send the previous payment link." });
}

/** PM 24.11: supplier / partner letters of the last 10 days (Deisi's skip_email category=partner notes) that name a model code of these order items. */
async function supplierNews(items: string[]): Promise<string[]> {
  const codes = new Set<string>();
  for (const it of items) for (const w of it.toUpperCase().split(/[^A-Z0-9]+/)) if (w.length >= 3 && /\d/.test(w) && !/^\d{1,2}$/.test(w)) codes.add(w);
  if (!codes.size) return [];
  // Deisi's skip_email category=partner replies keep the letter's gist in meta.skip.reason (one per supplier letter, also when the task was already open)
  const rows = await prisma.message.findMany({
    where: { role: "assistant", createdAt: { gte: new Date(Date.now() - 10 * 86400_000) }, meta: { path: ["skip", "category"], equals: "partner" } },
    orderBy: { createdAt: "desc" },
    take: 40,
    select: { meta: true, createdAt: true },
  });
  return rows
    .map((r) => ({ at: r.createdAt, text: String((r.meta as { skip?: { reason?: string } } | null)?.skip?.reason ?? "") }))
    .filter((t) => t.text && [...codes].some((c) => t.text.toUpperCase().includes(c)))
    .slice(0, 3)
    .map((t) => `${t.at.toISOString().slice(0, 10)}: ${t.text.slice(0, 350)}`);
}

/** Growth 25.11 (Юлия 25.11: «если по заказу узнаем, что модели нет и не будет, её надо архивировать на сайте»; COURTLY3005/BNY task stood 42 h):
 * a supplier letter that says a model is discontinued / will not come back -> the products of that model still on the site, with sizes and an admin link,
 * so the team archives (or fixes sizes) in one click. Read-only: Deisi never changes the catalog herself. */
const GONE_RE = /discontinu|no longer (?:be )?(?:produc|availab|made)|out of production|not (?:be )?restock|won.?t (?:be )?restock|end of life|сним\w* с производства|сняли с производства|снят\w* с производства|не будет|не выпуска|больше не (?:производ|выпуска|будет)|рестока ждать не стоит/i;
export async function goneModelsOnSite(text: string): Promise<string> {
  if (!GONE_RE.test(text)) return "";
  const norm = (x: string) => x.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const codes = new Set<string>();
  // Pleaser order codes are short (FLAM1020 = Flamingo-1020, ADO-708 = Adore-708)
  const LONG: Record<string, string> = { FLAM: "FLAMINGO", ADO: "ADORE", DEL: "DELIGHT", SED: "SEDUCE", BEJ: "BEJEWELED", INF: "INFINITY", SKY: "SKY", PLE: "PLEASER" };
  for (const m of text.toUpperCase().matchAll(/\b([A-Z]{3,}[- ]?\d{3,4}[A-Z]{0,4})\b/g)) {
    const c = norm(m[1]);
    codes.add(c);
    const [, w, d] = c.match(/^([A-Z]+)(\d.*)$/) || [];
    if (w && LONG[w] && LONG[w] !== w) codes.add(LONG[w] + d);
  }
  if (!codes.size) return "";
  const shop = String(process.env.SHOPIFY_STORE_DOMAIN || "").replace(/\.myshopify\.com.*$/, "").replace(/^https?:\/\//, "");
  const hits: string[] = [];
  for (const p of await getCatalog().catch(() => [])) {
    const hay = norm([p.title, p.handle, ...p.variants.map((v) => v.sku || "")].join(" "));
    if (![...codes].some((c) => hay.includes(c))) continue;
    const sizes = p.variants.filter((v) => v.available).map((v) => v.title).slice(0, 12);
    hits.push(`• ${p.title} — ${sizes.length ? "на сайте можно купить: " + sizes.join(", ") : "нет доступных размеров"}${shop ? ` · https://admin.shopify.com/store/${shop}/products/${p.id}` : ""}`);
    if (hits.length >= 6) break;
  }
  if (!hits.length) return `\nНа сайте модель ${[...codes].join(", ")} не нашла (уже снята).`;
  return `\nЭта модель ещё на сайте — если её нет и не будет, архивируйте товар (или уберите размеры), чтобы её не заказывали:\n${hits.join("\n")}`;
}

/** PM 15.12: a carrier's letter (Nova Post, DPD, Omniva …) names only the tracking number -> the order behind it, for the team's card. */
export async function parcelOrders(text: string): Promise<string> {
  // PM 28.12: Smartpost codes are 12 digits (701528888208)
  const codes = [...new Set(text.toUpperCase().match(/\b(?:[A-Z]{2,4}\d{8,18}[A-Z]{0,2}|\d{14}|\d{12})\b/g) ?? [])].slice(0, 3);
  const lines: string[] = [];
  for (const c of codes) {
    const w = await prisma.shipmentWatch.findFirst({ where: { OR: [{ parcelId: c }, { trackingLink: { contains: c } }] }, select: { orderRef: true } }).catch(() => null);
    const num = w?.orderRef?.match(/\d{3,}/)?.[0];
    const o = num ? await orderForTeam(num).catch(() => null) : null;
    const hit = o ? { order: o.order, customer: o.customer, email: o.email } : await orderByTracking(c).catch((e) => { console.error("[parcel] order lookup", e); return null; });
    if (hit) lines.push(`📦 ${c} = заказ ${hit.order}${hit.customer ? ` · ${hit.customer}` : ""}${hit.email ? ` · ${hit.email}` : ""}`);
  }
  return lines.length ? `\n${lines.join("\n")}` : "";
}

/** skip_email categories -> inbox section (owner 06.11: separate sections for spam and collaborations). */
function topicFor(category: string): "spam" | "collab" | null {
  if (category === "collaboration") return "collab";
  return ["advert", "newsletter", "spam", "notification", "supplier"].includes(category) ? "spam" : null;
}

async function setTopic(ctx: ToolContext, topic: "spam" | "collab", summary: string) {
  if (ctx.sessionId === "team") return;
  const s = await prisma.chatSession.update({ where: { id: ctx.sessionId }, data: { topic }, select: { customerName: true, customerEmail: true, title: true } });
  // PM 08.12 (Amici Dancers letter): add_team_task + skip_email(collaboration) in one turn gave TWO team messages 0.3 s apart with
  // the same content (📝 task + 🤝 card). A task made for this chat in the last 10 min already tells the team -> no extra card.
  const task = topic === "collab"
    ? await prisma.teamTask.findFirst({ where: { sessionId: ctx.sessionId, createdAt: { gte: new Date(Date.now() - 10 * 60_000) } }, select: { id: true } }).catch(() => null)
    : null;
  if (topic === "collab" && !task)
    await notifyTeam(`🤝 Сотрудничество · ${CHANNEL_RU[ctx.channel] ?? ctx.channel} · ${s.customerName || s.customerEmail || s.title}\n${summary.slice(0, 600)}\nРаздел «Сотрудничество» в Shopify → Приложения → Deisi.`);
}

/** Estonian city -> a centre postcode, so lockers near the city are found when the caller names only the city (owner 18.11). */
const CITY_CENTRE_ZIP: Record<string, string> = {
  tallinn: "10111", tallinna: "10111", таллин: "10111", таллинн: "10111",
  tartu: "51003", тарту: "51003", pärnu: "80010", parnu: "80010", пярну: "80010", narva: "20308", нарва: "20308",
  "kohtla-järve": "30328", "кохтла-ярве": "30328", viljandi: "71020", вильянди: "71020", rakvere: "44307", раквере: "44307",
  maardu: "74111", маарду: "74111", kuressaare: "93819", курессааре: "93819", haapsalu: "90502", хаапсалу: "90502",
  keila: "76607", кейла: "76607", jõhvi: "41531", йыхви: "41531", paide: "72711", valga: "68203", võru: "65608", saue: "76505",
  sillamäe: "40231", силламяэ: "40231", "saku": "75501", "viimsi": "74001", "rae": "75301", "jüri": "75301",
};

export async function runTool(name: string, input: Input, ctx: ToolContext): Promise<string> {
  ctx.out.tools.push(name);
  switch (name) {
    case "search_products": {
      const res = await searchProducts({
        query: str(input.query),
        maxPrice: typeof input.max_price === "number" ? input.max_price : undefined,
        minPrice: typeof input.min_price === "number" ? input.min_price : undefined,
        size: str(input.size) || undefined,
        inStockOnly: input.in_stock_only === true,
      });
      if (!res.items.length) return JSON.stringify({ found: 0, note: "Nothing matched. Try other English keywords, or ask the client for details." });
      return JSON.stringify({ found: res.total, showing: res.items.map((p) => brief(p, res.local, res.extras)) });
    }
    case "get_product": {
      const p = await getProduct(str(input.handle));
      if (!p) return JSON.stringify({ error: "No product with this handle. Use search_products first." });
      if (!ctx.out.products.includes(p.handle)) ctx.out.products.push(p.handle);
      const [local, extra, facts] = await Promise.all([getStock(), getExtras(), productFacts(p.handle)]);
      return JSON.stringify({
        ...brief(p, local, extra),
        description: p.body.slice(0, 900),
        ...(facts.length ? { team_facts: facts } : {}),
        tags: p.tags,
        options: p.options.map((o) => `${o.name}: ${o.values.join(", ")}`),
        variants: p.variants.map((v) => ({
          variant_id: v.id,
          title: v.title,
          price: v.price,
          in_our_stock: (local[v.id]?.showroom ?? 0) + (local[v.id]?.studio ?? 0) > 0,
          orderable: v.available,
        })),
      });
    }
    case "make_cart_link": {
      const items = Array.isArray(input.items) ? (input.items as Input[]) : [];
      if (!items.length) return JSON.stringify({ error: "No items" });
      const parts: string[] = [];
      const lines: string[] = [];
      let total = 0;
      for (const it of items) {
        const found = await findVariant(str(it.variant_id));
        if (!found) return JSON.stringify({ error: `Unknown variant_id ${str(it.variant_id)}. Use variant_id from get_product.` });
        if (!found.variant.available) return JSON.stringify({ error: `${found.product.title} (${found.variant.title}) is not available.` });
        const qty = Math.min(10, Math.max(1, Number(it.quantity) || 1));
        parts.push(`${found.variant.id}:${qty}`);
        total += found.variant.price * qty;
        lines.push(`${qty} × ${found.product.title}${found.variant.title !== "Default Title" ? ` (${found.variant.title})` : ""} – ${found.variant.price.toFixed(2)} EUR`);
        if (!ctx.out.products.includes(found.product.handle)) ctx.out.products.push(found.product.handle);
      }
      const params = new URLSearchParams({ utm_source: "deisi", utm_medium: ctx.channel });
      if (ctx.out.discount) params.set("discount", ctx.out.discount);
      const url = `${SHOP_URL}/cart/${parts.join(",")}?${params.toString()}`;
      ctx.out.cartUrl = url;
      const freeShip = total >= 175 ? "Free parcel-machine delivery applies (over 175 EUR)." : `Add ${(175 - total).toFixed(2)} EUR more for free parcel-machine delivery.`;
      return JSON.stringify({ cart_url: url, items: lines, subtotal: `${total.toFixed(2)} EUR`, delivery: freeShip, note: "Delivery cost is shown at checkout. The order exists only after payment." });
    }
    case "offer_discount": {
      if (ctx.discountGiven || ctx.out.discount) return JSON.stringify({ error: "A discount was already offered in this conversation." });
      const code = discountCode();
      if (!code) return JSON.stringify({ error: "No discount available." });
      ctx.out.discount = code;
      return JSON.stringify({ code, value: discountLabel(), note: "Applied automatically by cart links made after this. Offer it once, warmly, without pressure." });
    }
    case "order_status": {
      const number = str(input.order_number);
      const email = str(input.email).toLowerCase() || ctx.verifiedEmail || "";
      if (!number) {
        if (!ctx.verifiedEmail) return JSON.stringify({ error: "Ask for the order number and the e-mail used for the order." });
        const list = await ordersByEmail(ctx.verifiedEmail);
        ctx.out.links = [...(ctx.out.links ?? []), ...trackingUrls(list)];
        return JSON.stringify(list.length ? { orders: list } : { found: false, note: "No orders for this e-mail. Ask for the order number." });
      }
      if (!email.includes("@")) return JSON.stringify({ error: "Need the e-mail used for the order too." });
      const o = await orderByNumber(number, email);
      if (o) ctx.out.links = [...(ctx.out.links ?? []), ...trackingUrls([o])];
      const news = o ? await supplierNews(o.items).catch(() => []) : [];
      // owner 04.12: the order's Shopify return requests (status, items, reason) so Deisi sees them
      const rets = o ? await import("./returns").then((m) => m.returnsForOrder(o.order)).catch(() => null) : null;
      if (o)
        return JSON.stringify({
          found: true,
          order: o,
          ...(rets && rets.length
            ? {
                returns: rets,
                returns_note:
                  "RETURNS (owner 04.12): status REQUESTED = she asked for a return in the shop, the team has not decided yet (we e-mailed her asking what did not fit - offer a better size / another model if it is size or fit); OPEN = approved, we are waiting for the parcel; CLOSED = done (the refund shows in money.refunds). Say the status in plain words; never approve, decline or promise a refund yourself - for a decision or a refund question hand over (handoff_to_human) with the return number and items.",
              }
            : {}),
          // PM 24.11 (#1921): Pleaser had answered «discontinued / no size 9» 1 h before, Deisi still promised «we'll e-mail when the supplier confirms»
          ...(news.length
            ? {
                supplier_news_team_only: news,
                supplier_news_note:
                  "TEAM-ONLY: our supplier's latest letters that may be about items of this order (check the model / size). Never quote them to the client and never promise anything they contradict (e.g. «we'll confirm soon» when the supplier already said discontinued / no size); put the relevant fact into the handoff note so the team decides what to offer.",
              }
            : {}),
          note:
            "UNFULFILLED = being prepared (1-2 business days after payment); FULFILLED = shipped, give the tracking link if there is one." +
            " A shipment dated TODAY (PM 02.12, #1867: «left us today» while the parcel was only packed with a label) = packed and labelled today, it may still be with us before the carrier picks it up: say «packed and being sent today», never «has left us»; if she wants a change, say the team will check whether the parcel can still be changed (handoff)." +
            " MONEY (growth 27.11): money.paid_total is in the client's own currency; refunds / refunded_total are what Shopify already sent back. A refund question: say these facts yourself (never ask her how much she got), never promise the rest - put paid_total and the refunds into the handoff note (order_total_minus_refunds is the WHOLE order minus refunds, not the sum owed for a partial return - never tell it to the client as owed)." +
            ("preorder" in o
              ? " PRE-ORDER (growth 23.11): give the client the concrete expectation yourself - usually shipped by usual_ship_by, at the latest by latest_ship_by (an estimate, not a promise) - and that she gets the tracking link by e-mail when it ships. Within the window: no handoff; call add_team_task «уточнить у поставщика дату поступления <items>, заказ <order>» only when stage is «late in the window». PAST the 21 business days: apologise, give the same facts and hand over (handoff_to_human) with them."
              : ""),
        });
      // growth 23.11 (#1835: the client gave the number, the order was on another e-mail -> «статус я проверить не смогла»): the status for the TEAM only
      const t = await orderForTeam(number).catch(() => null);
      return JSON.stringify({
        found: false,
        note: "No order matches this number and e-mail. Ask the client to check both (the e-mail from the order confirmation).",
        ...(t
          ? {
              team_only: { order: t.order, created: t.created, payment: t.payment, fulfillment: t.fulfillment, shipped: t.shipments.length > 0, ...("preorder" in t && t.preorder ? { preorder_stage: t.preorder.stage, latest_ship_by: t.preorder.latest_ship_by } : {}) },
              team_only_note:
                "INTERNAL: this order number exists but is on ANOTHER e-mail. Tell the client NOTHING about it (not that it exists, no status, items or dates). If you hand over / ask the team, put these facts in the note so the colleague does not have to look them up.",
            }
          : {}),
      });
    }
    case "delivery_options": {
      const items = Array.isArray(input.items) ? (input.items as OrderItem[]) : [];
      if (!items.length) return JSON.stringify({ error: "Choose the products first (variant_id from get_product)." });
      const country = shippingCountryCode(input.country);
      if (!country) return JSON.stringify({ error: "Need the exact two-letter destination country code. Ask the client to confirm the country; do not guess or default to Estonia." });
      const city = str(input.city) || undefined;
      let zip = str(input.zip) || undefined;
      const address1 = str(input.address1) || undefined;
      // owner 18.11 (husband's test call): «Таллинн» without a postcode gave Põltsamaa lockers (the carriers look for lockers
      // near the postcode, a city name alone lands in the middle of Estonia) -> a known city gets its centre postcode
      let cityCentre = false;
      if (!zip && !address1 && city && /^ee$/i.test(country)) {
        zip = CITY_CENTRE_ZIP[city.toLowerCase().replace(/\s+linn$/, "").replace(/[^a-zõäöüšžа-яё-]/g, "")];
        cityCentre = Boolean(zip);
      }
      const res = await deliveryOptions(items, { country, city, zip, address1 });
      const lockers = res.options.filter((o) => o.kind === "parcel_locker");
      return JSON.stringify({
        ...(cityCentre || (!zip && !address1)
          ? { lockers_near: cityCentre ? `the centre of ${city} (no postcode given)` : "unknown - no postcode or street given", ask_first: "If she wants a parcel locker, ask which area or which shopping centre / shop is handy for her (or the postcode) and call delivery_options again with zip or address1 (e.g. address1 'Järve keskus')." }
          : {}),
        subtotal: res.subtotal,
        pickup: res.options.filter((o) => o.kind === "pickup"),
        parcel_lockers_nearest: lockers.slice(0, 12),
        couriers: res.options.filter((o) => o.kind === "courier"),
        note: "Offer the client 2-4 fitting options (nearest lockers of different carriers, pickup if in Tallinn, courier). Use the exact title in create_order.",
      });
    }
    case "create_order": {
      const items = Array.isArray(input.items) ? (input.items as OrderItem[]) : [];
      const country = shippingCountryCode(input.country);
      if (!country) return JSON.stringify({ error: "Need the exact two-letter destination country code. Confirm the country and call delivery_options again before creating an order." });
      const quote = parseShippingQuote(input.delivery_quote);
      if (input.delivery_quote != null && !quote) return JSON.stringify({ error: "Use the exact EUR price from delivery_options, or omit delivery_quote if none was returned." });
      const email = str(input.email).toLowerCase();
      // owner 18.11: on a call the link can go by SMS to the caller's number - then the e-mail is optional (she types it on the payment page)
      const bySms = ctx.channel === "phone" && Boolean(ctx.callerPhone) && smsReady() && (input.send_sms === true || !email.includes("@"));
      if (!items.length) return JSON.stringify({ error: "Need the items." });
      if (!email.includes("@") && !bySms)
        return JSON.stringify({ error: ctx.channel === "phone" && !ctx.callerPhone ? "The caller's number is hidden - need her e-mail for the payment link." : "Need the client's e-mail." });
      for (const it of items) {
        const found = await findVariant(str(it.variant_id));
        if (!found) return JSON.stringify({ error: `Unknown variant_id ${str(it.variant_id)}. Use variant_id from get_product.` });
        if (!ctx.out.products.includes(found.product.handle)) ctx.out.products.push(found.product.handle);
      }
      // PM 30.12 (call conv_2501mb33: the first create_order was «abandoned due to user input» by ElevenLabs but still ran on our side, the agent
      // called it again 3 s later -> TWO draft orders #D616 + #D617 and two payment SMS): the same order of the same chat within 15 min is made ONCE.
      const orderKey = shippingOrderKey(ctx.sessionId, items, str(input.delivery_title), country, input);
      const already = await prisma.setting.findUnique({ where: { key: orderKey } }).catch(() => null);
      if (already && Date.now() - already.updatedAt.getTime() < 15 * 60e3) {
        for (let i = 0; i < 12 && already.value === "pending"; i++) {
          await new Promise((r) => setTimeout(r, 1000));
          const again = await prisma.setting.findUnique({ where: { key: orderKey } }).catch(() => null);
          if (again) already.value = again.value;
        }
        if (already.value !== "pending") {
          console.log(`[order] same destination order again -> reused existing draft`);
          return reuseShippingOrder(already.value, quote);
        }
        return JSON.stringify({ error: "The order is still being made - wait a moment; do not call create_order again." });
      }
      // During the key migration only, a recent exact legacy key may be an in-flight draft or a retry
      // for an unknown destination. Never reuse its payment link or create a possible duplicate.
      const legacyOrderKey = `order_once:${ctx.sessionId}:${items.map((i) => `${str(i.variant_id)}x${Number(i.quantity) || 1}`).sort().join(",")}:${str(input.delivery_title).slice(0, 60)}`;
      try {
        const legacy = await prisma.setting.findUnique({ where: { key: legacyOrderKey }, select: { updatedAt: true } });
        if (legacy && Date.now() - legacy.updatedAt.getTime() < 15 * 60e3)
          return JSON.stringify({ error: "An order with the same items and delivery option was recently started in the previous version. Ask the team to check the existing draft and destination; do not make a duplicate or reuse an unverified payment link." });
      } catch {
        return JSON.stringify({ error: "Unable to verify whether this order is already being made. Ask the team to check before trying again." });
      }
      let claimed = true;
      if (!already) await prisma.setting.create({ data: { key: orderKey, value: "pending" } }).catch(() => { claimed = false; });
      else await prisma.setting.update({ where: { key: orderKey }, data: { value: "pending" } }).catch(() => {});
      if (!claimed) {   // a parallel call made the row a moment ago: wait for its result
        for (let i = 0; i < 12; i++) {
          await new Promise((r) => setTimeout(r, 1000));
          const row = await prisma.setting.findUnique({ where: { key: orderKey } }).catch(() => null);
          if (row && row.value !== "pending") { console.log(`[order] parallel same destination order -> reused existing draft`); return reuseShippingOrder(row.value, quote); }
        }
        return JSON.stringify({ error: "The order is still being made - wait a moment; do not call create_order again." });
      }
      const res = await createOrder({
        items,
        address: {
          country,
          city: str(input.city) || undefined,
          zip: str(input.zip) || undefined,
          address1: str(input.address1) || undefined,
          first_name: str(input.first_name) || undefined,
          last_name: str(input.last_name) || undefined,
        },
        deliveryTitle: str(input.delivery_title),
        deliveryQuote: quote ?? undefined,
        email: email.includes("@") ? email : undefined,
        phone: str(input.phone) || (ctx.channel === "phone" ? ctx.callerPhone || undefined : undefined),
        note: str(input.note) || undefined,
        discountCode: str(input.discount_code) || ctx.out.discount,
        tags: ["deisi", ctx.channel],
        sendInvoice: ctx.channel === "phone" && email.includes("@"),   // owner 14.11: on a call the payment link goes to the client's e-mail
      });
      if ("error" in res) { await prisma.setting.delete({ where: { key: orderKey } }).catch(() => {}); return JSON.stringify(res); }
      let sms: { ok: boolean; error?: string } | null = null;
      if (bySms && ctx.callerPhone) sms = await sendSms(ctx.callerPhone, paymentSmsText(str(input.lang), res.name, res.total, res.paymentUrl));
      ctx.out.cartUrl = res.paymentUrl;
      ctx.out.order = res.name;
      await prisma.chatSession.update({
        where: { id: ctx.sessionId },
        data: { ...(email.includes("@") ? { customerEmail: email } : {}), ...(str(input.first_name) ? { customerName: `${str(input.first_name)} ${str(input.last_name)}`.trim() } : {}) },
      });
      const sentTo = [email.includes("@") ? email : "", sms ? (sms.ok ? "SMS ✅" : `SMS ❌ ${sms.error}`) : ""].filter(Boolean).join(" · ");
      await notifyTeam(`🧾 Дейси оформила заказ ${res.name} · ${res.total} · ${res.delivery}\n${sentTo} · ждёт оплаты по ссылке (${CHANNEL_RU[ctx.channel] ?? ctx.channel})`);
      const orderResult = JSON.stringify({
        order: res.name,
        payment_url: res.paymentUrl,
        total_with_delivery: res.total,
        delivery: res.delivery,
        ...(ctx.channel === "phone"
          ? {
              link_sent_by_sms: sms ? sms.ok : false,
              link_sent_by_email: email.includes("@"),
              ...(sms && !sms.ok ? { sms_error: sms.error } : {}),
              note: sms?.ok
                ? "Tell her the payment link is in an SMS from this number; on the payment page she enters her e-mail for the order confirmation."
                : email.includes("@")
                  ? "Tell her the payment link is in her e-mail (also spam)."
                  : "The SMS did not go through: ask her e-mail (spell it back) and hand over to a colleague with the order number so the link is sent.",
            }
          : { note: "Give the client the payment link. The order is confirmed by e-mail after payment; if the client cannot pay by card, offer a colleague's help." }),
      });
      await prisma.setting.update({ where: { key: orderKey }, data: { value: orderResult } }).catch(() => {});
      return orderResult;
    }
    case "exchange_quote": {
      const email = ctx.verifiedEmail || str(input.email);
      try {
        return JSON.stringify(await exchangeQuote({ order: str(input.order_number), email, oldItem: str(input.old_item), newVariantId: str(input.new_variant_id), sessionId: ctx.sessionId }));
      } catch (e) {
        console.error("[exchange]", e instanceof Error ? e.message : e);
        return JSON.stringify({ error: "The difference cannot be counted right now: name no sum, handoff_to_human." });
      }
    }
    case "handoff_to_human": {
      const name = str(input.client_name) || null;
      const email = str(input.client_email).toLowerCase() || null;
      const order = str(input.order_number);
      const contact = [name, email, order ? `order ${order}` : ""].filter(Boolean).join(", ") || null;
      const session = await prisma.chatSession.update({
        where: { id: ctx.sessionId },
        data: { needsHuman: true, ...(name ? { customerName: name } : {}), ...(email ? { customerEmail: email } : {}) },
        select: { customerName: true, customerEmail: true },
      });
      // PM 11.11: ONE open request per conversation (Negin had 3 cards, Viktoria and Tiia 2 each). A new message of a client
      // who is already waiting updates the same request; a repeated request is urgent by itself.
      const openBefore = await prisma.handoff.findFirst({ where: { sessionId: ctx.sessionId, status: "open" }, orderBy: { createdAt: "asc" } });
      // PM 29.11 (#1940, 01:04 + 01:05 Tallinn): the client added details a minute later -> a second full card «🔴 СРОЧНО · клиент пишет
      // повторно, ждёт уже 0 ч». An open request whose card is < 60 min old is EDITED in place (same card, no new message, not urgent by itself).
      const freshCard = Boolean(openBefore?.tgMessageId) && Date.now() - (openBefore?.createdAt.getTime() ?? 0) < 60 * 60_000;
      // owner 27.12: ONE case per client - the same client already waiting in another channel is folded into this request
      const merged = await mergeClientCase({ sessionId: ctx.sessionId, email: email || session.customerEmail, order, channelRu: (c) => CHANNEL_RU[c] ?? c }).catch((e) => (console.error("[case] merge", e), null));
      // PM 29.12 (IG #1940, 17:07): the team had answered at 14:23 and the client asked a NEW question -> «🔴 СРОЧНО · клиент пишет повторно, ждёт уже 55 ч»
      // (counted from the request opened 27.12). A team message after the request opened = the client is not «waiting N h»: a normal card, waited from it.
      const teamSince = openBefore ? await prisma.message.findFirst({ where: { sessionId: ctx.sessionId, role: "assistant", meta: { path: ["engine"], equals: "team" }, createdAt: { gt: openBefore.createdAt } }, orderBy: { createdAt: "desc" }, select: { createdAt: true } }) : null;
      const urgent = Boolean(input.urgent) || (!teamSince && ((Boolean(openBefore) && !freshCard) || /^🔴/.test(openBefore?.summary ?? ""))) || (merged ? Date.now() - merged.since.getTime() > 60 * 60_000 : false);
      const summary = `${urgent ? "🔴 " : ""}${str(input.summary).replace(/^🔴\s*/, "")}${merged ? `\n${merged.line}` : ""}`.slice(0, 1500);
      const handoff = openBefore
        ? await prisma.handoff.update({ where: { id: openBefore.id }, data: { reason: str(input.reason) || openBefore.reason, summary, contact: contact ?? openBefore.contact } })
        : await prisma.handoff.create({ data: { sessionId: ctx.sessionId, channel: ctx.channel, reason: str(input.reason) || "other", summary, contact, ...(merged ? { createdAt: merged.since } : {}) } });
      ctx.out.handoff = handoff.id;
      const link = appUrl() ? `\n${appUrl()}/inbox?chat=${ctx.sessionId}` : "";
      const waited = openBefore ? Math.round((Date.now() - openBefore.createdAt.getTime()) / 3600_000) : 0;
      const head = urgent
        ? `🔴 СРОЧНО · Магазин DEESSE · ${CHANNEL_RU[ctx.channel] ?? ctx.channel} · ${REASON_RU[str(input.reason)] ?? str(input.reason)}${openBefore && !teamSince ? ` · клиент пишет повторно, ждёт уже ${waited} ч` : ""}\nАрина, Юлия — посмотрите, пожалуйста, в первую очередь.`
        : `🛍 Магазин DEESSE · ${CHANNEL_RU[ctx.channel] ?? ctx.channel} · ${REASON_RU[str(input.reason)] ?? str(input.reason)}${teamSince ? " · новый вопрос после ответа команды" : ""}`;
      // PM 27.12: the phone she left with save_contact stays on the card (a re-edit of the card dropped it)
      const savedPhone = (await prisma.setting.findUnique({ where: { key: `phone:${ctx.sessionId}` } }).catch(() => null))?.value ?? "";
      const who = contact || [session.customerName, session.customerEmail].filter(Boolean).join(", ");
      const cardText = `${head}\n${summary.replace(/^🔴\s*/, "")}\n👤 ${[who, savedPhone && !who.includes(savedPhone) ? `тел. ${savedPhone}` : ""].filter(Boolean).join(", ") || "контакта пока нет"}${link}`;
      const keyboard = [[{ text: "✅ Ответили / готово", callback_data: `hd:${handoff.id}` }]];
      let edited = false;
      if (freshCard && openBefore?.tgMessageId) {
        const target = await telegramTarget().catch(() => null);
        if (target) {
          const r = await tg("editMessageText", { chat_id: target.chatId, message_id: openBefore.tgMessageId, text: cardText.slice(0, 3900), disable_web_page_preview: true, reply_markup: { inline_keyboard: keyboard } }).catch(() => null);
          edited = Boolean(r?.ok) || /not modified/i.test(String(r?.description ?? ""));
        }
      }
      const sentId = edited ? null : await notifyTeamId(cardText, undefined, keyboard);
      if (sentId) await prisma.handoff.update({ where: { id: handoff.id }, data: { notified: true, tgMessageId: sentId } });
      // PM 28.12: a «📞 Клиентка оставила контакт» card of this chat from the last 10 min is withdrawn - this card shows the contact
      if (sentId || edited) {
        const cc = await prisma.setting.findUnique({ where: { key: `contact_card:${ctx.sessionId}` } }).catch(() => null);
        const c = cc ? (() => { try { return JSON.parse(cc.value) as { id: number; at: string }; } catch { return null; } })() : null;
        if (c?.id && Date.now() - new Date(c.at).getTime() < 10 * 60_000 && (savedPhone || session.customerEmail || email)) {
          const target = await telegramTarget().catch(() => null);
          const r = target ? await tg("deleteMessage", { chat_id: target.chatId, message_id: c.id }).catch(() => null) : null;
          if (r?.ok) console.log("[handoff] contact card withdrawn, on the request card now");
        }
        if (cc) await prisma.setting.delete({ where: { key: `contact_card:${ctx.sessionId}` } }).catch(() => null);
      }
      const hasContact = Boolean(email || session.customerEmail);
      return JSON.stringify({
        ok: true,
        note: hasContact
          ? "Saved. Tell the client a colleague will answer by e-mail, usually within one business day."
          : "Saved, but there is no e-mail yet: ask the client for their e-mail so a colleague can answer.",
      });
    }
    case "gift_card_help": {
      const last4 = str(input.last4).replace(/[^0-9a-z]/gi, "").slice(-4).toLowerCase();
      if (last4.length < 4) return JSON.stringify({ error: "Ask the client for the last 4 characters of the code." });
      try {
        const r = await admin<{ giftCards: { nodes: { id: string; lastCharacters: string; enabled: boolean; expiresOn: string | null; balance: { amount: string }; initialValue: { amount: string } }[] } }>(
          `query($q: String!) { giftCards(first: 10, query: $q) { nodes { id lastCharacters enabled expiresOn balance { amount } initialValue { amount } } } }`,
          { q: last4 },
        );
        const cards = r.giftCards.nodes.filter((c) => c.lastCharacters.toLowerCase() === last4);
        if (!cards.length) return JSON.stringify({ found: false, note: "No DEESSE shop gift card ends with these characters. Ask her to check the last 4 characters in the e-mail (or whether it is a DEESSE Studio card - not usable at the online checkout; the team accepts it with a 10 € commission, tell her and ask_team); if she is sure, use ask_team." });
        if (cards.length > 1) return JSON.stringify({ found: true, ambiguous: true, note: "Several cards end like this: ask_team so a colleague checks it." });
        const c = cards[0];
        // PM 30.11: «isRedeemable» does not exist on GiftCard (every call failed) -> redeemable = enabled and not expired
        const redeemable = c.enabled && !(c.expiresOn && c.expiresOn < new Date().toISOString().slice(0, 10));
        if (str(input.action) === "resend") {
          const m = await admin<{ giftCardSendNotificationToCustomer: { userErrors: { message: string }[] } }>(
            `mutation($id: ID!) { giftCardSendNotificationToCustomer(id: $id) { userErrors { message } } }`,
            { id: c.id },
          );
          const err = m.giftCardSendNotificationToCustomer.userErrors[0]?.message;
          return JSON.stringify(err ? { resent: false, error: err, note: "Could not resend: use ask_team." } : { resent: true, note: "The gift card e-mail was sent again to the address it was bought with. Tell her to copy the code from that e-mail (check spam) and paste it at checkout in «Discount code or gift card»." });
        }
        return JSON.stringify({
          found: true,
          active: redeemable,
          has_money: Number(c.balance.amount) > 0,
          expires_on: c.expiresOn,
          note: redeemable && Number(c.balance.amount) > 0
            ? "The card is valid. The refusal is almost always a typo: offer to resend the gift card e-mail (action resend) so she can copy the code exactly. Do not tell the balance in chat unless she asks; never ask for the full code."
            : c.enabled && Number(c.balance.amount) <= 0 && !(c.expiresOn && c.expiresOn < new Date().toISOString().slice(0, 10))
              ? // growth 20.11 (a client waited 20 h for the team to say «used in order #1907»): an empty card = already spent, tell her yourself
                `The card was worth ${c.initialValue.amount} € and its balance is now 0 €: it was ALREADY USED at an earlier checkout. Tell her this kindly yourself (no ask_team). Offer to check her order: ask the e-mail she ordered with and call order_status - maybe the order she wants is already paid with it. If she says she never used it, then ask_team.`
              : "The card cannot be used (disabled or expired): ask_team so a colleague checks it.",
          ...(Number(c.balance.amount) <= 0 ? { initial_value: c.initialValue.amount, balance: c.balance.amount } : {}),
        });
      } catch (e) {
        console.error("[gift card]", e);
        return JSON.stringify({ error: "Gift cards cannot be checked right now: use ask_team." });
      }
    }
    case "ask_team": {
      const q = str(input.question).slice(0, 800);
      if (!q) return JSON.stringify({ error: "Empty question" });
      const s = await prisma.chatSession.findUnique({ where: { id: ctx.sessionId }, select: { customerName: true, customerEmail: true, title: true } });
      const open = await prisma.staffQuestion.findFirst({ where: { sessionId: ctx.sessionId, status: "asked", createdAt: { gte: new Date(Date.now() - 24 * 3600_000) } }, orderBy: { createdAt: "desc" } });
      // owner 18.11 «сейчас дейси спамит»: 3 questions about one client in 2 minutes. While a question of this chat is open
      // (asked within the last 2 hours) no new Telegram message: the addition is kept with the open question (its reply still works).
      if (open && Date.now() - open.createdAt.getTime() < 2 * 3600_000) {
        // PM 21.12 (protectors size 36): the same question re-worded twice came back as «Дополнение: …» x2 in the reminder -> only NEW words are added
        if (!sameQuestion(open.question, q)) await prisma.staffQuestion.update({ where: { id: open.id }, data: { question: `${open.question}\nДополнение: ${q}`.slice(0, 2000) } });
        return JSON.stringify({ ok: true, already_asked: true, note: "The team was already asked about this client and has not answered yet. Do NOT ask again. Tell the client honestly that a colleague is checking and you will write here as soon as they answer; meanwhile help with anything you can yourself." });
      }
      if (open) await prisma.staffQuestion.update({ where: { id: open.id }, data: { status: "superseded" } });
      // PM 29.12 (team chat 28.12 19:29 / 20:34 / 22:20: three cards «как получить приз HCR» for three winners): the same question of ANOTHER chat
      // that is still open (< 24 h, has a card) -> this chat rides on that card (edited «➕ тот же вопрос: …»), one team reply answers all
      const others = await prisma.staffQuestion.findMany({ where: { status: "asked", sessionId: { not: ctx.sessionId }, tgMessageId: { not: null }, createdAt: { gte: new Date(Date.now() - 24 * 3600_000) } }, orderBy: { createdAt: "desc" }, take: 20 });
      const twin = others.find((o) => sameTopic(o.question, q));
      if (twin?.tgMessageId) {
        const target = await telegramTarget().catch(() => null);
        const who = `${CHANNEL_RU[ctx.channel] ?? ctx.channel} · ${s?.customerName || s?.customerEmail || s?.title?.slice(0, 40) || "клиент"}`;
        const riders = await prisma.staffQuestion.count({ where: { tgMessageId: twin.tgMessageId, status: "asked" } });
        const card = await prisma.teamLog.findFirst({ where: { dir: "out", text: { contains: twin.question.slice(0, 60) } }, orderBy: { createdAt: "desc" }, select: { text: true } }).catch(() => null);
        if (target && card?.text) {
          const base = card.text.replace(/\n\n↩️[\s\S]*$/, "");
          const r = await tg("editMessageText", { chat_id: target.chatId, message_id: twin.tgMessageId, disable_web_page_preview: true,
            text: `${base}\n➕ Тот же вопрос: ${who}${riders > 1 ? ` (всего чатов: ${riders + 1})` : ""}\n\n↩️ Ответьте ОТВЕТОМ (reply) на это сообщение — Дейси сама напишет всем этим клиентам.`.slice(0, 3900) }).catch(() => null);
          if (r?.ok || /not modified/i.test(String(r?.description ?? ""))) {
            await prisma.teamLog.updateMany({ where: { dir: "out", text: card.text }, data: { text: `${base}\n➕ Тот же вопрос: ${who}` } }).catch(() => null);
            await prisma.staffQuestion.create({ data: { sessionId: ctx.sessionId, question: q, tgMessageId: twin.tgMessageId } });
            console.log("[ask_team] same question as an open card, merged");
            return JSON.stringify({ ok: true, note: "The team already has this very question from another client (same card) - their answer comes here too. Tell the client in one short line that you are checking with a colleague and will write back here soon." });
          }
        }
      }
      // owner 20.11: the file the client sent (screenshot / photo) opens from the team card too (inbox login)
      const withFiles = await prisma.message.findMany({ where: { sessionId: ctx.sessionId, role: "user", createdAt: { gte: new Date(Date.now() - 6 * 3600_000) } }, orderBy: { createdAt: "desc" }, take: 6, select: { attachments: true } });
      const fileLinks = appUrl()
        ? withFiles.flatMap((m) => ((m.attachments as { fileId?: string | null; name?: string }[] | null) ?? []).filter((a) => a?.fileId).map((a) => `${appUrl()}/api/inbox/file/${a.fileId}`)).slice(0, 3)
        : [];
      const msgId = await notifyTeamId(
        `❓ Дейси спрашивает (${CHANNEL_RU[ctx.channel] ?? ctx.channel} · ${s?.customerName || s?.customerEmail || s?.title?.slice(0, 40) || "клиент"}):\n${q}${fileLinks.length ? `\n📎 Файл клиентки: ${fileLinks.join(" ")}` : ""}\n\n↩️ Ответьте ОТВЕТОМ (reply) на это сообщение — Дейси сама напишет клиенту.`,
      );
      await prisma.staffQuestion.create({ data: { sessionId: ctx.sessionId, question: q, tgMessageId: msgId } });
      return JSON.stringify({ ok: Boolean(msgId), note: msgId ? `Asked. Tell the client in one short line that you are checking with a colleague and will write back here soon.${s?.customerEmail ? "" : " Her phone / e-mail is not known: in the same answer offer a direct contact with a manager (rule 12e) - once per conversation."}` : "Telegram is not reachable: use handoff_to_human instead." });
    }
    case "save_contact": {
      const email = (str(input.email).toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/) || [""])[0];
      const phone = str(input.phone).replace(/[^\d+]/g, "").slice(0, 16);
      const name = str(input.name).slice(0, 80);
      if (!email && phone.replace(/\D/g, "").length < 7) return JSON.stringify({ error: "No valid phone or e-mail: ask her to write it again." });
      const s = await prisma.chatSession.update({
        where: { id: ctx.sessionId },
        data: { ...(email ? { customerEmail: email } : {}), ...(name ? { customerName: name } : {}) },
        select: { customerName: true, customerEmail: true, title: true },
      });
      if (phone) await prisma.setting.upsert({ where: { key: `phone:${ctx.sessionId}` }, create: { key: `phone:${ctx.sessionId}`, value: phone }, update: { value: phone } });
      const how = str(input.prefers) === "phone" ? "по телефону" : str(input.prefers) === "email" ? "по e-mail" : "";
      const open = await prisma.staffQuestion.findFirst({ where: { sessionId: ctx.sessionId, status: "asked" }, orderBy: { createdAt: "desc" } });
      const link = appUrl() ? `\n${appUrl()}/inbox?chat=${ctx.sessionId}` : "";
      const contactLine = `📞 Клиентка ${how ? `просит связаться ${how}` : "оставила контакт"}: ${[phone, email].filter(Boolean).join(", ")}`;
      // PM 14.12 (web chat cmxmz98w: «❓ Дейси спрашивает» 07:55 + «📞 Клиентка просит связаться» 07:56 = two team messages for one matter):
      // while the team question of this chat is fresh (< 60 min, has its Telegram card), the contact is added to THAT card (edited), no new message.
      let merged = false;
      if (open?.tgMessageId && Date.now() - open.createdAt.getTime() < 60 * 60_000) {
        const target = await telegramTarget().catch(() => null);
        if (target) {
          const r = await tg("editMessageText", {
            chat_id: target.chatId, message_id: open.tgMessageId, disable_web_page_preview: true,
            text: `❓ Дейси спрашивает (${CHANNEL_RU[ctx.channel] ?? ctx.channel} · ${s.customerName || s.customerEmail || s.title.slice(0, 40)}):\n${open.question}\n${contactLine}${link}\n\n↩️ Ответьте ОТВЕТОМ (reply) на это сообщение — Дейси сама напишет клиенту.`.slice(0, 3900),
          }).catch(() => null);
          merged = Boolean(r?.ok) || /not modified/i.test(String(r?.description ?? ""));
        }
      }
      // PM 27.12 (IG cmy5plb8: handoff card 10:32 + «📞 Клиентка оставила контакт» 10:35 = two team messages for one client): an open request
      // of this chat whose card is fresh (< 60 min) gets the contact on THAT card (edited), no new message.
      if (!merged) {
        const h = await prisma.handoff.findFirst({ where: { sessionId: ctx.sessionId, status: "open" }, orderBy: { createdAt: "desc" } });
        if (h?.tgMessageId && Date.now() - h.createdAt.getTime() < 60 * 60_000) {
          const target = await telegramTarget().catch(() => null);
          if (target) {
            const contact = [s.customerName, phone, s.customerEmail].filter(Boolean).join(", ");
            if (contact) await prisma.handoff.update({ where: { id: h.id }, data: { contact } }).catch(() => null);
            const urgent = /^🔴/.test(h.summary ?? "");
            const head = `${urgent ? "🔴 СРОЧНО · " : "🛍 "}Магазин DEESSE · ${CHANNEL_RU[ctx.channel] ?? ctx.channel} · ${REASON_RU[h.reason] ?? h.reason}${urgent ? "\nАрина, Юлия — посмотрите, пожалуйста, в первую очередь." : ""}`;
            const r = await tg("editMessageText", {
              chat_id: target.chatId, message_id: h.tgMessageId, disable_web_page_preview: true,
              text: `${head}\n${String(h.summary ?? "").replace(/^🔴\s*/, "")}\n👤 ${contact || h.contact || "контакта пока нет"}\n${contactLine}${link}`.slice(0, 3900),
              reply_markup: { inline_keyboard: [[{ text: "✅ Ответили / готово", callback_data: `hd:${h.id}` }]] },
            }).catch(() => null);
            merged = Boolean(r?.ok) || /not modified/i.test(String(r?.description ?? ""));
          }
        }
      }
      if (!merged) {
        const cardId = await notifyTeamId(
          `📞 Клиентка ${how ? `просит связаться ${how}` : "оставила контакт"} (${CHANNEL_RU[ctx.channel] ?? ctx.channel} · ${s.customerName || s.title.slice(0, 40)}): ${[phone, email].filter(Boolean).join(", ")}` +
            (open ? `\nВопрос: ${open.question.slice(0, 300)}` : "") + link,
        );
        // PM 28.12 (IG cmy2rzou: «📞 Клиентка просит связаться» 08:47:41.1 + handoff card 08:47:41.4 = two messages for one client):
        // the handoff of the same turn comes AFTER the contact -> remember this card, handoff_to_human withdraws it (its card has the contact)
        if (cardId) await prisma.setting.upsert({ where: { key: `contact_card:${ctx.sessionId}` }, create: { key: `contact_card:${ctx.sessionId}`, value: JSON.stringify({ id: cardId, at: new Date().toISOString() }) }, update: { value: JSON.stringify({ id: cardId, at: new Date().toISOString() }) } }).catch(() => null);
      }
      return JSON.stringify({ ok: true, note: `Saved and the team has it. Tell her in one line: a manager will contact her ${how || "soon"}${email ? "; if she closes the site, the answer also comes to her e-mail" : ""}.` });
    }
    case "add_team_task": {
      const text = str(input.text).slice(0, 500);
      if (!text) return JSON.stringify({ error: "Empty task" });
      // PM 03.12 (shop call conv_7701m8y9, order #1881): the phone agent called add_team_task 3x in one call (call back his number /
      // after 11:00 / the number he dictated) -> 3 task messages + the handoff card + the call card. One call (= one phone session) keeps
      // ONE task: later additions are appended to it and its Telegram message is edited, no new message.
      // PM 22.12 (web chat, showroom visit 23.12): three «📝 Новая задача» for the same visit in 2 min (each turn re-wrote it with the name / sizes)
      // -> every chat keeps one open task per hour: a re-worded version REPLACES it (newest is the fullest), a different matter is appended.
      if (ctx.sessionId !== "team") {
        const open = await prisma.teamTask.findFirst({ where: { sessionId: ctx.sessionId, status: "open", createdAt: { gte: new Date(Date.now() - 60 * 60_000) } }, orderBy: { createdAt: "asc" } }).catch(() => null);
        if (open) {
          const add = ctx.channel === "phone"
            ? text.split("\n").filter((l) => l.trim() && !open.text.includes(l.trim())).join("\n")
            : (sameTask(open.text, text) ? "" : text);
          const merged = (ctx.channel !== "phone" && sameTask(open.text, text) ? text : add ? `${open.text}\n• ${add}` : open.text).slice(0, 1500);
          const changed = merged !== open.text;
          await prisma.teamTask.update({ where: { id: open.id }, data: { text: merged } });
          if (open.tgMessageId && changed) {
            const target = await telegramTarget().catch(() => null);
            if (target) await tg("editMessageText", { chat_id: target.chatId, message_id: open.tgMessageId, text: `📝 Новая задача от Дейси: ${merged}\n(готово — кнопка ниже или 👍 на это сообщение)`.slice(0, 3900), disable_web_page_preview: true, reply_markup: { inline_keyboard: [[{ text: "✅ Готово", callback_data: `td:${open.id}` }]] } }).catch(() => null);
          }
          return JSON.stringify({ ok: true, note: "Updated the task already made in this chat (one task per chat; the team sees the new text). Tell the client what happens next, without promising an exact time." });
        }
      }
      const task = await prisma.teamTask.create({ data: { text, sessionId: ctx.sessionId === "team" ? null : ctx.sessionId, by: "Дейси" } });
      const tgId = await notifyTeamId(`📝 Новая задача от Дейси: ${text}\n(готово — кнопка ниже или 👍 на это сообщение)`, undefined, [[{ text: "✅ Готово", callback_data: `td:${task.id}` }]]);
      if (tgId) await prisma.teamTask.update({ where: { id: task.id }, data: { tgMessageId: tgId } });
      // PM 17.12 (#1987: «can I return the shoes tomorrow before 3pm?» came at 21:09, the shift list comes at 15:00 - the team saw it at 16:39, too late):
      // something that happens TOMORROW before the 15:00 list -> one «⏰ Напоминание» in the morning of that day (teamOps.taskReminders, from 10:00)
      if (taskTomorrowMorning(text)) {
        const d = new Date(Date.now() + 864e5).toLocaleDateString("en-CA", { timeZone: "Europe/Tallinn" });
        await prisma.setting.upsert({ where: { key: `task_remind:${task.id}` }, create: { key: `task_remind:${task.id}`, value: d }, update: { value: d } }).catch(() => null);
      } else if (taskToday(text)) {
        const at = new Date(Date.now() + 90 * 6e4).toISOString();
        await prisma.setting.upsert({ where: { key: `task_remind:${task.id}` }, create: { key: `task_remind:${task.id}`, value: at }, update: { value: at } }).catch(() => null);
      }
      return JSON.stringify({ ok: true, note: "Saved for the team (shift list at 15:00). Tell the client what happens next, without promising an exact time the team did not confirm." });
    }
    case "skip_email": {
      const category = str(input.category);
      ctx.out.skip = { category, reason: str(input.reason) };
      let topic = topicFor(category);
      // PM 01.12 (e-mail cmwqsl78, return #1914): a Gmail emoji reaction («notification») inside a real client thread moved the WHOLE chat to
      // spam - it then vanished from the inbox, PM lists and quiet_clients. A thread where Deisi already answered the client keeps its section.
      if (topic === "spam" && ctx.sessionId !== "team") {
        const answered = await prisma.message.count({ where: { sessionId: ctx.sessionId, role: "assistant", NOT: { content: { startsWith: "SKIP" } } } }).catch(() => 0);
        if (answered > 0) topic = null;
      }
      if (topic) await setTopic(ctx, topic, str(input.reason));
      // owner's team 11.11 (Юлия: «письма от поставщиков тоже нужно вносить в список задач»): a letter from our supplier / partner is a team task
      if (category === "partner") {
        const s = await prisma.chatSession.findUnique({ where: { id: ctx.sessionId }, select: { customerName: true, customerEmail: true, title: true } }).catch(() => null);
        // PM 24.11: «Ответить поставщику» + «Pleaser отвечать не нужно» in one task -> neutral label; the reason says what to do
        const gone = await goneModelsOnSite(`${s?.title ?? ""} ${str(input.reason)}`).catch(() => "");
        const letter = await prisma.message.findFirst({ where: { sessionId: ctx.sessionId, role: "user" }, orderBy: { createdAt: "desc" }, select: { content: true } }).catch(() => null);
        const parcel = await parcelOrders(`${s?.title ?? ""} ${str(input.reason)} ${letter?.content ?? ""}`).catch(() => "");
        const text = (`Письмо поставщика / партнёра: ${s?.customerName || s?.customerEmail || ""} · «${(s?.title ?? "").slice(0, 80)}». ${str(input.reason)}`.slice(0, 500) + parcel + gone).slice(0, 1500);
        // PM 30.12 («Re: Возврат клиенту» from arved@deesse.ee = our own accountant's payment order -> a task card with the client's IBAN nobody
        // had to act on): a letter from our own addresses is internal - no task, no card; account numbers never go into a task / card.
        const internal = /@(deesse\.ee|deessestudio\.ee)$/i.test((s?.customerEmail ?? "").trim());
        const open = internal ? true : await prisma.teamTask.findFirst({ where: { sessionId: ctx.sessionId, status: "open" } });
        if (internal) console.log("[email] partner letter from our own address - no task");
        if (!open) {
          const task = await prisma.teamTask.create({ data: { text: maskIban(text), sessionId: ctx.sessionId, by: "Дейси" } });
          const tgId = await notifyTeamId(`📝 Письмо от поставщика / партнёра: ${maskIban(text).replace(/^Письмо поставщика \/ партнёра: /, "")}\n(сделали — кнопка ниже или 👍 на это сообщение)`, undefined, [[{ text: "✅ Готово", callback_data: `td:${task.id}` }]]);
          if (tgId) await prisma.teamTask.update({ where: { id: task.id }, data: { tgMessageId: tgId } });
        }
      }
      return JSON.stringify({ ok: true, note: "No reply will be drafted. Answer with one short line: SKIP." });
    }
    case "mark_conversation": {
      const type = str(input.type) === "collaboration" ? "collab" : "spam";
      await setTopic(ctx, type, str(input.summary));
      if (type === "spam") {
        ctx.out.skip = { category: "spam", reason: str(input.summary) };
        return JSON.stringify({ ok: true, note: "Marked as spam. Do not answer: write only SKIP." });
      }
      return JSON.stringify({ ok: true, note: "Saved for the owner. Reply with ONE short polite line in the client's language: thank you, the team will look at the offer and answer. No promises." });
    }
    default:
      return JSON.stringify({ error: `Unknown tool ${name}` });
  }
}

/** PM 22.12: a re-worded version of the same team task (most of its words are already in the open task). */
export function sameTask(prev: string, next: string): boolean {
  const words = (t: string) => [...new Set((t.toLowerCase().match(/[\p{L}\d]{3,}/gu) ?? []).map((w) => w.slice(0, 5)))];
  const a = new Set(words(prev));
  const b = words(next);
  if (!b.length) return true;
  return b.filter((w) => a.has(w)).length / b.length >= 0.5;
}

/** PM 29.12: two team questions of different chats about the same thing (most significant words shared, 5+ of them). */
export function sameTopic(a: string, b: string): boolean {
  const stop = new Set(["клиен", "клиентк", "пишет", "instag", "спраши", "магази", "deesse", "нашем", "наш", "она", "как", "что", "это", "для", "или", "кто", "когда", "какой", "какие", "нужны", "данные"]);
  const words = (t: string) => new Set((t.toLowerCase().match(/[\p{L}\d]{3,}/gu) ?? []).map((w) => w.slice(0, 6)).filter((w) => !stop.has(w)));
  const A = words(a), B = words(b);
  if (A.size < 4 || B.size < 4) return false;
  const shared = [...B].filter((w) => A.has(w)).length;
  if (shared >= 5 && shared / Math.min(A.size, B.size) >= 0.45) return true;
  // PM 29.12 14:04: three HCR-winner questions worded differently got three «⏰» reminders in one second - the same rare name in
  // capitals (HCR, a model code) in both + 3 shared words is the same matter.
  const caps = (t: string) => new Set((t.match(/\b[A-Z][A-Z0-9]{2,}\b/g) ?? []).filter((w) => !["DEESSE", "EUR", "SMS", "PDF"].includes(w)));
  const ca = caps(a);
  return shared >= 3 && [...caps(b)].some((w) => ca.has(w));
}

/** PM 21.12: an addition to an open team question whose words are (almost) all in the question already adds nothing. */
export function sameQuestion(prev: string, next: string): boolean {
  const words = (t: string) => new Set((t.toLowerCase().match(/[\p{L}\d]{3,}/gu) ?? []).map((w) => w.slice(0, 6)));
  const a = words(prev);
  const b = [...words(next)];
  if (!b.length) return true;
  const newWords = b.filter((w) => !a.has(w));
  return newWords.length <= Math.max(2, Math.round(b.length * 0.2));
}

/** PM 30.12: a bank account number (IBAN) is shown as EE07…1222 in team tasks / cards. */
export function maskIban(t: string) {
  return t.replace(/\b([A-Z]{2}\d{2})[A-Z0-9 ]{8,30}?(\d{4})\b/g, (m, a: string, b: string) => (/\d{10}/.test(m.replace(/ /g, "")) ? `${a}…${b}` : m));
}
