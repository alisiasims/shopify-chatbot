import { withSeason } from "./seasonGreeting";
import { prisma } from "@/lib/prisma";
import { callClaude, hasApiKey, type ContentBlock, type LlmMessage } from "@/lib/llm";
import { SHOP_PERSONA_NAME, isSalesAgentPrompt } from "@/lib/default-prompts";
import { detectLanguage, ensureDeesySignature, sendMessage as mockSend } from "@/lib/mock-ai";
import { getCatalog, type CatalogProduct } from "./catalog";
import { activePromotions, promoNote } from "./shopify";
import { buildSystemPrompt, SHOP_EMAIL, SHOP_URL, type Channel } from "./knowledge";
import { discountCode, orderLookupReady, runTool, toolDefs, type ToolContext } from "./tools";
import { rulesBlock, similarExamples } from "./learning";

/** The client's own new words of an e-mail: no «Subject:/From:» header lines, no quoted history (PM 24.11: a Russian
 * «2 нояб. 2026 г., … написал(а):» quote header made Deisi answer an English e-mail in Russian; PM 12.12 #2004: Gmail's
 * Russian «Пт, 11 дек. 2026 г. в 16:39, DEESSE Style <info@deesse.ee>:» has no «написал» at all - a dated line ending in «<e-mail>:»). */
export function newestPart(text: string): string {
  let t = String(text || "").replace(/\r/g, "");
  t = t.replace(/^(?:(?:Subject|From|To|Date|Тема):[^\n]*\n)+/i, "");
  const cut = t.search(/\n(?:_{8,}|-{3,} ?Original Message|From: [^\n]+\n(?:Sent|Date): |On [^\n]{5,160} wrote:|[^\n]{0,160}(?:написал\(а\)|написала|написал|пишет|kirjutas|kirjoitti|rakstīja|wrote):[ \t]*\n|[^\n]{0,60}\d[^\n]{0,120}<[^\s<>@]+@[^\s<>]+>:[ \t]*(?:\n|$))/i);
  const body = (cut > 0 ? t.slice(0, cut) : t).split("\n").filter((l) => !/^>/.test(l)).join("\n").trim();
  return body || String(text || "");
}

