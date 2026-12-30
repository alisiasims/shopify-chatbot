/** @jsxRuntime automatic */
/* eslint-disable @next/next/no-img-element -- satori (next/og) draws plain <img> */
/** Renders a story frame of @deesse_style (owner 14.11) as a 1080x1920 JPEG - Instagram publishes JPEG only. See smm.ts. */
import { ImageResponse } from "next/og";
import { readFile } from "fs/promises";
import path from "path";
import sharp from "sharp";
import type { StoryData } from "./smm";
import { getCatalog } from "./catalog";
import { prisma } from "@/lib/prisma";


const W = 1080;
const H = 1920;
type Pal = { night: string; ivory: string; gold: string; gold2: string; muted: string; rose: string; text: string; bg: string; pill: string; pillText: string; veil: string };
// owner 14.11 («чёрный фон верный выбор?»): dark for heels / night / offers, warm light for clothing, packaging, tips - the planner mixes both
const DARK: Pal = { night: "#0d0b0a", ivory: "#f6efe4", gold: "#c9a96e", gold2: "#e6cf98", muted: "#bfb2a0", rose: "#e7b9b3", text: "#f6efe4", bg: "radial-gradient(circle at 50% 0%, #2a211a 0%, #0d0b0a 60%)", pill: "#e6cf98", pillText: "#0d0b0a", veil: "rgba(13,11,10,0.55)" };
const LIGHT: Pal = { night: "#f4ece1", ivory: "#1c1613", gold: "#9c7a3f", gold2: "#1c1613", muted: "#8f7f70", rose: "#7d5b52", text: "#1c1613", bg: "radial-gradient(circle at 50% 0%, #fbf7f1 0%, #efe3d3 70%)", pill: "#1c1613", pillText: "#f6efe4", veil: "rgba(250,245,238,0.75)" };
let C: Pal = DARK;

let fonts: { name: string; data: Buffer; weight: 400 | 600; style: "normal" }[] | null = null;
async function loadFonts() {
  if (fonts) return fonts;
  const dir = path.join(process.cwd(), "assets", "fonts");
  const f = async (file: string, name: string, weight: 400 | 600) => ({ name, data: await readFile(path.join(dir, file)), weight, style: "normal" as const });
  fonts = await Promise.all([
    f("playfair-display-latin-600-normal.woff", "Playfair", 600), f("playfair-display-latin-ext-600-normal.woff", "PlayfairExt", 600), f("playfair-display-cyrillic-600-normal.woff", "PlayfairCyr", 600),
    f("montserrat-latin-400-normal.woff", "Montserrat", 400), f("montserrat-latin-ext-400-normal.woff", "MontserratExt", 400), f("montserrat-cyrillic-400-normal.woff", "MontserratCyr", 400),
    f("montserrat-latin-600-normal.woff", "Montserrat", 600), f("montserrat-latin-ext-600-normal.woff", "MontserratExt", 600), f("montserrat-cyrillic-600-normal.woff", "MontserratCyr", 600),
  ]);
  return fonts;
}

/** A product photo as a JPEG data URL (Shopify may serve WebP; satori needs PNG / JPEG). */
async function photo(url: string | null, width = 1080) {
  if (!url) return null;
  try {
    const u = new URL(url);
    u.searchParams.set("width", String(width));
    const res = await fetch(u.toString());
    if (!res.ok) return null;
    const jpg = await sharp(Buffer.from(await res.arrayBuffer())).flatten({ background: "#ffffff" }).jpeg({ quality: 88 }).toBuffer();
    return `data:image/jpeg;base64,${jpg.toString("base64")}`;
  } catch {
    return null;
  }
}

const SANS = "Montserrat, MontserratExt, MontserratCyr";
const SERIF = "Playfair, PlayfairExt, PlayfairCyr";
const eur = (n: number) => `${Number.isInteger(n) ? n : n.toFixed(2).replace(".", ",")} €`;

function Price({ p }: { p: StoryData["products"][number] }) {
  return (
    <div style={{ display: "flex", alignItems: "baseline", gap: 18 }}>
      <div style={{ display: "flex", fontFamily: SANS, fontWeight: 600, fontSize: 52, color: C.pillText, background: C.pill, padding: "10px 28px", borderRadius: 999 }}>{eur(p.price)}</div>
      {p.compareAt ? <div style={{ display: "flex", fontFamily: SANS, fontSize: 38, color: C.muted, textDecoration: "line-through" }}>{eur(p.compareAt)}</div> : null}
    </div>
  );
}

