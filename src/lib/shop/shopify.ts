/**
 * Shopify Admin API for Deisi: delivery prices, orders (draft order + payment link) and order status.
 * Access: SHOPIFY_STORE_DOMAIN (xxx.myshopify.com) and either SHOPIFY_ADMIN_TOKEN, or
 * SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET of a Dev Dashboard app (client credentials grant, token renewed every day).
 */

const API_VERSION = "2025-10";
let cached: { token: string; until: number } | null = null;

export function adminReady() {
  return Boolean(
    process.env.SHOPIFY_STORE_DOMAIN &&
      (process.env.SHOPIFY_ADMIN_TOKEN || (process.env.SHOPIFY_CLIENT_ID && process.env.SHOPIFY_CLIENT_SECRET)),
  );
}

async function adminToken(): Promise<string> {
  if (process.env.SHOPIFY_ADMIN_TOKEN) return process.env.SHOPIFY_ADMIN_TOKEN;
  if (cached && Date.now() < cached.until) return cached.token;
  const res = await fetch(`https://${process.env.SHOPIFY_STORE_DOMAIN}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: process.env.SHOPIFY_CLIENT_ID!,
      client_secret: process.env.SHOPIFY_CLIENT_SECRET!,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
  if (!res.ok || !data.access_token) throw new Error(`Shopify token: HTTP ${res.status} ${data.error ?? ""}`);
  cached = { token: data.access_token, until: Date.now() + Math.max(600, (data.expires_in ?? 86400) - 600) * 1000 };
  return data.access_token;
}

export async function admin<T = Record<string, unknown>>(query: string, variables: Record<string, unknown> = {}, retried = false): Promise<T> {
  const res = await fetch(`https://${process.env.SHOPIFY_STORE_DOMAIN}/admin/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": await adminToken() },
    body: JSON.stringify({ query, variables }),
  });
  if (res.status === 401) cached = null;
  const data = (await res.json().catch(() => ({}))) as { data?: T; errors?: unknown };
  // PM 18.11: new scopes (gift cards, deisi-5) are granted while a day-long token is cached -> on «access denied» get a fresh token once
  if (!retried && JSON.stringify(data.errors ?? "").match(/ACCESS_DENIED|Access denied/i)) {
    cached = null;
    return admin<T>(query, variables, true);
  }
  if (!res.ok || data.errors) throw new Error(`Shopify Admin ${res.status}: ${JSON.stringify(data.errors ?? "").slice(0, 300)}`);
  return data.data as T;
}

/** REST Admin GET (only for fields GraphQL does not have, e.g. order client_details.user_agent for Meta CAPI). */
export async function adminRest<T = Record<string, unknown>>(path: string): Promise<T> {
  const res = await fetch(`https://${process.env.SHOPIFY_STORE_DOMAIN}/admin/api/${API_VERSION}/${path}`, {
    headers: { "X-Shopify-Access-Token": await adminToken() },
  });
  if (res.status === 401) cached = null;
  if (!res.ok) throw new Error(`Shopify REST ${res.status} ${path.split("?")[0]}`);
  return (await res.json()) as T;
}

export type OrderItem = { variant_id: string; quantity?: number };
export type Address = {
  country: string;
  city?: string;
  zip?: string;
  address1?: string;
  first_name?: string;
  last_name?: string;
  phone?: string;
};

type Rate = { handle: string; title: string; price: { amount: string } };

// delivery_options quotes shop currency EUR. Keep exact cents and currency for revalidation.
export type ShippingQuote = { cents: number; currency: "EUR" };
export function parseShippingQuote(value: unknown): ShippingQuote | null {
  if (typeof value !== "string") return null;
  const match = /^(\d+(?:\.\d{1,2})?)\s+EUR$/i.exec(value.trim());
  if (!match) return null;
  const cents = Math.round(Number(match[1]) * 100);
  return Number.isSafeInteger(cents) ? { cents, currency: "EUR" } : null;
}

function lineItems(items: OrderItem[]) {
  return items.map((i) => ({
    variantId: `gid://shopify/ProductVariant/${String(i.variant_id).replace(/\D/g, "")}`,
    quantity: Math.min(10, Math.max(1, Number(i.quantity) || 1)),
  }));
}

