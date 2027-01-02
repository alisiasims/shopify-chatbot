/**
 * Owner 20.11 (from her husband's ElevenLabs agent): the phone Deisi knows WHO is calling before the first word.
 * ElevenLabs «conversation initiation client data» webhook (workspace setting, header x-voice-secret = VOICE_TOOL_SECRET) for inbound
 * Twilio calls of both agents. Lookup ONLY by the caller's own number (caller ID): shop -> Shopify customer + latest orders,
 * studio -> Wix contact (first name, membership, next bookings) via /_functions/phonestudio {tool: "caller_lookup"}.
 * Must answer fast: every lookup has a timeout and an unknown caller is the fallback.
 */
import { phoneRules } from "@/lib/shop/learning";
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
  studio: (n: string) => /[\u0400-\u04FF]/.test(n) ? `Здравствуйте, ${n}! Дэсс студио.` : `Tere, ${n}! Здравствуйте! Desse stuudio.`,
};

// owner 10.12 (about half of the studio callers hung up during the greeting; «Дейси должна быть эффективнее админа»): a known studio
// client is greeted in HER language (contact label Язык: RU / ET) and, when she has a class within 48 h, Deisi names it right away -
// the caller hears in the first seconds that Deisi already knows her and her booking.
type Next = { title?: string; start?: string } | null | undefined;
function studioGreeting(n: string, lang: string, _next: Next) {
  // owner 20.12 («согласна»): callers hung up in the first seconds -> the first message is only a short hello; Deisi introduces
  // herself and names the known caller's booking (caller_info) in her FIRST ANSWER, not in the greeting.
  const l: "ru" | "et" | "" = lang === "ru" || lang === "et" ? lang : /[\u0400-\u04FF]/.test(n) ? "ru" : "";
  if (l === "ru") return `Здравствуйте, ${n}! Дэсс студио.`;
  if (l === "et") return `Tere, ${n}! Desse stuudio.`;
  return GREETING.studio(n);
}

function reply(v: { known: string; first_name: string; info: string; lang?: string; next?: Next }, who: "shop" | "studio" = "shop", rules = "") {
  const first = v.known === "yes" && v.first_name ? (who === "studio" ? studioGreeting(v.first_name, v.lang || "", v.next) : GREETING.shop(v.first_name)) : "";
  // PM 02.01 (studio call conv_8301: greeted «Здравствуйте, Katrin!», she said «Halo?» and Deisi answered in ESTONIAN - the agent's own language
  // stays et, only the first message is overridden): the language of a one-language greeting is told to the agent in caller_info.
  const greetLang = who === "studio" && first && !/Здравствуйте!/.test(first) ? (/[\u0400-\u04FF]/.test(first) ? "Russian" : "Estonian") : "";
  const info = greetLang ? `LANGUAGE: you greeted her in ${greetLang}; answer in ${greetLang} from your first answer (a neutral word like «Halo / Алло / Jah» is no switch). ${v.info}` : v.info;
  return Response.json({
    type: "conversation_initiation_client_data",
    dynamic_variables: { caller_known: v.known, caller_first_name: v.first_name, caller_info: info, ...(who === "shop" ? { team_rules: rules || "none" } : {}) },
    ...(first ? { conversation_config_override: { agent: { first_message: first } } } : {}),
  });
}


export async function POST(req: Request) {
  const unknown = { known: "no", first_name: "", info: "" };
  if (!authorized(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const caller = String(b.caller_id || "").replace(/[^\d+]/g, "");
  const isStudio = String(b.agent_id) === STUDIO_AGENT;
  const rulesP = isStudio ? Promise.resolve("") : withTimeout(phoneRules(), 1500, "");
  if (!caller || OUR_NUMBERS.has(caller)) return reply(unknown, isStudio ? "studio" : "shop", await rulesP);
  try {
    if (isStudio) {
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
    const rules = await rulesP;
    console.log(`[voice-init] shop known=${c ? "yes" : "no"} rules=${rules ? rules.split("\n").length : 0}`);
    if (!c) return reply(unknown, "shop", rules);
    const orders = c.latest
      .map((o) => `${o.order} from ${o.created}: ${o.items.slice(0, 3).join(", ")}; payment ${o.payment ?? "?"}, ${o.cancelled ? "CANCELLED" : `fulfillment ${o.fulfillment ?? "?"}`}${o.shipments.length ? `, shipped ${o.shipments[0].date}` : ""}`)
      .join(" | ");
    const name = /^[\p{L}][\p{L}' -]{1,30}$/u.test(c.firstName) ? c.firstName.split(" ")[0] : "";
    return reply({ known: "yes", first_name: name, info: `${c.orders} order(s) in our shop${orders ? `. Latest: ${orders}` : ""}`.slice(0, 700) }, "shop", rules);
  } catch (e) {
    console.error("[voice-init]", e instanceof Error ? e.message : e);
    return reply(unknown, isStudio ? "studio" : "shop", await rulesP.catch(() => ""));
  }
}
