/**
 * Owner 17.12 («1 и 2 - сделай»): the studio admins' phone calls (Elisa Ring group «Deesse» 56210021, users 602 / 603) are recorded by
 * Elisa and delivered by SFTP to OUR server (Railway service elisa-sftp, volume /home/elisa/upload, folders /upload/DEES/YYYY/MM/DD/,
 * one MP3 + one XML per call; 187 calls from 01.11 delivered 17.12). This module:
 *   1. lists the folders over the private network (elisa-sftp.railway.internal:22), stores each call's XML metadata once
 *      (Setting elisa_call:<file base>, JSON);
 *   2. transcribes the MP3 with ElevenLabs Scribe when Railway ELEVENLABS_API_KEY is set (speech-to-text, diarized);
 *   3. writes a short Russian review of each transcript (topic, outcome, sale chance, what the admin did well / missed) with Claude.
 * The PM reads the result read-only at GET /api/inbox/calls (same token as /api/inbox/pm). Client data stays in the DB only.
 */
import { prisma } from "@/lib/prisma";
import { callClaude } from "@/lib/llm";

type Rec = {
  base: string; dir: string; xml: string; mp3: string | null; at: string | null; meta: Record<string, string>;
  transcript?: string; review?: string; sttError?: string; size?: number;
};
const KEY = (b: string) => `elisa_call:${b}`;

function sftpConfig() {
  // ELISA_SFTP_USERS = reference to ${{elisa-sftp.SFTP_USERS}} («user:pass[:uid[:gid[:dirs]]]», several separated by spaces)
  const users = (process.env.ELISA_SFTP_USERS || "").trim().split(/\s+/).filter(Boolean);
  const u = users.find((x) => x.startsWith("elisa:")) || users[0] || "";
  const [username, password] = u.split(":");
  if (!username || !password) return null;
  return { host: process.env.ELISA_SFTP_HOST || "elisa-sftp.railway.internal", port: Number(process.env.ELISA_SFTP_PORT || 22), username, password, readyTimeout: 20000 };
}

/** flat map of the XML leaves: <a><b>1</b></a> -> {"a.b": "1"}, attributes as tag@attr */
export function parseXml(xml: string): Record<string, string> {
  const out: Record<string, string> = {};
  const stack: string[] = [];
  const re = /<(\/?)([A-Za-z_][\w:.-]*)([^>]*?)(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    if (m[5] !== undefined) {
      const t = m[5].trim();
      if (t && stack.length) { const k = stack.join("."); out[k] = out[k] ? `${out[k]} | ${t}` : t; }
      continue;
    }
    const [, close, name, attrs, selfClose] = m;
    if (name.startsWith("?") || name.startsWith("!")) continue;
    if (close) { stack.pop(); continue; }
    const path = [...stack, name].join(".");
    for (const a of attrs.matchAll(/([\w:.-]+)\s*=\s*"([^"]*)"/g)) out[`${path}@${a[1]}`] = a[2];
    if (!selfClose) stack.push(name);
  }
  for (const k of Object.keys(out)) if (out[k].length > 300) out[k] = out[k].slice(0, 300);
  return out;
}

function callTime(meta: Record<string, string>, base: string): string | null {
  const v = Object.entries(meta).find(([k]) => /start|begin|date|time/i.test(k))?.[1] || "";
  const d = v ? new Date(v.replace(" ", "T")) : null;
  if (d && !isNaN(+d)) return d.toISOString();
  const b = base.match(/(20\d{2})[-_]?(\d{2})[-_]?(\d{2})[-_T]?(\d{2})?[-_:]?(\d{2})?[-_:]?(\d{2})?/);
  const d2 = b ? new Date(`${b[1]}-${b[2]}-${b[3]}T${b[4] || "00"}:${b[5] || "00"}:${b[6] || "00"}Z`) : null;
  return d2 && !isNaN(+d2) ? d2.toISOString() : null;
}

