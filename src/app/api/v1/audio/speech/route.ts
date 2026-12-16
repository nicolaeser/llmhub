import { modelChain } from "@/lib/gateway/access/gate";
import { relaySpeech } from "@/lib/gateway/endpoints/speech";
import { gatewayRoute, screenModelRequest } from "@/lib/gateway/endpoints/pipeline";

export const maxDuration = 300;

export const POST = gatewayRoute(async (req) => {
  const { principal, model, body, clean } = await screenModelRequest(req);
  const aliases = modelChain(principal, model, clean);
  return relaySpeech({ req, principal, model, aliases, body, clean });
});
