import { API_KEY, gateway, gatewayRequest, groupRow, resetGateway, setKeyOverride, virtualKeyRow } from "./support/gateway-harness";
import { recordedDb } from "./support/recorded-db";
import assert from "node:assert/strict";
import { test, beforeEach } from "bun:test";
import { spyDuringTest } from "./support/test-spies";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { POST } from "@/app/api/v1/systemone/route";
import { seal } from "@/lib/crypto";

const path = "/api/v1/systemone";
const request = {
  model: "triage",
  state: { ticket: "Charged twice" },
  questions: { billing: { type: "noul", instructions: "Is this about billing?" } },
};

function decisionRoute(alias: string, kind: string, model: string) {
  const group = groupRow(alias);
  const provider = {
    id: `provider-${kind}`,
    kind,
    enabled: true,
    assignments: [],
    baseUrl: "",
    apiKey: seal(`${kind}-credential`),
  };
  const route = { ...group.deployments[0], kind, baseUrl: "", model, providerId: provider.id, provider };
  gateway.groups.set(alias, { ...group, deployments: [route] });
}

beforeEach(() => {
  resetGateway();
  decisionRoute("triage", "typesafe", "jev-latest");
  decisionRoute("routing", "openrouter", "cloudflare/clef-flash");
});

test("System One uses the TypeSafe deployment key, masks nested state and meters the Jev answer", async () => {
  gateway.key = virtualKeyRow({ allowedEndpoints: ["systemone"], models: ["triage"] });
  setKeyOverride({
    pii: { enabled: true, mode: "mask", output: false, entities: ["EMAIL_ADDRESS"], detector: "patterns", failure: "patterns" },
  });
  const decision = {
    model: "jev-1.14",
    answers: { billing: { type: "noul", noul: 0.97 } },
    usage: { input_tokens: 120, output_tokens: 0 },
  };
  gateway.reply = () => Response.json(decision);
  const body = { ...request, state: { contact: ["customer@example.org"] } };
  const res = await POST(gatewayRequest(path, body, { cookie: "session=private", "x-api-key": "client-only" }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), decision);
  assert.equal(gateway.upstream.length, 1);
  const [call] = gateway.upstream;
  assert.equal(call.url, "https://api.typesafe.ai/v1/systemone");
  assert.equal(call.headers.authorization, "Bearer typesafe-credential");
  assert.equal(call.headers.cookie, undefined);
  assert.equal(call.headers["x-api-key"], undefined);
  assert.deepEqual(call.body, { ...request, model: "jev-latest", state: { contact: ["[EMAIL_ADDRESS]"] } });
  const logs = recordedDb.called("RequestLog", "create");
  assert.equal(logs.length, 1);
  assert.partialDeepStrictEqual(logs[0].data, {
    endpoint: path,
    model: "triage",
    upstreamModel: "jev-latest",
    promptTokens: 120,
    completionTokens: 0,
    piiInput: ["EMAIL_ADDRESS"],
    outcome: "ok",
  });
});

test("System One preserves decision fields and provider extensions for non-Jev models on OpenRouter", async () => {
  const body = {
    model: "routing",
    state: [{ ticket: "Card declined" }],
    questions: {
      team: { type: "choice", instructions: "Route to a team", criteria: { sales: "Orders", support: "Troubleshooting" } },
      urgency: { type: "score", instructions: "How urgent?", criteria: ["Normal", "High"] },
      review: { type: "noul", instructions: "Needs review?" },
    },
    provider: { allow_fallbacks: false, sort: "price" },
  };
  const decision = {
    id: "decision-1",
    model: "cloudflare/clef-flash",
    provider: "Cloudflare",
    answers: {
      team: { type: "choice", choice: "support", probabilities: { sales: 0.1, support: 0.9 } },
      urgency: { type: "score", score: 0.8, confidence: 0.95, legend: { 0: "Normal", 1: "High" } },
      review: { type: "refusal" },
    },
    usage: { input_tokens: 100, output_tokens: 15, input_tokens_details: { cached_tokens: 10 }, cost: 0.0001 },
  };
  gateway.reply = () => Response.json(decision);
  const res = await POST(gatewayRequest(path, { ...body, fallbacks: ["triage"] }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), decision);
  const [call] = gateway.upstream;
  assert.equal(call.url, "https://openrouter.ai/api/v1/systemone");
  assert.equal(call.headers.authorization, "Bearer openrouter-credential");
  assert.partialDeepStrictEqual(recordedDb.called("RequestLog", "create")[0].data, {
    model: "routing",
    promptTokens: 100,
    completionTokens: 15,
    cacheReadTokens: 10,
    cost: "0.0001",
  });
  assert.deepEqual(call.body, { ...body, model: decision.model });
});

