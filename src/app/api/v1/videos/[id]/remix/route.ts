import { NextResponse } from "next/server";
import { usageFromUnknown } from "@/lib/gateway/billing/billing";
import { asRecord } from "@/lib/gateway/core";
import { allowModel, applyGuardrails, gateRequest, gateResponse, readBody } from "@/lib/gateway/access/gate";
import { forwardToModel } from "@/lib/gateway/dispatch/upstream";
import { storedVideoJson, storeVideo, videoMeasure, videoRecord } from "@/lib/gateway/endpoints/videos";
import { mediaMeter } from "@/lib/gateway/media/media-meter";

export const maxDuration = 300;

const OPERATION = "video.remix";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const principal = await gateRequest(req);
    const { id } = await ctx.params;
    const { object, model, upstreamId } = await videoRecord(principal, id);
    allowModel(principal, model);
    const { body: clean } = await applyGuardrails(await readBody(req), principal);
    const usage = mediaMeter(principal, model, clean, OPERATION);
    try {
      const hit = await forwardToModel([model], principal, `/videos/${upstreamId}/remix`, clean);
      const source = storedVideoJson(object.payload);
      const measured = { seconds: source.seconds, size: source.size, ...clean };
      await usage.ok(hit, videoMeasure(OPERATION, measured, hit), hit.json, usageFromUnknown(asRecord(hit.json)?.usage, hit.json));
      return NextResponse.json(await storeVideo(principal, model, hit.json));
    } catch (err) {
      await usage.fail(err);
      throw err;
    }
  } catch (err) {
    return gateResponse(err, req);
  }
}
