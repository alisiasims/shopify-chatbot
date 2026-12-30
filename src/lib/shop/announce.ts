/**
 * One-off messages to the shop team chat that the owner asked for (PM sends them with a deploy: the cloud cannot call the
 * password-protected inbox API). Each id is sent once (Setting announce:<id>), 10:00-20:59 Tallinn, retried on the next start.
 */
import { prisma } from "@/lib/prisma";
import { notifyTeam } from "@/lib/notify";
import { teamAnswer } from "@/lib/shop/team";
import { parcelOrders } from "@/lib/shop/tools";

const ANNOUNCEMENTS: { id: string; text?: string; make?: () => Promise<string> }[] = [
  {
    // PM 28.12: Yuliia 16:02 Tallinn asked Deisi to wait 15 min on Instagram; Deisi said she can't and made a task - built the same day (f7213e7)
    id: "2026-12-28-team-pause-yuliia",
    make: async () => {
      await prisma.teamTask.updateMany({ where: { status: "open", text: { contains: "пауз" }, createdAt: { gte: new Date("2026-12-28T13:00:00Z") } },
        data: { status: "done", doneBy: "PM", doneAt: new Date() } }).catch(() => null);
      return "Юлия, пауза в Instagram и Messenger включена: в часы шоурума, если в чате за последние 3 ч уже писал кто-то из вас, я жду 15 минут после сообщения клиентки. Ответите вы — я молчу, нет — отвечаю сама. Задачу про паузу закрыла.";
    },
  },
  {
    // PM 28.12: Smartpost SMS 09:30Z to Deisi's shop number (delivery failed, parcel goes back after the storage period) had no card
    id: "2026-12-28-smartpost-failed-701528888208",
    make: async () => {
      await prisma.setting.upsert({ where: { key: "parcel_sms:701528888208" }, create: { key: "parcel_sms:701528888208", value: new Date().toISOString() }, update: {} }).catch(() => null);
      const order = await parcelOrders("701528888208").catch(() => "");
      return "📦 Курьер: посылка не доставлена (701528888208)\nSmartpost прислал SMS на номер Дейси: доставка не удалась; чтобы посылка не ушла обратно отправителю после срока хранения, нужно связаться с Smartpost (6011000, klienditeenindus@smartposti.com)." +
        order + "\nСвяжитесь, пожалуйста, с клиенткой / Smartpost. Если уже решили — ничего делать не нужно.";
    },
  },
  {
    // PM 16.12: the partner asked 15.12 03:39Z until what time she can come today (night card + 15:00 list of 15.12); our answer is not visible to Deisi
    id: "2026-12-16-partner-pickup-tonight",
    text:
      "🤝 Сегодня вечером: тренер Amici Dancers (Раквере) хочет забрать коды и баннер. Выезжает около 17:30, в Таллинне будет примерно в 19:00, а шоурум работает до 19:00.\n" +
      "Она спросила на info@deesse.ee, до скольки можно прийти; нашего ответа я не вижу. Если ещё не ответили — напишите ей из Gmail, кто её встретит и до которого часа. Если уже договорились, ничего делать не нужно.",
  },
  {
    // owner 04.12 «Юле ответ также отправь о том что сделано и о #1493, #1329 и #1300 висят с июля–августа»
    id: "2026-12-04-returns-yuliia",
    text:
      "Юлия, отвечаю на твой вопрос про запросы на возврат.\n\n" +
      "Теперь Дейси видит запросы на возврат из Shopify (Return request):\n" +
      "• новый запрос сразу приходит сюда карточкой: заказ, товар, причина и комментарий клиентки;\n" +
      "• клиентке автоматически уходит письмо на её языке (RU / ET / EN / FI) с уточнением, что не подошло — по вашему шаблону, подпись «команда DEESSE, DEESSE OÜ». Её ответ придёт в почту магазина;\n" +
      "• если клиентка спрашивает про свой возврат, Дейси видит его статус в заказе;\n" +
      "• список открытых запросов можно спросить здесь: «Дейси, какие запросы на возврат открыты?».\n\n" +
      "Сейчас без решения висят: #1937 (запрос от 03.12) и с июля–августа #1493, #1329, #1300. " +
      "Их нужно одобрить или отклонить: Shopify › Заказы › заказ › Returns. Старым клиенткам автоматическое письмо не отправлялось.",
  },
  {
    // PM 01.12: the 11:30Z urgent card / Gmail draft for #1867 said «цена та же» - wrong (paid 35 € for Latte, the black pair is 42 €)
    id: "2026-12-01-order-1867-price",
    text:
      "Уточнение к карточке по заказу #1867 (наколенники PRO 5 Easy Touch, замена Latte на чёрные): цена НЕ та же. " +
      "За Latte клиентка заплатила 35 €, чёрная пара со склада стоит 42 €, разница 7 €. " +
      "В черновике в Gmail стоит «the price is the same» — поправьте перед отправкой (доплата 7 € или решите иначе).",
  },
  {
    // owner 16.11 19:22 «напиши админам магазина о новостях дейси про монтонио»
    id: "2026-11-16-montonio",
    text:
      "📦 Новое у Дейси: она следит за посылками Montonio.\n\n" +
      "Если посылка «в пути» больше 7 дней или ждёт клиентку в пакомате / пункте выдачи больше 4 дней, Дейси напишет сюда номер заказа, перевозчика и ссылку на трекинг.\n\n" +
      "Что делать с таким сообщением: проверить статус у перевозчика и написать клиентке — пока посылка не ушла обратно и клиентка сама не начала её искать.\n\n" +
      "Посылки, отправленные до сегодняшнего дня, Дейси увидит, когда у них в следующий раз сменится статус.",
  },
  {
    // owner 23.11 «да и ответь Юлии там же» (Yuliia 23.11 14:50, topic «Бот»: list of chats where the client went quiet / promised to think)
    id: "2026-11-23-quiet-clients",
    text:
      "Юлия, отвечаю на твой вопрос про чаты, где клиент не ответил или обещал подумать.\n\n" +
      "Да, такой список теперь есть. Напиши мне здесь, например: «Дейси, кто из клиентов не ответил?» или «кто обещал подумать?» — " +
      "пришлю список: клиент, канал, сколько дней тишины, о чём шла речь и ссылка на чат. Можно указать срок: «за последние 7 дней».\n\n" +
      "Сейчас в списке чаты с сайта и почта. Переписки в Instagram я пока не вижу: ждём одобрения доступа от Meta. " +
      "Как только одобрят, Instagram появится в этом же списке, а пока эти чаты нужно просматривать в самом Instagram.",
  },
  {
    // owner 25.11 16:50 «Дейси снова не отвечает Юле»: Юлия 16:30 + 16:33 asked for the list, quiet_clients ran but the answer came back
    // empty (token budget) -> answer her now with the real list after the fix.
    id: "2026-11-25-quiet-clients-answer",
    make: async () => {
      const a = await teamAnswer(
        "[сообщение обращено к тебе по имени - не отвечай SKIP]\nДейси, сделай список чатов в Инстаграм и на почте, клиентов к которым надо вернуться",
        "Юлия",
        [],
      );
      return /^SKIP\b/.test(a.trim()) ? "" : `Юлия, отвечаю на твой вопрос (16:30 и 16:33), простите за задержку.\n\n${a}`;
    },
  },
  {
    // PM 30.12: the weekly feedback of 19:32 gave #1919's client the note date 17.12.2026, which has passed
    id: "2026-12-30-feedback-1919",
    text: "Поправка к сводке за неделю: по #1919 дата в заметке (17.12) уже прошла, клиентке её не называйте. Уточните у поставщика новую дату и сообщите её клиентке.",
  },
  {
    // PM 16.12: the weekly feedback of 19:34 listed a fully refunded order as a waiting pre-order
    id: "2026-12-16-feedback-1899",
    text: "Поправка к сводке за неделю: заказ #1899 из списка предзаказов вычеркните. Деньги по нему уже возвращены, клиентке писать о сроках не нужно. Остальные шесть в силе.",
  },
  {
    // PM 26.12: the client's 18:04 e-mail got no draft (Claude API 400) - a person must answer
    id: "2026-12-26-order-2059-waiting",
    text:
      "🔴 Заказ #2059: клиентка написала на почту сегодня в 18:04 (с фото), черновика от Дейси нет, ответьте ей, пожалуйста, сами. " +
      "Она выбрала другие вещи вместо возвращаемого комплекта и спрашивает про разницу 11 € (вернуть переводом или взять ещё вещь). Письмо в Gmail info@deesse.ee.",
  },
];

export async function sendAnnouncements() {
  const h = Number(new Date().toLocaleString("en-GB", { timeZone: "Europe/Tallinn", hour: "2-digit", hour12: false }));
  if (h < 10 || h > 20) return;
  for (const a of ANNOUNCEMENTS) {
    const key = `announce:${a.id}`;
    if (await prisma.setting.findUnique({ where: { key } }).catch(() => null)) continue;
    // claim first, so two instances never send it twice
    try {
      await prisma.setting.create({ data: { key, value: new Date().toISOString() } });
    } catch {
      continue;
    }
    const text = a.make ? await a.make().catch((e) => (console.error("[announce]", a.id, e), "")) : a.text || "";
    const ok = text ? await notifyTeam(text, a.make ? "Deisi" : "Claude") : false;
    if (!ok) await prisma.setting.delete({ where: { key } }).catch(() => null);
  }
}
