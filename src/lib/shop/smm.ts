/**
 * Instagram stories of the shop @deesse_style (owner 14.11: «настроить дейси магазина вести сторис, работай как профессиональный
 * СММ уровня 2026 года»; «3–4 в день, но не каждый день — лучше 3 раза в неделю: пн, ср, вскр»; «2 недели одобряю, потом сама»).
 *
 *  - Planner: the evening before a story day (Sun, Tue, Sat at 18:00 Tallinn) Deisi plans 3-4 story frames for Mon / Wed / Sun
 *    from the live catalog, running promotions, the season and what was posted before (no repeats); prices come from the catalog,
 *    never from the model.
 *  - Images: /api/smm/img/<id> renders a 1080x1920 JPEG (brand look: dark, gold, «We create QUEENS!»).
 *  - Approval: each frame goes to the owner in Telegram (her private chat with the bot after «/smm <code>», else the team chat)
 *    with ✅ / ❌ / 🔁. From Setting smm_auto_from (default 2026-11-30, two weeks) frames are approved by themselves.
 *  - Publishing: at the slot time an approved frame is published as a STORY through the Instagram Graph API with the Page token.
 *    If Instagram refuses (no instagram_content_publish permission on the token, etc.) the frame is sent to the team as a file
 *    «опубликуйте вручную» and the error is kept.
 * Instagram does not allow interactive stickers (link, poll, question) through the API, so a CTA is written on the picture
 * («пишите SIZE в директ» - Deisi answers the DM).
 */
import { prisma } from "@/lib/prisma";
import { callClaude, hasApiKey, type ContentBlock } from "@/lib/llm";
import { appUrl, botToken, tg, teamLog } from "@/lib/notify";
import { getCatalog, heights } from "./catalog";
import { activePromotions } from "./shopify";

export type StoryData = {
  layout: "product" | "collage" | "text" | "photo" | "duel" | "list" | "cover";
  /** owner 13.12 («однообразно»): the day format this frame belongs to (FORMATS) */
  format?: string;
  /** layout list: 2-3 short numbered points */
  points?: string[];
  /** owner 14.11: dark (heels, night, offers) or light (clothing, packaging, tips) */
  theme?: "dark" | "light";
  /** layout photo: a StoryAsset the owner sent to the bot */
  assetId?: string;
  kicker: string; // small line on top, e.g. NEW IN
  headline: string; // 2-6 words
  sub?: string; // one short line (ET or RU)
  body?: string; // text layout: up to ~180 characters
  cta?: string; // e.g. «deesse.ee» / «Kirjuta DM: SIZE»
  products: { handle: string; title: string; image: string | null; price: number; compareAt: number | null; url: string }[];
  showPrice: boolean;
  pillar: string;
  why?: string; // the planner's reason (for the owner)
};

const SLOTS = ["09:00", "12:30", "19:00", "21:00"];
const STORY_DAYS = [1, 3, 0]; // Mon, Wed, Sun (owner 14.11)
const IG_API = "https://graph.facebook.com/v21.0";

function tallinn(d = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Tallinn", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return { dow: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday")), hour: Number(get("hour")), minute: Number(get("minute")), date: `${get("year")}-${get("month")}-${get("day")}`, hm: `${get("hour")}:${get("minute")}` };
}
const setting = async (key: string) => (await prisma.setting.findUnique({ where: { key } }).catch(() => null))?.value ?? null;
async function setSetting(key: string, value: string) {
  await prisma.setting.upsert({ where: { key }, update: { value }, create: { key, value } });
}
async function once(key: string) {
  try {
    await prisma.setting.create({ data: { key, value: new Date().toISOString() } });
    return true;
  } catch {
    return false;
  }
}

// ---------- planning ----------
const SYSTEM = `You are the SMM lead of DEESSE (deesse.ee, Instagram @deesse_style), a Tallinn shop of pole dance shoes (Pleaser and others), dancewear, sporty glam, lingerie, swimwear and accessories, with a showroom; sister brand of the DEESSE pole dance studio. Brand voice: confident, feminine, empowering, a little playful («Sculpted. Refined. Powerful.», «We create QUEENS!»). Audience: women in Tallinn / Estonia who dance pole, exotic, high heels; the shop's Instagram speaks English only.
You plan Instagram STORIES like a top 2026 SMM professional: each frame has ONE idea, very little text (readable in 2 seconds), a strong product visual, a clear next step. VARIETY (owner 13.12: «контент однообразный, как будто одно и то же постим»): every story day has its OWN DAY FORMAT, given in the request - build the whole day around it, the frames must look and read differently from the last days (other layouts, other angle, other product categories). Never the old fixed pattern «motivation photo 09:00 -> outfit collage 12:30 -> hero shoe 19:00 -> offer 21:00». A frame may be informative, playful or a question - not every frame is an ad. Pillars over the week: NEW IN / bestsellers, HOW TO CHOOSE (heel height for beginners, sizing, care), LOOKS (shoes + outfit for a class or a show), SOCIAL PROOF / community (why dancers love it), OFFERS (only real running promotions given below), MOTIVATION for the dance week. Seasonal hooks when real (e.g. Black Friday week, Christmas gifts, gift cards).
Interactive stickers (link, poll) cannot be added through the API, so a frame cannot hold a tappable link. The CTA must make finding the product effortless: «Shop: deesse.ee · search "QUEEN"» (one short searchable word from the product title), «Link in bio», or «Try on: Showroom Tatari 64». «DM us» is allowed again (Meta approved the app 24.12, the assistant answers Instagram DMs at once): «Напишите нам в директ "WORD"» / «Kirjuta meile DM "WORD"» with one short word from the product title - at most ONE frame of a day, the other frames keep the site / showroom CTA.
LOOK (owner 14.11): theme «dark» (black + gold) for heels, night, show, offers; theme «light» (warm ivory) for clothing, jumpsuits, packaging, tips, gift ideas - a day mixes both, never 4 dark frames in a row. layout «photo» = one of the OWNER'S PHOTOS listed below (full screen, give its asset id) - use them: they are real and personal (our gift packaging, outfits on a model); at most 1 per story day and only when it fits the day format (not every day), never the same photo twice in two weeks.
Language (owner 14.11): the shop's Instagram is ENGLISH ONLY - every word on every frame (kicker, headline, sub, body, cta) in English. Never Estonian or Russian, not even one line. No hashtags. Max 1 emoji per frame.
FACTS (owner 14.11): a number about a product (heel height, platform, size) may come ONLY from that product's own catalog line (column «heel»); never guess it from the model name or the photo. A heel-height comparison uses only products that HAVE a heel value, each frame's text must match the products shown (write heights as 7″ / 8″ / 9″ → three products whose heel column says exactly 7, 8 and 9 in). If the catalog has no product for a height, leave that height out.
ONE WORLD PER FRAME (owner 14.11): all products in one frame (collage) belong to the same use - pole / exotic dance shoes with dancewear; bikini-fitness / stage-competition shoes (column «use» says bikini / fitness / competition stage) never next to pole or dancewear, they are a different audience; lingerie and swimwear are their own worlds too.
Rules: use ONLY products from the catalog list (by handle), in stock; never write prices yourself (the picture shows the real price from the catalog when showPrice is true); never invent discounts, codes or promotions - only the ones listed as running; no health claims; no competitor names.
Answer ONLY with JSON: {"frames":[{"slot":"HH:MM","pillar":"...","layout":"cover|product|collage|text|photo|duel|list","theme":"dark|light","asset":"asset id (photo layout only)","products":["handle",...],"kicker":"max 18 chars","headline":"max 28 chars","sub":"max 60 chars","body":"text layout only, max 160 chars","cta":"max 34 chars","showPrice":true|false,"why":"one sentence for the owner in Russian"}]}
layout product = one product (1 handle); collage = 2-3 products (a look / a choice); duel = exactly 2 products big side by side with «OR» between them (this-or-that, two colours, two heel heights); list = a numbered mini-guide: "points" = 2-3 short lines (max 60 chars each), 0-1 product as a small picture; text = a tip or a message (0-1 product as a small picture); photo = an owner's photo (0-1 product for the price).
For layout list add "points":["...","..."] to the frame JSON.`;

