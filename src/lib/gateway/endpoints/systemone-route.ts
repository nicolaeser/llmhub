import "server-only";
import { NextResponse } from "next/server";
import { usageFromUnknown } from "@/lib/gateway/billing/billing";
import { asRecord } from "@/lib/gateway/core";
import { modelChain } from "@/lib/gateway/access/gate";
import { gatewayRoute, screenModelRequest, validRequest } from "@/lib/gateway/endpoints/pipeline";
import { meter } from "@/lib/gateway/billing/meter";
import { forwardToModel } from "@/lib/gateway/dispatch/upstream";
import { readSystemOneBody, systemOneEncoder, systemOneReply } from "@/lib/gateway/protocols/systemone";
import { systemOneHeaders } from "@/lib/gateway/protocols/systemone-headers";
import { outputScreen } from "@/lib/gateway/safety/guardrails";
import { restoreClientJson } from "@/lib/gateway/safety/restore-client";
import { systemOneRequestSchema } from "@/schemas/decisions";
import type { ScreenOptions } from "@/types/gateway";

const TYPESAFE_VALIDATION_STATUS = 422;

export function systemOneRoute(screen: ScreenOptions = {}) {
  return gatewayRoute(async (req) => {
    const files = new Map<string, File>();
    const { principal, model, clean, output } = await screenModelRequest(req, {
      ...screen,
      read: (request) => readSystemOneBody(request, files),
    });
    const aliases = modelChain(principal, model, clean);
    const { questions, assets } = validRequest(systemOneRequestSchema, clean, TYPESAFE_VALIDATION_STATUS);
    const encodeBody = systemOneEncoder(assets, files);
    const usage = meter(principal, model, clean);
    let hit;
    let tokens;
    let reply;
    try {
      hit = await forwardToModel(aliases, principal, "/systemone", clean, {
        headers: systemOneHeaders(req.headers),
        encodeBody,
        signal: req.signal,
      });
      tokens = usageFromUnknown(asRecord(hit.json)?.usage, hit.json);
      reply = systemOneReply(hit.json, questions, outputScreen(output, principal.trace));
    } catch (err) {
      await usage.fail(err, hit, tokens);
      throw err;
    }
    await usage.ok(hit, tokens, reply);
    return NextResponse.json(restoreClientJson(principal.trace, reply));
  });
}
