import { NextResponse } from "next/server";
import { usageFromUnknown } from "@/lib/gateway/billing/billing";
import { asRecord } from "@/lib/gateway/core";
import { allowModel, gateRequest, gateResponse, modelOf, modelChain } from "@/lib/gateway/access/gate";
import { readModelRequest } from "@/lib/gateway/endpoints/multipart";
import { forwardToModel } from "@/lib/gateway/dispatch/upstream";
import { measureTranscription } from "@/lib/gateway/media/audio-usage";
import { mediaMeter } from "@/lib/gateway/media/media-meter";
import { parseJsonOrNull } from "@/lib/utils/json";

const OPERATION = "audio.translation";

export async function POST(req: Request) {
  try {
    const principal = await gateRequest(req);
    const { body, rawBody, contentType } = await readModelRequest(req, principal);
    const model = modelOf(body);
    allowModel(principal, model);
    const aliases = modelChain(principal, model, {});
    const usage = mediaMeter(principal, model, body, OPERATION);
    try {
      const hit = await forwardToModel(aliases, principal, "/audio/translations", rawBody ? null : body, {
        rawBody,
        contentType: rawBody ? undefined : contentType,
        binary: true,
      });
      const text = new TextDecoder().decode(hit.raw);
      const json = parseJsonOrNull(text);
      const answer = json ?? text;
      await usage.ok(hit, measureTranscription(OPERATION, body, answer), answer, usageFromUnknown(asRecord(json)?.usage, json));
      return json === null
        ? new Response(text, { status: hit.status, headers: { "Content-Type": hit.contentType } })
        : NextResponse.json(json, { status: hit.status });
    } catch (err) {
      await usage.fail(err);
      throw err;
    }
  } catch (err) {
    return gateResponse(err, req);
  }
}
