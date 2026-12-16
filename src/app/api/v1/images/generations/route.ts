import { NextResponse } from "next/server";
import { usageFromUnknown } from "@/lib/gateway/billing/billing";
import { asRecord } from "@/lib/gateway/core";
import { allowModel, applyGuardrails, gateRequest, gateResponse, modelOf, modelChain } from "@/lib/gateway/access/gate";
import { streamMedia, wantsStream } from "@/lib/gateway/endpoints/media-stream";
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
    if (wantsStream(clean)) {
      return await streamMedia({
        req,
        principal,
        model,
        aliases,
        path: "/images/generations",
        body: clean,
        form: rawBody,
        operation: "image.generation",
        measure: (last) => measureImages("image.generation", clean, last),
      });
    }
    const usage = mediaMeter(principal, model, body, "image.generation");
    try {
      const hit = await forwardToModel(aliases, principal, "/images/generations", rawBody ? null : clean, {
        rawBody,
        contentType: rawBody ? undefined : contentType,
      });
      await usage.ok(hit, measureImages("image.generation", clean, hit.json), hit.json, usageFromUnknown(asRecord(hit.json)?.usage, hit.json));
      return NextResponse.json(hit.json);
    } catch (err) {
      await usage.fail(err);
      throw err;
    }
  } catch (err) {
    return gateResponse(err, req);
  }
}