/** Language of one message (null when it has no words, e.g. only emoji or a photo). */
export function messageLanguage(text: string, preferredLang?: string | null): string | null {
  const t = newestPart(String(text || ""));
  if (!/\p{L}/u.test(t)) return null;
  if (/[іїєґ]/i.test(t)) return "Ukrainian";
  // PM 07.12 (web cmxcsczad, a Bulgarian client «Наличен ли е моят размер?» -> «Да» got the answer in RUSSIAN): Bulgarian is Cyrillic too,
  // and a bare «да / не / ок» belongs to every Cyrillic language -> keep the previous message's language.
  if (/[ъ]/i.test(t.replace(/(?<=[а-яё])ъ(?=[еёюя])/gi, "")) || /(?:^|[^\p{L}])(здравейте|благодаря|моят|моя|какво|колко|искам|може ли|ли е|наличен|налична|няма|обувки|обувките|размерът|поръчка|поръчам|доставка до|добре)(?=$|[^\p{L}])/iu.test(t)) return "Bulgarian";
  if (/^(да|не|нет|ок|окей|ok)[\s!.,)]*$/i.test(t.trim())) return null;
  if (/[а-яё]/i.test(t)) return "Russian";
  // PM 03.12 (#1959, cmx79eia): an ENGLISH e-mail from a Lithuanian company got a Lithuanian draft - its signature address
  // «Savanorių pr.» has «ų». Letters of a name / address do not make the language: clearly English prose (6+ English
  // function words, at most 2 words with Baltic / Estonian letters) is English.
  const englishWords = (t.match(/\b(the|and|we|you|your|our|would|could|please|for|of|if|to|is|are|as|a|an|this|that|with|it|be|have|ask|thank|thanks|regards)\b/gi) || []).length;
  const accentWords = (t.match(/\S*[āēīūčņļķģąęėįųõäöüšž]\S*/gi) || []).length;
  if (englishWords >= 6 && accentWords <= 2) return "English";
  if (/[āēīūčņļķģ]/i.test(t)) return "Latvian";
  if (/[ąęėįų]/i.test(t)) return "Lithuanian";
  if (/[õ]/i.test(t) || /\b(tere|palun|aitäh|soovin|tahan|kingad|suurus|kas|mis|kuidas|hind|tellida|osta|pakiautomaat|jah|minu|teil|mul|tänan|kuhu|saadan|selle|teie|saab|võimalik|helistamise|ajad|millal|kus|kas|olen|oleks|soovi\w*)\b/i.test(t)) return "Estonian";
  // Unicode word boundaries also match Finnish words ending in ä/ö. Include all widget chips.
  if (/(?:^|[^\p{L}])(kiitos|moi|haluaisin|haluan|tarvitsen|voinko|voitteko|kengät|koko|kokoani|koon|onko|paljonko|hinta|auta|apua|toimitus|nouto|palautukset|vaihdot|saatavilla|kyllä)(?=$|[^\p{L}])/iu.test(t)) return "Finnish";
  // A model code has no language: retain the last meaningful message's language.
  if (preferredLang === "fi" && /^[A-Z0-9][A-Z0-9 ._/-]*$/.test(t.trim()) && /\d/.test(t)) return null;
  // PM 30.11: an Estonian client sent only «Adore-1040GR» and got the answer in English. A bare model code / size
  // (1-2 tokens, has a digit, no sentence) carries no language on any channel -> keep the previous message's language.
  if (/\d/.test(t) && /^[\p{L}\d][\p{L}\d ._/#-]*$/u.test(t.trim()) && t.trim().split(/\s+/).length <= 2) return null;
  // On a Finnish page, neutral product names and unrecognised Finnish words must not
  // become Estonian just because they contain ä/ö. A clear language switch still wins.
  if (preferredLang === "fi" && !/\b(hello|hi|thanks|thank you|please|help|what|which|where|when|how|can|could|would|is|are|do|does|want|need|delivery|returns|size|shoes)\b/i.test(t)) return "Finnish";
  // Owner 09.11: a bare «Hei» is also Estonian, so it is Finnish only on the Finnish page (handled above);
  // elsewhere it is Estonian unless the message has clear English words.
  if (/(?:^|[^\p{L}])hei(?=$|[^\p{L}])/iu.test(t) && !/\b(hello|hi|thanks|thank you|please|help|what|which|where|when|how|can|could|would|is|are|do|does|want|need|delivery|returns|size|shoes)\b/i.test(t)) return "Estonian";
  if (/[äöü]/i.test(t)) return "Estonian";
  // PM 30.11: no recognisable word at all (a product name, a code) -> no language, keep the previous one.
  if (!/\b(hello|hi|hey|thanks|thank|please|help|what|which|where|when|how|can|could|would|is|are|do|does|want|need|i|my|you|the|a|an|to|for|of|and|in|on|it|with|yes|no|ok|okay|size|shoes|order|price|delivery)\b/i.test(t)) return null;
  return "English";
}

/**
 * Native Estonian editor pass (studio lesson 03.11): fixes calques, cases and unnatural phrases.
 * Facts are protected: if any link, e-mail, code or number is missing after the edit, the original is kept.
 */
export async function polishEt(src: string) {
  if (src.trim().length < 40 || !hasApiKey()) return src;
  const system =
    "You are a native Estonian copy editor at DEESSE, a pole dance and dancewear shop in Tallinn (deesse.ee). Edit the Estonian text so it reads as if a native Estonian shop assistant wrote it: replace word-for-word translations from Russian or English, wrong cases and endings, and unnatural phrases. Pole dance is «postitants» (never «post» for the pole); keep product names, sizes and English style names (Exotic, Flow, Frame Up, High Heels) as they are. Keep the meaning, the polite «Teie», the structure, paragraphs and line breaks. Keep EXACTLY every name, number, price, size, date, link, e-mail, code and product name. Do not add or remove information, greetings or closings. If the text is already natural, return it unchanged. Return only the text, nothing else.";
  try {
    const res = await Promise.race([
      callClaude({ system, messages: [{ role: "user", content: src }], model: "claude-opus-5-5", maxTokens: 2000, temperature: 0.2 }),
      new Promise<null>((r) => setTimeout(() => r(null), 25_000)),
    ]);
    if (!res || (res.stop_reason && !["end_turn", "stop_sequence"].includes(res.stop_reason))) return src;
    const out = res.content
      .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("")
      .trim();
    if (!out || out.length < src.length * 0.6 || out.length > src.length * 1.5) return src;
    const keep = src.match(/https?:\/\/\S+|[\w.+-]+@[\w-]+\.[\w.-]+|\b[A-Z0-9]{6,}\b|\d+(?:[.,:]\d+)*/g) || [];
    const miss = keep.filter((x) => !out.includes(x.replace(/[).,!?»]+$/, "")));
    if (miss.length) {
      console.error("[polishEt] kept original, missing:", miss.slice(0, 5).join(" "));
      return src;
    }
    return out;
  } catch (e) {
    console.error("[polishEt]", e);
    return src;
  }
}

