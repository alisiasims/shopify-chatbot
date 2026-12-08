"use client";
/* eslint-disable @typescript-eslint/no-explicit-any */
import Script from "next/script";
import { useCallback, useEffect, useState } from "react";

declare global {
  interface Window { FB?: any; fbAsyncInit?: () => void }
}

type Status = {
  page: { id?: string; name?: string; error?: string };
  instagram: { id?: string; username?: string } | null;
  subscription: { subscribed: boolean; fields: string[]; want: string[] };
  events: { at: string; object: string; assetId: string; kind: string; from: string; text: string }[];
  conversations: { id: string; channel: string; name: string; updatedAt: string; messages: { role: string; text: string; at: string }[] }[];
};

const SCOPES = ["pages_show_list", "pages_manage_metadata", "pages_messaging", "pages_read_engagement", "instagram_basic", "instagram_manage_messages", "business_management"];

function Step({ n, title, caption, children }: { n: number; title: string; caption: string; children: React.ReactNode }) {
  return (
    <section className="rounded-2xl border border-[#e7e1d8] bg-white p-5 shadow-sm">
      <div className="flex items-baseline gap-3">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#080808] text-sm font-semibold text-white">{n}</span>
        <h2 className="text-lg font-semibold">{title}</h2>
      </div>
      <p className="mt-3 rounded-lg bg-[#fff7e6] px-3 py-2 text-base font-medium text-[#3b3426]">{caption}</p>
      <div className="mt-4">{children}</div>
    </section>
  );
}

const btn = "rounded-lg bg-[#1877f2] px-4 py-2 text-sm font-semibold text-white hover:bg-[#166fe0] disabled:opacity-50";
const btnDark = "rounded-lg bg-[#080808] px-4 py-2 text-sm font-semibold text-white hover:bg-black disabled:opacity-50";