test("System One gates the endpoint, model and all requested fallbacks before dispatch", async () => {
  assert.equal((await POST(gatewayRequest(path, request, { authorization: "" }))).status, 401);
  assert.equal((await POST(gatewayRequest(path, { ...request, model: "unknown" }))).status, 404);
  gateway.key = virtualKeyRow({ allowedEndpoints: ["chat"] });
  assert.equal((await POST(gatewayRequest(path, request))).status, 403);
  gateway.key = virtualKeyRow({ models: ["triage"] });
  assert.equal((await POST(gatewayRequest(path, { ...request, model: "routing" }))).status, 403);
  assert.equal((await POST(gatewayRequest(path, { ...request, fallbacks: [{ model: "routing" }] }))).status, 403);
  assert.deepEqual(gateway.upstream, []);
});

test("System One surfaces upstream validation errors and records a failed request", async () => {
  gateway.reply = () => Response.json({ detail: "Unavailable question type" }, { status: 422 });
  const res = await POST(gatewayRequest(path, request));
  assert.equal(res.status, 422);
  assert.partialDeepStrictEqual(await res.json(), { error: { message: "Unavailable question type" } });
  assert.partialDeepStrictEqual(recordedDb.called("RequestLog", "create")[0].data, { status: 422, outcome: "error" });
});

const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);
const imageRequest = {
  model: "triage",
  state: { photo: "camera", contact: "owner@example.org" },
  questions: { logo: { type: "box", instructions: "Find the logo" } },
  assets: { camera: { type: "image", part: "photo" } },
};
const imageDecision = {
  model: "jev-1.14",
  answers: { logo: { type: "box", box: { left: 0.1, right: 0.5, top: 0.2, bottom: 0.6 }, confidence: 0.8 } },
  usage: { input_tokens: 285, output_tokens: 20 },
};

function imageForm(body: unknown = imageRequest): FormData {
  const form = new FormData();
  form.append("request", new Blob([JSON.stringify(body)], { type: "application/json" }), "request.json");
  form.append("photo", new Blob([image], { type: "image/png" }), "frame.png");
  return form;
}

function postBody(body: BodyInit, headers: Record<string, string> = {}) {
  return new Request(`https://hub.test${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${API_KEY}`, "TypeSafe-Danger-Zone-Images": "true", ...headers },
    body,
  });
}

test("System One decodes compressed SDK requests and forwards only the explicit TypeSafe opt-ins", async () => {
  const body = { ...imageRequest, assets: { camera: { format: "png", data_base64: image.toString("base64") } } };
  const bytes = Buffer.from(JSON.stringify(body));
  gateway.reply = () => Response.json(imageDecision);
  for (const [encoding, payload] of [
    ["gzip", gzipSync(bytes)],
    ["zstd", zstdCompressSync(bytes)],
  ] as const) {
    const res = await POST(
      postBody(payload, {
        "content-encoding": encoding,
        "content-type": "application/json",
        "TypeSafe-Danger-Zone-Long-Context": "true",
        "TypeSafe-Danger-Zone-Other": "true",
        "anthropic-beta": "other",
      }),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), imageDecision);
    const call = gateway.upstream.at(-1)!;
    assert.deepEqual(call.body, { ...body, model: "jev-latest", state: { photo: "camera", contact: "[EMAIL_ADDRESS]" } });
    assert.equal(call.headers["typesafe-danger-zone-images"], "true");
    assert.equal(call.headers["typesafe-danger-zone-long-context"], "true");
    assert.equal(call.headers["typesafe-danger-zone-other"], undefined);
    assert.equal(call.headers["anthropic-beta"], undefined);
    assert.equal(call.headers["content-encoding"], undefined);
  }
});