/** owner 06.11: sizes on order carry «Delivery: Preorder · 7–21 days» (shown in the order, the e-mail and the admin). */
async function withPreorderMark(items: { variantId: string; quantity: number }[]) {
  const { getStock } = await import("./catalog");
  const st = await getStock().catch(() => ({}) as Record<string, { showroom: number; studio: number }>);
  return items.map((i) => {
    const s = (st as Record<string, { showroom: number; studio: number }>)[i.variantId.replace(/\D/g, "")] ?? (st as Record<string, { showroom: number; studio: number }>)[i.variantId];
    // the stock map lists only variants with pieces in stock: a missing variant has 0 (when the map is loaded)
    const have = s ? Math.max(0, s.showroom) + Math.max(0, s.studio) : Object.keys(st).length ? 0 : null;
    return have !== null && have < i.quantity ? { ...i, customAttributes: [{ key: "Delivery", value: "Preorder · 7–21 days" }] } : i;
  });
}

// Shopify CountryCode values; do not use the unknown/reserved ZZ destination.
// This validates input shape only, not whether a delivery market or carrier is available.
const SHIPPING_COUNTRY_CODES = new Set((
  "AC AD AE AF AG AI AL AM AN AO AR AT AU AW AX AZ BA BB BD BE BF BG BH BI " +
  "BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN " +
  "CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK " +
  "FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GW GY HK HM HN HR " +
  "HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR " +
  "KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MK ML MM MN " +
  "MO MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM " +
  "PA PE PF PG PH PK PL PM PN PS PT PY QA RE RO RS RU RW SA SB SC SD SE SG " +
  "SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TA TC TD TF TG TH TJ TK TL " +
  "TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VN VU WF WS XK YE " +
  "YT ZA ZM ZW"
).split(" "));

export function shippingCountryCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const code = value.trim().toUpperCase();
  return SHIPPING_COUNTRY_CODES.has(code) ? code : null;
}

function mailing(a: Address) {
  const countryCode = shippingCountryCode(a.country);
  if (!countryCode) throw new Error("Provide the destination's two-letter country code (e.g. EE or IN). Do not guess or default.");
  return {
    countryCode,
    ...(a.city ? { city: a.city } : {}),
    ...(a.zip ? { zip: a.zip } : {}),
    ...(a.address1 ? { address1: a.address1 } : {}),
    ...(a.first_name ? { firstName: a.first_name } : {}),
    ...(a.last_name ? { lastName: a.last_name } : {}),
    ...(a.phone ? { phone: a.phone } : {}),
  };
}

const CALC = `mutation Calc($input: DraftOrderInput!) { draftOrderCalculate(input: $input) {
  calculatedDraftOrder { subtotalPriceSet { shopMoney { amount } } availableShippingRates { handle title price { amount } } }
  userErrors { field message } } }`;

async function calculate(items: OrderItem[], address: Address, discountCodes: string[] = []) {
  const data = await admin<{
    draftOrderCalculate: {
      calculatedDraftOrder: { subtotalPriceSet: { shopMoney: { amount: string } }; availableShippingRates: Rate[] } | null;
      userErrors: { message: string }[];
    };
  }>(CALC, { input: { lineItems: lineItems(items), shippingAddress: mailing(address), ...(discountCodes.length ? { discountCodes } : {}) } });
  const r = data.draftOrderCalculate;
  if (!r.calculatedDraftOrder) throw new Error(r.userErrors.map((e) => e.message).join("; ") || "calculate failed");
  return r.calculatedDraftOrder;
}

/** Delivery options with real prices for these items and this address (pickup, parcel lockers near the address, couriers). */
export async function deliveryOptions(items: OrderItem[], address: Address) {
  const calc = await calculate(items, address);
  const options = calc.availableShippingRates.map((r) => {
    const t = r.title;
    const kind = /pickup/i.test(t) ? "pickup" : /parcel locker|pakiautomaat|pakipunkt/i.test(t) ? "parcel_locker" : "courier";
    return { title: t, price: `${Number(r.price.amount).toFixed(2)} EUR`, kind };
  });
  return { subtotal: `${Number(calc.subtotalPriceSet.shopMoney.amount).toFixed(2)} EUR`, options };
}

/**
 * Creates the order as a Shopify draft order with the chosen delivery and returns the payment link (Shopify checkout).
 * The order becomes a real order when the client pays.
 */
