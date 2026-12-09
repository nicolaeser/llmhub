import { readJSON } from "@/lib/http/api";
import { registerClient } from "@/lib/oauth/clients";
import { MAX_REQUEST_BYTES } from "@/lib/oauth/constants";
import { OAuthError, oauthErrorResponse, oauthJson, preflight, requestClientKey } from "@/lib/oauth/http";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  try {
    let body: unknown;
    try {
      body = await readJSON(req, MAX_REQUEST_BYTES);
    } catch (err) {
      if (err instanceof SyntaxError) throw new OAuthError("invalid_client_metadata", "request body must be valid JSON");
      throw err;
    }
    return oauthJson(await registerClient(body, requestClientKey(req)), 201);
  } catch (err) {
    return oauthErrorResponse(err);
  }
}

export const OPTIONS = preflight;