/** Instagram and Messenger show plain text only. */
function plainText(text: string) {
  return text
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, "$1: $2");
}

export type IncomingFile = { name: string; type: string; data: string /* base64 without the data: prefix */ };

export type ProductCard = { handle: string; title: string; price: string; image: string | null; url: string; inStock: boolean };

export type AgentMeta = {
  engine: "claude" | "mock" | "offline";
  model?: string;
  products?: ProductCard[];
  cartUrl?: string;
  order?: string;
  discount?: string;
  handoff?: string;
  skip?: { category: string; reason: string };
  tools?: string[];
  usage?: { input: number; output: number };
  error?: string;
};

type SessionForAgent = {
  id: string;
  channel: string;
  model: string;
  temperature: number;
  topP: number;
  pageUrl: string | null;
  customerName: string | null;
  customerEmail: string | null;
  lang?: string | null;
  systemPrompt: { name: string; content: string } | null;
};

/** Claude model id for the model chosen in the chat. GPT-4 and Local Llama stay simulated (homework spec). */
function claudeModelFor(model: string): string | null {
  if (model === "claude") return process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
  if (model.startsWith("claude-")) return model;
  return null;
}

const HISTORY_LIMIT = 30;

/** Owner 16.11: a client writing to us on Instagram for the first time gets a welcome -10% on her first order.
 *  Setting ig_welcome_code: the code (default WELCOME10, Shopify: 10%, once per customer); "off" switches it off. */
async function igWelcomeCode() {
  const v = (await prisma.setting.findUnique({ where: { key: "ig_welcome_code" } }).catch(() => null))?.value?.trim();
  if (v && /^off$/i.test(v)) return "";
  return v || "WELCOME10";
}
const MAX_TOOL_ROUNDS = 8;

const OFFLINE_TEXT: Record<string, string> = {
  en: `Thank you for your message! Our assistant is offline at the moment. Please write to ${SHOP_EMAIL} and a colleague will answer you.`,
  et: `Aitäh sõnumi eest! Assistent ei ole hetkel saadaval. Palun kirjutage ${SHOP_EMAIL} ja kolleeg vastab teile.`,
  ru: `Спасибо за сообщение! Ассистент сейчас недоступен. Пожалуйста, напишите на ${SHOP_EMAIL}, и коллега Вам ответит.`,
  fi: `Kiitos viestistä! Avustaja ei ole juuri nyt käytettävissä. Lähetä viesti osoitteeseen ${SHOP_EMAIL}, niin DEESSE-tiimi vastaa sinulle.`,
};

/**
 * One reply of the shop assistant. History is read from the database (the new user message must already be saved).
 * Returns the text and meta (product cards, cart link, handoff, tools).
 */