async function withSftp<T>(fn: (c: import("ssh2-sftp-client")) => Promise<T>): Promise<T | null> {
  const cfg = sftpConfig();
  if (!cfg) { console.log("[elisa-calls] off: ELISA_SFTP_USERS not set"); return null; }
  const Client = (await import("ssh2-sftp-client")).default;
  const c = new Client();
  try { await c.connect(cfg); return await fn(c); } finally { await c.end().catch(() => {}); }
}

/** new XML files -> Setting rows (metadata only) */
export async function syncElisaCalls() {
  return withSftp(async (c) => {
    const root = process.env.ELISA_SFTP_ROOT || "/upload";
    const files: { dir: string; name: string; size: number }[] = [];
    const walk = async (dir: string, depth: number) => {
      if (depth > 6 || files.length > 20000) return;
      let list: Awaited<ReturnType<typeof c.list>> = [];
      try { list = await c.list(dir); } catch { return; }   // e.g. lost+found of the volume
      for (const e of list) {
        if (e.name === "lost+found") continue;
        if (e.type === "d") await walk(`${dir}/${e.name}`, depth + 1);
        else files.push({ dir, name: e.name, size: e.size });
      }
    };
    await walk(root, 0);
    const xmls = files.filter((f) => /\.xml$/i.test(f.name));
    const have = new Set((await prisma.setting.findMany({ where: { key: { startsWith: "elisa_call:" } }, select: { key: true } })).map((s) => s.key));
    let added = 0;
    for (const f of xmls) {
      const base = f.name.replace(/\.xml$/i, "");
      if (have.has(KEY(base))) continue;
      const xml = String(await c.get(`${f.dir}/${f.name}`));
      const audio = files.find((a) => a.dir === f.dir && a.name !== f.name && a.name.replace(/\.[^.]+$/, "") === base && /\.(mp3|wav|au|ogg)$/i.test(a.name));
      const meta = parseXml(xml);
      const rec: Rec = { base, dir: f.dir, xml: `${f.dir}/${f.name}`, mp3: audio ? `${f.dir}/${audio.name}` : null, at: callTime(meta, base), meta, size: audio?.size };
      await prisma.setting.upsert({ where: { key: KEY(base) }, create: { key: KEY(base), value: JSON.stringify(rec) }, update: { value: JSON.stringify(rec) } });
      added++;
    }
    const line = `[elisa-calls] files ${files.length}, xml ${xmls.length}, audio ${files.filter((f) => /\.(mp3|wav|au|ogg)$/i.test(f.name)).length}, new ${added}`;
    console.log(line);
    await prisma.setting.upsert({ where: { key: "elisa_calls_last" }, create: { key: "elisa_calls_last", value: `${new Date().toISOString()} ${line}` }, update: { value: `${new Date().toISOString()} ${line}` } });
    return { files: files.length, xml: xmls.length, added };
  });
}

async function scribe(audio: Buffer, name: string): Promise<string> {
  const key = process.env.ELEVENLABS_API_KEY;
  if (!key) throw new Error("ELEVENLABS_API_KEY not set");
  const form = new FormData();
  form.append("model_id", process.env.ELISA_STT_MODEL || "scribe_v1");
  form.append("diarize", "true");
  form.append("tag_audio_events", "false");
  form.append("file", new Blob([new Uint8Array(audio)], { type: "audio/mpeg" }), name);
  const r = await fetch("https://api.elevenlabs.io/v1/speech-to-text", { method: "POST", headers: { "xi-api-key": key }, body: form });
  if (!r.ok) throw new Error(`scribe ${r.status} ${(await r.text()).slice(0, 200)}`);
  const j = (await r.json()) as { text?: string; language_code?: string; words?: { text: string; type?: string; speaker_id?: string }[] };
  // speaker turns: «S1: …» / «S2: …»
  const turns: string[] = [];
  let cur = "", who = "";
  for (const w of j.words || []) {
    if (w.type === "spacing" ) { cur += w.text; continue; }
    if (w.type && w.type !== "word") continue;
    const s = (w.speaker_id || "").replace("speaker_", "S");
    if (s !== who) { if (cur.trim()) turns.push(`${who || "?"}: ${cur.trim()}`); cur = ""; who = s; }
    cur += w.text;
  }
  if (cur.trim()) turns.push(`${who || "?"}: ${cur.trim()}`);
  return `[${j.language_code || "?"}] ${turns.length ? turns.join("\n") : j.text || ""}`.slice(0, 20000);
}

