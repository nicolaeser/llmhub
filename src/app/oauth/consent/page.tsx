import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { requireAuth } from "@/lib/auth/guards";
import { consentFailure, loadConsent } from "@/lib/oauth/authorize";
import ConsentScreen from "./_components/consent-screen";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("OAuthApps.consent");
  return { title: t("metaTitle"), robots: { index: false, follow: false }, referrer: "no-referrer" };
}

export default async function ConsentPage({ searchParams }: { searchParams: Promise<{ request?: string | string[] }> }) {
  await requireAuth();
  const { request } = await searchParams;
  const handle = typeof request === "string" ? request : "";
  const result = await loadConsent({ request: handle }).then(
    (view) => ({ view, error: null }),
    (err: unknown) => ({ view: null, error: consentFailure(err) }),
  );
  return <ConsentScreen view={result.view} error={result.error} />;
}
