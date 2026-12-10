import "server-only";
import { AuthError } from "@/lib/auth/errors";
import { requirePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import type { AuthenticatedSession } from "@/types/auth";

const DELEGATED_FACTORS: readonly AuthenticatedSession["secondFactor"][] = ["MANAGEMENT_KEY", "MCP_TOKEN", "EMBED_WIDGET"];

export async function requireChat(): Promise<AuthenticatedSession> {
  const session = await requirePermission(PERMISSIONS.CHAT_USE);
  if (DELEGATED_FACTORS.includes(session.secondFactor)) throw new AuthError("FORBIDDEN");
  return session;
}