// owner 13.12 («однообразно»): a different DAY FORMAT every story day, least recently used first
// owner 30.12 («номер 1»): only the magazine COVER for now. Setting smm_format = "all" brings the other formats back.
const COVER = { id: "cover", brief: "MAGAZINE COVER: every frame is the cover of a fashion magazine called DEESSE: ONE product per frame, its photo full screen, almost no text. All frames of the day are one ISSUE with one theme (kicker, the same on every frame, e.g. «THE RED ISSUE», «THE SHOW ISSUE», «NEW IN»), each frame another product, different categories where they fit one world. headline = 1-3 strong words like a cover line (never a sentence, never the product name), sub = the product's short name (max 40 chars). layout is always «cover», showPrice true." };
const COVER_CTA = "Reply LINK and get it in DM";
const FORMATS: { id: string; brief: string }[] = [
  { id: "this_or_that", brief: "THIS OR THAT: 2-3 «duel» frames (two products, same world: two colours, two heel heights, boots vs sandals, two bodysuits) + one closing frame. Playful, the viewer picks." },
  { id: "one_hero", brief: "ONE HERO, DEEP DIVE: the whole day is about ONE product (not shown in the last 4 weeks): frame 1 the product big, frame 2 a «list» of 2-3 real features from its catalog text, frame 3 how to wear it (collage with 1-2 matching items), frame 4 price + where to find it." },
  { id: "color_story", brief: "COLOUR STORY: pick ONE colour that has several products in stock (not black, not the colour of the last days) and show it across categories: shoes, clothing, accessories. Collage / product / duel mixed." },
  { id: "budget_guide", brief: "GIFT GUIDE BY BUDGET: frames «under 30 €», «under 60 €», «under 100 €», «the dream gift» - each a product or collage whose real catalog price fits (the picture shows the price). Christmas / birthday gift angle when in season." },
  { id: "shoe_school", brief: "SHOE SCHOOL (education): «list» and «text» frames that teach - heel height for a beginner vs advanced (only heel values from the catalog), platform or not, how to break in, care, sizing between two sizes - each with one real product. Calm, expert voice." },
  { id: "new_in", brief: "NEW IN: only products from the NEWEST list below (most recently added to the shop), 3-4 different ones, at least two categories. Kicker «NEW IN»." },
  { id: "category_spotlight", brief: "CATEGORY SPOTLIGHT: a category that was NOT in the stories of the last 3 weeks (see the counts below) - e.g. lingerie, swimwear, accessories, grip aids, bags, wigs, stockings, kneepads. 3-4 frames from that category only." },
  { id: "one_shoe_three_looks", brief: "ONE SHOE, THREE LOOKS: one pair of pole/exotic shoes, then 3 collages with different outfits from the same world (class, show, photoshoot). Last frame: the shoe + price." },
  { id: "myth_or_fact", brief: "MYTH OR FACT: 2-3 «text» or «list» frames with a common myth about pole shoes / dancewear and the real answer (only facts that are true and need no health claims), each answer pointing to a real product; last frame a product." },
];
async function pickFormat(day: string) {
  if ((await setting("smm_format")) !== "all") return COVER;
  let log: { day: string; f: string }[] = [];
  try { log = JSON.parse((await setting("smm_formats")) || "[]"); } catch { log = []; }
  const done = log.find((x) => x.day === day);
  if (done) return FORMATS.find((x) => x.id === done.f) ?? FORMATS[0];
  const lastUse = (id: string) => { const i = log.map((x) => x.f).lastIndexOf(id); return i < 0 ? -1 : i; };
  const recent = new Set(log.slice(-4).map((x) => x.f));
  const pool = FORMATS.filter((x) => !recent.has(x.id));
  const pick = (pool.length ? pool : FORMATS).sort((a, b) => lastUse(a.id) - lastUse(b.id) || Math.random() - 0.5)[0];
  return pick;
}
async function rememberFormat(day: string, f: string) {
  let log: { day: string; f: string }[] = [];
  try { log = JSON.parse((await setting("smm_formats")) || "[]"); } catch { log = []; }
  log = log.filter((x) => x.day !== day).concat([{ day, f }]).slice(-30);
  await setSetting("smm_formats", JSON.stringify(log));
}
const OFFER_RE = /\b(10\s?%|free (?:parcel|locker|shipping|delivery)|175\s?€|250\s?€|tag us|% off|discount|sale)\b/i;

async function catalogBrief() {
  const all = await getCatalog();
  const items = all.filter((p) => p.inStock && p.image && p.priceMin > 0);
  // a varied sample: discounted first, then the rest shuffled (the catalog is large)
  const disc = items.filter((p) => p.compareAt && p.compareAt > p.priceMin);
  const rest = items.filter((p) => !disc.includes(p)).sort(() => Math.random() - 0.5);
  const pick = [...disc.slice(0, 25), ...rest.slice(0, 90)];
  return pick.map((p) => `${p.handle} | ${p.title} | ${p.productType || "-"} | ${(p.tags || []).slice(0, 6).join(",")} | heel: ${heelOf(p) ?? "-"} | use: ${useOf(p) ?? "-"} | ${p.priceMin}€${p.compareAt && p.compareAt > p.priceMin ? ` (was ${p.compareAt}€)` : ""}`).join("\n");
}