export async function runAgent(session: SessionForAgent, files: IncomingFile[] = []): Promise<{ text: string; meta: AgentMeta }> {
  const channel = session.channel as Channel;
  const rows = await prisma.message.findMany({
    where: { sessionId: session.id },
    orderBy: { createdAt: "desc" },
    take: HISTORY_LIMIT,
  });
  rows.reverse();
  // a colleague's answer to Deisi's question (ask_team) is stored as an internal note: not the client's words
  const isInternal = (m: { meta: unknown }) => Boolean((m.meta as { internal?: boolean } | null)?.internal);
  const lastUser = [...rows].reverse().find((m) => m.role === "user" && !isInternal(m));
  const preferredLang = channel === "web" ? session.lang : null;
  const replyLang = [...rows].reverse().filter((m) => m.role === "user" && !isInternal(m)).map((m) => messageLanguage(m.content, preferredLang)).find(Boolean)
    ?? (preferredLang === "fi" ? "Finnish" : null);
  const lang = replyLang === "Finnish" ? "fi" : detectLanguage(lastUser?.content ?? "");

  const isDeesyPersona = isSalesAgentPrompt(session.systemPrompt?.name);
  const shopMode = channel !== "app" || isDeesyPersona || session.systemPrompt?.name === SHOP_PERSONA_NAME;
  // owner 05.11 (like at the studio): clients are answered by the strongest model
  const model = channel === "app" ? claudeModelFor(session.model) : process.env.SHOP_MODEL || "claude-opus-5-5";

  // Admin/homework chat with GPT-4 / Local Llama, or no API key yet: the simulated assistant.
  if (!model || !hasApiKey()) {
    if (channel !== "app") return { text: OFFLINE_TEXT[lang] ?? OFFLINE_TEXT.en, meta: { engine: "offline" } };
    const text = await mockSend(lastUser?.content ?? "", session.model, { temperature: session.temperature, topP: session.topP }, session.systemPrompt);
    const note = !hasApiKey() && model ? "\n\n(Demo answer: add ANTHROPIC_API_KEY in Railway Variables to switch on the real Claude.)" : "";
    return { text: text + note, meta: { engine: "mock" } };
  }

  const messages = toLlmMessages(rows, files);
  const prevMeta = rows.filter((m) => m.role === "assistant").map((m) => (m.meta ?? {}) as AgentMeta);
  const ctx: ToolContext = {
    sessionId: session.id,
    channel,
    discountGiven: prevMeta.some((m) => m.discount),
    verifiedEmail: channel === "email" ? session.customerEmail : null,
    out: { products: [], tools: [] },
  };
  // a discount offered earlier in this chat stays in the cart links
  const earlierDiscount = prevMeta.find((m) => m.discount)?.discount;
  if (earlierDiscount) ctx.out.discount = earlierDiscount;

  // studio lessons: answer in the language of the latest message, greet once, learn from our team's answers and corrections
  const greeted = rows.some((m) => m.role === "assistant");
  const welcomeCode = channel === "instagram" && !greeted && !ctx.discountGiven ? await igWelcomeCode() : "";
  if (welcomeCode) ctx.out.discount = welcomeCode; // cart links made in this reply apply it
  const [rules, examples, promos] = shopMode
    ? await Promise.all([rulesBlock().catch(() => ""), similarExamples(lastUser?.content ?? "").catch(() => ""), activePromotions().catch(() => null)])
    : (["", "", null] as [string, string, null]);
  const storyItems = (lastUser?.meta as { storyItems?: { title: string; url: string; handle: string }[] } | null)?.storyItems;
  const turnNotes = [
    `Now in Tallinn: ${new Date().toLocaleString("en-GB", { timeZone: "Europe/Tallinn", dateStyle: "full", timeStyle: "short" })}.`,
    replyLang ? `LANGUAGE NOW: the client's latest message is in ${replyLang}. Write your whole reply in ${replyLang}, even if earlier messages of this conversation (or your own earlier replies) were in another language.` : "",
    promoNote(promos),
    welcomeCode
      ? `WELCOME GIFT (owner 16.11): this is the client's FIRST conversation with us on Instagram. Start with the owner's greeting in the client's language - RU «Привет, богиня! 💗 Добро пожаловать в DEESSE community! ✨», EN «Hey, goddess! 💗 Welcome to the DEESSE community! ✨», ET «Hei, jumalanna! 💗 Tere tulemast DEESSE kogukonda! ✨» - then answer her question, then add ONE short line in the owner's words: RU «В честь нашего знакомства дарим тебе скидку 10% на первый заказ по промокоду ${welcomeCode} 🫶», EN «Here's a little welcome gift — 10% OFF your first order with code ${welcomeCode} 🫶», ET «Väikeseks tervituskingituseks saad oma esimeselt tellimuselt 10% soodustust koodiga ${welcomeCode} 🫶» (other languages: the same meaning). Cart links you make already include the code. Do not thank her for following (we do not know if she follows). Leave the gift line out for spam, collaboration offers, complaints, returns or problems with an existing order. Never repeat the code later unless she asks.`
      : "",
    storyItems?.length
      ? `STORY REPLY (owner 30.12): the client's latest message answers OUR INSTAGRAM STORY that showed: ${storyItems.map((x) => `«${x.title}» ${x.url} (handle ${x.handle})`).join("; ")}. The story says «Reply LINK and get it in DM». «LINK», «+», an emoji, «цена?», «want» or any short reaction = she wants THIS product: look it up with get_product and send its link and price at once in one short warm message, then ask only her size. Never ask which product she means and never call ask_team for it.`
      : "",
    (lastUser?.meta as { storyReply?: boolean } | null)?.storyReply && !storyItems?.length
      ? "STORY REPLY (PM 25.12): the client's latest message is a REPLY TO OUR INSTAGRAM STORY - you cannot see the story. A short reply (a word or two, «+», an emoji) is her reaction to that story, NOT a question: never answer it as a question about opening hours, prices or products. If the active promotions or your rules explain the story, answer from them; otherwise thank her warmly in one line, say a colleague will answer here about the story, and call ask_team once («ответ на сторис: <her words>»). A full question in a story reply is answered normally."
      : "",
    greeted ? "You already greeted this client in this conversation: do not greet again and do not introduce yourself again, go straight to the answer." : "",
  ].filter(Boolean);
  const system = shopMode
    ? [buildSystemPrompt({
        channel,
        persona: session.systemPrompt?.content,
        pageUrl: session.pageUrl,
        customer: { name: session.customerName, email: session.customerEmail },
        discountAvailable: Boolean(discountCode()) && !ctx.discountGiven,
        orderLookup: orderLookupReady(),
      }), rules].filter(Boolean).join("\n\n")
    : session.systemPrompt?.content || "You are a helpful assistant. Answer clearly and concisely.";
  const systemExtra = shopMode ? [examples, ...turnNotes].filter(Boolean).join("\n\n") : "";
  const tools = shopMode ? toolDefs(channel) : [];

  const usage = { input: 0, output: 0 };
  let text = "";
  try {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const res = await callClaude({
        system,
        systemExtra,
        messages,
        tools,
        model,
        temperature: session.temperature,
        topP: session.topP,
        maxTokens: 4000, // the model's thinking counts too: 1000-1600 came back empty (PM 26.12)
      });
      usage.input += res.usage?.input_tokens ?? 0;
      usage.output += res.usage?.output_tokens ?? 0;
      const uses = res.content.filter((b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use");
      text = res.content
        .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      if (res.stop_reason !== "tool_use" || uses.length === 0) break;
      messages.push({ role: "assistant", content: res.content });
      const results: ContentBlock[] = [];
      for (const u of uses) {
        let out: string;
        let isError = false;
        try {
          out = await runTool(u.name, u.input ?? {}, ctx);
        } catch (e) {
          console.error("[agent] tool failed", u.name, e);
          out = JSON.stringify({ error: "The tool failed. Do not guess: apologise briefly and offer a colleague's help." });
          isError = true;
        }
        results.push({ type: "tool_result", tool_use_id: u.id, content: out, ...(isError ? { is_error: true } : {}) });
      }
      messages.push({ role: "user", content: results });
      text = "";
    }
    // PM 18.11: a client asked for the black colour, Deisi searched 10 times and the client got «assistant is offline».
    // When the tool rounds run out, she answers now with what she found (no more tools) instead of the offline text.
    if (!text && tools.length) {
      const res = await callClaude({
        system,
        systemExtra: [systemExtra, "NO MORE TOOL CALLS in this reply: answer the client now with what you already found. If something is still unclear, say honestly what you know, ask her one short question, or say a colleague will check."].filter(Boolean).join("\n\n"),
        messages,
        tools,
        toolChoice: "none",
        model,
        temperature: session.temperature,
        topP: session.topP,
        maxTokens: 4000, // the model's thinking counts too: 1000-1600 came back empty (PM 26.12)
      });
      usage.input += res.usage?.input_tokens ?? 0;
      usage.output += res.usage?.output_tokens ?? 0;
      text = res.content
        .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      console.warn("[agent] tool rounds used up, final answer without tools", session.id);
    }
  } catch (e) {
    console.error("[agent] Claude call failed", e);
    if (channel === "app") return { text: `⚠️ ${(e as Error).message}`, meta: { engine: "claude", model, error: (e as Error).message } };
    // PM 11.11 (the API key was about to expire): the team hears at once when clients get the «assistant is offline» text (once an hour)
    void offlineAlert((e as Error).message);
    return { text: OFFLINE_TEXT[lang] ?? OFFLINE_TEXT.en, meta: { engine: "offline", model, error: (e as Error).message } };
  }

  if (!text || (ctx.out.skip && channel !== "email" && ctx.out.skip.category === "spam")) text = ctx.out.skip ? "SKIP" : OFFLINE_TEXT[lang] ?? OFFLINE_TEXT.en;
  // PM 26.12: an empty answer must not become a Gmail draft «our assistant is offline» - the e-mail route hands it to a person instead
  if (channel === "email" && text === (OFFLINE_TEXT[lang] ?? OFFLINE_TEXT.en)) return { text, meta: { engine: "offline", model, error: "empty answer" } };

  let cards: ProductCard[] = [];
  if (shopMode) {
    const catalog = await getCatalog().catch(() => [] as CatalogProduct[]);
    const guarded = guardLinks(text, catalog, ctx.out.cartUrl, ctx.out.links, channel === "app" ? undefined : channel);
    text = guarded.text;
    cards = guarded.handles
      .map((h) => catalog.find((p) => p.handle === h))
      .filter((p): p is CatalogProduct => Boolean(p))
      .slice(0, 4)
      .map(card)
      .map((c) => ({ ...c, url: channel === "app" ? c.url : withUtm(c.url, channel) }));
  }
  if (channel === "email" && text !== "SKIP") text = emailBody(text);
  if (channel === "app" && isDeesyPersona) text = ensureDeesySignature(text);
  if (channel === "instagram" || channel === "messenger") text = plainText(text);
  // owner 05.11 (like at the studio): every Estonian answer gets a native Estonian editor pass
  if (replyLang === "Estonian" && text !== "SKIP") text = await polishEt(text);
  if (channel === "email" && text !== "SKIP") text = withSeason(text);   // owner 30.12

  // review copy for Claude's daily checks (owner 05.11: «контролировать и постоянно улучшать Дейси»): contacts are masked
  if (channel !== "app") {
    const mask = (t: string) =>
      t.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "[email]").replace(/\+?\d[\d\s-]{6,}\d/g, "[phone]").slice(0, 1500);
    console.log(
      "[review] " +
        JSON.stringify({ ch: channel, s: session.id.slice(-6), client: mask(lastUser?.content ?? ""), deisi: mask(text), tools: ctx.out.tools, handoff: Boolean(ctx.out.handoff), order: ctx.out.order ?? null }),
    );
  }
  return {
    text,
    meta: {
      engine: "claude",
      model,
      ...(cards.length ? { products: cards } : {}),
      ...(ctx.out.cartUrl && text.includes(ctx.out.cartUrl) ? { cartUrl: ctx.out.cartUrl } : {}),
      ...(ctx.out.order ? { order: ctx.out.order } : {}),
      ...(ctx.out.discount && !earlierDiscount ? { discount: ctx.out.discount } : {}),
      ...(ctx.out.handoff ? { handoff: ctx.out.handoff } : {}),
      ...(ctx.out.skip ? { skip: ctx.out.skip } : {}),
      tools: ctx.out.tools,
      usage,
    },
  };
}