const REVIEW = `You review a phone call of a DEESSE Studio administrator (dance / pole / stretching / Reformer Pilates studio in Tallinn) for the owner.
The transcript is automatic (speakers S0/S1, Estonian or Russian, may be garbled). Answer in RUSSIAN, short, exactly these lines:
Тема: <what the caller wanted, 1 line>
Итог: <what was agreed / booked / sold, or nothing>
Продажа: <was there a chance to sell (trial, plan, course, party, personal) and was it used: «использован» / «упущен: …» / «не было»>
Хорошо: <1 short line, or «—»>
Улучшить: <1-2 concrete points for the admin, or «—»>
Для Дейси: <a question / answer pattern Deisi should learn from this call, or «—»>
Обещание: <what the STUDIO promised a CLIENT (or a would-be client) to do later (call back, check and tell, send a link / invoice / info) and by when, in one line; «—» if nothing was promised, it was done in the call, or the other side is NOT a client (a supplier, partner, landlord, service company, trainer or other staff - that is the studio's own work, not a client promise)>
Never copy phone numbers, e-mails or health details.`;

/** owner 20.12 (call review: 21 calls with «перезвоню / уточню и сообщу», one kept nobody's word and the client asked for a refund):
 *  a promise from a FRESH call (< 36 h) becomes a card in the studio admins' «Нужен ответ» with the client's number (the studio adds her name) */