/** Heel height from the product's own text (catalog.heights: «8″ (200mm) Heel» → 20 cm), shown as «20 cm = 8 in», else null. */
function heelOf(p: { title: string; body: string }) {
  const h = heights(p).heel;
  return h ? `${h} cm = ${Math.round(h / 2.54)} in` : null;
}
/** What the product is for, from its description («Suitable for Pole dance, …» / bikini fitness), else null. */
function useOf(p: { title: string; body: string }) {
  const txt = String(p.body || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  if (/bikini|bodybuilding|fitness competition|figure competition|stage competition|NPC|IFBB/i.test(txt) && !/pole/i.test(txt)) return "bikini-fitness stage";
  const m = txt.match(/suitable for ([^.]{3,70})/i);
  return m ? m[1].trim() : null;
}

async function buildFrames(day: string, dow: number, slots: string[], note = "") {
  const perDay = slots.length;
  const promos = await activePromotions().catch(() => null);
  const history = await prisma.storyPost.findMany({ where: { createdAt: { gte: new Date(Date.now() - 28 * 86400_000) } }, orderBy: { createdAt: "desc" }, take: 40 });
  const hist = history.map((h) => { const d = h.data as unknown as StoryData; return `${h.day} ${h.slot} ${h.status} ${d.format ?? "-"} / ${d.layout} / ${d.pillar}: ${d.headline} [${d.products.map((p) => p.handle).join(",")}]`; }).join("\n") || "(nothing yet - this is the first week)";
  const fmt = await pickFormat(day);
  const catAll = await getCatalog();
  const typeOf = new Map(catAll.map((p) => [p.handle, p.productType || "-"]));
  const shownTypes: Record<string, number> = {};
  const shownLayouts: Record<string, number> = {};
  let lastOffer: string | null = null;
  for (const h of history.filter((x) => x.status !== "rejected" && x.createdAt.getTime() > Date.now() - 21 * 86400_000)) {
    const d = h.data as unknown as StoryData;
    shownLayouts[d.layout] = (shownLayouts[d.layout] ?? 0) + 1;
    for (const p of d.products) { const t = typeOf.get(p.handle) ?? "-"; shownTypes[t] = (shownTypes[t] ?? 0) + 1; }
    if (OFFER_RE.test([d.headline, d.sub, d.body, d.kicker].join(" ")) && (!lastOffer || h.day > lastOffer)) lastOffer = h.day;
  }
  const offerOk = !lastOffer || (Date.parse(day) - Date.parse(lastOffer)) / 86400_000 >= 6;
  const stockTypes: Record<string, number> = {};
  for (const p of catAll.filter((x) => x.inStock && x.image)) stockTypes[p.productType || "-"] = (stockTypes[p.productType || "-"] ?? 0) + 1;
  const newest = catAll.filter((p) => p.inStock && p.image && p.priceMin > 0).sort((a, b) => Number(b.id) - Number(a.id)).slice(0, 25);
  const weekday = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][dow];
  const user = `Plan the stories for ${weekday} ${day} (Tallinn). Slots: ${slots.join(", ")} (${perDay} frame${perDay > 1 ? "s; 3 is fine if the story is stronger" : " - a REPLACEMENT for a frame the owner did not like (status rejected below): make it clearly different"}).
Stories are posted on Monday, Wednesday and Sunday only.
TODAY'S DAY FORMAT (owner 13.12: stories had become monotonous - follow this format, it differs from the last days): ${fmt.brief}
OFFERS: ${offerOk ? "at most ONE frame today may mention a permanent offer (free locker shipping / 10% over 250€ / tag us) - only if it fits the format" : `NO offer frame today (the last one was ${lastOffer}; permanent offers at most once a week)`}. At most one MOTIVATION-only frame per week; at most one owner photo per day.
LAYOUTS USED IN THE LAST 3 WEEKS: ${Object.entries(shownLayouts).map(([k, v]) => `${k} ${v}`).join(", ") || "none"} - prefer the least used ones (duel and list are new).
PRODUCT TYPES SHOWN IN THE LAST 3 WEEKS: ${Object.entries(shownTypes).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}. IN STOCK BY TYPE: ${Object.entries(stockTypes).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, v]) => `${k} ${v}`).join(", ")} - give room to the types that were rarely shown.
NEWEST PRODUCTS (handle | title | type | price):
${newest.map((p) => `${p.handle} | ${p.title} | ${p.productType || "-"} | ${p.priceMin}€`).join("\n")}
${(await setting("smm_rules"))?.trim() ? `THE OWNER'S STANDING RULES (always follow):\n${(await setting("smm_rules"))!.trim()}\n` : ""}${note ? `THE OWNER'S REQUEST FOR THIS PLAN (follow it exactly): ${note}\n` : ""}RUNNING PROMOTIONS: ${promos?.active.length ? promos.active.join("; ") : "none time-limited"}${promos?.upcoming.length ? `; COMING: ${promos.upcoming.join("; ")}` : ""}. Permanent: free parcel-locker shipping over 175€, 10% off orders over 250€, 10% off the next order for a story with our tag.
POSTED / PLANNED BEFORE (do not repeat products or ideas from the last 2 weeks; «rejected» = the owner did not like it):
${hist}
OWNER'S PHOTOS (asset id | what it shows | last used):
${(await prisma.storyAsset.findMany({ where: { active: true }, orderBy: { createdAt: "desc" }, take: 30 })).map((a) => `${a.id} | ${a.caption || "(no description yet)"} | ${a.usedAt ? a.usedAt.toISOString().slice(0, 10) : "never"}`).join("\n") || "(none yet)"}
CATALOG (handle | title | type | tags | price):
${await catalogBrief()}`;
  const catalog = await getCatalog();
  const byHandle = new Map(catalog.map((p) => [p.handle, p]));
  const byTitle = new Map(catalog.map((p) => [p.title.trim().toLowerCase(), p.handle]));
  // the model sometimes writes a URL, «handle | title» or the title instead of the bare handle
  const norm = (h: string) => {
    const x = h.trim().replace(/^.*\/products\//, "").split(/[?#|\s]/)[0].toLowerCase();
    return byHandle.has(x) ? x : byTitle.get(h.trim().toLowerCase()) ?? x;
  };
  for (let attempt = 1; attempt <= 2; attempt++) {
    const out = await planOnce(user, perDay, slots, byHandle, norm, attempt, fmt.id, offerOk).catch((e) => { console.error("[smm] plan attempt", attempt, e instanceof Error ? e.message : e); return []; });
    if (out.length) { await rememberFormat(day, fmt.id).catch(() => null); return out; }
  }
  return [];
}

async function planOnce(user: string, perDay: number, slots: string[], byHandle: Map<string, Awaited<ReturnType<typeof getCatalog>>[number]>, norm: (h: string) => string, attempt: number, fmtId: string, offerOk: boolean) {
  // 24.11: 4000 was hit (stop=max_tokens) with only ~1.5-1.8k chars of text - the model's thinking counts too -> 12000
  const res = await callClaude({ system: SYSTEM, messages: [{ role: "user", content: user }], model: process.env.SHOP_MODEL || "claude-opus-5-5", maxTokens: 12000, temperature: attempt > 1 ? 0.6 : 0.8 });
  const text = res.content.filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text").map((b) => b.text).join("");
  let plan: { frames?: Record<string, unknown>[] } = {};
  try { plan = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)); } catch (e) {
    console.error(`[smm] plan JSON not parsed (attempt ${attempt}, ${text.length} chars, stop=${(res as { stop_reason?: string }).stop_reason ?? "?"}): ${text.slice(0, 200).replace(/\s+/g, " ")} … ${text.slice(-120).replace(/\s+/g, " ")}`);
    return [];
  }
  const out: { slot: string; data: StoryData }[] = [];
  const skipped: string[] = [];
  for (const [i, f] of (plan.frames ?? []).slice(0, perDay).entries()) {
    const asked = (Array.isArray(f.products) ? f.products : []).map(String);
    const handles = asked.map(norm).filter((h) => byHandle.get(h)?.inStock).slice(0, 3);
    if (asked.length && handles.length < asked.length) skipped.push(...asked.filter((h) => !byHandle.get(norm(h))?.inStock));
    const layout = fmtId === "cover" ? "cover" : (["product", "collage", "text", "photo", "duel", "list"].includes(String(f.layout)) ? String(f.layout) : "product") as StoryData["layout"];
    if (((layout === "product" || layout === "cover") && handles.length < 1) || (layout === "collage" && handles.length < 2) || (layout === "duel" && handles.length < 2)) continue;
    const points = layout === "list" ? (Array.isArray(f.points) ? f.points : []).map((x) => String(x).trim().slice(0, 70)).filter(Boolean).slice(0, 3) : [];
    if (layout === "list" && points.length < 2) { skipped.push("list without points"); continue; }   // an unknown product -> skip the frame
    const assetId = layout === "photo" ? String(f.asset || "").trim() : "";
    if (layout === "photo" && !(await prisma.storyAsset.findFirst({ where: { id: assetId, active: true }, select: { id: true } }))) { skipped.push(`unknown photo ${assetId}`); continue; }
    const s = (v: unknown, n: number) => String(v ?? "").trim().slice(0, n);
    const data: StoryData = {
      layout, theme: f.theme === "light" ? "light" : "dark", ...(assetId ? { assetId } : {}), kicker: s(f.kicker, 22), headline: s(f.headline, 34), sub: s(f.sub, 70), body: s(f.body, 180), cta: s(f.cta, 40) || "deesse.ee",
      showPrice: f.showPrice !== false && layout !== "text" && layout !== "list" && handles.length > 0, ...(points.length ? { points } : {}), format: fmtId, pillar: s(f.pillar, 30), why: s(f.why, 200),
      products: handles.map((h) => { const p = byHandle.get(h)!; return { handle: h, title: p.title, image: p.image ?? null, price: p.priceMin, compareAt: p.compareAt && p.compareAt > p.priceMin ? p.compareAt : null, url: p.url }; }),
    };
    if (layout === "duel") data.products = data.products.slice(0, 2);
    if (layout === "cover") { data.products = data.products.slice(0, 1); data.cta = COVER_CTA; }
    const shown = [data.kicker, data.headline, data.sub, data.body, data.cta, ...(data.points ?? [])].join(" ");
    if (!offerOk && OFFER_RE.test(shown)) { skipped.push(`offer again: «${data.headline}»`); continue; }
    if (/[\u0400-\u04FF]|[õÕäÄöÖüÜšŠžŽ]/.test(shown)) { skipped.push(`not English: «${data.headline}»`); continue; }   // owner 14.11: English only
    // owner 14.11 (7/8/10 in text, 8 in photo): every heel number in the text must be the heel of a product in this frame
    const heelsShown = data.products.map((x) => { const c = byHandle.get(x.handle); const h = c ? heights(c).heel : null; return h ? Math.round(h / 2.54) : null; }).filter((n): n is number => n !== null);
    const nums = [...shown.matchAll(/(\d{1,2})(?:[.,]\d)?\s*(?:″|"|”|-?\s?inch(?:es)?\b)/gi)].map((m) => Number(m[1]));
    if (nums.some((n) => !heelsShown.includes(n))) { skipped.push(`heel text ${nums.join("/")} ≠ products ${heelsShown.join("/") || "none"}`); continue; }
    const slot = slots.includes(String(f.slot)) ? String(f.slot) : slots[i] ?? slots[slots.length - 1];
    if (!out.some((o) => o.slot === slot)) out.push({ slot, data });
  }
  console.log(`[smm] plan attempt ${attempt}: ${plan.frames?.length ?? 0} frames from the model, ${out.length} kept${skipped.length ? `, skipped: ${skipped.slice(0, 6).join(", ")}` : ""}`);
  return out;
}

export async function planDay(day: string, dow: number, note = "") {
  if (!hasApiKey()) return { ok: false, reason: "no api key" };
  if (await prisma.storyPost.count({ where: { day, status: { notIn: ["rejected", "skipped"] } } })) return { ok: false, reason: "already planned" };
  const perDay = Math.min(4, Math.max(1, Number(await setting("smm_per_day")) || 4));
  const frames = await buildFrames(day, dow, SLOTS.slice(0, perDay), note);
  if (!frames.length) return { ok: false, reason: "the plan came back empty" };
  const auto = await autoMode();
  for (const f of frames) {
    const r = await prisma.storyPost.create({ data: { day, slot: f.slot, status: auto ? "approved" : "pending", data: f.data as unknown as object, decidedBy: auto ? "auto" : null } });
    if (f.data.assetId) await prisma.storyAsset.update({ where: { id: f.data.assetId }, data: { usedAt: new Date() } }).catch(() => null);
    await sendCard(r.id).catch((e) => console.error("[smm] card", e));
  }
  return { ok: true, count: frames.length };
}

// the planner's day for each evening: Sun 18:00 -> Mon, Tue 18:00 -> Wed, Sat 18:00 -> Sun
function nextStoryDay() {
  const t = tallinn();
  const tomorrow = tallinn(new Date(Date.now() + 86400_000));
  return STORY_DAYS.includes(tomorrow.dow) ? { day: tomorrow.date, dow: tomorrow.dow, now: t } : null;
}

async function autoMode() {
  const v = await setting("smm_auto");
  if (v === "on") return true;
  if (v === "off") return false;
  const from = (await setting("smm_auto_from")) || "2026-11-30";
  return tallinn().date >= from;
}

// ---------- approval ----------
async function approverChat() {
  return setting("smm_owner_chat");
}
async function toOwner(text: string) {
  const owner = await approverChat();
  if (owner) await tg("sendMessage", { chat_id: owner, text });
}
function caption(r: { day: string; slot: string; status: string }, d: StoryData) {
  const dm = r.day.split("-").reverse().slice(0, 2).join(".");
  return `📲 Сторис @deesse_style · ${dm} ${r.slot} · ${d.pillar}${d.format ? ` · формат дня: ${d.format}` : ""}\n${d.headline}${d.points?.length ? `\n${d.points.map((x, i) => `${i + 1}. ${x}`).join("\n")}` : ""}${d.sub ? `\n${d.sub}` : ""}${d.products.length ? `\n🛍 ${d.products.map((p) => `${p.title}\n${p.url}`).join("\n")}` : ""}${d.why ? `\n💡 ${d.why}` : ""}${r.status === "approved" ? "\n✅ одобрено, выйдет по расписанию" : ""}`;
}
export async function sendCard(id: string) {
  const r = await prisma.storyPost.findUnique({ where: { id } });
  if (!r) return;
  const d = r.data as unknown as StoryData;
  const img = `${appUrl()}/api/smm/img/${r.id}?v=${r.updatedAt.getTime()}`;
  const keyboard = r.status === "pending" ? [[{ text: "✅ Публиковать", callback_data: `sm:ok:${r.id}` }, { text: "❌ Нет", callback_data: `sm:no:${r.id}` }, { text: "🔁 Другой вариант", callback_data: `sm:re:${r.id}` }]] : [];
  const owner = await approverChat();   // frames go ONLY to the owner's private chat, never to the team chat (owner 10.11: admins do not hear about new abilities)
  if (!owner) return;
  const target = { chatId: owner, threadId: null as number | null };
  const body = { chat_id: target.chatId, photo: img, caption: caption(r, d).slice(0, 1000), ...(target.threadId ? { message_thread_id: target.threadId } : {}), ...(keyboard.length ? { reply_markup: { inline_keyboard: keyboard } } : {}) };
  // PM 15.11: a redone frame was lost once on «fetch failed / ETIMEDOUT» to Telegram (the owner never saw its card) - one retry
  const res = await tg("sendPhoto", body).catch(async (e) => { console.error("[smm] card retry", e instanceof Error ? e.message : e); await new Promise((ok) => setTimeout(ok, 3000)); return tg("sendPhoto", body); });
  const mid = (res.result as { message_id?: number } | undefined)?.message_id;
  if (mid) await prisma.storyPost.update({ where: { id }, data: { tgMessageId: mid } });
}

/** Telegram button sm:ok|no|re:<id>. Only the owner's private chat, or a person named in smm_approvers (default «Alisia») in the team chat. */
export async function smmCallback(cb: { id: string; data?: string; from?: { id?: number; first_name?: string; last_name?: string }; message?: { message_id: number; chat: { id: number } } }) {
  const [, act, id] = String(cb.data || "").split(":");
  const owner = await approverChat();
  const names = ((await setting("smm_approvers")) || "Alisia").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  const who = [cb.from?.first_name, cb.from?.last_name].filter(Boolean).join(" ");
  const allowed = (owner && String(cb.message?.chat.id) === owner) || names.some((n) => who.toLowerCase().includes(n));
  if (!allowed) return tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Сторис одобряет владелица" });
  const r = await prisma.storyPost.findUnique({ where: { id } });
  if (!r || r.status !== "pending") return tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Уже решено" });
  const chat = cb.message?.chat.id;
  if (act === "ok" || act === "no") {
    await prisma.storyPost.update({ where: { id }, data: { status: act === "ok" ? "approved" : "rejected", decidedBy: who || "owner" } });
    if (chat && cb.message) await tg("editMessageReplyMarkup", { chat_id: chat, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [[{ text: act === "ok" ? `✅ Выйдет ${r.slot}` : "❌ Не публикуем", callback_data: "sm:x:0" }]] } });
    await teamLog("in", `[сторис ${r.day} ${r.slot}: ${act === "ok" ? "одобрено" : "отклонено"}]`, who);
    return tg("answerCallbackQuery", { callback_query_id: cb.id, text: act === "ok" ? `Выйдет в ${r.slot}` : "Не публикуем" });
  }
  if (act === "re") {
    await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Делаю другой вариант…" });
    await prisma.storyPost.update({ where: { id }, data: { status: "rejected", decidedBy: `${who || "owner"} (заменить)` } });
    if (chat && cb.message) await tg("editMessageReplyMarkup", { chat_id: chat, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [[{ text: "🔁 Заменён", callback_data: "sm:x:0" }]] } });
    await replanOne(r.id).catch((e) => console.error("[smm] replan", e));
  }
}