function Brand() {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", width: "100%" }}>
      <div style={{ display: "flex", fontFamily: SERIF, fontSize: 44, letterSpacing: 10, color: C.ivory }}>DEESSE</div>
      <div style={{ display: "flex", fontFamily: SANS, fontSize: 26, letterSpacing: 6, color: C.gold }}>@DEESSE_STYLE</div>
    </div>
  );
}

function Texts({ d, big = 96 }: { d: StoryData; big?: number }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      {d.kicker ? <div style={{ display: "flex", fontFamily: SANS, fontWeight: 600, fontSize: 30, letterSpacing: 8, color: C.gold, textTransform: "uppercase" }}>{d.kicker}</div> : null}
      <div style={{ display: "flex", fontFamily: SERIF, fontSize: big, lineHeight: 1.05, color: C.ivory }}>{d.headline}</div>
      {d.sub ? <div style={{ display: "flex", fontFamily: SANS, fontSize: 40, lineHeight: 1.3, color: C.rose }}>{d.sub}</div> : null}
    </div>
  );
}

function Cta({ d }: { d: StoryData }) {
  return (
    <div style={{ display: "flex", alignSelf: "flex-start", fontFamily: SANS, fontWeight: 600, fontSize: 36, letterSpacing: 2, color: C.ivory, border: `3px solid ${C.gold}`, padding: "18px 36px", borderRadius: 999 }}>
      {d.cta || "deesse.ee"}
    </div>
  );
}

/** A photo the owner sent to the bot (StoryAsset), as a JPEG data URL. */
async function assetPhoto(id?: string) {
  if (!id) return null;
  const a = await prisma.storyAsset.findUnique({ where: { id } }).catch(() => null);
  if (!a) return null;
  const jpg = await sharp(Buffer.from(a.data)).rotate().resize(1080, 1920, { fit: "cover" }).jpeg({ quality: 88 }).toBuffer();
  return `data:image/jpeg;base64,${jpg.toString("base64")}`;
}

/** The best photo for a cover: a portrait photo with a real background fills the screen; a packshot on white stays whole on its own background colour. */
async function coverPhoto(handle: string | undefined, fallback: string | null) {
  const p = handle ? (await getCatalog().catch(() => [])).find((x) => x.handle === handle) : null;
  const urls = [...new Set([...(p?.images ?? []), ...(fallback ? [fallback] : [])])].slice(0, 6);
  let best: { url: string; full: boolean; bg: string; score: number; calmTop: boolean } | null = null;
  for (const [i, url] of urls.entries()) {
    try {
      const u = new URL(url);
      u.searchParams.set("width", "200");
      const res = await fetch(u.toString());
      if (!res.ok) continue;
      const { data, info } = await sharp(Buffer.from(await res.arrayBuffer())).flatten({ background: "#ffffff" }).raw().toBuffer({ resolveWithObject: true });
      const at = (x: number, y: number) => { const k = (y * info.width + x) * info.channels; return [data[k], data[k + 1], data[k + 2]]; };
      const e = [at(2, 2), at(info.width - 3, 2), at(2, info.height - 3), at(info.width - 3, info.height - 3)];
      const spread = Math.max(...[0, 1, 2].map((c) => Math.max(...e.map((x) => x[c])) - Math.min(...e.map((x) => x[c]))));
      const avg = [0, 1, 2].map((c) => Math.round(e.reduce((s, x) => s + x[c], 0) / 4));
      // a calm top edge (a wall, sky) can be continued upwards: the photo moves down and the masthead does not cover the face
      const top = Array.from({ length: Math.floor(info.width / 4) }, (_, x) => at(x * 4, 1).reduce((a, b) => a + b, 0) / 3);
      const calmTop = Math.max(...top) - Math.min(...top) < 70;
      const plain = spread < 14;   // one colour in all corners = a packshot
      const ratio = info.height / info.width;
      const full = !plain && ratio >= 1.2;
      const score = (full ? 10 : 0) + (full ? Math.min(ratio, 1.6) : 0) + (plain ? 3 : 0) - i * 0.2;
      if (!best || score > best.score) best = { url, full, bg: plain ? `rgb(${avg.join(",")})` : "", score, calmTop };
    } catch { /* the next photo */ }
  }
  if (!best) return null;
  const full = best.full || !best.bg;
  let img = await photo(best.url, 1400);
  if (img) {
    const src = Buffer.from(img.slice(img.indexOf(",") + 1), "base64");
    const DOWN = 290;
    let out: Buffer | null = null;
    if (full && best.calmTop) {
      const body = await sharp(src).resize(W, H - DOWN, { fit: "cover", position: "top" }).toBuffer();
      const band = await sharp(await sharp(body).extract({ left: 0, top: 0, width: W, height: 2 }).resize(W, DOWN + 6, { fit: "fill" }).toBuffer()).blur(14).toBuffer();
      out = await sharp({ create: { width: W, height: H, channels: 3, background: "#0d0b0a" } }).composite([{ input: body, top: DOWN, left: 0 }, { input: band, top: 0, left: 0 }]).jpeg({ quality: 90 }).toBuffer();
    } else if (!full) out = await sharp(src).trim({ threshold: 12 }).jpeg({ quality: 92 }).toBuffer().catch(() => null);   // no empty margins around a packshot
    if (out) img = `data:image/jpeg;base64,${out.toString("base64")}`;
  }
  return { img, full, bg: best.bg || "#0d0b0a", light: Boolean(best.bg) && best.bg.match(/\d+/g)!.every((n) => Number(n) > 150) };
}

