import assert from "node:assert/strict";
import { beforeEach, test } from "bun:test";
import { GateError } from "@/lib/gateway/errors";
import { chatBodyFor, forgetChatLimits, sendMessagesAsChat } from "@/lib/gateway/dispatch/messages-chat";
import { upstreamError } from "@/lib/gateway/dispatch/upstream";
import { IMAGE_NOTE, learnedChatLimits, withinChatLimits } from "@/lib/gateway/protocols/chat-limits";
import { parseRequest } from "@/lib/gateway/protocols/parse-request";
import { messagesRequestSchema } from "@/schemas/anthropic";
import type { MessagesRequest } from "@/types/anthropic";
import type { JsonMap } from "@/types/gateway";

const TARGET = { id: "dep-1", kind: "openai_compat", model: "qwen", provider_id: "prov-1" };
const PNG = { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } };
const PDF = { type: "document", title: "plan.pdf", source: { type: "base64", media_type: "application/pdf", data: "QUJD" } };

beforeEach(() => forgetChatLimits());

function parse(body: JsonMap): MessagesRequest {
  const parsed = parseRequest(messagesRequestSchema, { model: "m", ...body });
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.data;
}

function refusal(message: string, status = 400): GateError {
  return upstreamError(status, { error: { message } });
}

function withToolResult(content: JsonMap[], extra: JsonMap = {}): MessagesRequest {
  return parse({
    messages: [
      { role: "user", content: "look" },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content }] },
    ],
    ...extra,
  });
}

function upstream(refuse: (body: JsonMap) => GateError | null) {
  const bodies: JsonMap[] = [];
  const send = async (body: JsonMap) => {
    bodies.push(body);
    const err = refuse(body);
    if (err) throw err;
    return "ok";
  };
  return { bodies, send };
}

function lastMessage(body: JsonMap): JsonMap {
  return (body.messages as JsonMap[]).at(-1)!;
}

const mentions = (body: JsonMap, text: string) => JSON.stringify(body).includes(text);

test("a text-only server gets a note in the tool result instead of the image, and later requests start that way", async () => {
  const request = withToolResult([{ type: "text", text: "screenshot" }, PNG]);
  const server = upstream((body) =>
    mentions(body, "image_url") ? refusal("messages[88].Chat content part type 'image_url' is not supported (this server is text only)") : null,
  );
  const first = await sendMessagesAsChat(TARGET, request, server.send);
  assert.equal(first.result, "ok");
  assert.equal(server.bodies.length, 2);
  assert.deepEqual(lastMessage(first.body), { role: "tool", tool_call_id: "toolu_1", content: `screenshot\n${IMAGE_NOTE}` });
  await sendMessagesAsChat(TARGET, request, server.send);
  assert.equal(server.bodies.length, 3);
  assert.equal(mentions(chatBodyFor({ ...TARGET, model: "other" }, request), "image_url"), true);
});

test("image refusals of common servers are recognized", () => {
  const body: JsonMap = { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } }] }] };
  const refusals = [
    "image input is not supported - hint: if this is unexpected, you may need to provide the mmproj",
    "Only 'text' content type is supported.",
    "Unsupported content part type for text-only server: image_url",
    "this server accepts text parts only",
    "Invalid content type. image_url is only supported by certain models.",
    "No endpoints found that support image input",
    "At most 0 image(s) may be provided in one prompt.",
    "qwen is not a multimodal model",
    "this model is missing data required for image input",
    "Failed to deserialize the JSON body into the target type: messages[0]: unknown variant `image_url`, expected `text`",
    "Model does not support images. Please use a model that does.",
    "Image input is not enabled for this model",
  ];
  for (const message of refusals) assert.deepEqual(learnedChatLimits({}, refusal(message), body), { media: "all" }, message);
});