function card(p: CatalogProduct): ProductCard {
  const price = p.priceMin === p.priceMax ? `${p.priceMin.toFixed(2)} €` : `${p.priceMin.toFixed(2)}–${p.priceMax.toFixed(2)} €`;
  return { handle: p.handle, title: p.title, price, image: p.image, url: p.url, inStock: p.inStock };
}

const SAFE_HOSTS = /^(www\.)?(deessestudio\.ee|instagram\.com|facebook\.com)$/i;

/**
 * Studio lesson: the model must never send a link it made up.
 * Product links must point to a real product, cart links must be the one the tool made; other shop pages are fine.
 */
/**
 * PM 10.11 (Negin, order #1629): after a handoff the model wrote «I've passed this to the team … Here's the draft reply: --- Subject: … ---
 * Notes for the team: …» and the whole text became the Gmail draft. A draft is only the letter: the part between --- lines, no
 * preamble, no notes for the team, no «Subject: / Тема:» line (the reply keeps the thread's subject).
 */
export function emailBody(text: string): string {
  let t = text.trim();
  const parts = t.split(/\n[ \t]*-{3,}[ \t]*\n/);
  const isLetter = (x: string) => /^\s*((subject|тема|teema|aihe)\s*:|(dear|hello|hi|здравствуйте|добрый|tere|hei|moi)\b)/i.test(x);
  if (parts.length >= 3) {
    const letter = parts.slice(1, -1).join("\n\n").trim();
    if (letter) t = letter;
  } else if (parts.length === 2) {
    if (isLetter(parts[1]) && !isLetter(parts[0])) t = parts[1].trim();
    else if (/^\s*(notes?\b|заметк|примечани|для команды|for the team)/i.test(parts[1])) t = parts[0].trim();
  } else if (!isLetter(t)) {
    // PM 23.11 (e-mail cmwsb8sm, size question): the draft began with Deisi's own English note «I recommended size M and included a cart link…
    // she still needs to check…» (a separate text block before the letter, no «---»). A short non-letter lead before the greeting is dropped.
    const paras = t.split(/\n\s*\n/);
    const greet = (x: string) => isLetter(x) || /^\s*[\p{Lu}][\p{L}'-]+,\s*(здравствуйте|добрый|tere|hello|hi|dear)/iu.test(x);
    const i = greet(paras[0]) ? -1 : paras.findIndex((x, k) => k > 0 && k <= 2 && greet(x));
    if (i > 0 && paras.slice(0, i).join("\n\n").length <= 500) t = paras.slice(i).join("\n\n").trim();
  }
  t = t.replace(/^\s*(subject|тема|teema|aihe)\s*:[^\n]*\n+/i, "").trim();
  return noPlaceholders(t);
}

/** PM 01.12 (e-mail cmx30v92, 30.11: a draft said «Makselink: [MAKSELINK]»; the prompt rule 12c alone did not stop it): a line with a
 *  placeholder ([MAKSELINK], [LINK], [ARVE], <link>, XXX …) becomes «we'll send the payment link / invoice separately» in the letter's language. */
export function noPlaceholders(text: string): string {
  const PH = /\[[A-ZÕÄÖÜŠŽА-ЯЁ][A-ZÕÄÖÜŠŽА-ЯЁ _-]{2,}\]|\[(?:[Ll]ink|[Mm]akselink|[Pp]ayment link|[Сс]сылка[^\]]*)\]|<\s*(?:link|url|ссылка)\s*>|\bXXX+\b/;
  if (!PH.test(text)) return text;
  const ru = /[а-яё]/i.test(text), et = !ru && /\b(tere|aitäh|teie|palun|saadame|tellimus|kokku)\b/i.test(text);
  const line = (l: string) => /arve|invoice|счёт|счет/i.test(l)
    ? (ru ? "Счёт пришлём отдельным письмом." : et ? "Arve saadame eraldi kirjaga." : "We'll send the invoice in a separate e-mail.")
    : (ru ? "Ссылку на оплату пришлём отдельным письмом." : et ? "Makselingi saadame eraldi kirjaga." : "We'll send the payment link in a separate e-mail.");
  return text.split("\n").map((l) => (PH.test(l) ? line(l) : l)).join("\n");
}

