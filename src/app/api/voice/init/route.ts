/**
 * Owner 20.11 (from her husband's ElevenLabs agent): the phone Deisi knows WHO is calling before the first word.
 * ElevenLabs «conversation initiation client data» webhook (workspace setting, header x-voice-secret = VOICE_TOOL_SECRET) for inbound
 * Twilio calls of both agents. Lookup ONLY by the caller's own number (caller ID): shop -> Shopify customer + latest orders,
 * studio -> Wix contact (first name, membership, next bookings) via /_functions/phonestudio {tool: "caller_lookup"}.
 * Must answer fast: every lookup has a timeout and an unknown caller is the fallback.
 */
import { customerByPhone } from "@/lib/shop/shopify";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STUDIO_AGENT = "agent_6601m7n421e5f5bbxmm1rsstxs3v";
const OUR_NUMBERS = new Set(["+37258989535", "+37258989356", "+37256210021"]);

function authorized(req: Request) {
  const want = process.env.VOICE_TOOL_SECRET || "";
  const got = req.headers.get("x-voice-secret") || "";
  if (!want || want.length !== got.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

const withTimeout = <T,>(p: Promise<T>, ms: number, fallback: T) =>
  Promise.race([p.catch(() => fallback), new Promise<T>((r) => setTimeout(() => r(fallback), ms))]);

// a known caller is greeted by her first name (owner 20.11: «как у мужа» - the name once, in the greeting)
const GREETING = {
  shop: (n: string) => `Tere, ${n}! Desse pood, virtuaalne assistent Deisi. Kuidas saan aidata? Räägin ka vene keeles.`,
  // owner 27.11: short greeting (callers talk over a long one and speech recognition mishears them)
  // owner 01.12: callers hung up during the long Estonian greeting -> short and in both languages; a Cyrillic name -> Russian only
  studio: (n: string) => /[\u0400-\u04FF]/.test(n) ? `Здравствуйте, ${n}! Дэсс студио, ИИ-ассистент Дейси.` : `Tere, ${n}! Здравствуйте! Desse stuudio, AI-assistent Deisi.`,
};

// owner 10.12 (about half of the studio callers hung up during the greeting; «Дейси должна быть эффективнее админа»): a known studio
// client is greeted in HER language (contact label Язык: RU / ET) and, when she has a class within 48 h, Deisi names it right away -
// the caller hears in the first seconds that Deisi already knows her and her booking.
type Next = { title?: string; start?: string } | null | undefined;
const titleCase = (t: string) => t.toLowerCase().replace(/(^|[\s-])(\p{L})/gu, (_m, a: string, b: string) => a + b.toUpperCase());
function whenSaid(iso: string, lang: "ru" | "et") {
  const d = new Date(iso);
  const day = (x: Date) => x.toLocaleDateString("en-CA", { timeZone: "Europe/Tallinn" });
  const today = day(new Date()), tomorrow = day(new Date(Date.now() + 864e5)), dd = day(d);
  const hm = d.toLocaleTimeString("ru-RU", { timeZone: "Europe/Tallinn", hour: "2-digit", minute: "2-digit" });
  if (lang === "ru") return `${dd === today ? "сегодня" : dd === tomorrow ? "завтра" : "послезавтра"} в ${hm}`;
  return `${dd === today ? "täna" : dd === tomorrow ? "homme" : "ülehomme"} kell ${hm}`;
}
function studioGreeting(n: string, lang: string, next: Next) {
  const l: "ru" | "et" | "" = lang === "ru" || lang === "et" ? lang : /[\u0400-\u04FF]/.test(n) ? "ru" : "";
  const cls = next?.title && next?.start ? titleCase(next.title) : "";
  if (l === "ru") return cls ? `Здравствуйте, ${n}! Дэсс студио, ИИ-ассистент Дейси. Вижу Вашу запись: ${cls}, ${whenSaid(next!.start!, "ru")}. Вы по ней звоните?` : `Здравствуйте, ${n}! Дэсс студио, ИИ-ассистент Дейси. Чем могу помочь?`;
  if (l === "et") return cls ? `Tere, ${n}! Desse stuudio, AI-assistent Deisi. Näen Teie broneeringut: ${cls}, ${whenSaid(next!.start!, "et")}. Kas helistate selle pärast?` : `Tere, ${n}! Desse stuudio, AI-assistent Deisi. Kuidas saan aidata?`;
  return GREETING.studio(n);
}

function reply(v: { known: string; first_name: string; info: string; lang?: string; next?: Next }, who: "shop" | "studio" = "shop") {
  const first = v.known === "yes" && v.first_name ? (who === "studio" ? studioGreeting(v.first_name, v.lang || "", v.next) : GREETING.shop(v.first_name)) : "";
  return Response.json({
    type: "conversation_initiation_client_data",
    dynamic_variables: { caller_known: v.known, caller_first_name: v.first_name, caller_info: v.info },
    ...(first ? { conversation_config_override: { agent: { first_message: first } } } : {}),
  });
}


export async function POST(req: Request) {
  const unknown = { known: "no", first_name: "", info: "" };
  if (!authorized(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const caller = String(b.caller_id || "").replace(/[^\d+]/g, "");
  if (!caller || OUR_NUMBERS.has(caller)) return reply(unknown);
  try {
    if (String(b.agent_id) === STUDIO_AGENT) {
      const r = await withTimeout(
        fetch("https://www.deessestudio.ee/_functions/phonestudio", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-voice-secret": process.env.STUDIO_PHONE_SECRET || "" },
          body: JSON.stringify({ tool: "caller_lookup", caller }),
        }).then((x) => x.json() as Promise<{ result?: { known?: string; first_name?: string; info?: string; lang?: string; next?: Next } }>),
        4500,
        {} as { result?: { known?: string; first_name?: string; info?: string; lang?: string; next?: Next } },
      );
      const v = r?.result;
      console.log(`[voice-init] studio known=${v?.known ?? "timeout"} lang=${v?.lang || "-"} next=${v?.next ? "yes" : "no"}`);
      return reply(v?.known === "yes" ? { known: "yes", first_name: String(v.first_name || ""), info: String(v.info || ""), lang: String(v.lang || ""), next: v.next } : unknown, "studio");
    }
    const c = await withTimeout(customerByPhone(caller).catch((e) => { console.error("[voice-init] shopify", e instanceof Error ? e.message : e); return null; }), 3500, null);
    console.log(`[voice-init] shop known=${c ? "yes" : "no"}`);
    if (!c) return reply(unknown);
    const orders = c.latest
      .map((o) => `${o.order} from ${o.created}: ${o.items.slice(0, 3).join(", ")}; payment ${o.payment ?? "?"}, ${o.cancelled ? "CANCELLED" : `fulfillment ${o.fulfillment ?? "?"}`}${o.shipments.length ? `, shipped ${o.shipments[0].date}` : ""}`)
      .join(" | ");
    const name = /^[\p{L}][\p{L}' -]{1,30}$/u.test(c.firstName) ? c.firstName.split(" ")[0] : "";
    return reply({ known: "yes", first_name: name, info: `${c.orders} order(s) in our shop${orders ? `. Latest: ${orders}` : ""}`.slice(0, 700) });
  } catch (e) {
    console.error("[voice-init]", e instanceof Error ? e.message : e);
    return reply(unknown);
  }
}
