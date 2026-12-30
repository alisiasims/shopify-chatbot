/** 31.12.2026: GmailApp (the bridge) breaks every 4-byte emoji: «������» for the client, raw source on iPhone. Letters leave without them. */
export function mailSafe(s: string, subject = false) {
  const src = String(s || "");
  const cut = (l: string) => {
    const c = l.replace(/[\u{10000}-\u{10FFFF}][\uFE0F\u200D]*/gu, "").replace(/[\uD800-\uDFFF]/g, "");
    return c === l ? l : c.replace(/[ \t]{2,}/g, " ").replace(/ +([,.!?;:)])/g, "$1").replace(/^ /, "").trimEnd();
  };
  const out = src.split("\n").map(cut).join("\n");
  return subject ? out.replace(/[\u2600-\u27BF\uFE0F\u200D]/g, "").trim() || "DEESSE" : out;
}