export async function createOrder(opts: {
  items: OrderItem[];
  address: Address;
  deliveryTitle: string;
  deliveryQuote?: ShippingQuote;
  email?: string;
  phone?: string;
  note?: string;
  discountCode?: string;
  tags: string[];
  /** e-mail the payment link to the client (Shopify invoice), used on phone calls */
  sendInvoice?: boolean;
}) {
  const calc = await calculate(opts.items, opts.address);
  const wanted = opts.deliveryTitle.trim().toLowerCase();
  const rate =
    calc.availableShippingRates.find((r) => r.title.toLowerCase() === wanted) ??
    calc.availableShippingRates.find((r) => r.title.toLowerCase().includes(wanted) || wanted.includes(r.title.toLowerCase()));
  if (!rate)
    return { error: "This delivery option is not available for this address. Call delivery_options again and use an exact title.", options: calc.availableShippingRates.map((r) => r.title) };
  if (opts.deliveryQuote && (opts.deliveryQuote.currency !== "EUR" || !Number.isFinite(Number(rate.price.amount)) || Math.round(Number(rate.price.amount) * 100) !== opts.deliveryQuote.cents))
    return { error: "The delivery price changed. Call delivery_options again and get the client’s confirmation of the new quote before creating the order." };

  const data = await admin<{
    draftOrderCreate: {
      draftOrder: { id: string; name: string; invoiceUrl: string; totalPriceSet: { shopMoney: { amount: string } } } | null;
      userErrors: { field: string[]; message: string }[];
    };
  }>(
    `mutation Create($input: DraftOrderInput!) { draftOrderCreate(input: $input) {
      draftOrder { id name invoiceUrl totalPriceSet { shopMoney { amount } } }
      userErrors { field message } } }`,
    {
      input: {
        lineItems: await withPreorderMark(lineItems(opts.items)),
        ...(opts.email ? { email: opts.email } : {}),
        ...(opts.phone ? { phone: opts.phone } : {}),
        shippingAddress: mailing({ ...opts.address, phone: opts.phone ?? opts.address.phone }),
        shippingLine: { shippingRateHandle: rate.handle },
        ...(opts.discountCode ? { discountCodes: [opts.discountCode] } : {}),
        acceptAutomaticDiscounts: true,
        note: opts.note ? opts.note.slice(0, 500) : "Order made by Deisi (AI assistant)",
        tags: opts.tags,
        sourceName: "deisi",
      },
    },
  );
  const r = data.draftOrderCreate;
  if (!r.draftOrder) return { error: r.userErrors.map((e) => e.message).join("; ") || "draft order failed" };
  let invoiceSent: boolean | undefined;
  if (opts.sendInvoice) {
    const sent = await admin<{ draftOrderInvoiceSend: { userErrors: { message: string }[] } }>(
      `mutation Send($id: ID!) { draftOrderInvoiceSend(id: $id) { userErrors { message } } }`,
      { id: r.draftOrder.id },
    ).catch((e) => ({ draftOrderInvoiceSend: { userErrors: [{ message: String(e) }] } }));
    invoiceSent = !sent.draftOrderInvoiceSend.userErrors.length;
    if (!invoiceSent) console.error("[order] invoice e-mail", sent.draftOrderInvoiceSend.userErrors);
  }
  return {
    ...(invoiceSent !== undefined ? { paymentLinkEmailed: invoiceSent } : {}),
    name: r.draftOrder.name,
    paymentUrl: r.draftOrder.invoiceUrl,
    total: `${Number(r.draftOrder.totalPriceSet.shopMoney.amount).toFixed(2)} EUR`,
    delivery: `${rate.title} (${Number(rate.price.amount).toFixed(2)} EUR)`,
  };
}

type OrderNode = {
  name: string;
  email: string | null;
  createdAt: string;
  displayFinancialStatus: string | null;
  displayFulfillmentStatus: string | null;
  cancelledAt: string | null;
  shippingLine: { title: string } | null;
  fulfillments: { status: string; createdAt: string; trackingInfo: { number: string | null; url: string | null; company: string | null }[] }[];
  lineItems: { nodes: { title: string; quantity: number; customAttributes?: { key: string; value: string | null }[]; sellingPlan?: { name: string } | null; discountedTotalSet?: MoneyBag }[] };
  totalPriceSet?: MoneyBag;
  totalRefundedSet?: MoneyBag;
  refunds?: { createdAt: string; totalRefundedSet: MoneyBag }[];
};
type MoneyBag = { shopMoney: { amount: string; currencyCode: string }; presentmentMoney: { amount: string; currencyCode: string } };

