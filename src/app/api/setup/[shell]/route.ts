import { NextResponse, type NextRequest } from "next/server";
import { clientBucket, clientIp } from "@/lib/http/client-ip";
import { problemFromError, problemResponse } from "@/lib/http/problem";
import { allowRequest } from "@/lib/rate-limit/window";
import { isSetupShell, isSetupTicket } from "@/lib/tool-setup/manifest";
import { renderSetupScript } from "@/lib/tool-setup/scripts";
import { consumeSetupTicket } from "@/lib/tool-setup/tickets";

export const dynamic = "force-dynamic";

const SETUP_RATE_LIMIT = 30;
const SETUP_RATE_WINDOW_MS = 60_000;

function extractBearer(req: Request): string {
  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1]! : "";
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ shell: string }> },
): Promise<NextResponse> {
  const token = extractBearer(req);
  if (!token || !isSetupTicket(token)) {
    return problemResponse(req, "SETUP_TICKET_INVALID", {
      headers: { "cache-control": "no-store" },
    });
  }

  const { shell } = await context.params;
  if (!isSetupShell(shell)) {
    return problemResponse(req, "INVALID_PARAMETER", {
      headers: { "cache-control": "no-store" },
    });
  }

  const bucket = clientBucket(clientIp(req.headers));
  const allowed = await allowRequest(`setup-ticket:${bucket}`, SETUP_RATE_LIMIT, SETUP_RATE_WINDOW_MS);
  if (!allowed) {
    return problemResponse(req, "RATE_LIMITED", {
      headers: { "cache-control": "no-store" },
    });
  }

  try {
    const plan = await consumeSetupTicket(token);
    const script = renderSetupScript(plan, shell);
    return new NextResponse(script, {
      status: 200,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      },
    });
  } catch (err) {
    const res = problemFromError(req, err);
    res.headers.set("cache-control", "no-store");
    return res;
  }
}
