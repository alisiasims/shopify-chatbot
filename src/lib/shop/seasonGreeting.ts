/** Owner 30.12.2026: every letter Deisi sends 30-31.12 wishes a good end of the year, from 1.01 (to 7.01) a happy New Year. Same rule as the studio's seasonGreeting.js. */
const SEASON = {
  before: { ru: "С наступающим Новым годом!", et: "Head vana aasta lõppu!", en: "Wishing you a lovely end of the year!", fi: "Hyvää vuodenvaihdetta!" },
  after: { ru: "С Новым годом!", et: "Head uut aastat!", en: "Happy New Year!", fi: "Hyvää uutta vuotta!" },
};
const HAS = /наступающ|новым годом|vana aasta|uut aastat|uue aasta|end of the year|new year|vuodenvaih|uutta vuotta/i;
const HELLO = /^\s*(tere|tervist|hei|moi|здравствуйте|добрый|доброе|привет|hello|hi|dear|good)(?=[\s,!.])[^\n]*/i;
export function withSeason(text: string, d = new Date()): string {
  const [m, day] = d.toLocaleDateString("en-CA", { timeZone: "Europe/Tallinn" }).split("-").slice(1).map(Number);
  const s = m === 12 && day >= 30 ? "before" : m === 1 && day <= 7 ? "after" : null;
  if (!s || HAS.test(text) || /соболезн|kaastun|condolenc|травм|vigastus|injur/i.test(text)) return text;
  const hit = text.match(HELLO);
  if (!hit || hit[0].length > 90) return text;
  const hello = hit[0].trimEnd(), rest = text.slice(hit[0].length);
  const lang = /[а-яё]/i.test(hello) ? "ru" : /^\s*(tere|tervist)/i.test(hello) ? "et" : /^\s*(hei|moi)/i.test(hello) ? "fi" : "en";
  const line = SEASON[s][lang];
  return /[!.\p{Extended_Pictographic}\uFE0F]$/u.test(hello) ? `${hello} ${line}${rest}` : `${hello}\n\n${line}${rest.startsWith("\n\n") ? rest : "\n" + rest}`;
}