// growth 27.11 (#1728: «the full amount was not refunded» -> the team had to ask the client how much she got; #1899: «is it £143.80?» -> nobody
// knew what she paid in her currency): paid / refunded / still open, in EUR and in the client's own currency, from Shopify itself.
const ORDER_FIELDS = `name email createdAt displayFinancialStatus displayFulfillmentStatus cancelledAt shippingLine { title }
  totalPriceSet { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }
  totalRefundedSet { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }
  refunds(first: 10) { createdAt totalRefundedSet { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } } }
  fulfillments(first: 5) { status createdAt trackingInfo(first: 3) { number url company } }
  lineItems(first: 15) { nodes { title quantity customAttributes { key value } sellingPlan { name } discountedTotalSet { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } } } }`;

/** growth 23.11: a line bought «on order» (STOQ «Purchase type: Preorder» / our draft-order mark «Delivery: Preorder · 7–21 days») */
function isPreorderLine(l: OrderNode["lineItems"]["nodes"][number]) {
  // orders before 18.11 carry STOQ's selling plan «Delivery in 7–21 business days» instead of the property
  return (l.customAttributes ?? []).some((a) => /pre-?order|под заказ|tellimisel/i.test(`${a.key} ${a.value ?? ""}`)) ||
    /pre-?order|7\s*[-–]\s*21|delivery in/i.test(l.sellingPlan?.name ?? "");
}
function addBusinessDays(d: Date, n: number) {
  const x = new Date(d);
  while (n > 0) {
    x.setUTCDate(x.getUTCDate() + 1);
    const wd = x.getUTCDay();
    if (wd !== 0 && wd !== 6) n--;
  }
  return x;
}
function businessDaysBetween(a: Date, b: Date) {
  let n = 0;
  const x = new Date(a);
  while (x < b) {
    x.setUTCDate(x.getUTCDate() + 1);
    const wd = x.getUTCDay();
    if (x <= b && wd !== 0 && wd !== 6) n++;
  }
  return n;
}
const dmy = (d: Date) => `${String(d.getUTCDate()).padStart(2, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}.${d.getUTCFullYear()}`;
/** growth 23.11 (3 pre-order status handoffs 21-23.11): the promised window 7-21 business days from the order, so Deisi can say a concrete date. */
export function preorderInfo(o: OrderNode, now = new Date()) {
  const pre = o.lineItems.nodes.filter(isPreorderLine);
  if (!pre.length || o.cancelledAt || /^FULFILLED$/i.test(o.displayFulfillmentStatus ?? "")) return null;
  const created = new Date(o.createdAt);
  const waited = businessDaysBetween(created, now);
  return {
    preorder_items: pre.map((l) => `${l.quantity} × ${l.title}`),
    ordered: dmy(created),
    business_days_waiting: waited,
    usual_ship_by: dmy(addBusinessDays(created, 14)),
    latest_ship_by: dmy(addBusinessDays(created, 21)),
    stage: waited <= 14 ? "within the usual time" : waited <= 21 ? "late in the window (still within 21 business days)" : "PAST the 21 business days",
  };
}

const money = (m?: { amount: string; currencyCode: string }) => (m ? `${Number(m.amount).toFixed(2)} ${m.currencyCode}` : null);
/** growth 27.11: what the client paid and got back, in her currency (presentment) and in EUR (shop money). */
export function moneyInfo(o: OrderNode) {
  if (!o.totalPriceSet) return null;
  const paidP = Number(o.totalPriceSet.presentmentMoney.amount), paidS = Number(o.totalPriceSet.shopMoney.amount);
  const refP = Number(o.totalRefundedSet?.presentmentMoney.amount ?? 0), refS = Number(o.totalRefundedSet?.shopMoney.amount ?? 0);
  const cur = o.totalPriceSet.presentmentMoney.currencyCode, shopCur = o.totalPriceSet.shopMoney.currencyCode;
  return {
    paid_total: money(o.totalPriceSet.presentmentMoney),
    ...(cur !== shopCur ? { paid_total_eur: money(o.totalPriceSet.shopMoney) } : {}),
    refunded_total: refP > 0 ? `${refP.toFixed(2)} ${cur}` : "0",
    refunds: (o.refunds ?? []).filter((r) => Number(r.totalRefundedSet.presentmentMoney.amount) > 0).map((r) => ({ date: dmy(new Date(r.createdAt)), amount: money(r.totalRefundedSet.presentmentMoney) })),
    order_total_minus_refunds: `${Math.max(0, paidP - refP).toFixed(2)} ${cur}${cur !== shopCur ? ` (${Math.max(0, paidS - refS).toFixed(2)} ${shopCur})` : ""}`,
  };
}