test("System One rebuilds multipart JSON from the masked request and the selected deployment", async () => {
  setKeyOverride({
    pii: { enabled: true, mode: "mask", output: false, entities: ["EMAIL_ADDRESS"], detector: "patterns", failure: "patterns" },
  });
  const calls: Request[] = [];
  spyDuringTest(globalThis, "fetch").mockImplementation((async (url: string, init: RequestInit) => {
    calls.push(new Request(url, init));
    return Response.json(imageDecision);
  }) as typeof fetch);
  const res = await POST(postBody(imageForm({ ...imageRequest, tag: "expenses" })));
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.get("typesafe-danger-zone-images"), "true");
  const form = await calls[0].formData();
  assert.deepEqual([...form.keys()], ["request", "photo"]);
  assert.deepEqual(JSON.parse(await (form.get("request") as File).text()), {
    ...imageRequest,
    model: "jev-latest",
    state: { photo: "camera", contact: "[EMAIL_ADDRESS]" },
  });
  assert.deepEqual(Buffer.from(await (form.get("photo") as File).arrayBuffer()), image);
});

test("OpenRouter receives compressed SDK multipart assets as inline JSON images", async () => {
  gateway.reply = () => Response.json(imageDecision);
  const bytes = Buffer.concat([
    Buffer.from('--sdk\r\nContent-Disposition: form-data; name="request"\r\nContent-Type: application/json\r\n\r\n'),
    Buffer.from(JSON.stringify({ ...imageRequest, model: "routing" })),
    Buffer.from('\r\n--sdk\r\nContent-Disposition: form-data; name="photo"; filename="frame.png"\r\nContent-Type: image/png\r\n\r\n'),
    image,
    Buffer.from("\r\n--sdk--\r\n"),
  ]);
  const res = await POST(
    postBody(zstdCompressSync(bytes), {
      "content-encoding": "zstd",
      "content-type": "multipart/form-data; boundary=sdk",
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(gateway.upstream[0].body?.assets, {
    camera: { type: "image", format: "png", data_base64: image.toString("base64") },
  });
});

test("System One rebuilds each fallback request using its own provider's format and model", async () => {
  const calls: Request[] = [];
  spyDuringTest(globalThis, "fetch").mockImplementation((async (url: string, init: RequestInit) => {
    calls.push(new Request(url, init));
    return calls.length === 1 ? Response.json({}, { status: 503 }) : Response.json(imageDecision);
  }) as typeof fetch);
  const form = imageForm({ ...imageRequest, fallbacks: ["routing"] });
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  form.set("photo", new Blob([jpeg]), "photo");
  const res = await POST(postBody(form));
  assert.equal(res.status, 200);
  assert.equal(calls.length, 2);
  const original = await calls[0].formData();
  assert.equal(JSON.parse(await (original.get("request") as File).text()).model, "jev-latest");
  assert.partialDeepStrictEqual(await calls[1].json(), {
    model: "cloudflare/clef-flash",
    assets: { camera: { type: "image", format: "jpg", data_base64: jpeg.toString("base64") } },
  });
  assert.equal(recordedDb.called("RequestLog", "create").length, 1);
});

test("System One rejects malformed, streaming and unmatched multipart requests before dispatch", async () => {
  const denied = postBody("not compressed", { authorization: "", "content-encoding": "br" });
  assert.equal((await POST(denied)).status, 401);
  assert.equal(denied.bodyUsed, false);
  assert.equal((await POST(postBody("{}", { "content-encoding": "br" }))).status, 415);
  assert.equal((await POST(postBody("not JSON"))).status, 400);
  assert.equal((await POST(postBody(Buffer.from([0xff])))).status, 400);
  assert.equal((await POST(postBody(JSON.stringify(request).replace('"Charged twice"', "1e999")))).status, 400);
  assert.equal((await POST(gatewayRequest(path, { ...request, model: null }))).status, 422);
  assert.equal((await POST(gatewayRequest(path, { ...request, stream: true }))).status, 422);
  assert.equal((await POST(gatewayRequest(path, { ...request, assets: {} }))).status, 422);
  assert.equal((await POST(gatewayRequest(path, { ...request, assets: { a: { format: "png" } } }))).status, 422);
  assert.equal((await POST(gatewayRequest(path, imageRequest))).status, 400);
  assert.equal((await POST(postBody(imageForm(request)))).status, 400);
  const duplicate = imageForm();
  duplicate.append("photo", new Blob([image]));
  assert.equal((await POST(postBody(duplicate))).status, 400);
  let state: unknown = "text";
  for (let i = 0; i < 65; i++) state = [state];
  assert.equal((await POST(gatewayRequest(path, { ...request, state }))).status, 400);
  assert.deepEqual(gateway.upstream, []);
});

test("System One never returns an empty success for SSE, malformed, missing or mismatched answers", async () => {
  for (const response of [
    new Response("data: {}", { headers: { "content-type": "text/event-stream" } }),
    Response.json({ answers: { billing: { type: "noul", noul: 2 } } }),
    Response.json({ answers: {} }),
    Response.json(imageDecision),
    Response.json({ answers: { billing: { type: "score", score: 1 } } }),
  ]) {
    gateway.reply = () => response;
    const res = await POST(gatewayRequest(path, request));
    assert.equal(res.status, 502);
    assert.partialDeepStrictEqual(await res.json(), { error: { code: "upstream_error" } });
  }
  assert.equal(recordedDb.called("RequestLog", "create").length, 5);
});

test("System One restores score legend text only for the caller and meters withheld answers once", async () => {
  const body = {
    ...request,
    questions: { urgency: { type: "score", criteria: ["owner@example.org", "priority"] } },
  };
  setKeyOverride({
    pii: { enabled: true, mode: "restore", output: true, entities: ["EMAIL_ADDRESS"], detector: "patterns", failure: "patterns" },
  });
  const response = {
    answers: { urgency: { type: "score", score: 0.2, legend: { "0": "[EMAIL_ADDRESS_1]", "1": "priority" } } },
    usage: { input_tokens: 9 },
  };
  gateway.reply = () => Response.json(response);
  const res = await POST(gatewayRequest(path, body));
  assert.equal(res.status, 200);
  assert.partialDeepStrictEqual(await res.json(), { answers: { urgency: { legend: { "0": "owner@example.org" } } } });
  assert.match(JSON.stringify(gateway.upstream[0].body), /\[EMAIL_ADDRESS_1\]/);
  resetGateway();
  setKeyOverride({
    rules: [
      {
        id: "sensitive",
        name: "Sensitive",
        kind: "denylist",
        target: "output",
        action: "block",
        patterns: ["priority"],
        caseSensitive: false,
      },
    ],
  });
  gateway.reply = () => Response.json(response);
  const blocked = await POST(gatewayRequest(path, body));
  assert.equal(blocked.status, 400);
  assert.partialDeepStrictEqual(await blocked.json(), { error: { code: "guardrail_blocked" } });
  const logs = recordedDb.called("RequestLog", "create");
  assert.equal(logs.length, 1);
  assert.partialDeepStrictEqual(logs[0].data, { outcome: "guardrail_blocked", promptTokens: 9 });
});

test("System One rejects choices, scores and answer keys outside the requested questions", async () => {
  const cases = [
    [
      { type: "choice", criteria: { yes: "Yes", no: "No" } },
      { type: "choice", choice: "other" },
    ],
    [
      { type: "score", criteria: ["low", "high"] },
      { type: "score", score: 2 },
    ],
  ];
  for (const [question, answer] of cases) {
    gateway.reply = () => Response.json({ answers: { billing: answer } });
    assert.equal((await POST(gatewayRequest(path, { ...request, questions: { billing: question } }))).status, 502);
  }
  gateway.reply = () => Response.json({ answers: { billing: { type: "noul", noul: 1 }, extra: { type: "refusal" } } });
  assert.equal((await POST(gatewayRequest(path, request))).status, 502);
});