/** Growth 21.11: product links Deisi sends carry utm_source=deisi, so Shopify's customerJourneySummary shows orders she brought
 *  (before only make_cart_link had it -> «Deisi sales» in the Growth log was always 0 unless she made a cart). */
export function withUtm(url: string, medium?: string) {
  if (!medium || medium === "phone") return url;
  try {
    const u = new URL(url);
    u.searchParams.set("utm_source", "deisi");
    u.searchParams.set("utm_medium", medium);
    return u.toString();
  } catch {
    return url;
  }
}

export function guardLinks(text: string, catalog: CatalogProduct[], cartUrl?: string, allowed: string[] = [], utmMedium?: string) {
  const shopHost = new URL(SHOP_URL).host.replace(/^www\./, "");
  const handles: string[] = [];
  const out = text.replace(/https?:\/\/[^\s<>()"'\]]+[^\s<>()"'\].,;:!?»]/g, (raw) => {
    if (cartUrl && raw === cartUrl) return raw;
    if (allowed.includes(raw)) return raw;   // PM 10.11: a tracking link from order_status (was replaced by deesse.ee)
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return SHOP_URL;
    }
    const host = u.host.replace(/^www\./, "");
    if (host === shopHost) {
      const m = u.pathname.match(/^\/(?:collections\/[^/]+\/)?products\/([^/?#]+)/);
      if (m) {
        const h = decodeURIComponent(m[1]).toLowerCase();
        let p = catalog.find((x) => x.handle === h);
        // PM 22.12 (web cmxyx9je): Deisi wrote /products/gala-08 while the handle is gala-08-1 -> the client got a bare «https://deesse.ee».
        // The real GALA-08 handle is «gala-8», its siblings «gala-08mg-1». A handle that differs only by leading zeros or a «-1»
        // copy suffix is that product when exactly one catalog product matches.
        if (!p) {
          const norm = (v: string) => v.toLowerCase().replace(/-0+(\d)/g, "-$1");
          const k = norm(h);
          const near = catalog.filter((x) => {
            const n = norm(x.handle);
            return n === k || n.replace(/-1$/, "") === k || k.replace(/-1$/, "") === n;
          });
          if (near.length === 1) p = near[0];
        }
        if (!p) return SHOP_URL;
        if (!handles.includes(p.handle)) handles.push(p.handle);
        return withUtm(p.url, utmMedium);
      }
      if (u.pathname.startsWith("/cart/")) return cartUrl && raw === cartUrl ? raw : cartUrl ?? `${SHOP_URL}/cart`;
      // PM 09.11: a discount link applies a code - Deisi never invents codes (a real code goes into create_order)
      if (u.pathname.startsWith("/discount/") || u.searchParams.has("discount")) return SHOP_URL;
      return raw;
    }
    if (SAFE_HOSTS.test(host)) return raw;
    return SHOP_URL;
  });
  return { text: out, handles };
}

type Row = { role: "user" | "assistant"; content: string; attachments: unknown };

/** Database messages → Anthropic messages (same roles merged, first message from the user). Files only for the newest message. */
function toLlmMessages(rows: Row[], files: IncomingFile[]): LlmMessage[] {
  const list: { role: "user" | "assistant"; blocks: ContentBlock[] }[] = [];
  rows.forEach((m, i) => {
    const blocks: ContentBlock[] = [];
    const isNewest = i === rows.length - 1 && m.role === "user";
    if (isNewest)
      for (const f of files) {
        if (f.type.startsWith("image/")) blocks.push({ type: "image", source: { type: "base64", media_type: f.type, data: f.data } });
        else if (f.type === "application/pdf") blocks.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: f.data } });
      }
    const names = Array.isArray(m.attachments) ? (m.attachments as { name?: string }[]).map((a) => a.name).filter(Boolean) : [];
    const note = names.length && !isNewest ? `[attached: ${names.join(", ")}]` : "";
    const text = [m.content, note].filter(Boolean).join("\n").trim();
    if (text) blocks.push({ type: "text", text });
    if (!blocks.length) return;
    const prev = list[list.length - 1];
    if (prev && prev.role === m.role) prev.blocks.push(...blocks);
    else list.push({ role: m.role, blocks });
  });
  while (list.length && list[0].role !== "user") list.shift();
  return list.map((m) => ({ role: m.role, content: m.blocks }));
}

let lastOfflineAlert = 0;
async function offlineAlert(error: string) {
  if (Date.now() - lastOfflineAlert < 3600_000) return;
  lastOfflineAlert = Date.now();
  try {
    const { notifyTeam } = await import("@/lib/notify");
    const key = /401|authentication|invalid x-api-key|expired/i.test(error);
    await notifyTeam(
      `⚠️ Дейси сейчас НЕ отвечает клиентам: ${key ? "AI-ключ не принят (истёк или заменён)" : "ошибка AI-сервиса"}. Клиенты на сайте видят «ассистент недоступен, напишите на почту».\nАлисия: ${key ? "нужен новый ключ в Railway → Variables → ANTHROPIC_API_KEY." : "если не пройдёт за час — напишите Claude."}\nПока отвечайте клиентам сами (Shopify → Приложения → Deisi).`,
    );
  } catch (err) {
    console.error("[offline alert]", err);
  }
}