async function frame(d: StoryData) {
  if (d.layout === "cover") {   // owner 30.12: the cover of a magazine called DEESSE. Instagram's own interface covers ~230 px on top and ~300 px at the bottom
    const p = d.products[0];
    const c = await coverPhoto(p?.handle, p?.image ?? null);
    const full = c?.full ?? false, light = !full && (c?.light ?? false);
    const ink = light ? "#171310" : "#ffffff", soft = light ? "#6d5a37" : "#e6cf98";
    return (
      <div style={{ display: "flex", width: W, height: H, background: c?.bg ?? "#0d0b0a", position: "relative" }}>
        {c?.img ? (full
          ? <img src={c.img} width={W} height={H} style={{ position: "absolute", top: 0, left: 0, objectFit: "cover" }} alt="" />
          : <img src={c.img} width={900} height={770} style={{ position: "absolute", top: 510, left: 90, objectFit: "contain" }} alt="" />) : null}
        {full ? <div style={{ display: "flex", position: "absolute", top: 0, left: 0, width: W, height: 620, background: "linear-gradient(180deg, rgba(13,11,10,0.55) 0%, rgba(13,11,10,0) 100%)" }} /> : null}
        {full ? <div style={{ display: "flex", position: "absolute", top: 960, left: 0, width: W, height: 960, background: "linear-gradient(180deg, rgba(13,11,10,0) 0%, rgba(13,11,10,0.82) 75%)" }} /> : null}
        <div style={{ display: "flex", flexDirection: "column", position: "absolute", top: 170, left: 0, width: W, alignItems: "center" }}>
          <div style={{ display: "flex", fontFamily: SERIF, fontSize: 236, lineHeight: 1, letterSpacing: 6, color: ink }}>DEESSE</div>
          {d.kicker ? <div style={{ display: "flex", marginTop: 14, fontFamily: SANS, fontWeight: 600, fontSize: 30, letterSpacing: 12, color: soft, textTransform: "uppercase" }}>{d.kicker}</div> : null}
        </div>
        <div style={{ display: "flex", flexDirection: "column", position: "absolute", left: 72, right: 72, bottom: 300, gap: 22 }}>
          <div style={{ display: "flex", fontFamily: SERIF, fontSize: 118, lineHeight: 1, color: ink }}>{d.headline}</div>
          <div style={{ display: "flex", alignItems: "baseline", gap: 26, fontFamily: SANS, fontSize: 38, color: ink }}>
            {p?.title || d.sub ? <div style={{ display: "flex" }}>{p?.title && p.title.length <= 44 ? p.title : d.sub || p?.title}</div> : null}
            {d.showPrice && p ? <div style={{ display: "flex", fontWeight: 600, color: soft }}>{eur(p.price)}</div> : null}
          </div>
          <div style={{ display: "flex", alignSelf: "flex-start", marginTop: 14, fontFamily: SANS, fontWeight: 600, fontSize: 36, color: light ? "#ffffff" : "#171310", background: light ? "#171310" : "#ffffff", padding: "24px 44px", borderRadius: 999 }}>{d.cta || "deesse.ee"}</div>
        </div>
      </div>
    );
  }
  C = d.theme === "light" && d.layout !== "photo" ? LIGHT : DARK;
  const bg = { display: "flex", width: W, height: H, background: C.bg, position: "relative" as const };
  if (d.layout === "photo") {   // owner 14.11: her own photos (packaging, jumpsuits on a model) full screen
    const img = await assetPhoto(d.assetId);
    return (
      <div style={{ ...bg, flexDirection: "column" }}>
        {img ? <img src={img} width={W} height={H} style={{ position: "absolute", top: 0, left: 0, objectFit: "cover" }} alt="" /> : null}
        <div style={{ display: "flex", position: "absolute", top: 1000, left: 0, width: W, height: 920, background: "linear-gradient(180deg, rgba(13,11,10,0) 0%, rgba(13,11,10,0.88) 70%)" }} />
        <div style={{ display: "flex", position: "absolute", top: 60, left: 64, right: 64, padding: "18px 28px", background: C.veil, borderRadius: 24 }}><Brand /></div>
        <div style={{ display: "flex", flexDirection: "column", position: "absolute", left: 72, right: 72, bottom: 120, gap: 34 }}>
          <Texts d={d} big={92} />
          {d.showPrice && d.products[0] ? <Price p={d.products[0]} /> : null}
          <Cta d={d} />
        </div>
      </div>
    );
  }
  if (d.layout === "product") {
    const p = d.products[0];
    const img = await photo(p?.image ?? null, 1200);
    return (
      <div style={{ ...bg, flexDirection: "column" }}>
        <div style={{ display: "flex", position: "absolute", top: 0, left: 0, width: W, height: 1340, background: "#ffffff" }}>
          {img ? <img src={img} width={W} height={1340} style={{ objectFit: "cover" }} alt="" /> : null}
        </div>
        <div style={{ display: "flex", position: "absolute", top: 940, left: 0, width: W, height: 420, background: d.theme === "light" ? "linear-gradient(180deg, rgba(244,236,225,0) 0%, #f4ece1 92%)" : "linear-gradient(180deg, rgba(13,11,10,0) 0%, #0d0b0a 92%)" }} />
        <div style={{ display: "flex", position: "absolute", top: 60, left: 64, right: 64, padding: "18px 28px", background: C.veil, borderRadius: 24 }}><Brand /></div>
        <div style={{ display: "flex", flexDirection: "column", position: "absolute", left: 72, right: 72, bottom: 120, gap: 34 }}>
          <Texts d={d} big={92} />
          {d.showPrice && p ? <Price p={p} /> : null}
          <Cta d={d} />
        </div>
      </div>
    );
  }
  if (d.layout === "collage") {
    const imgs = await Promise.all(d.products.slice(0, 3).map((p) => photo(p.image, 700)));
    const n = imgs.length;
    const w = n === 2 ? 452 : 296;
    return (
      <div style={{ ...bg, flexDirection: "column", padding: "80px 72px 110px", justifyContent: "space-between" }}>
        <Brand />
        <Texts d={d} big={96} />
        <div style={{ display: "flex", gap: 32, justifyContent: "center" }}>
          {d.products.slice(0, 3).map((p, i) => (
            <div key={p.handle} style={{ display: "flex", flexDirection: "column", gap: 18, width: w }}>
              <div style={{ display: "flex", padding: 10, background: `linear-gradient(135deg, #7a5c2e, ${C.gold2} 30%, #9a7638 60%, #f0dca8)` }}>
                <div style={{ display: "flex", width: w - 20, height: Math.round((w - 20) * 1.33), background: "#ffffff" }}>
                  {imgs[i] ? <img src={imgs[i]!} width={w - 20} height={Math.round((w - 20) * 1.33)} style={{ objectFit: "cover" }} alt="" /> : null}
                </div>
              </div>
              {d.showPrice ? <div style={{ display: "flex", justifyContent: "center", fontFamily: SANS, fontWeight: 600, fontSize: 38, color: C.gold2 }}>{eur(p.price)}{p.compareAt ? <span style={{ marginLeft: 12, fontSize: 28, color: C.muted, textDecoration: "line-through" }}>{eur(p.compareAt)}</span> : null}</div> : null}
            </div>
          ))}
        </div>
        <Cta d={d} />
      </div>
    );
  }
  if (d.layout === "duel") {   // owner 13.12: this-or-that, two products big with «OR»
    const [a, b] = d.products;
    const imgs = await Promise.all([a, b].map((p) => photo(p?.image ?? null, 800)));
    const w = 452, h = 640;
    return (
      <div style={{ ...bg, flexDirection: "column", padding: "80px 72px 110px", justifyContent: "space-between" }}>
        <Brand />
        <Texts d={d} big={100} />
        <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 24, position: "relative" }}>
          {[a, b].map((p, i) => (
            <div key={i} style={{ display: "flex", flexDirection: "column", gap: 18, width: w }}>
              <div style={{ display: "flex", width: w, height: h, background: "#ffffff", borderRadius: 28, overflow: "hidden", border: `4px solid ${C.gold}` }}>
                {imgs[i] ? <img src={imgs[i]!} width={w} height={h} style={{ objectFit: "cover" }} alt="" /> : null}
              </div>
              {d.showPrice && p ? <div style={{ display: "flex", justifyContent: "center", fontFamily: SANS, fontWeight: 600, fontSize: 40, color: C.gold2 }}>{eur(p.price)}</div> : null}
            </div>
          ))}
          <div style={{ display: "flex", position: "absolute", left: 540 - 72 - 70, top: h / 2 - 70, width: 140, height: 140, borderRadius: 999, background: C.pill, color: C.pillText, alignItems: "center", justifyContent: "center", fontFamily: SERIF, fontSize: 56 }}>OR</div>
        </div>
        <Cta d={d} />
      </div>
    );
  }
  if (d.layout === "list") {   // owner 13.12: a numbered mini-guide
    const img = d.products[0] ? await photo(d.products[0].image, 600) : null;
    return (
      <div style={{ ...bg, flexDirection: "column", padding: "80px 72px 110px", justifyContent: "space-between" }}>
        <Brand />
        <Texts d={d} big={92} />
        <div style={{ display: "flex", flexDirection: "column", gap: 34 }}>
          {(d.points ?? []).map((t, i) => (
            <div key={i} style={{ display: "flex", alignItems: "center", gap: 30 }}>
              <div style={{ display: "flex", flexShrink: 0, width: 96, height: 96, borderRadius: 999, border: `3px solid ${C.gold}`, alignItems: "center", justifyContent: "center", fontFamily: SERIF, fontSize: 52, color: C.gold }}>{i + 1}</div>
              <div style={{ display: "flex", fontFamily: SANS, fontSize: 44, lineHeight: 1.3, color: C.text }}>{t}</div>
            </div>
          ))}
        </div>
        {img ? (
          <div style={{ display: "flex", alignSelf: "center", padding: 10, background: `linear-gradient(135deg, #7a5c2e, ${C.gold2} 30%, #9a7638 60%, #f0dca8)` }}>
            <img src={img} width={360} height={360} style={{ objectFit: "cover", background: "#fff" }} alt="" />
          </div>
        ) : <div style={{ display: "flex" }} />}
        <Cta d={d} />
      </div>
    );
  }
  // text: a tip / message in a gold frame, an optional small product picture
  const img = d.products[0] ? await photo(d.products[0].image, 600) : null;
  return (
    <div style={{ ...bg, flexDirection: "column", padding: "80px 72px 110px", justifyContent: "space-between" }}>
      <Brand />
      <div style={{ display: "flex", flexDirection: "column", gap: 40, padding: "70px 56px", border: `3px solid ${C.gold}` }}>
        <Texts d={d} big={100} />
        {d.body ? <div style={{ display: "flex", fontFamily: SANS, fontSize: 42, lineHeight: 1.45, color: C.text }}>{d.body}</div> : null}
      </div>
      {img ? (
        <div style={{ display: "flex", alignSelf: "center", padding: 10, background: `linear-gradient(135deg, #7a5c2e, ${C.gold2} 30%, #9a7638 60%, #f0dca8)` }}>
          <img src={img} width={420} height={420} style={{ objectFit: "cover", background: "#fff" }} alt="" />
        </div>
      ) : <div style={{ display: "flex" }} />}
      <Cta d={d} />
    </div>
  );
}

// one render at a time: the palette C is module state read while satori draws the components
let queue: Promise<unknown> = Promise.resolve();
export function renderStory(d: StoryData): Promise<Buffer> {
  const run = async () => {
    const png = await new ImageResponse(await frame(d), { width: W, height: H, fonts: await loadFonts() }).arrayBuffer();
    return sharp(Buffer.from(png)).jpeg({ quality: 90, chromaSubsampling: "4:4:4" }).toBuffer();
  };
  const next = queue.then(run, run);
  queue = next.catch(() => null);
  return next;
}
