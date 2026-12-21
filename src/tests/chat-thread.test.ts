import assert from "node:assert/strict";
import { test } from "bun:test";
import { highlightCode, languageOf, looksLikeJson, toneOf, tokensOf } from "@/app/(app)/chat/_components/code-highlight";
import { repairStreamingMarkdown } from "@/app/(app)/chat/_components/markdown-stream";
import {
  answerText,
  cutOffToolCall,
  argumentPreview,
  dayPart,
  documentKind,
  durationParts,
  editorRows,
  firstName,
  fitBox,
  galleryColumns,
  hourOf,
  isLongText,
  looksCut,
  messageBlocks,
  middleTruncate,
  pickSuggestions,
  prettyJson,
  streamStage,
  userContent,
} from "@/app/(app)/chat/_components/thread-view";
import { CHAT_DISPLAY_BYTES } from "@/lib/chat/constants";
import type { ChatAttachment, ChatMessagePart, ChatToolPart } from "@/types/chat";

function attachment(id: string, kind: "image" | "document" = "image"): ChatAttachment {
  return {
    id,
    name: `${id}.${kind === "image" ? "png" : "pdf"}`,
    mimeType: kind === "image" ? "image/png" : "application/pdf",
    size: 1024,
    kind,
    width: 800,
    height: 600,
  };
}

function tool(callId: string, status: ChatToolPart["status"] = "ok"): ChatToolPart {
  return {
    type: "tool",
    callId,
    server: "srv",
    serverName: "Server",
    tool: "lookup",
    title: "Lookup",
    arguments: "{}",
    status,
    output: null,
    durationMs: 10,
  };
}

test("languageOf resolves fence info strings, aliases, and plain text", () => {
  assert.equal(languageOf("ts"), "ts");
  assert.equal(languageOf("TypeScript"), "typescript");
  assert.equal(languageOf("language-python"), "python");
  assert.equal(languageOf("js {1,3}"), "js");
  assert.equal(languageOf("yml"), "yaml");
  assert.equal(languageOf("jsonc"), "json");
  assert.equal(languageOf("zsh"), "bash");
  assert.equal(languageOf("text"), null);
  assert.equal(languageOf(""), null);
  assert.equal(languageOf(null), null);
  assert.equal(languageOf("brainfork"), null);
});

test("toneOf maps highlight.js scopes to token text colors only", () => {
  assert.equal(toneOf(["hljs-keyword"]), "accent");
  assert.equal(toneOf(["hljs-string"]), "success");
  assert.equal(toneOf(["hljs-number"]), "warning");
  assert.equal(toneOf(["hljs-deletion"]), "danger");
  assert.equal(toneOf(["hljs-comment"]), "muted");
  assert.equal(toneOf(["hljs-title", "function_"]), "foreground");
  assert.equal(toneOf(["hljs-title.class"]), "foreground");
  assert.equal(toneOf(["hljs-unknown-scope"]), null);
  assert.equal(toneOf(["language-js"]), null);
});

test("highlightCode keeps the source text and colors tokens", () => {
  const code = 'const a = "s"; // note\nreturn 42;';
  const tokens = highlightCode("javascript", code);
  assert.equal(tokens.map((token) => token.text).join(""), code);
  assert.ok(tokens.some((token) => token.tone === "accent" && token.text === "const"));
  assert.ok(tokens.some((token) => token.tone === "success" && token.text === '"s"'));
  assert.ok(tokens.some((token) => token.tone === "muted" && token.text === "// note"));
  assert.ok(tokens.some((token) => token.tone === "warning" && token.text === "42"));
  assert.deepEqual(highlightCode(null, code), [{ text: code, tone: null }]);
  assert.deepEqual(highlightCode("not-a-language", code), [{ text: code, tone: null }]);
});

