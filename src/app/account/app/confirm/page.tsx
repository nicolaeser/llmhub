import { redirect } from "next/navigation";
import { loadAppConfirmation } from "@/lib/app-api/authorization";
import AppConfirmCard from "./_components/app-confirm-card";

export const dynamic = "force-dynamic";

export default async function AppConfirmPage({ searchParams }: { searchParams: Promise<{ problem?: string }> }) {
  const { problem } = await searchParams;
  const confirmation = await loadAppConfirmation(problem);
  if (confirmation.kind === "redirect") redirect(confirmation.to);
  return <AppConfirmCard confirmation={confirmation} />;
}