function callStartMs(meta: Record<string, string>): number {
  const m = String(meta["verbacdr.start_time"] || "").match(/^(\d{4})\.(\d{2})\.(\d{2}) (\d{2}):(\d{2})/);
  if (!m) return 0;
  const local = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  const tzh = Number(new Date(local).toLocaleString("en-GB", { timeZone: "Europe/Tallinn", hour: "2-digit", hour12: false })) - new Date(local).getUTCHours();
  return local - (((tzh % 24) + 24) % 24) * 3600e3;
}
async function promiseCard(rec: Rec) {
  const prom = (String(rec.review || "").match(/^Обещание:\s*(.+)$/m) || [])[1]?.trim() || "";
  if (!prom || /^[—–-]/.test(prom) || /^нет\b/i.test(prom)) return;
  // PM 28.12: an admin's call to a SUPPLIER (repeat order, discount) came as «Обещание клиенту» while the team already had it as a task
  const topic0 = (String(rec.review || "").match(/^Тема:\s*(.+)$/m) || [])[1] || "";
  if (/поставщик|арендодател|бухгалтер|подрядчик/i.test(topic0 + " " + prom)) { console.log("[elisa-calls] promise not to a client, no card", rec.base.slice(-30)); return; }
  const at = callStartMs(rec.meta || {});
  if (!at || Date.now() - at > 36 * 3600e3) return;
  const m = rec.meta || {};
  const ext = [m["verbacdr.source_caller_id"], m["verbacdr.destination_caller_id"]].find((x) => /^\+?\d{7,}$/.test(String(x || ""))) || "";
  const line = /^\d{3}$/.test(String(m["verbacdr.source_caller_id"] || "")) ? m["verbacdr.source_caller_id"] : String(m["verbacdr.destination_name"] || "").match(/(60\d)/)?.[1] || "";
  const when = new Date(at).toLocaleString("ru-RU", { timeZone: "Europe/Tallinn", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  const topic = (String(rec.review || "").match(/^Тема:\s*(.+)$/m) || [])[1] || "";
  const text = `🔁 Обещание клиенту из звонка ${when}${line ? " (линия " + line + ")" : ""}\nКто: ${ext.startsWith("+") ? ext : ext ? "+" + ext : "номер не определён"}\nТема: ${topic.slice(0, 200)}\nОбещали: ${prom.slice(0, 300)}\nСделать: выполнить обещание и ответить здесь «сделано».`;
  const res = await fetch("https://www.deessestudio.ee/_functions/phonestudio", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-voice-secret": process.env.STUDIO_PHONE_SECRET || "" },
    body: JSON.stringify({ tool: "admin_promise", text }),
  }).catch(() => null);
  console.log("[elisa-calls] promise card", rec.base.slice(-30), res?.status || "fail");
}

const AUTH_ERR = /\b40[13]\b|missing the permission|unauthori[sz]ed|invalid_api_key/i;
/** transcribe + review up to `max` calls per run (oldest first) */
export async function transcribeElisaCalls(max = 8) {
  if (!process.env.ELEVENLABS_API_KEY) { console.log("[elisa-calls] transcription off: ELEVENLABS_API_KEY not set"); return { done: 0 }; }
  const rows = await prisma.setting.findMany({ where: { key: { startsWith: "elisa_call:" } } });
  const todo = rows.map((r) => ({ key: r.key, rec: JSON.parse(r.value) as Rec }))
    // 18.12: a key without the speech_to_text permission marked all 191 calls as failed for good - errors of the KEY (401 / 403) are retried
    .filter((x) => x.rec.mp3 && !x.rec.transcript && (!x.rec.sttError || AUTH_ERR.test(x.rec.sttError)))
    .sort((a, b) => String(a.rec.at).localeCompare(String(b.rec.at))).slice(0, max);
  if (!todo.length) return { done: 0 };
  let done = 0;
  await withSftp(async (c) => {
    for (const t of todo) {
      try {
        const audio = (await c.get(t.rec.mp3!)) as Buffer;
        t.rec.transcript = await scribe(audio, t.rec.mp3!.split("/").pop() || "call.mp3");
        const res = await callClaude({ system: REVIEW, messages: [{ role: "user", content: t.rec.transcript.slice(0, 12000) }], model: "claude-sonnet-5-5", maxTokens: 700, temperature: 0 }).catch(() => null);
        t.rec.review = (res?.content || []).map((b) => ("text" in b ? b.text : "")).join("").trim() || undefined;
        await promiseCard(t.rec).catch((e) => console.error("[elisa-calls] promise card", e));
        done++;
      } catch (e) {
        const msg = String((e as Error).message || e).slice(0, 200);
        if (AUTH_ERR.test(msg)) {   // the key, not this call: stop the run, keep the call for the next one
          console.error("[elisa-calls] stt key refused (check the ELEVENLABS_API_KEY permission Speech to Text):", msg.slice(0, 160));
          break;
        }
        t.rec.sttError = msg;
        console.error("[elisa-calls] stt", t.rec.base, t.rec.sttError);
      }
      await prisma.setting.update({ where: { key: t.key }, data: { value: JSON.stringify(t.rec) } });
    }
  });
  console.log(`[elisa-calls] transcribed ${done} of ${todo.length}`);
  return { done };
}

/** for GET /api/inbox/calls */
export async function listElisaCalls(days: number, full: boolean) {
  const rows = await prisma.setting.findMany({ where: { key: { startsWith: "elisa_call:" } } });
  const since = Date.now() - days * 864e5;
  const recs = rows.map((r) => JSON.parse(r.value) as Rec).filter((r) => !r.at || +new Date(r.at) >= since).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const last = (await prisma.setting.findUnique({ where: { key: "elisa_calls_last" } }))?.value || "";
  return {
    last, total: recs.length, transcribed: recs.filter((r) => r.transcript).length, errors: recs.filter((r) => r.sttError).length,
    calls: recs.map((r) => ({ base: r.base, at: r.at, size: r.size, meta: full ? r.meta : undefined, review: r.review, transcript: full ? r.transcript : undefined, sttError: r.sttError })),
  };
}