test("tokensOf merges neighbours and lets the innermost mapped scope win", () => {
  const tokens = tokensOf({
    type: "root",
    children: [
      { type: "text", value: "a" },
      { type: "text", value: "b" },
      {
        type: "element",
        tagName: "span",
        properties: { className: ["hljs-meta"] },
        children: [
          { type: "text", value: "#" },
          { type: "element", tagName: "span", properties: { className: ["hljs-keyword"] }, children: [{ type: "text", value: "include" }] },
        ],
      },
    ],
  });
  assert.deepEqual(tokens, [
    { text: "ab", tone: null },
    { text: "#", tone: "muted" },
    { text: "include", tone: "accent" },
  ]);
});

test("looksLikeJson only accepts complete objects and arrays", () => {
  assert.equal(looksLikeJson('{"a": 1}'), true);
  assert.equal(looksLikeJson(" [1, 2] "), true);
  assert.equal(looksLikeJson('{"a": '), false);
  assert.equal(looksLikeJson("42"), false);
  assert.equal(looksLikeJson("{not json}"), false);
});

test("repairStreamingMarkdown closes an open code fence", () => {
  assert.equal(repairStreamingMarkdown("Intro\n```ts\nconst a = 1;"), "Intro\n```ts\nconst a = 1;\n```");
  assert.equal(repairStreamingMarkdown("```\ncode\n"), "```\ncode\n```");
  assert.equal(repairStreamingMarkdown("~~~~py\nx = 1"), "~~~~py\nx = 1\n~~~~");
  assert.equal(repairStreamingMarkdown("```js\na\n```\nAfter"), "```js\na\n```\nAfter");
  assert.equal(repairStreamingMarkdown("````md\n```\ninner\n```\n"), "````md\n```\ninner\n```\n````");
});

test("repairStreamingMarkdown hides a half-written fence marker", () => {
  assert.equal(repairStreamingMarkdown("Here is code:\n``"), "Here is code:");
  assert.equal(repairStreamingMarkdown("Here is code:\n`"), "Here is code:");
});

test("repairStreamingMarkdown holds a table back until its delimiter row is complete", () => {
  assert.equal(repairStreamingMarkdown("Results:\n\n| a | b |"), "Results:");
  assert.equal(repairStreamingMarkdown("Results:\n\n| a | b |\n| --- | -"), "Results:");
  assert.equal(repairStreamingMarkdown("Results:\n\n| a | b |\n| --- | --- |\n"), "Results:\n\n| a | b |\n| --- | --- |\n");
  assert.equal(
    repairStreamingMarkdown("Results:\n\n| a | b |\n| --- | --- |\n| 1 | 2"),
    "Results:\n\n| a | b |\n| --- | --- |\n| 1 | 2",
  );
});

test("repairStreamingMarkdown closes unfinished inline code and bold text", () => {
  assert.equal(repairStreamingMarkdown("Run `npm te"), "Run `npm te`");
  assert.equal(repairStreamingMarkdown("This is **important"), "This is **important**");
  assert.equal(repairStreamingMarkdown("This is **"), "This is **");
  assert.equal(repairStreamingMarkdown("Done **here** and `x`"), "Done **here** and `x`");
  assert.equal(repairStreamingMarkdown(""), "");
});

test("messageBlocks keeps stored order, groups images and files, and collects citations", () => {
  const parts: ChatMessagePart[] = [
    { type: "reasoning", text: "hmm", durationMs: 1200 },
    tool("call-1"),
    { type: "text", text: "Here you go" },
    { type: "image", attachment: attachment("i1"), prompt: "cat" },
    { type: "image", attachment: attachment("i2"), prompt: "dog" },
    { type: "citation", index: 2, title: "B", source: "KB", url: null, snippet: null },
    { type: "text", text: "" },
    { type: "file", attachment: attachment("f1", "document") },
    { type: "file", attachment: attachment("f2", "document") },
    { type: "citation", index: 1, title: "A", source: "KB", url: null, snippet: "s" },
    { type: "citation", index: 2, title: "B again", source: "KB", url: null, snippet: null },
    { type: "image", attachment: attachment("i3"), prompt: null },
  ];
  const { blocks, citations } = messageBlocks(parts);
  assert.deepEqual(
    blocks.map((block) => block.kind),
    ["reasoning", "tool", "text", "images", "files", "images"],
  );
  const images = blocks[3];
  assert.equal(images.kind === "images" ? images.items.length : 0, 2);
  const files = blocks[4];
  assert.equal(files.kind === "files" ? files.files.length : 0, 2);
  assert.equal(blocks[1].key, "tool-call-1");
  assert.deepEqual(
    citations.map((citation) => [citation.index, citation.title]),
    [
      [1, "A"],
      [2, "B"],
    ],
  );
});

