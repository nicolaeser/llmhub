import { NextResponse } from "next/server";
import { usageFromUnknown } from "@/lib/gateway/billing/billing";
import { asRecord } from "@/lib/gateway/core";
import {
  allowModel,
  applyGuardrails,
  gateRequest,
  gateResponse,
  modelOf,
  noteRequestedFallbacks,
  noteRequestedModel,
  readBody,
  modelChain,
} from "@/lib/gateway/access/gate";
import { meter } from "@/lib/gateway/billing/meter";
import { forwardToModel } from "@/lib/gateway/dispatch/upstream";
import { storeVideo } from "@/lib/gateway/endpoints/videos";
import { idempotent, jsonFingerprint } from "@/lib/gateway/storage/idempotency";
import { canonicalBody } from "@/lib/gateway/routing/name-route";

export const maxDuration = 300;

export async function POST(req: Request) {
  try {
    const principal = await gateRequest(req);
    const raw = await readBody(req);
    noteRequestedModel(principal, raw);
    const body = await canonicalBody(raw);
    noteRequestedFallbacks(principal, raw, body);
    return await idempotent({ req, principal, fingerprint: () => jsonFingerprint(req, body) }, async () => {
      const model = modelOf(body);
      allowModel(principal, model);
      const { body: clean } = await applyGuardrails(body, principal);
      const aliases = modelChain(principal, model, clean);
      const usage = meter(principal, model, body);
      try {
        const hit = await forwardToModel(aliases, principal, "/videos", clean);
        await usage.ok(hit, usageFromUnknown(asRecord(hit.json)?.usage, hit.json));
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
