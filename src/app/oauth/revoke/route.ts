import { oauthErrorResponse, oauthJson, preflight, readParams, requestClientKey } from "@/lib/oauth/http";
import { revocationEndpoint } from "@/lib/oauth/token";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  try {
    await revocationEndpoint(req, await readParams(req), requestClientKey(req));
    return oauthJson({});
  } catch (err) {
    return oauthErrorResponse(err);
  }
}

export const OPTIONS = preflight;