test("userContent splits text, images, and documents", () => {
  const content = userContent([
    { type: "file", attachment: attachment("a") },
    { type: "file", attachment: attachment("d", "document") },
    { type: "text", text: "first" },
    { type: "text", text: "second" },
  ]);
  assert.equal(content.text, "first\n\nsecond");
  assert.deepEqual(content.images.map((item) => item.attachment.id), ["a"]);
  assert.deepEqual(content.documents.map((item) => item.id), ["d"]);
});

test("answerText joins the visible text parts for copying", () => {
  assert.equal(
    answerText([{ type: "text", text: " One " }, tool("x"), { type: "text", text: "Two" }, { type: "text", text: "  " }]),
    "One\n\nTwo",
  );
});

test("cutOffToolCall names the tool call a stop interrupted and nothing else", () => {
  const call = (callId: string, status: ChatToolPart["status"]): ChatToolPart => ({
    type: "tool",
    callId,
    server: "s1",
    serverName: "Helpdesk",
    tool: "get_ticket",
    title: "Get ticket",
    arguments: "{}",
    status,
    output: null,
    durationMs: 40,
  });
  const text: ChatMessagePart = { type: "text", text: "Looking it up." };
  assert.equal(cutOffToolCall({ finish: "stopped", parts: [text, call("a", "ok"), call("b", "error")] }), "b");
  assert.equal(cutOffToolCall({ finish: "stopped", parts: [call("a", "error"), text] }), null);
  assert.equal(cutOffToolCall({ finish: "stopped", parts: [call("a", "ok")] }), null);
  assert.equal(cutOffToolCall({ finish: "error", parts: [call("a", "error")] }), null);
  assert.equal(cutOffToolCall({ finish: "stopped", parts: [] }), null);
});

test("streamStage describes what the streaming answer is doing", () => {
  assert.equal(streamStage([]), "thinking");
  assert.equal(streamStage([{ type: "reasoning", text: "x", durationMs: null }]), "reasoning");
  assert.equal(streamStage([tool("a", "running")]), "tool");
  assert.equal(streamStage([tool("a", "ok")]), "thinking");
  assert.equal(streamStage([{ type: "text", text: "Hi" }]), "writing");
});

test("galleryColumns chooses one large image, pairs, and grids", () => {
  assert.equal(galleryColumns(1), 1);
  assert.equal(galleryColumns(2), 2);
  assert.equal(galleryColumns(3), 3);
  assert.equal(galleryColumns(4), 2);
  assert.equal(galleryColumns(7), 3);
});

test("fitBox keeps the aspect ratio inside the bounds and never enlarges", () => {
  assert.deepEqual(fitBox(1024, 768, 448, 384), { width: 448, height: 336 });
  assert.deepEqual(fitBox(600, 1200, 448, 384), { width: 192, height: 384 });
  assert.deepEqual(fitBox(200, 100, 448, 384), { width: 200, height: 100 });
  assert.deepEqual(fitBox(null, 100, 448, 384), { width: 384, height: 384 });
});

test("durationParts picks the unit and rounds for display", () => {
  assert.deepEqual(durationParts(240.4), { unit: "ms", value: 240 });
  assert.deepEqual(durationParts(1234), { unit: "s", value: 1.2 });
  assert.deepEqual(durationParts(9960), { unit: "s", value: 10 });
  assert.deepEqual(durationParts(12_400), { unit: "s", value: 12 });
  assert.deepEqual(durationParts(59_600), { unit: "min", minutes: 1, seconds: 0 });
  assert.deepEqual(durationParts(125_000), { unit: "min", minutes: 2, seconds: 5 });
  assert.deepEqual(durationParts(-5), { unit: "ms", value: 0 });
});