async function replanOne(oldId: string, note = "") {
  const old = await prisma.storyPost.findUnique({ where: { id: oldId } });
  if (!old) return;
  const [y, m, d] = old.day.split("-").map(Number);
  const frames = await buildFrames(old.day, new Date(Date.UTC(y, m - 1, d)).getUTCDay(), [old.slot], note);
  if (!frames.length) return toOwner(`Не получилось сделать другой вариант сторис ${old.day} ${old.slot}`);
  const r = await prisma.storyPost.create({ data: { day: old.day, slot: old.slot, status: "pending", data: frames[0].data as unknown as object } });
  await sendCard(r.id);
}

// ---------- publishing ----------
async function igAccount() {
  const token = process.env.META_PAGE_TOKEN;
  if (!token) return null;
  const id = process.env.META_IG_ID || (await setting("ig_account_id"));
  if (id) return id;
  const pageId = process.env.META_PAGE_ID || "104400848423200";
  const r = await fetch(`${IG_API}/${pageId}?fields=instagram_business_account&access_token=${encodeURIComponent(token)}`);
  const j = (await r.json().catch(() => ({}))) as { instagram_business_account?: { id?: string } };
  return j.instagram_business_account?.id ?? null;
}

async function publishStory(id: string) {
  const r = await prisma.storyPost.findUnique({ where: { id } });
  if (!r || r.status !== "approved") return;
  await prisma.storyPost.update({ where: { id }, data: { status: "publishing" } });
  const token = process.env.META_PAGE_TOKEN || "";
  const img = `${appUrl()}/api/smm/img/${r.id}.jpg`;
  try {
    const ig = await igAccount();
    if (!ig || !token) throw new Error("no Instagram account / token");
    const c = await fetch(`${IG_API}/${ig}/media`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ image_url: img, media_type: "STORIES", access_token: token }) });
    const cj = (await c.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
    if (!cj.id) throw new Error(cj.error?.message || `container HTTP ${c.status}`);
    for (let i = 0; i < 20; i++) {   // wait for the container (images are usually ready at once; PM 29.11: 30 s was not always enough)
      const s = await fetch(`${IG_API}/${cj.id}?fields=status_code&access_token=${encodeURIComponent(token)}`);
      const sj = (await s.json().catch(() => ({}))) as { status_code?: string };
      if (sj.status_code === "FINISHED") break;
      if (sj.status_code === "ERROR") throw new Error("Instagram could not process the image");
      await new Promise((ok) => setTimeout(ok, 3000));
    }
    // PM 29.11: the 21:00 frame failed with «Media ID is not available» (container not ready yet) -> retry the publish a few times
    let pj: { id?: string; error?: { message?: string } } = {};
    let pStatus = 0;
    for (let k = 0; k < 4; k++) {
      const p = await fetch(`${IG_API}/${ig}/media_publish`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ creation_id: cj.id, access_token: token }) });
      pStatus = p.status;
      pj = (await p.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
      if (pj.id || !/not available|not ready|try again/i.test(pj.error?.message || "")) break;
      await new Promise((ok) => setTimeout(ok, 10000));
    }
    if (!pj.id) throw new Error(pj.error?.message || `publish HTTP ${pStatus}`);
    await prisma.storyPost.update({ where: { id }, data: { status: "published", igMediaId: pj.id, publishedAt: new Date(), error: null } });
    await teamLog("out", `[сторис ${r.day} ${r.slot} опубликована]`, "Deisi");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await prisma.storyPost.update({ where: { id }, data: { status: "failed", error: msg.slice(0, 500) } });
    console.error("[smm] publish", msg);
    // the frame is not lost: the owner gets it to post by hand
    const owner = await approverChat();
    const target = owner ? { chatId: owner, threadId: null as number | null } : null;
    if (target) await tg("sendDocument", { chat_id: target.chatId, document: img, caption: `⚠️ Instagram не принял сторис ${r.slot} автоматически (${msg.slice(0, 150)}). Опубликуйте эту картинку вручную в @deesse_style.`, ...(target.threadId ? { message_thread_id: target.threadId } : {}) });
  }
}

