/**
 * Owner 16.12 («пробел - обновление моделей обуви от pleaser, которые доступны к заказу у поставщика, а какие нет … без моего компа»):
 * Pleaser USA publishes its wholesale inventory as a public CSV (Madison Barney 25.11, PDF «Pleaser CSV integration & Product images»):
 * https://www.pleaserusa.com/download/Inv_stat.csv - one row per item + US size: PLEASER_ITEM, SIZE, STOCK_LEVEL (YES / LOW / NO), UPC, …, ETA, …
 * updated twice a day (~12:00 and 16:00 PST = 22:00 / 02:00 Tallinn).
 * Our variants: SKU «<PLEASER_ITEM>-<EU size>» (FLAM808N/BTPU/M-38), EU = US + 30. On the site a size can be ordered when the variant's
 * inventoryPolicy is CONTINUE (pre-order «Delivery in 7–21 business days»), DENY = sold out. So: supplier YES / LOW -> CONTINUE, NO -> DENY.
 * Own stock is not touched (a DENY variant with stock still sells its own pairs). Runs on Railway (no computer needed), Setting pleaser_sync:
 * "on" (default, writes) | "dry" (only counts + log) | "off". Result: Setting pleaser_sync_last. Needs write_products on the app.
 */
import { prisma } from "@/lib/prisma";
import { admin } from "./shopify";

const CSV_URL = "https://www.pleaserusa.com/download/Inv_stat.csv";

type Stat = { stock: string; eta: string };
type V = { id: string; title: string; sku: string | null; inventoryPolicy: "CONTINUE" | "DENY"; inventoryQuantity: number | null; product: { id: string; title: string; status: string; tags: string[] } };

async function setting(key: string) { return (await prisma.setting.findUnique({ where: { key } }))?.value ?? null; }
async function put(key: string, value: string) { await prisma.setting.upsert({ where: { key }, create: { key, value }, update: { value } }); }