function view(o: OrderNode) {
  const pre = preorderInfo(o);
  const m = moneyInfo(o);
  return {
    order: o.name,
    created: o.createdAt.slice(0, 10),
    payment: o.displayFinancialStatus,
    fulfillment: o.displayFulfillmentStatus,
    cancelled: Boolean(o.cancelledAt),
    delivery: o.shippingLine?.title ?? null,
    shipments: o.fulfillments.map((f) => ({ status: f.status, date: f.createdAt.slice(0, 10), tracking: f.trackingInfo })),
    // PM 01.12 (#1867: «the black pair costs the same as the Latte» - Latte is 42 € today but she PAID 35 €): the price PAID per line
    items: o.lineItems.nodes.map((l) => `${l.quantity} × ${l.title}${l.discountedTotalSet ? ` — paid ${l.discountedTotalSet.shopMoney.amount} ${l.discountedTotalSet.shopMoney.currencyCode}` : ""}${isPreorderLine(l) ? " (on order from the supplier)" : ""}`),
    ...(pre ? { preorder: pre } : {}),
    ...(m ? { money: m } : {}),
  };
}

/** Order by number; details only when the e-mail matches the order. */
export async function orderByNumber(number: string, email: string) {
  const n = number.replace(/[^0-9A-Za-z-]/g, "");
  const data = await admin<{ orders: { nodes: OrderNode[] } }>(
    `query($q: String!) { orders(first: 3, query: $q) { nodes { ${ORDER_FIELDS} } } }`,
    { q: `name:#${n} OR name:${n}` },
  );
  const o = data.orders.nodes.find((x) => x.name.replace("#", "") === n.replace("#", ""));
  if (!o || (o.email ?? "").toLowerCase() !== email.toLowerCase()) return null;
  return view(o);
}

/** Latest orders of a verified e-mail (used on the e-mail channel, where Gmail confirmed the sender). */
export async function ordersByEmail(email: string) {
  const data = await admin<{ orders: { nodes: OrderNode[] } }>(
    `query($q: String!) { orders(first: 3, sortKey: CREATED_AT, reverse: true, query: $q) { nodes { ${ORDER_FIELDS} } } }`,
    { q: `email:${email}` },
  );
  return data.orders.nodes.filter((o) => (o.email ?? "").toLowerCase() === email.toLowerCase()).map(view);
}

/** Order by number for the team chat (team members are trusted: no e-mail check), with the buyer's e-mail. */
/**
 * PM 21.12 (#2050, Yuliia «проверь, она указала верно номер в заказе»): the team tool had no phone of the order, Deisi said «мне не видно».
 * The order / delivery phone for the TEAM only (never shown to clients). A separate query, so a refused field never breaks order_lookup.
 */
async function teamPhones(names: string[]): Promise<Map<string, { phone: string | null; delivery_phone: string | null }>> {
  const m = new Map<string, { phone: string | null; delivery_phone: string | null }>();
  if (!names.length) return m;
  try {
    const q = names.map((n) => `name:${n.replace(/[^0-9A-Za-z#-]/g, "")}`).join(" OR ");
    const d = await admin<{ orders: { nodes: { name: string; phone: string | null; shippingAddress: { phone: string | null } | null }[] } }>(
      `query($q: String!) { orders(first: 10, query: $q) { nodes { name phone shippingAddress { phone } } } }`,
      { q },
    );
    for (const x of d.orders.nodes) m.set(x.name, { phone: x.phone ?? null, delivery_phone: x.shippingAddress?.phone ?? null });
  } catch (e) {
    console.error("[team] order phones", String(e).slice(0, 200));
  }
  return m;
}

export async function orderForTeam(number: string) {
  const n = number.replace(/[^0-9A-Za-z-]/g, "");
  const data = await admin<{ orders: { nodes: (OrderNode & { customer: { displayName: string } | null; totalPriceSet: { shopMoney: { amount: string } } })[] } }>(
    `query($q: String!) { orders(first: 3, query: $q) { nodes { ${ORDER_FIELDS} customer { displayName } } } }`,
    { q: `name:#${n} OR name:${n}` },
  );
  const o = data.orders.nodes.find((x) => x.name.replace("#", "") === n.replace("#", ""));
  if (!o) return null;
  const ph = (await teamPhones([o.name])).get(o.name);
  return { ...view(o), email: o.email, customer: o.customer?.displayName ?? null, ...(ph ?? {}), total: `${Number(o.totalPriceSet.shopMoney.amount).toFixed(2)} EUR` };
}