/** The story a client replied to (Instagram gives its media id): our frame's products, so Deisi can send the link at once. */
export async function storyProducts(mediaId?: string) {
  if (!mediaId) return null;
  const r = await prisma.storyPost.findFirst({ where: { igMediaId: mediaId } }).catch(() => null);
  const d = r?.data as unknown as StoryData | undefined;
  return d?.products?.length ? d.products.map((p) => ({ handle: p.handle, title: p.title, url: p.url })) : null;
}

// ---------- timer ----------
export function startSmmTimer() {
  const tick = async () => {
    try {
      // owner 13.12 18:02 «отмени публикацию сторис магазина, комплекты собраны плохо и сторис все еще однообразные»:
      // pause + cancel every planned frame (today and later); she turns it back on with «/smm on»
      if (await once("smm_pause_owner:2026-12-13")) {
        await setSetting("smm_on", "off");
        const t0 = tallinn();
        const res = await prisma.storyPost.updateMany({ where: { day: { gte: t0.date }, status: { in: ["pending", "approved"] } }, data: { status: "rejected", decidedBy: "owner 13.12: stories paused" } });
        console.log(`[smm] paused by owner, cancelled ${res.count} frames`);
      }
      // owner 30.12 («номер 1»): three sample covers for her to look at while the stories are still paused (never published)
      if (await once("smm_cover_sample:2026-12-30")) {
        const frames = await buildFrames("2027-01-03", 0, ["12:30", "19:00", "21:00"]);
        for (const f of frames) {
          const r = await prisma.storyPost.create({ data: { day: "2027-01-03", slot: f.slot, status: "skipped", decidedBy: "sample 30.12", data: f.data as unknown as object } });
          console.log(`[smm] cover sample ${appUrl()}/api/smm/img/${r.id}.jpg ${f.data.products[0]?.handle}`);
        }
      }
      if ((await setting("smm_on")) === "off") return;
      if (!(await approverChat())) return;   // nothing runs until the owner has registered her private chat («/smm <code>»)
      const t = tallinn();
      // owner 14.11 19:49: the first plan for 15.11 mixed languages, showed 8 in for a «10 in» text and put bikini-fitness shoes next to
      // dancewear -> rules fixed; the pending frames of that day are replaced once with a new plan
      if (t.date <= "2026-11-15" && (await once("smm_replan_rules:2026-11-15"))) {
        const old = await prisma.storyPost.findMany({ where: { day: "2026-11-15", status: "pending" } });
        const owner = await approverChat();
        for (const r of old) {
          await prisma.storyPost.update({ where: { id: r.id }, data: { status: "rejected", decidedBy: "PM 14.11: rules (English only, heel facts, one world)" } });
          if (owner && r.tgMessageId) await tg("editMessageReplyMarkup", { chat_id: owner, message_id: r.tgMessageId, reply_markup: { inline_keyboard: [[{ text: "🔁 Заменён новым вариантом", callback_data: "sm:x:0" }]] } }).catch(() => null);
        }
        if (old.length) {
          await toOwner("Учла замечания: только английский, высота каблука строго из карточки товара, в одном кадре товары одной сферы. Новые сторис на 15.11 — ниже.");
          const res = await planDay("2026-11-15", 0).catch((e) => ({ ok: false, reason: e instanceof Error ? e.message : String(e) }));
          if (!res.ok) await toOwner(`⚠️ Новый план на 15.11 не получился: ${"reason" in res ? res.reason : ""}. Напишите /smm plan.`);
        }
      }
      // planning: the evening before a story day
      const next = nextStoryDay();
      if (next && t.hour >= 18 && t.hour < 22 && !(await prisma.storyPost.count({ where: { day: next.day, status: { notIn: ["rejected", "skipped"] } } })) && (await once(`smm_plan:${next.day}:${t.hour}`))) {
        const res = await planDay(next.day, next.dow).catch((e) => ({ ok: false, reason: e instanceof Error ? e.message : String(e) }));
        if (!res.ok && res.reason !== "already planned") await toOwner(`⚠️ Сторис на ${next.day} не спланированы: ${res.reason}`);
      }
      // a story day whose evening was missed (deploy, restart): plan in the morning
      if (STORY_DAYS.includes(t.dow) && t.hour >= 7 && t.hour < 11 && !(await prisma.storyPost.count({ where: { day: t.date } })) && (await once(`smm_plan_late:${t.date}`)))
        await planDay(t.date, t.dow).catch((e) => console.error("[smm] late plan", e));
      // publishing
      const due = await prisma.storyPost.findMany({ where: { day: t.date, status: "approved", slot: { lte: t.hm } } });
      for (const r of due) await publishStory(r.id);
      // pending frames whose time passed by more than 2 h are skipped (not approved in time)
      const late = await prisma.storyPost.findMany({ where: { day: { lte: t.date }, status: "pending" } });
      for (const r of late) {
        const [hh, mm] = r.slot.split(":").map(Number);
        const passed = r.day < t.date || t.hour * 60 + t.minute - (hh * 60 + mm) > 120;
        if (passed) await prisma.storyPost.update({ where: { id: r.id }, data: { status: "skipped" } });
      }
    } catch (e) {
      console.error("[smm] tick", e);
    }
  };
  setTimeout(() => void tick(), 120_000);
  setInterval(() => void tick(), 5 * 60_000);
  void checkPublishPermission();
}