export async function loadPleaser(): Promise<Map<string, Stat>> {
  const res = await fetch(CSV_URL, { headers: { "User-Agent": "Mozilla/5.0 (DEESSE stock sync; info@deesse.ee)" }, signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`Pleaser CSV HTTP ${res.status}`);
  const text = await res.text();
  const lines = text.split(/\r?\n/);
  const head = lines[0].split(",").map((s) => s.trim());
  const iItem = head.indexOf("PLEASER_ITEM"), iSize = head.indexOf("SIZE"), iStock = head.indexOf("STOCK_LEVEL"), iEta = head.indexOf("ETA");
  if (iItem < 0 || iSize < 0 || iStock < 0) throw new Error(`Pleaser CSV columns changed: ${head.slice(0, 10).join(",")}`);
  const m = new Map<string, Stat>();
  for (const l of lines.slice(1)) {
    if (!l) continue;
    const c = l.split(",");
    const item = (c[iItem] || "").trim().toUpperCase(), size = (c[iSize] || "").trim().toUpperCase();
    if (item && size) m.set(`${item}|${size}`, { stock: (c[iStock] || "").trim().toUpperCase(), eta: iEta >= 0 ? (c[iEta] || "").trim() : "" });
  }
  if (m.size < 5000) throw new Error(`Pleaser CSV too small (${m.size} rows) - not used`);
  return m;
}

async function allVariants(): Promise<V[]> {
  const out: V[] = [];
  let after: string | null = null;
  for (let i = 0; i < 60; i++) {
    const r: { productVariants: { nodes: V[]; pageInfo: { hasNextPage: boolean; endCursor: string } } } = await admin(
      `query($a: String) { productVariants(first: 250, after: $a) { nodes { id title sku inventoryPolicy inventoryQuantity product { id title status tags } } pageInfo { hasNextPage endCursor } } }`, { a: after });
    out.push(...r.productVariants.nodes);
    if (!r.productVariants.pageInfo.hasNextPage) break;
    after = r.productVariants.pageInfo.endCursor;
  }
  return out;
}

/** our SKU -> the Pleaser row: «ITEM-38» = item ITEM, EU 38 = US 8; apparel «ITEM-S» = size S.
 *  PM 16.12 (515 unmatched): a SKU without a size («FLAM824/CR/M») takes the size from the variant title; an extra tail («LIP101RSI/C/C-SRS-43»)
 *  is cut until the item is in the list. Returns key "" when the item is known but Pleaser has no such size (= cannot be ordered). */
let ITEMS: Set<string> = new Set();
let SHAPE: (item: string) => boolean = () => false;
function pleaserKey(sku: string, stats: Map<string, Stat>, title = ""): { key: string; item: string } | null {
  const raw = sku.replace(/\s+/g, "").toUpperCase();   // PM 17.12: «ENC708/C/B -35» (space before the size) was read as a discontinued style
  for (const one of [raw, raw.replace(/\//g, ""), raw.replace(/\.\d+$/, "")]) if (stats.has(`${one}|1`)) return { key: `${one}|1`, item: one };   // accessories: Pleaser size «1» (DASC-L/XL = DASC-LXL)
  let m = raw.match(/^(.+)-([0-9]{2}|XS|S|M|L|XL)$/);
  if (!m) {
    const t = String(title).toUpperCase().match(/\b(3[0-9]|4[0-9])\b|^(XS|S|M|L|XL)\b/);
    if (!t || !SHAPE(raw)) return null;
    m = [raw, raw, t[1] || t[2]] as unknown as RegExpMatchArray;
  }
  let item = m[1];
  while (!ITEMS.has(item) && item.includes("-") && item.lastIndexOf("-") > item.lastIndexOf("/")) item = item.slice(0, item.lastIndexOf("-"));
  if (!ITEMS.has(item)) item = m[1];
  const size = /^\d+$/.test(m[2]) ? String(Number(m[2]) - 30) : m[2];
  const key = `${item}|${size}`;
  if (stats.has(key)) return { key, item };
  if (!ITEMS.has(item) && !SHAPE(item)) return null;   // not a Pleaser SKU at all - never touched
  return { key: "", item };
}

export async function pleaserSync(force = false): Promise<string> {
  const mode = (await setting("pleaser_sync")) || "on";   // owner 16.12 asked for the sync itself -> on by default ("dry" / "off" via Setting)
  if (mode === "off" && !force) return "off";
  const sc = await admin<{ currentAppInstallation: { accessScopes: { handle: string }[] } }>(`{ currentAppInstallation { accessScopes { handle } } }`).catch(() => null);
  const canWrite = Boolean(sc?.currentAppInstallation.accessScopes.some((x) => x.handle === "write_products"));
  const stats = await loadPleaser();
  const items = new Set([...stats.keys()].map((k) => k.split("|")[0]));
  ITEMS = items;
  const brands = new Set([...items].map((i) => (i.match(/^[A-Z]+/) || [""])[0]).filter((b) => b.length >= 2));
  // PM 16.12: own clothing SKUs («IND-ND-EVATHONG-XS/S», «DASC-L/XL», «QUEEN-CRMSHTP-BLR-XS/S») were taken for Pleaser by the size slash ->
  // a Pleaser item starts with letters + DIGITS before the first «/» (FLAM808N/BTPU/M, AMU20/W, SKY308/C-BP/C)
  const isPleaserSku = (item: string) => /^[A-Z]{2,}[0-9]+[A-Z0-9-]*\/[A-Z0-9]/.test(item) && brands.has((item.match(/^[A-Z]+/) || [""])[0]);
  SHAPE = isPleaserSku;
  const vs = await allVariants();
  let matched = 0, toOn = 0, toOff = 0, gone = 0, offEta = 0, offStock = 0;
  const changes = new Map<string, { id: string; inventoryPolicy: "CONTINUE" | "DENY" }[]>();
  const sample: string[] = [];
  const unmatched: string[] = [], notMade: string[] = [], goneItems = new Set<string>();   // Pleaser-looking SKUs we could not map (size shape / item code) - for the PM check
  for (const v of vs) {
    if (!v.sku) continue;
    const k = pleaserKey(v.sku, stats, v.title);
    if (!k) { const it = v.sku.replace(/\s+/g, "").toUpperCase().replace(/-[^-]*$/, ""); if (isPleaserSku(it)) unmatched.push(`${v.sku}[${v.title}]:noparse`); continue; }
    if (!k.key && items.has(k.item)) notMade.push(v.sku);   // Pleaser does not make this size of the style -> stays closed (DENY)
    let want: "CONTINUE" | "DENY" | null = null;
    if (k.key) { matched++; want = /^(YES|LOW)$/.test(stats.get(k.key)!.stock) ? "CONTINUE" : "DENY"; }
    else if (isPleaserSku(k.item) && !items.has(k.item)) { gone++; goneItems.add(k.item); want = "DENY"; }
    else if (items.has(k.item)) want = "DENY";   // Pleaser makes this style but not this size -> cannot be ordered   // a Pleaser style no longer in the list = discontinued
    if (!want || want === v.inventoryPolicy) continue;
    if (want === "CONTINUE") toOn++; else { toOff++; if (k.key && stats.get(k.key)!.eta) offEta++; if ((v.inventoryQuantity ?? 0) > 0) offStock++; }
    if (sample.length < 12) sample.push(`${v.sku} ${v.inventoryPolicy}->${want}`);
    const list = changes.get(v.product.id) ?? [];
    list.push({ id: v.id, inventoryPolicy: want });
    changes.set(v.product.id, list);
  }
  // owner 16.12 «модели, которых в списке Pleaser больше нет - у нас их тоже не должно быть»: a product whose every Pleaser variant is a style gone from the
  // list and that has no own stock -> DRAFT + tag pleaser-gone; when Pleaser lists the style again, a product WE drafted (tag) goes back to ACTIVE.
  const prods = new Map<string, { title: string; status: string; tags: string[]; pleaser: number; gone: number; qty: number }>();
  for (const v of vs) {
    const p = prods.get(v.product.id) ?? { title: v.product.title, status: v.product.status, tags: v.product.tags, pleaser: 0, gone: 0, qty: 0 };
    p.qty += Math.max(0, v.inventoryQuantity ?? 0);
    const k = v.sku ? pleaserKey(v.sku, stats, v.title) : null;
    if (k && (k.key || isPleaserSku(k.item))) { p.pleaser++; if (!k.key && !items.has(k.item)) p.gone++; }
    prods.set(v.product.id, p);
  }
  const toDraft: string[] = [], toRevive: string[] = [];
  for (const [id, p] of prods) {
    if (p.pleaser > 0 && p.gone === p.pleaser && p.qty === 0 && p.status === "ACTIVE") toDraft.push(id);
    if (p.tags.includes("pleaser-gone") && p.status === "DRAFT" && p.gone < p.pleaser) toRevive.push(id);
  }
  if (toDraft.length > 60) { console.error(`[pleaser-sync] ${toDraft.length} products would go to draft - too many, skipped`); toDraft.length = 0; }
  let drafted = 0, revived = 0;
  const draftedTitles: string[] = [];
  let written = 0, failed = 0, firstErr = "";
  if ((mode === "on" || force) && canWrite) {
    for (const id of toDraft) {
      try {
        const r = await admin<{ productUpdate: { userErrors: { message: string }[] } }>(`mutation($p: ProductUpdateInput!) { productUpdate(product: $p) { userErrors { message } } }`, { p: { id, status: "DRAFT" } });
        await admin(`mutation($id: ID!, $t: [String!]!) { tagsAdd(id: $id, tags: $t) { userErrors { message } } }`, { id, t: ["pleaser-gone"] });
        if (!r.productUpdate.userErrors.length) { drafted++; draftedTitles.push(prods.get(id)!.title); } else firstErr ||= r.productUpdate.userErrors[0].message;
      } catch (e) { firstErr ||= String(e).slice(0, 200); }
    }
    for (const id of toRevive) {
      try {
        await admin(`mutation($p: ProductUpdateInput!) { productUpdate(product: $p) { userErrors { message } } }`, { p: { id, status: "ACTIVE" } });
        await admin(`mutation($id: ID!, $t: [String!]!) { tagsRemove(id: $id, tags: $t) { userErrors { message } } }`, { id, t: ["pleaser-gone"] });
        revived++;
      } catch (e) { firstErr ||= String(e).slice(0, 200); }
    }
    if (draftedTitles.length) await put(`pleaser_drafted:${new Date().toISOString().slice(0, 10)}`, draftedTitles.join("; "));
  }
  const tooMany = toOff + toOn > 2500;   // a broken CSV / mapping must not close the whole shop
  if (tooMany) { console.error(`[pleaser-sync] ${toOff + toOn} variant changes - too many, not written`); firstErr = "too many changes, skipped"; }
  if ((mode === "on" || force) && canWrite && !tooMany) {
    for (const [pid, list] of changes) {
      try {
        const r = await admin<{ productVariantsBulkUpdate: { userErrors: { message: string }[] } }>(
          `mutation($p: ID!, $v: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $p, variants: $v) { userErrors { message } } }`, { p: pid, v: list });
        if (r.productVariantsBulkUpdate.userErrors.length) { failed += list.length; firstErr ||= r.productVariantsBulkUpdate.userErrors[0].message; }
        else written += list.length;
      } catch (e) { failed += list.length; firstErr ||= String(e).slice(0, 200); if (/access/i.test(String(e))) break; }
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  const msg = `${new Date().toISOString()} mode=${force ? "force" : mode} write_products=${canWrite} csv=${stats.size} variants=${vs.length} matched=${matched} discontinued=${gone}${goneItems.size ? ` (${[...goneItems].slice(0, 30).join(", ")})` : ""} -> order ON ${toOn}, OFF ${toOff} (with supplier ETA ${offEta}, with own stock ${offStock})` +
    ` | products to draft ${toDraft.length} (done ${drafted}), revive ${toRevive.length} (done ${revived})${draftedTitles.length ? ` [${draftedTitles.slice(0, 20).join("; ")}]` : ""}` +
    ` | sizes Pleaser does not make ${notMade.length}${notMade.length ? ` (${notMade.slice(0, 20).join(", ")})` : ""}` +
    ` | unmatched Pleaser-like SKUs ${unmatched.length}${unmatched.length ? ` (${unmatched.slice(0, 80).join(", ")})` : ""}` +
    ` | written ${written}, failed ${failed}${firstErr ? ` (${firstErr})` : ""} | e.g. ${sample.join("; ")}`;
  console.log(`[pleaser-sync] ${msg}`);
  await put("pleaser_sync_last", msg);
  return msg;
}
