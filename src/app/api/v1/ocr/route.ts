import { NextResponse } from "next/server";
import { usageFromUnknown } from "@/lib/gateway/billing/billing";
import { asRecord } from "@/lib/gateway/core";
import {
  allowModel,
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
import { canonicalBody } from "@/lib/gateway/routing/name-route";

export async function POST(req: Request) {
  try {
    const principal = await gateRequest(req);
    const raw = await readBody(req);
    noteRequestedModel(principal, raw);
    const body = await canonicalBody(raw);
    noteRequestedFallbacks(principal, raw, body);
    const model = modelOf(body);
    allowModel(principal, model);
    const aliases = modelChain(principal, model, body);
    const usage = meter(principal, model, body);
    try {
      const hit = await forwardToModel(aliases, principal, "/ocr", body);
      await usage.ok(hit, usageFromUnknown(asRecord(hit.json)?.usage, hit.json));
      return NextResponse.json(hit.json);
    } catch (err) {
      await usage.fail(err);
      throw err;
    }
  } catch (err) {
    return gateResponse(err, req);
  }
}