/** On start: does the Page token allow publishing (instagram_content_publish)? Logged + Setting smm_publish_ok. */
async function checkPublishPermission() {
  try {
    const token = process.env.META_PAGE_TOKEN;
    const secret = process.env.META_APP_SECRET;
    const app = process.env.META_APP_ID || "1640472837550030";
    if (!token || !secret) return;
    const r = await fetch(`${IG_API}/debug_token?input_token=${encodeURIComponent(token)}&access_token=${encodeURIComponent(`${app}|${secret}`)}`);
    const j = (await r.json().catch(() => ({}))) as { data?: { scopes?: string[]; is_valid?: boolean; expires_at?: number } };
    const scopes = j.data?.scopes ?? [];
    const ok = scopes.includes("instagram_content_publish");
    console.log(`[smm] token valid=${j.data?.is_valid} publish=${ok} scopes=${scopes.join(",")}`);
    await setSetting("smm_publish_ok", `${ok ? "yes" : "no"} · ${new Date().toISOString()} · ${scopes.join(",")}`);
  } catch (e) {
    console.error("[smm] permission check", e);
  }
}

/** Private chat commands: «/smm <code>» makes this chat the approver (code = SMM_APPROVER_CODE), «/smm status», «/smm auto on|off». */
export async function smmCommand(chatId: number, text: string, isPrivate: boolean) {
  const [, arg, val] = text.trim().split(/\s+/);
  const reply = (t: string) => tg("sendMessage", { chat_id: chatId, text: t });
  const code = (process.env.SMM_APPROVER_CODE || "").trim().toLowerCase();
  const given = (arg || "").trim().toLowerCase();
  const isCommand = ["status", "plan", "replan", "rules", "forget", "auto", "on", "off"].includes(given);
  if (given && !isCommand && code && given === code) {
    if (!isPrivate) return reply("Код верный, но напишите его боту в личные сообщения (не в общий чат).");
    await setSetting("smm_owner_chat", String(chatId));
    return reply("✅ Готово: сторис @deesse_style на одобрение будут приходить сюда.\nКоманды: /smm plan — сделать сторис на ближайший день сейчас · /smm status · /smm auto on|off · /smm off|on");
  }
  const owner = await approverChat();
  if (given && !isCommand) { console.log(`[smm] approver code mismatch (len ${given.length} vs ${code.length}, private=${isPrivate})`); return reply("Код не подошёл. Проверьте его и напишите ещё раз: /smm <код>"); }
  if (String(chatId) !== owner) return reply(owner ? "Эта команда только для владелицы." : "Сначала напишите в личку: /smm <код>");
  if (arg === "auto" && (val === "on" || val === "off")) {
    await setSetting("smm_auto", val);
    return reply(val === "on" ? "Сторис публикуются без одобрения." : "Сторис снова приходят на одобрение.");
  }
  if (arg === "rules") {
    const r = ((await setting("smm_rules")) || "").trim();
    return reply(r ? `Правила для сторис:\n${r.split("\n").map((x, i) => `${i + 1}. ${x.replace(/^- /, "")}`).join("\n")}\nУбрать правило: /smm forget <номер>` : "Своих правил для сторис пока нет. Просто напишите сюда, что делать иначе.");
  }
  if (arg === "forget" && val) {
    const list = ((await setting("smm_rules")) || "").split("\n").filter(Boolean);
    const i = Number(val) - 1;
    if (!(i >= 0 && i < list.length)) return reply("Нет правила с таким номером: /smm rules");
    const [gone] = list.splice(i, 1);
    await setSetting("smm_rules", list.join("\n"));
    return reply(`Убрала: ${gone.replace(/^- /, "")}`);
  }
  if (arg === "replan") {   // owner 14.11: the frames of the next story day that are still waiting are replaced by a new plan
    const t0 = tallinn();
    let target = STORY_DAYS.includes(t0.dow) && t0.hour < 18 ? { date: t0.date, dow: t0.dow } : null;
    for (let i = 1; !target && i <= 7; i++) { const x = tallinn(new Date(Date.now() + i * 86400_000)); if (STORY_DAYS.includes(x.dow)) target = { date: x.date, dow: x.dow }; }
    const old = await prisma.storyPost.findMany({ where: { day: target!.date, status: { in: ["pending", "approved"] } } });
    for (const r of old) {
      await prisma.storyPost.update({ where: { id: r.id }, data: { status: "rejected", decidedBy: "owner (/smm replan)" } });
      if (r.tgMessageId) await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: r.tgMessageId, reply_markup: { inline_keyboard: [[{ text: "🔁 Заменён", callback_data: "sm:x:0" }]] } }).catch(() => null);
    }
    await reply(`Делаю новый план сторис на ${target!.date}…`);
    const res = await planDay(target!.date, target!.dow);
    return res.ok ? null : reply(`Не получилось (${res.reason}). Попробуйте ещё раз через минуту.`);
  }
  if (arg === "plan") {   // plan the next story day now (Mon / Wed / Sun) and send the frames for approval
    const t0 = tallinn();
    let target = STORY_DAYS.includes(t0.dow) && t0.hour < 18 ? { date: t0.date, dow: t0.dow } : null;
    for (let i = 1; !target && i <= 7; i++) { const x = tallinn(new Date(Date.now() + i * 86400_000)); if (STORY_DAYS.includes(x.dow)) target = { date: x.date, dow: x.dow }; }
    await reply(`Планирую сторис на ${target!.date}…`);
    const res = await planDay(target!.date, target!.dow);
    if (res.ok) await once(`smm_plan:${target!.date}`);
    return res.ok ? null : reply(res.reason === "already planned" ? `Сторис на ${target!.date} уже готовы — /smm status` : `Не получилось (${res.reason}). Попробую ещё раз сама в течение часа.`);
  }
  if (arg === "off" || arg === "on") {
    await setSetting("smm_on", arg);
    return reply(arg === "on" ? "Сторис включены." : "Сторис на паузе.");
  }
  const t = tallinn();
  const upcoming = await prisma.storyPost.findMany({ where: { day: { gte: t.date } }, orderBy: [{ day: "asc" }, { slot: "asc" }], take: 12 });
  const ok = await setting("smm_publish_ok");
  return reply(`Сторис: ${(await setting("smm_on")) === "off" ? "пауза" : "включены"} · ${(await autoMode()) ? "без одобрения" : "с одобрением"}\nПубликация через API: ${ok?.startsWith("yes") ? "да" : "нет (отправлю картинку для ручной публикации)"}\n${upcoming.map((u) => `${u.day} ${u.slot} — ${u.status}${u.error ? ` (${u.error.slice(0, 80)})` : ""}`).join("\n") || "запланированных нет"}\nКоманды: /smm plan · /smm replan · /smm rules · /smm auto on|off · /smm off|on\nОбратную связь пишите сюда обычным текстом (или ответом на кадр — переделаю именно его).`);
}


