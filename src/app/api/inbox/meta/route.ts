import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { sendMeta } from "@/lib/shop/meta";
import { graph, PAGE_ID, readReviewEvents, WANT_FIELDS } from "@/lib/shop/metaReview";

export const dynamic = "force-dynamic";

/** Meta App Review demo data (protected by the inbox login, see middleware). */
export async function GET() {
  const pageId = PAGE_ID();
  const igId = process.env.META_IG_ID || (await prisma.setting.findUnique({ where: { key: "ig_account_id" } }))?.value || "";
  const appId = process.env.META_APP_ID || "1640472837550030";
  const [page, subs, ig] = await Promise.all([
    graph(`${pageId}?fields=id,name,instagram_business_account{id,username}`),
    graph(`${pageId}/subscribed_apps`),
    igId ? graph(`${igId}?fields=id,username`) : Promise.resolve(null),
  ]);
  const app = ((subs.data.data as { id?: string; name?: string; subscribed_fields?: string[] }[] | undefined) ?? []).find((a) => a.id === appId);
  const sessions = await prisma.chatSession.findMany({
    where: { channel: { in: ["instagram", "messenger"] }, updatedAt: { gte: new Date(Date.now() - 2 * 3600_000) } }, // only fresh (test) conversations - no real client chats on the review screen
    orderBy: { updatedAt: "desc" },
    take: 8,
    include: { messages: { orderBy: { createdAt: "desc" }, take: 6, select: { role: true, content: true, createdAt: true } } },
  });
  return NextResponse.json({
    page: page.ok ? page.data : { error: (page.data.error as { message?: string })?.message },
    instagram: ig?.ok ? ig.data : (page.data.instagram_business_account ?? null),
    subscription: { subscribed: Boolean(app), fields: app?.subscribed_fields ?? [], want: WANT_FIELDS },
    events: await readReviewEvents(),
    conversations: sessions.map((s) => ({
      id: s.id,
      channel: s.channel,
      name: s.customerName || s.title,
      updatedAt: s.updatedAt,
      messages: s.messages.reverse().map((m) => ({ role: m.role, text: m.content.slice(0, 400), at: m.createdAt })),
    })),
  });
}

export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as { action?: string; sessionId?: string; text?: string };
  if (body.action === "subscribe") {
    const res = await graph(`${PAGE_ID()}/subscribed_apps?subscribed_fields=${WANT_FIELDS.join(",")}`, { method: "POST" });
    return NextResponse.json({ ok: res.ok, result: res.data }, { status: res.ok ? 200 : 502 });
  }
  if (body.action === "send") {
    const text = String(body.text || "").trim().slice(0, 2000);
    const s = body.sessionId ? await prisma.chatSession.findUnique({ where: { id: body.sessionId } }) : null;
    if (!s || !["instagram", "messenger"].includes(s.channel) || !s.externalId || !text) return NextResponse.json({ ok: false, error: "conversation or text missing" }, { status: 400 });
    const ok = await sendMeta(s.externalId, text);
    if (ok) await prisma.message.create({ data: { sessionId: s.id, role: "assistant", content: text, meta: { engine: "team", via: "meta-review-demo" } } });
    return NextResponse.json({ ok }, { status: ok ? 200 : 502 });
  }
  return NextResponse.json({ ok: false, error: "unknown action" }, { status: 400 });
}
