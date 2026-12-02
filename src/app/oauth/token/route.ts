import { oauthErrorResponse, oauthJson, preflight, readParams, requestClientKey } from "@/lib/oauth/http";
import { tokenEndpoint } from "@/lib/oauth/token";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  try {
    return oauthJson(await tokenEndpoint(req, await readParams(req), requestClientKey(req)));
  } catch (err) {
    return oauthErrorResponse(err);
  }
}

export const OPTIONS = preflight;
