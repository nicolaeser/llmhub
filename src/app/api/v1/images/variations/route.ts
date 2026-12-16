import { NextResponse } from "next/server";
import { usageFromUnknown } from "@/lib/gateway/billing/billing";
import { asRecord } from "@/lib/gateway/core";
import { allowModel, applyGuardrails, gateRequest, gateResponse, modelOf, modelChain } from "@/lib/gateway/access/gate";
import { measureImages } from "@/lib/gateway/media/image-usage";
import { mediaMeter } from "@/lib/gateway/media/media-meter";
import { readModelRequest } from "@/lib/gateway/endpoints/multipart";
import { forwardToModel } from "@/lib/gateway/dispatch/upstream";

export const maxDuration = 300;

export async function POST(req: Request) {
  try {
    const principal = await gateRequest(req);
    const { body, rawBody, contentType } = await readModelRequest(req, principal);
    const model = modelOf(body);
    allowModel(principal, model);
    const clean = rawBody ? body : (await applyGuardrails(body, principal)).body;
    const aliases = modelChain(principal, model, clean);
    const usage = mediaMeter(principal, model, body, "image.variation");
    try {
      const hit = await forwardToModel(aliases, principal, "/images/variations", rawBody ? null : clean, {
        rawBody,
        contentType: rawBody ? undefined : contentType,
      });
      await usage.ok(hit, measureImages("image.variation", clean, hit.json), hit.json, usageFromUnknown(asRecord(hit.json)?.usage, hit.json));
      return NextResponse.json(hit.json);
    } catch (err) {
      await usage.fail(err);
      throw err;
    }
  } catch (err) {
    return gateResponse(err, req);
  }
}