export function MetaReview({ appId, configId }: { appId: string; configId: string }) {
  const [sdk, setSdk] = useState(false);
  const [user, setUser] = useState<{ name?: string; granted: string[] } | null>(null);
  const [pages, setPages] = useState<{ id: string; name: string; instagram_business_account?: { id: string; username?: string } }[]>([]);
  const [chosen, setChosen] = useState<string>("");
  const [status, setStatus] = useState<Status | null>(null);
  const [conv, setConv] = useState<string>("");
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await fetch("/api/inbox/meta", { cache: "no-store" });
    if (res.ok) setStatus(await res.json());
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [load]);
  useEffect(() => {
    if (!conv && status?.conversations[0]) setConv(status.conversations[0].id);
  }, [status, conv]);

  useEffect(() => {
    window.fbAsyncInit = () => {
      window.FB.init({ appId, version: "v21.0", xfbml: false, cookie: false });
      setSdk(true);
    };
    if (window.FB) window.fbAsyncInit();
  }, [appId]);

  const login = () => {
    const opts = configId ? { config_id: configId, response_type: "token", override_default_response_type: true } : { scope: SCOPES.join(","), return_scopes: true, auth_type: "rerequest" };
    window.FB.login((r: any) => {
      if (!r.authResponse) return setNote("Login was cancelled.");
      window.FB.api("/me", { fields: "name" }, (me: any) => {
        window.FB.api("/me/permissions", (p: any) => {
          setUser({ name: me?.name, granted: (p?.data ?? []).filter((x: any) => x.status === "granted").map((x: any) => x.permission) });
        });
      });
      window.FB.api("/me/accounts", { fields: "id,name,instagram_business_account{id,username}" }, (a: any) => {
        const list = a?.data ?? [];
        setPages(list);
        const ours = list.find((x: any) => x.id === status?.page?.id) ?? list[0];
        if (ours) setChosen(ours.id);
      });
    }, opts);
  };

  const subscribe = async () => {
    setBusy(true);
    const r = await fetch("/api/inbox/meta", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "subscribe" }) });
    setNote(r.ok ? "The Page is subscribed to the webhook fields above." : "Subscription failed - see the server log.");
    setBusy(false);
    load();
  };

  const send = async () => {
    if (!text.trim() || !conv) return;
    setBusy(true);
    const r = await fetch("/api/inbox/meta", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "send", sessionId: conv, text }) });
    setNote(r.ok ? "Sent. Open the Instagram / Messenger app: the same message is in the conversation." : "Sending failed.");
    if (r.ok) setText("");
    setBusy(false);
    load();
  };

  const c = status?.conversations.find((x) => x.id === conv);
  const chosenPage = pages.find((p) => p.id === chosen);

  return (
    <div lang="en" className="min-h-dvh bg-[#f7f4ef] text-[#080808]" style={{ fontFamily: "Montserrat, Helvetica, Arial, sans-serif" }}>
      <Script src="https://connect.facebook.net/en_US/sdk.js" strategy="afterInteractive" crossOrigin="anonymous" />
      <header className="flex items-center justify-between bg-[#080808] px-5 py-4 text-white">
        <span className="text-xl font-semibold tracking-[0.35em]">DEESSE</span>
        <span className="text-xs text-white/70">Customer messaging · Instagram &amp; Messenger</span>
      </header>
      <main className="mx-auto grid max-w-3xl gap-4 px-4 py-6">
        <p className="text-sm text-[#6f6a60]">
          DEESSE (deesse.ee) answers customer questions in Instagram Direct and Facebook Messenger with its assistant &quot;Deisi&quot;. Our team
          sees every conversation here and can answer by hand. The app runs server-to-server with the Page access token of our own Page
          &quot;{status?.page?.name ?? "Deesse style"}&quot;; the login below shows how the business connects its Page and Instagram account.
        </p>

        <Step n={1} title="Log in with Facebook and grant access" caption="The business owner logs in with Meta and grants the permissions the app needs to read and answer the Page's and Instagram account's messages.">
          <button className={btn} onClick={login} disabled={!sdk}>{sdk ? "Continue with Facebook" : "Loading Facebook…"}</button>
          {user && (
            <div className="mt-3 text-sm">
              <p>Logged in as <b>{user.name}</b>. Granted permissions:</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {SCOPES.map((s) => (
                  <span key={s} className={`rounded-full px-2 py-1 text-xs ${user.granted.includes(s) ? "bg-[#e3f4e5] text-[#17692a]" : "bg-[#f3e3e3] text-[#8a1f1f]"}`}>{user.granted.includes(s) ? "✓" : "✗"} {s}</span>
                ))}
              </div>
            </div>
          )}
        </Step>

        <Step n={2} title="Choose the Facebook Page and Instagram account" caption="pages_show_list lists the Pages the person manages; instagram_basic reads the Instagram professional account connected to the chosen Page.">
          {pages.length ? (
            <div className="grid gap-2">
              {pages.map((p) => (
                <label key={p.id} className={`flex cursor-pointer items-center gap-3 rounded-xl border p-3 text-sm ${chosen === p.id ? "border-[#1877f2] bg-[#eef4ff]" : "border-[#e7e1d8]"}`}>
                  <input type="radio" name="page" checked={chosen === p.id} onChange={() => setChosen(p.id)} />
                  <span><b>{p.name}</b> · Page {p.id}{p.instagram_business_account ? <> · Instagram <b>@{p.instagram_business_account.username ?? p.instagram_business_account.id}</b></> : " · no Instagram account"}</span>
                </label>
              ))}
            </div>
          ) : (
            <p className="text-sm text-[#6f6a60]">Log in first (step 1).</p>
          )}
          <p className="mt-3 text-xs text-[#6f6a60]">
            Connected on our server: Page <b>{status?.page?.name ?? "…"}</b> ({status?.page?.id ?? "…"}), Instagram <b>@{status?.instagram?.username ?? "…"}</b>
            {chosenPage && chosenPage.id === status?.page?.id ? " - the same Page you chose." : ""}
          </p>
        </Step>

        <Step n={3} title="Subscribe the Page to webhook events" caption="pages_manage_metadata lets the app subscribe the Page, so Meta sends new Instagram and Messenger messages to our webhook https://…/api/meta.">
          <p className="text-sm">
            Status: {status?.subscription.subscribed ? <b className="text-[#17692a]">subscribed</b> : <b className="text-[#8a1f1f]">not subscribed</b>}
            {status?.subscription.fields.length ? <> · fields: {status.subscription.fields.join(", ")}</> : null}
          </p>
          <button className={`${btnDark} mt-3`} onClick={subscribe} disabled={busy}>Subscribe Page to webhooks</button>
        </Step>

        <Step n={4} title="Webhook events arriving (live)" caption="Send a message to the Page or to the Instagram account from another account: the event appears here within seconds, for the same Page / account id as above.">
          <div className="max-h-64 overflow-auto rounded-xl border border-[#e7e1d8]">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#f3efe8]"><tr><th className="p-2">Time</th><th className="p-2">Object</th><th className="p-2">Page / account</th><th className="p-2">Event</th><th className="p-2">Text</th></tr></thead>
              <tbody>
                {(status?.events ?? []).map((e, i) => (
                  <tr key={i} className="border-t border-[#efe9e0]">
                    <td className="p-2 whitespace-nowrap">{new Date(e.at).toLocaleTimeString("en-GB")}</td>
                    <td className="p-2">{e.object}</td>
                    <td className="p-2">{e.assetId}</td>
                    <td className="p-2">{e.kind}</td>
                    <td className="p-2">{e.text}</td>
                  </tr>
                ))}
                {!status?.events.length && <tr><td className="p-3 text-[#6f6a60]" colSpan={5}>No events in the last 24 hours yet.</td></tr>}
              </tbody>
            </table>
          </div>
        </Step>

        <Step n={5} title="Read the conversation and reply from the app" caption="pages_messaging / instagram_manage_messages: the team reads the customer's message and sends a reply from this app; it is delivered to the customer in Instagram or Messenger.">
          <div className="flex flex-wrap gap-2">
            {(status?.conversations ?? []).map((x) => (
              <button key={x.id} onClick={() => setConv(x.id)} className={`rounded-full border px-3 py-1 text-xs ${conv === x.id ? "border-[#080808] bg-[#080808] text-white" : "border-[#e7e1d8] bg-white"}`}>
                {x.channel === "instagram" ? "Instagram" : "Messenger"} · {x.name}
              </button>
            ))}
          </div>
          {c && (
            <div className="mt-3 grid gap-2 rounded-xl bg-[#f7f4ef] p-3">
              {c.messages.map((m, i) => (
                <div key={i} className={`max-w-[85%] rounded-xl px-3 py-2 text-sm ${m.role === "user" ? "bg-white" : "ml-auto bg-[#080808] text-white"}`}>
                  <p className="text-[10px] opacity-60">{m.role === "user" ? "Customer" : "DEESSE"} · {new Date(m.at).toLocaleString("en-GB")}</p>
                  <p className="whitespace-pre-wrap">{m.text}</p>
                </div>
              ))}
            </div>
          )}
          <div className="mt-3 flex gap-2">
            <input className="min-w-0 flex-1 rounded-lg border border-[#d8d0c4] px-3 py-2 text-sm" placeholder="Type a reply…" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && send()} />
            <button className={btn} onClick={send} disabled={busy || !conv}>Send</button>
          </div>
        </Step>
        {note && <p className="rounded-xl bg-[#fff8e5] p-3 text-sm">{note}</p>}
      </main>
    </div>
  );
}
