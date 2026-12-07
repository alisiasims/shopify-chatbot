/**
 * Meta App Review demo (owner 07.12: the 06.11 and 23.11 submissions were rejected because the screencast did not show the
 * whole flow). /inbox/meta shows, in English: login + permission grant, the Page and Instagram account, the Page's webhook
 * subscription, the webhook events arriving, and a reply sent from our app that then appears in Instagram / Messenger.
 * The event log keeps only the last 25 events of 24 h (time, object, Page / account id, event type, a 60-character snippet).
 */
import { prisma } from "@/lib/prisma";

const KEY = "meta_review_events";
export type ReviewEvent = { at: string; object: string; assetId: string; kind: string; from: string; text: string };

type Ev = { sender?: { id?: string }; message?: { text?: string; is_echo?: boolean; attachments?: unknown[] }; read?: unknown; delivery?: unknown; postback?: { title?: string }; reaction?: unknown };

export async function logReviewEvents(body: { object?: string; entry?: { id?: string; messaging?: Ev[]; changes?: { field?: string }[] }[] }) {
  const add: ReviewEvent[] = [];
  for (const e of body.entry ?? []) {
    for (const m of e.messaging ?? []) {
      const kind = m.message ? (m.message.is_echo ? "message_echo" : "message") : m.read ? "read" : m.delivery ? "delivery" : m.postback ? "postback" : m.reaction ? "reaction" : "other";
      const text = m.message?.text ?? (m.message?.attachments?.length ? "[attachment]" : m.postback?.title ?? "");
      add.push({ at: new Date().toISOString(), object: body.object ?? "?", assetId: e.id ?? "", kind, from: m.sender?.id ? `…${m.sender.id.slice(-4)}` : "", text: String(text).slice(0, 60) });
    }
    for (const c of e.changes ?? []) add.push({ at: new Date().toISOString(), object: body.object ?? "?", assetId: e.id ?? "", kind: `change:${c.field ?? "?"}`, from: "", text: "" });
  }
  if (!add.length) return;
  const old = await readReviewEvents();
  const day = Date.now() - 86400_000;
  const next = [...add.reverse(), ...old].filter((x) => Date.parse(x.at) > day).slice(0, 25);
  await prisma.setting.upsert({ where: { key: KEY }, update: { value: JSON.stringify(next) }, create: { key: KEY, value: JSON.stringify(next) } });
}

export async function readReviewEvents(): Promise<ReviewEvent[]> {
  const row = await prisma.setting.findUnique({ where: { key: KEY } }).catch(() => null);
  try {
    return row ? (JSON.parse(row.value) as ReviewEvent[]) : [];
  } catch {
    return [];
  }
}

export const PAGE_ID = () => process.env.META_PAGE_ID || "104400848423200";
export const WANT_FIELDS = ["messages", "messaging_postbacks", "message_echoes", "message_reads"];

export async function graph(path: string, init?: RequestInit) {
  const token = process.env.META_PAGE_TOKEN;
  if (!token) return { ok: false, status: 503, data: { error: { message: "META_PAGE_TOKEN is not set" } } as Record<string, unknown> };
  const sep = path.includes("?") ? "&" : "?";
  const res = await fetch(`https://graph.facebook.com/v21.0/${path}${sep}access_token=${encodeURIComponent(token)}`, init);
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, status: res.status, data };
}