test("middleTruncate keeps the start and the extension", () => {
  assert.equal(middleTruncate("short.pdf", 20), "short.pdf");
  const cut = middleTruncate("quarterly-financial-report-final-v3.xlsx", 24);
  assert.equal(Array.from(cut).length, 24);
  assert.ok(cut.startsWith("quarterly"));
  assert.ok(cut.endsWith(".xlsx"));
  assert.ok(cut.includes("…"));
  assert.equal(Array.from(middleTruncate("a".repeat(40), 10)).length, 10);
});

test("documentKind maps mime types and extensions to chip icons", () => {
  assert.equal(documentKind("application/pdf", "a.pdf"), "pdf");
  assert.equal(documentKind("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "a.xlsx"), "sheet");
  assert.equal(documentKind("text/csv", "a.csv"), "sheet");
  assert.equal(documentKind("application/vnd.openxmlformats-officedocument.wordprocessingml.document", "a.docx"), "document");
  assert.equal(documentKind("application/json", "a.json"), "code");
  assert.equal(documentKind("text/markdown", "notes.md"), "text");
  assert.equal(documentKind("image/webp", "a.webp"), "image");
  assert.equal(documentKind("application/octet-stream", "blob"), "generic");
});

test("prettyJson formats complete JSON and leaves other text alone", () => {
  assert.equal(prettyJson('{"a":1,"b":[2]}'), '{\n  "a": 1,\n  "b": [\n    2\n  ]\n}');
  assert.equal(prettyJson('{"a": "cut…'), null);
  assert.equal(prettyJson("plain"), null);
});

test("argumentPreview prefers the query or prompt and falls back to one line", () => {
  assert.equal(argumentPreview('{"query":"vector search","limit":5}'), "vector search");
  assert.equal(argumentPreview('{"prompt":"a harbor"}'), "a harbor");
  assert.equal(argumentPreview("{}"), "");
  assert.equal(argumentPreview('{"a":\n 1}'), '{"a": 1}');
  assert.equal(Array.from(argumentPreview("x".repeat(300), 20)).length, 20);
});

test("looksCut only reports text the server shortened", () => {
  const limit = "x".repeat(CHAT_DISPLAY_BYTES - 3) + "…";
  assert.equal(looksCut(limit), true);
  assert.equal(looksCut("short…"), false);
  assert.equal(looksCut("x".repeat(CHAT_DISPLAY_BYTES)), false);
  assert.equal(looksCut(null), false);
});

test("pickSuggestions only offers what the user has and fills with general prompts", () => {
  assert.deepEqual(pickSuggestions({ tools: 0, knowledge: 0, images: false, documents: false }), [
    "write",
    "explain",
    "code",
    "plan",
  ]);
  assert.deepEqual(pickSuggestions({ tools: 2, knowledge: 0, images: true, documents: false }), [
    "tools",
    "image",
    "write",
    "explain",
  ]);
  assert.deepEqual(pickSuggestions({ tools: 1, knowledge: 3, images: true, documents: true }), [
    "tools",
    "knowledge",
    "image",
    "document",
  ]);
});

test("greeting helpers read the hour and the first name", () => {
  assert.equal(hourOf("14"), 14);
  assert.equal(hourOf("14 Uhr"), 14);
  assert.equal(hourOf("08"), 8);
  assert.equal(hourOf(""), 12);
  assert.equal(dayPart(6), "morning");
  assert.equal(dayPart(13), "afternoon");
  assert.equal(dayPart(20), "evening");
  assert.equal(dayPart(2), "night");
  assert.equal(firstName("  Ada Lovelace "), "Ada");
  assert.equal(firstName("user@example.test"), "");
  assert.equal(firstName(""), "");
});

test("editor and long text helpers bound the user message view", () => {
  assert.equal(editorRows("one"), 3);
  assert.equal(editorRows("a\nb\nc\nd"), 5);
  assert.equal(editorRows("x\n".repeat(40)), 12);
  assert.equal(isLongText("short"), false);
  assert.equal(isLongText("x".repeat(1300)), true);
  assert.equal(isLongText("a\n".repeat(20)), true);
});