test("errors about one bad image never hide the images from a model that can see", () => {
  const body: JsonMap = { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.tiff" } }] }] };
  const errors = [
    "You uploaded an unsupported image. Please make sure your image has one of the following formats: ['png', 'jpeg', 'gif', 'webp'].",
    "This model does not support image formats other than png",
    "Images are not supported in assistant messages",
    "Could not process image",
    "image dimensions exceed max allowed size: 8000 pixels",
  ];
  for (const message of errors) assert.equal(learnedChatLimits({}, refusal(message), body), null, message);
  assert.equal(learnedChatLimits({}, refusal("this server is text only", 401), body), null);
  assert.equal(learnedChatLimits({}, refusal("this server is text only"), { messages: [{ role: "user", content: "hi" }] }), null);
  assert.equal(learnedChatLimits({}, new GateError(400, "guardrail_blocked", "this server is text only"), body), null);
});

test("a server without PDF support keeps the images, and one without either loses both", async () => {
  const request = withToolResult([PDF, PNG]);
  const pdfOnly = upstream((body) => (mentions(body, '"file"') ? refusal("Unknown part type: file") : null));
  const kept = await sendMessagesAsChat(TARGET, request, pdfOnly.send);
  assert.equal(mentions(kept.body, "image_url"), true);
  assert.equal(mentions(kept.body, '[Document \\"plan.pdf\\": not shown'), true);
  const strict = upstream((body) => {
    if (mentions(body, '"file"')) return refusal("unsupported content[].type");
    return mentions(body, "image_url") ? refusal("image input is not supported", 500) : null;
  });
  const cut = await sendMessagesAsChat({ ...TARGET, model: "strict" }, request, strict.send);
  assert.equal(strict.bodies.length, 3);
  assert.equal(mentions(cut.body, "image_url"), false);
});

test("later system messages move into the conversation for templates that allow only a leading one", async () => {
  const request = parse({
    system: "be brief",
    messages: [
      { role: "user", content: "hi" },
      { role: "system", content: "# Environment" },
      { role: "assistant", content: "hello" },
      { role: "system", content: "date changed" },
      { role: "user", content: "next" },
    ],
  });
  const server = upstream((body) =>
    (body.messages as JsonMap[]).some((message, index) => index > 0 && message.role === "system")
      ? refusal("Jinja Exception: System message must be at the beginning.", 500)
      : null,
  );
  const { body } = await sendMessagesAsChat(TARGET, request, server.send);
  assert.deepEqual(body.messages, [
    { role: "system", content: "be brief" },
    { role: "user", content: "hi\n\n<system-reminder>\n# Environment\n</system-reminder>" },
    { role: "assistant", content: "hello" },
    { role: "user", content: "<system-reminder>\ndate changed\n</system-reminder>\n\nnext" },
  ]);
});

test("an unsupported reasoning effort falls to the nearest level the server names, or is left out", () => {
  const learned = (message: string, effort: string) =>
    withinChatLimits({ reasoning_effort: effort }, learnedChatLimits({}, refusal(message), { reasoning_effort: effort }) ?? {}).reasoning_effort;
  assert.equal(learned('reasoning_effort "max" is not supported by the chat template, supported levels: low, medium, high', "max"), "high");
  assert.equal(learned("reasoning_effort must be one of high, max", "medium"), "high");
  assert.equal(learned("Unsupported reasoning effort: xhigh", "xhigh"), undefined);
  const second = learnedChatLimits({ efforts: { max: "high" } }, refusal('reasoning_effort "high" is not supported, supported levels: low'), {
    reasoning_effort: "high",
  });
  assert.deepEqual(second?.efforts, { max: "low", high: "low" });
});

test("a too large output limit shrinks to the room the server reports and is not remembered", async () => {
  const request = parse({ max_tokens: 32_000, messages: [{ role: "user", content: "hi" }] });
  const server = upstream((body) =>
    Number(body.max_tokens) > 24_768
      ? refusal(
          "This model's maximum context length is 32768 tokens. However, you requested 40000 tokens (8000 in the messages, 32000 in the completion).",
        )
      : null,
  );
  const { body } = await sendMessagesAsChat(TARGET, request, server.send);
  assert.equal(body.max_tokens, 24_704);
  assert.equal(chatBodyFor(TARGET, request).max_tokens, 32_000);
  assert.deepEqual(
    learnedChatLimits({}, refusal("max_completion_tokens is too large: 64000.This model supports at most 32768 completion tokens."), {
      max_tokens: 64_000,
    }),
    { outputCap: 32_768 },
  );
  const full = refusal(
    "This model's maximum context length is 32768 tokens. However, you requested 64500 tokens (32500 in the messages, 32000 in the completion).",
  );
  assert.equal(learnedChatLimits({}, full, { max_tokens: 32_000 }), null);
});

test("tool schemas lose only the constraints a grammar cannot express", () => {
  const parameters = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      pattern: { type: "string", description: "regex", minLength: 1 },
      runId: { type: "string", pattern: "(?=wf)" },
      mode: { enum: ["a", "b"] },
      items: { type: "array", items: { $ref: "#/$defs/item" }, maxItems: 4 },
    },
    $defs: { item: { type: "string", format: "uri" } },
    required: ["pattern"],
    additionalProperties: false,
  };
  const body = { tools: [{ type: "function", function: { name: "Grep", strict: true, parameters } }] };
  const limits = learnedChatLimits({}, refusal("JSON schema conversion failed:\nInvalid pattern (?=wf): nothing to repeat"), body);
  assert.deepEqual(limits, { plainSchemas: true });
  assert.deepEqual(withinChatLimits(body, limits!).tools, [
    {
      type: "function",
      function: {
        name: "Grep",
        parameters: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "regex" },
            runId: { type: "string" },
            mode: { enum: ["a", "b"] },
            items: { type: "array", items: { $ref: "#/$defs/item" } },
          },
          $defs: { item: { type: "string" } },
          required: ["pattern"],
          additionalProperties: false,
        },
      },
    },
  ]);
});

