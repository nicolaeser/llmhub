import { NextResponse } from "next/server";
import { usageFromUnknown } from "@/lib/gateway/billing/billing";
import { asRecord } from "@/lib/gateway/core";
import { allowModel, applyGuardrails, gateRequest, gateResponse, modelOf, modelChain } from "@/lib/gateway/access/gate";
import { forwardToModel } from "@/lib/gateway/dispatch/upstream";
import { listVideos, readVideoRequest, storeVideo, videoForm, videoMeasure } from "@/lib/gateway/endpoints/videos";
import { mediaMeter } from "@/lib/gateway/media/media-meter";
import { idempotent } from "@/lib/gateway/storage/idempotency";

export const maxDuration = 300;

const OPERATION = "video.generation";

export async function GET(req: Request) {
  try {
    const principal = await gateRequest(req);
    return NextResponse.json(await listVideos(principal, new URL(req.url).searchParams));
  } catch (err) {
    return gateResponse(err, req);
  }
}

export async function POST(req: Request) {
  try {
    const principal = await gateRequest(req);
    const { body, form, uploads, fingerprint } = await readVideoRequest(req, principal);
    return await idempotent({ req, principal, fingerprint }, async () => {
      const model = modelOf(body);
      allowModel(principal, model);
      const { body: clean } = await applyGuardrails(body, principal);
      const aliases = modelChain(principal, model, clean);
      const usage = mediaMeter(principal, model, body, OPERATION);
      try {
        const hit = await forwardToModel(
          aliases,
          principal,
          "/videos",
          form ? null : clean,
          form ? { rawBody: videoForm(clean, uploads) } : undefined,
        );
        await usage.ok(hit, videoMeasure(OPERATION, clean, hit), hit.json, usageFromUnknown(asRecord(hit.json)?.usage, hit.json));
        return NextResponse.json(await storeVideo(principal, model, hit.json));
      } catch (err) {
        await usage.fail(err);
        throw err;
      }
    });
  } catch (err) {
    return gateResponse(err, req);
  }
}
