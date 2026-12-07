import { NextResponse } from "next/server";
import { gateRequest, gateResponse, modelOf, noteRequestedFallbacks, noteRequestedModel, readBody } from "@/lib/gateway/access/gate";
import { GateError } from "@/lib/gateway/errors";
import { parseRequest } from "@/lib/gateway/protocols/parse-request";
import { forwardModelCall, RERANK_PATH, rerankUsage } from "@/lib/rag/models";
import { rerankRequestSchema } from "@/schemas/rag";
import { canonicalBody } from "@/lib/gateway/routing/name-route";

export async function POST(req: Request) {
  try {
    const principal = await gateRequest(req);
    const raw = await readBody(req);
    noteRequestedModel(principal, raw);
    const body = await canonicalBody(raw);
    noteRequestedFallbacks(principal, raw, body);
    const parsed = parseRequest(rerankRequestSchema, body);
    if (!parsed.ok) throw new GateError(400, "invalid_request", parsed.message, { param: parsed.param });
    const hit = await forwardModelCall({
      principal,
      model: modelOf(body),
      chosenBy: "caller",
      path: RERANK_PATH,
      body,
      usage: rerankUsage,
    });
    return NextResponse.json(hit.json);
  } catch (err) {
    return gateResponse(err, req);
  }
}
