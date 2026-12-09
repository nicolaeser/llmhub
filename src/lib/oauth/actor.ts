import "server-only";
import { requireActor } from "@/lib/auth/guards";
import { AuthError } from "@/lib/auth/errors";
import type { AuthenticatedSession } from "@/types/auth";

export async function requireConsoleUser(): Promise<AuthenticatedSession> {
  const session = await requireActor();
  if (
    session.secondFactor === "MANAGEMENT_KEY" ||
    session.secondFactor === "MCP_TOKEN" ||
    session.secondFactor === "EMBED_WIDGET"
  ) {
    throw new AuthError("FORBIDDEN");
  }
  return session;
}