// ---------- owner's photos for the stories (owner 14.11: «скинула ей фото пакетиков и комбезов») ----------
type TgPhotoMsg = {
  message_id: number;
  chat: { id: number; type: string };
  text?: string;
  caption?: string;
  media_group_id?: string;
  photo?: { file_id: string; width: number; height: number }[];
  document?: { file_id: string; mime_type?: string; file_name?: string };
  reply_to_message?: { message_id?: number };
};
const groups = new Map<string, { caption: string; ids: string[]; askedId?: number; at: number }>();

/** A message in the owner's private chat with the bot (not /smm): photos are saved for the stories, a reply describes them. */
export async function smmPrivateMessage(m: TgPhotoMsg) {
  const owner = await approverChat();
  if (!owner || String(m.chat.id) !== owner) return false;
  const reply = (text: string, extra: Record<string, unknown> = {}) => tg("sendMessage", { chat_id: m.chat.id, text, ...extra });
  const fileId = m.photo?.length ? m.photo[m.photo.length - 1].file_id : m.document?.mime_type?.startsWith("image/") ? m.document.file_id : null;
  if (fileId) {
    const f = await tg("getFile", { file_id: fileId });
    const pathOnTg = (f.result as { file_path?: string } | undefined)?.file_path;
    const res = pathOnTg ? await fetch(`https://api.telegram.org/file/bot${botToken()}/${pathOnTg}`).catch(() => null) : null;
    if (!res?.ok) { await reply("Не получилось сохранить фото, пришлите ещё раз, пожалуйста."); return true; }
    const sharp = (await import("sharp")).default;
    const jpg = await sharp(Buffer.from(await res.arrayBuffer())).rotate().resize({ width: 1600, height: 2400, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer();
    const g = m.media_group_id ? groups.get(m.media_group_id) : undefined;
    const caption = (m.caption || g?.caption || "").trim().slice(0, 300);
    // owner 01.12: a photo sent as a REPLY to a story card («Замени фото пакета на это») replaces the photo in exactly that frame
    const card = !m.media_group_id && m.reply_to_message?.message_id
      ? await prisma.storyPost.findFirst({ where: { tgMessageId: m.reply_to_message.message_id }, orderBy: { createdAt: "desc" } })
      : null;
    const a = await prisma.storyAsset.create({ data: { caption: card ? "" : caption, data: new Uint8Array(jpg) } });
    if (card) {
      await swapFramePhoto(card.id, a.id, caption, reply);
      return true;
    }
    if (m.media_group_id) {
      const entry = g ?? { caption, ids: [], at: Date.now() };
      entry.ids.push(a.id);
      if (caption && !entry.caption) entry.caption = caption;
      groups.set(m.media_group_id, entry);
      for (const [k, v] of groups) if (Date.now() - v.at > 3600_000) groups.delete(k);
      if (g) {   // one answer per album; a caption that comes with a later photo fills the earlier ones
        if (caption) await prisma.storyAsset.updateMany({ where: { id: { in: entry.ids }, caption: "" }, data: { caption } });
        return true;
      }
    }
    const r = await reply(caption
      ? `📸 Сохранила для сторис: «${caption}». Буду использовать в ближайших планах (не чаще раза в две недели одно фото).`
      : "📸 Сохранила для сторис. Что на фото? Ответьте на это сообщение одной фразой (например: «наши подарочные пакеты», «комбинезон Black Velvet на модели»).");
    const mid = (r.result as { message_id?: number } | undefined)?.message_id;
    if (mid) {
      const ids = m.media_group_id ? groups.get(m.media_group_id)?.ids ?? [a.id] : [a.id];
      await prisma.storyAsset.updateMany({ where: { id: { in: ids } }, data: { tgMessageId: mid } });
    }
    return true;
  }
  const text = (m.text || "").trim();
  if (text && m.reply_to_message?.message_id) {
    const n = await prisma.storyAsset.updateMany({ where: { tgMessageId: m.reply_to_message.message_id }, data: { caption: text.slice(0, 300) } });
    if (n.count) { await reply(`✅ Записала: «${text.slice(0, 300)}»${n.count > 1 ? ` (для ${n.count} фото)` : ""}.`); return true; }
  }
  if (/^(удали|убери|delete)\b/i.test(text) && m.reply_to_message?.message_id) {
    const n = await prisma.storyAsset.updateMany({ where: { tgMessageId: m.reply_to_message.message_id }, data: { active: false } });
    await reply(n.count ? "Убрала эти фото из сторис." : "Не нашла фото к этому сообщению.");
    return true;
  }
  // a reply to a story card: redo exactly that frame with the owner's words
  if (text && m.reply_to_message?.message_id) {
    const card = await prisma.storyPost.findFirst({ where: { tgMessageId: m.reply_to_message.message_id }, orderBy: { createdAt: "desc" } });
    if (card) {
      if (card.status === "published") { await reply("Эта сторис уже опубликована, её не изменить. Учту на будущее."); await addRule(text); return true; }
      await prisma.storyPost.update({ where: { id: card.id }, data: { status: "rejected", decidedBy: `owner: ${text.slice(0, 150)}` } });
      await tg("editMessageReplyMarkup", { chat_id: m.chat.id, message_id: card.tgMessageId!, reply_markup: { inline_keyboard: [[{ text: "🔁 Переделываю", callback_data: "sm:x:0" }]] } }).catch(() => null);
      await reply("Поняла, переделываю этот кадр…");
      await replanOne(card.id, text);
      return true;
    }
  }
  if (text) await smmFeedback(text, reply);
  return true;
}

/** Put the owner's photo into an existing story frame (layout photo, texts kept) and send the new card. */
export async function swapFramePhoto(cardId: string, assetId: string, note: string, reply: (t: string) => Promise<unknown>) {
  const card = await prisma.storyPost.findUnique({ where: { id: cardId } });
  if (!card) return;
  if (card.status === "published") { await reply("Эта сторис уже опубликована, её не изменить. Фото сохранила для следующих сторис."); return; }
  const d = card.data as unknown as StoryData;
  const old = card.status;
  await prisma.storyPost.update({ where: { id: card.id }, data: { status: "rejected", decidedBy: `owner: фото заменено${note ? ` (${note.slice(0, 120)})` : ""}` } });
  if (card.tgMessageId) {
    const owner = await approverChat();
    if (owner) await tg("editMessageReplyMarkup", { chat_id: owner, message_id: card.tgMessageId, reply_markup: { inline_keyboard: [[{ text: "🔁 Фото заменено", callback_data: "sm:x:0" }]] } }).catch(() => null);
  }
  const data: StoryData = { ...d, layout: "photo", assetId };
  const r = await prisma.storyPost.create({ data: { day: card.day, slot: card.slot, status: old === "approved" ? "approved" : "pending", decidedBy: old === "approved" ? card.decidedBy : null, data: data as unknown as object } });
  const asset = await prisma.storyAsset.findUnique({ where: { id: assetId }, select: { caption: true } });
  await prisma.storyAsset.update({ where: { id: assetId }, data: { usedAt: new Date(), ...(asset?.caption ? {} : { caption: d.headline || "фото владелицы" }) } }).catch(() => null);
  await reply("✅ Заменила фото в этом кадре, новый вариант ниже.");
  await sendCard(r.id);
}

async function addRule(text: string) {
  const list = ((await setting("smm_rules")) || "").split("\n").filter(Boolean);
  list.push(`- ${text.replace(/\s+/g, " ").slice(0, 300)}`);
  await setSetting("smm_rules", list.slice(-30).join("\n"));
}

/** owner 14.11: «хотелось бы ей прям туда писать обратную связь» - free text in her private chat: a rule for the future and / or a new plan now */
async function smmFeedback(text: string, reply: (t: string) => Promise<unknown>) {
  const t0 = tallinn();
  let target = STORY_DAYS.includes(t0.dow) && t0.hour < 18 ? { date: t0.date, dow: t0.dow } : null;
  for (let i = 1; !target && i <= 7; i++) { const x = tallinn(new Date(Date.now() + i * 86400_000)); if (STORY_DAYS.includes(x.dow)) target = { date: x.date, dow: x.dow }; }
  const waiting = await prisma.storyPost.findMany({ where: { day: target!.date, status: { in: ["pending", "approved"] } }, orderBy: { slot: "asc" } });
  const res = await callClaude({
    system: `You help the owner of the DEESSE shop steer the Instagram stories that our assistant makes. She writes in Russian. Classify her message and answer ONLY with JSON:
{"rule": "a standing rule for ALL future stories, in English, imperative, one sentence - or empty if her words are only about this plan or a question",
 "redo": true|false (true if she wants the upcoming frames changed now),
 "note": "what to change in the upcoming plan, in English (empty if redo is false)",
 "answer": "a short warm reply to her in Russian (1-2 sentences): what you will do; if she asked a question, answer it"}`,
    messages: [{ role: "user", content: `Upcoming frames (${target!.date}): ${waiting.map((w) => { const d = w.data as unknown as StoryData; return `${w.slot} ${w.status} ${d.layout}/${d.theme ?? "dark"}: ${d.headline}`; }).join("; ") || "none yet"}\nHer message: ${text}` }],
    model: process.env.SHOP_MODEL || "claude-opus-5-5", maxTokens: 600, temperature: 0.2,
  }).catch(() => null);
  const raw = res?.content.filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text").map((b) => b.text).join("") ?? "";
  let j: { rule?: string; redo?: boolean; note?: string; answer?: string } = {};
  try { j = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)); } catch { j = { rule: text, redo: false, answer: "" }; }
  if (j.rule?.trim()) await addRule(j.rule.trim());
  await reply(`${j.answer?.trim() || "Поняла."}${j.rule?.trim() ? "\n📌 Запомнила как правило для всех следующих сторис (/smm rules)." : ""}`);
  if (j.redo && waiting.length) {
    for (const w of waiting) {
      await prisma.storyPost.update({ where: { id: w.id }, data: { status: "rejected", decidedBy: `owner feedback: ${text.slice(0, 150)}` } });
      const owner = await approverChat();
      if (owner && w.tgMessageId) await tg("editMessageReplyMarkup", { chat_id: owner, message_id: w.tgMessageId, reply_markup: { inline_keyboard: [[{ text: "🔁 Заменён", callback_data: "sm:x:0" }]] } }).catch(() => null);
    }
    const r = await planDay(target!.date, target!.dow, [j.note, text].filter(Boolean).join(" / "));
    if (!r.ok) await reply(`Не получилось переделать (${r.reason}). Попробуйте /smm replan.`);
  } else if (j.redo && !waiting.length) {
    await reply("Ближайших сторис в работе нет — учту в следующем плане.");
  }
}

/** one-off (owner 01.12 18:06): her bag photo «Замени фото пакета на это» replied to the 02.12 card but was saved as a plain asset. */
export async function fixBagSwap0112() {
  const a = await prisma.storyAsset.findFirst({ where: { caption: { startsWith: "Замени фото" } }, orderBy: { createdAt: "desc" } });
  if (!a) return console.log("[smm] bag swap: no asset");
  const cards = await prisma.storyPost.findMany({ where: { day: "2026-12-02", status: { in: ["pending", "approved"] } } });
  const card = cards.find((c) => (c.data as unknown as StoryData).layout === "photo") ?? cards.find((c) => /пакет|bag|kott|pakend/i.test(JSON.stringify(c.data)));
  if (!card) return console.log(`[smm] bag swap: no 02.12 frame (${cards.length} frames)`);
  await prisma.storyAsset.update({ where: { id: a.id }, data: { caption: "" } });
  const owner = await approverChat();
  const reply = (text: string) => (owner ? tg("sendMessage", { chat_id: owner, text }) : Promise.resolve(null));
  await swapFramePhoto(card.id, a.id, "Замени фото пакета на это", reply);
  console.log(`[smm] bag swap: frame ${card.slot} -> asset ${a.id}`);
}
