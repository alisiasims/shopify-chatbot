import type { Metadata } from "next";
import { MetaReview } from "./review";

export const metadata: Metadata = { title: "DEESSE · Instagram & Messenger connection", robots: { index: false } };
export const dynamic = "force-dynamic";

export default function MetaReviewPage() {
  return <MetaReview appId={process.env.META_APP_ID || "1640472837550030"} configId={process.env.META_LOGIN_CONFIG_ID || ""} />;
}