/**
 * PM 15.12 (Nova Post: «parcel SHEE… is waiting, the recipient's phone is invalid»): a carrier letter names only the tracking number and the
 * team had to look the order up. The shipped orders of the last 45 days whose tracking number / link has this code.
 */
export async function orderByTracking(code: string) {
  type N = { name: string; email: string | null; customer: { displayName: string } | null; fulfillments: { trackingInfo: { number: string | null; url: string | null }[] }[] };
  type Page = { orders: { nodes: N[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } };
  const since = new Date(Date.now() - 45 * 864e5).toISOString().slice(0, 10);
  const want = code.toUpperCase();
  let after: string | null = null;
  for (let p = 0; p < 6; p++) {
    const d: Page = await admin<Page>(
      `query($q: String!, $after: String) { orders(first: 50, after: $after, sortKey: CREATED_AT, reverse: true, query: $q) { pageInfo { hasNextPage endCursor }
        nodes { name email customer { displayName } fulfillments(first: 5) { trackingInfo(first: 3) { number url } } } } }`,
      { q: `created_at:>=${since}`, after },
    );
    const o = d.orders.nodes.find((x) => x.fulfillments.some((f) => f.trackingInfo.some((t) => `${t.number ?? ""} ${t.url ?? ""}`.toUpperCase().includes(want))));
    if (o) return { order: o.name, customer: o.customer?.displayName ?? null, email: o.email };
    if (!d.orders.pageInfo.hasNextPage) return null;
    after = d.orders.pageInfo.endCursor;
  }
  return null;
}

type DraftNode = {
  id: string;
  name: string;
  status: string;
  email: string | null;
  createdAt: string;
  invoiceSentAt: string | null;
  completedAt: string | null;
  invoiceUrl: string | null;
  totalPriceSet: { shopMoney: { amount: string } };
  customer: { displayName: string } | null;
  order: { name: string; displayFinancialStatus: string | null } | null;
  lineItems: { nodes: { title: string; quantity: number }[] };
};
const DRAFT_FIELDS = `id name status email createdAt invoiceSentAt completedAt invoiceUrl totalPriceSet { shopMoney { amount } }
  customer { displayName } order { name displayFinancialStatus } lineItems(first: 15) { nodes { title quantity } }`;
function draftView(d: DraftNode) {
  return {
    draft: d.name,
    status: d.status === "COMPLETED" ? "COMPLETED (стал заказом)" : d.status === "INVOICE_SENT" ? "INVOICE_SENT (счёт отправлен, не оплачен)" : "OPEN (не оплачен)",
    became_order: d.order?.name ?? null,
    payment: d.order?.displayFinancialStatus ?? "NOT PAID",
    created: d.createdAt.slice(0, 10),
    invoice_sent: d.invoiceSentAt ? d.invoiceSentAt.slice(0, 16).replace("T", " ") : null,
    customer: d.customer?.displayName ?? null,
    email: d.email,
    total: `${Number(d.totalPriceSet.shopMoney.amount).toFixed(2)} EUR`,
    items: d.lineItems.nodes.map((l) => `${l.quantity} × ${l.title}`),
  };
}

/**
 * Orders and draft orders for the team chat (Юлия 11.11: «Заказ Анна Роличева в drafts … #D516» -> Deisi could not see drafts
 * and could not find an order by e-mail). q = an order number (#1234), a draft number (#D516), an e-mail or a buyer's name.
 */
export async function findOrdersForTeam(q: string) {
  const raw = q.trim();
  const draftNo = raw.match(/^#?\s*(D\d+)$/i)?.[1]?.toUpperCase();
  if (draftNo) {
    const d = await admin<{ draftOrders: { nodes: DraftNode[] } }>(`query($q: String!) { draftOrders(first: 5, query: $q) { nodes { ${DRAFT_FIELDS} } } }`, { q: `name:${draftNo}` });
    let hit = d.draftOrders.nodes.filter((x) => x.name.replace("#", "").toUpperCase() === draftNo);
    // PM 30.12 (Yuliia: «#D617 нужно удалить» -> «поиск не находит ни #D617, ни #D616»): the name: search can miss - look in the 50 newest drafts
    if (!hit.length) hit = (await recentDrafts()).filter((x) => x.name.replace("#", "").toUpperCase() === draftNo);
    return { drafts: hit.map(draftView), orders: [] };
  }
  if (/^#?\d{3,}$/.test(raw)) {
    const o = await orderForTeam(raw);
    return { orders: o ? [o] : [], drafts: [] };
  }
  const email = raw.toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/)?.[0];
  const term = email ? `email:${email}` : raw.replace(/["\\]/g, " ").slice(0, 80);
  type TeamOrder = OrderNode & { customer: { displayName: string } | null; totalPriceSet: { shopMoney: { amount: string } } };
  const [o, d] = await Promise.all([
    admin<{ orders: { nodes: TeamOrder[] } }>(
      `query($q: String!) { orders(first: 5, sortKey: CREATED_AT, reverse: true, query: $q) { nodes { ${ORDER_FIELDS} customer { displayName } } } }`,
      { q: term },
    ),
    admin<{ draftOrders: { nodes: DraftNode[] } }>(`query($q: String!) { draftOrders(first: 5, sortKey: UPDATED_AT, reverse: true, query: $q) { nodes { ${DRAFT_FIELDS} } } }`, { q: term }),
  ]);
  const ph = await teamPhones(o.orders.nodes.map((x) => x.name));
  return {
    orders: o.orders.nodes.map((x) => ({ ...view(x), email: x.email, customer: x.customer?.displayName ?? null, ...(ph.get(x.name) ?? {}), total: `${Number(x.totalPriceSet.shopMoney.amount).toFixed(2)} EUR` })),
    drafts: d.draftOrders.nodes.map(draftView),
  };
}

/** Recent draft orders with their state (for the payment watcher). */
export async function recentDrafts() {
  const d = await admin<{ draftOrders: { nodes: DraftNode[] } }>(`{ draftOrders(first: 50, sortKey: UPDATED_AT, reverse: true) { nodes { ${DRAFT_FIELDS} } } }`);
  return d.draftOrders.nodes;
}

/**
 * Automatic discounts running right now (e.g. «E-esmaspäev 3+1», Black Week), so Deisi knows about
 * one-day promotions without a code change. Cached 10 min; on any error (e.g. missing read_discounts scope) returns null.
 */
export type Promotions = { active: string[]; upcoming: string[] };
let promoCache: { at: number; list: Promotions | null } | null = null;
/**
 * Time-limited automatic discounts: running now, and scheduled to start within 21 days.
 * Permanent ones (no end date, e.g. «10% off on orders over 250€») are left out: they are in SHOP_FACTS (PM 09.11 - the
 * permanent 10% was shown to Deisi as a «promotion running right now» with the 3+1 conditions attached).
 * null = unknown (no access / error).
 */
export async function activePromotions(): Promise<Promotions | null> {
  if (!adminReady()) return null;
  if (promoCache && Date.now() - promoCache.at < 10 * 60 * 1000) return promoCache.list;
  try {
    type D = { title?: string; status?: string; startsAt?: string; endsAt?: string | null };
    // discountNodes (automaticDiscountNodes is deprecated from API 2026-10)
    const data = await admin<{ discountNodes: { nodes: { discount: D }[] } }>(
      `{ discountNodes(first: 40, query: "method:automatic") { nodes { discount {
          ... on DiscountAutomaticBxgy { title status startsAt endsAt }
          ... on DiscountAutomaticBasic { title status startsAt endsAt }
          ... on DiscountAutomaticFreeShipping { title status startsAt endsAt }
      } } } }`,
    );
    const fmt = (d: string) => new Date(d).toLocaleString("en-GB", { timeZone: "Europe/Tallinn", dateStyle: "medium", timeStyle: "short" });
    const all = (data.discountNodes?.nodes ?? []).map((n) => n.discount).filter((d) => d?.title && d.endsAt);
    const soon = Date.now() + 21 * 86400_000;
    const list: Promotions = {
      active: all.filter((d) => d.status === "ACTIVE").map((d) => `«${d.title}» (ends ${fmt(d.endsAt!)} Tallinn time)`),
      upcoming: all
        .filter((d) => d.status === "SCHEDULED" && d.startsAt && new Date(d.startsAt).getTime() < soon)
        .map((d) => `«${d.title}» (${fmt(d.startsAt!)} - ${fmt(d.endsAt!)} Tallinn time)`),
    };
    promoCache = { at: Date.now(), list };
    return list;
  } catch (e) {
    console.error("activePromotions", e instanceof Error ? e.message : e);
    promoCache = { at: Date.now(), list: null };
    return null;
  }
}

/** The prompt note about promotions, the same for the chat agent and the follow-up writer. */
export function promoNote(p: Promotions | null): string {
  if (!p) return "";
  const rules =
    "read the rules from the title and SHOP FACTS, e.g. «3+1» / «4th item free» = with 4 items in the cart the cheapest is free, not for poles, crash mats and gift cards, does not combine with other discounts";
  const now = p.active.length
    ? `ACTIVE TIME-LIMITED PROMOTIONS RIGHT NOW (automatic, applied at checkout without a code; ${rules}): ${p.active.join("; ")}. Mention it when it helps the client decide (and suggest a 4th item when she has 3), say when it ends.`
    : "No time-limited promotion is running right now (the permanent 10% off orders over 250 EUR still applies).";
  const next = p.upcoming.length
    ? ` COMING SOON (you may tell clients it is coming, with the dates; it is not active yet): ${p.upcoming.join("; ")}.`
    : "";
  return `${now}${next} Never invent or promise other promotions; a dated promotion in SHOP FACTS that is not listed here is over or not started.`;
}

/**
 * Owner 20.11 (phone, from her husband's agent): who is calling - looked up ONLY by the caller's own number (caller ID).
 * Returns the customer's first name and the latest orders (short), or null.
 */
export async function customerByPhone(phone: string) {
  const d = phone.replace(/[^\d+]/g, "");
  if (!/^\+?\d{7,15}$/.test(d)) return null;
  const e164 = d.startsWith("+") ? d : d.startsWith("372") ? `+${d}` : `+372${d}`;
  const data = await admin<{ customers: { nodes: { firstName: string | null; numberOfOrders: string; orders: { nodes: OrderNode[] } }[] } }>(
    `query($q: String!) { customers(first: 1, query: $q) { nodes { firstName numberOfOrders orders(first: 2, sortKey: CREATED_AT, reverse: true) { nodes { ${ORDER_FIELDS} } } } } }`,
    { q: `phone:${e164}` },
  );
  const c = data.customers.nodes[0];
  if (!c) return null;
  return { firstName: (c.firstName || "").trim(), orders: Number(c.numberOfOrders) || 0, latest: c.orders.nodes.map(view) };
}

/**
 * PM 30.12 (Yuliia 12:57 «ты сделала 2 одинаковых заказа, #D617 нужно удалить» -> «удалить черновик я не могу»): the team asks to delete a
 * draft order Deisi made (an unpaid duplicate / mistake). Only an OPEN draft (not paid, not completed) whose note says Deisi made it.
 */
export async function deleteDeisiDraftOrder(no: string) {
  const draftNo = no.trim().match(/^#?\s*(D\d+)$/i)?.[1]?.toUpperCase();
  if (!draftNo) return { error: "Нужен номер черновика вида #D617" };
  const d = (await recentDrafts()).find((x) => x.name.replace("#", "").toUpperCase() === draftNo);
  if (!d) return { error: `Черновик #${draftNo} не найден среди последних 50 (возможно, уже удалён)` };
  if (d.status !== "OPEN" && d.status !== "INVOICE_SENT") return { error: `#${draftNo} уже ${d.status === "COMPLETED" ? "оплачен и стал заказом" : d.status} - не удаляю` };
  const n = await admin<{ draftOrder: { tags: string[] } | null }>(`query($id: ID!) { draftOrder(id: $id) { tags } }`, { id: d.id }).catch(() => null);
  if (!(n?.draftOrder?.tags || []).some((t) => t.toLowerCase() === "deisi")) return { error: `#${draftNo} сделан не Дейси - удалите его в Shopify сами, если нужно` };
  const r = await admin<{ draftOrderDelete: { deletedId: string | null; userErrors: { message: string }[] } }>(
    `mutation($input: DraftOrderDeleteInput!) { draftOrderDelete(input: $input) { deletedId userErrors { message } } }`,
    { input: { id: d.id } },
  );
  if (!r.draftOrderDelete.deletedId) return { error: r.draftOrderDelete.userErrors.map((e) => e.message).join("; ") || "не удалось удалить" };
  console.log(`[team] draft order ${d.name} deleted`);
  return { ok: true, deleted: d.name, total: Number(d.totalPriceSet.shopMoney.amount).toFixed(2) + " EUR" };
}