test("optional hints and a forced tool choice are dropped only when the server names them", () => {
  const body: JsonMap = { user: "u", prompt_cache_key: "k", tool_choice: "required", messages: [{ role: "user", content: "hi" }] };
  assert.deepEqual(learnedChatLimits({}, refusal("property 'prompt_cache_key' is unsupported"), body), { withoutHints: true });
  assert.deepEqual(
    learnedChatLimits({}, upstreamError(422, { detail: [{ loc: ["body", "user"], msg: "Extra inputs are not permitted" }] }), body),
    {
      withoutHints: true,
    },
  );
  assert.equal(learnedChatLimits({}, refusal("unexpected end of the user turn"), body), null);
  assert.deepEqual(learnedChatLimits({}, refusal("deepseek-reasoner does not support this tool_choice"), body), { freeToolChoice: true });
  assert.deepEqual(withinChatLimits(body, { withoutHints: true, freeToolChoice: true }), { messages: body.messages });
});

test("a refusal that no adjustment answers reaches the caller after one attempt", async () => {
  const request = withToolResult([{ type: "text", text: "fine" }]);
  const server = upstream(() => refusal("this server is text only"));
  await assert.rejects(sendMessagesAsChat(TARGET, request, server.send), /text only/);
  assert.equal(server.bodies.length, 1);
  const broken = upstream((body) => (mentions(body, "image_url") ? refusal("this server is text only") : refusal("out of memory", 500)));
  await assert.rejects(sendMessagesAsChat(TARGET, withToolResult([PNG]), broken.send), /out of memory/);
  assert.equal(mentions(chatBodyFor(TARGET, withToolResult([PNG])), "image_url"), true);
});

test("the Claude Code billing block, which changes between requests, stays out of the prompt of chat deployments", () => {
  const request = parse({
    system: [
      { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.354.129; cch=a1b2c;" },
      { type: "text", text: "You are an agent." },
    ],
    messages: [{ role: "user", content: "hi" }],
  });
  assert.deepEqual((chatBodyFor(TARGET, request).messages as JsonMap[])[0], { role: "system", content: "You are an agent." });
});
