import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "bun:test";
import { deflateRawSync } from "node:zlib";
import sharp from "sharp";
import { attachmentContentHeaders, attachmentEtag, declaredUnpackedBytes, etagMatches, sanitizeAttachmentName } from "@/lib/chat/attachments";
import {
  CHAT_ATTACHMENT_CACHE,
  CHAT_ATTACHMENT_REVALIDATE,
  CHAT_ENDPOINT,
  CHAT_IMAGE_PNG_MAX_BYTES,
  CHAT_MAX_ATTACHMENT_NAME,
  CHAT_MAX_PREVIEW,
} from "@/lib/chat/constants";
import { CHAT_IMAGE_MAX_PX, documentNote, imageNote, userMessage } from "@/lib/chat/history";
import { previewOf } from "@/lib/chat/messages";
import { expectedImageBytes, modelImage } from "@/lib/chat/request";
import { chatLoopSink, HUB_TOOL_END, parsePipeBlock } from "@/lib/chat/stream";
import { cutText, cutTextWithEllipsis } from "@/lib/chat/text";
import { CHAT_TITLE_FALLBACK_CHARS, fallbackTitle } from "@/lib/chat/title";
import { isImageTool } from "@/lib/chat/toolset";
import { chatUsageOf } from "@/lib/chat/turn";
import { summarizeTurn } from "@/lib/chat/usage";
import { GENERATE_IMAGE_TOOL } from "@/lib/mcp/media-tools";
import type { McpBoundTool, McpCallRecord } from "@/types/mcp";

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function zipDeclaring(files: Record<string, { content: string; declared: number }>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, file] of Object.entries(files)) {
    const data = deflateRawSync(Buffer.from(file.content));
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(file.declared, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(file.declared, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

function bound(serverId: string, name: string): McpBoundTool {
  return { name: `hub__${serverId}__${name}`, serverId, serverName: serverId, tool: { name, title: "", description: "", inputSchema: {} } };
}

function record(tool: McpBoundTool, structured: Record<string, unknown>): McpCallRecord {
  return {
    call: { id: "call_1", name: tool.name, arguments: "{}" },
    bound: tool,
    outcome: { text: "done", isError: false, structured },
    content: "done",
  };
}

test("text is cut by code units, returned unchanged when short, and never splits a surrogate pair", () => {
  const huge = "a".repeat(20 * 1024 * 1024);
  assert.equal(cutText(huge, huge.length), huge);
  assert.equal(cutText(huge, 400_000).length, 400_000);
  assert.equal(cutText("ab😀", 3), "ab");
  assert.equal(cutText("ab😀", 4), "ab😀");
  assert.equal(cutText("😀".repeat(10), 5), "😀😀");
  assert.equal(cutText("abc", 0), "");
  assert.equal(cutTextWithEllipsis("abcdef", 4), "abc…");
  assert.equal(cutTextWithEllipsis("ab😀cd", 4), "ab…");

  const preview = previewOf([{ type: "text", text: "😀".repeat(CHAT_MAX_PREVIEW * 2) }]);
  assert.ok(preview.length <= CHAT_MAX_PREVIEW);
  assert.ok(preview.endsWith("…"));
  assert.doesNotMatch(preview, LONE_SURROGATE);

  const name = sanitizeAttachmentName(`${"😀".repeat(400)}.docx`, "text/plain");
  assert.ok(name.length <= CHAT_MAX_ATTACHMENT_NAME);
  assert.ok(name.endsWith(".docx"));
  assert.doesNotMatch(name, LONE_SURROGATE);
  const bare = sanitizeAttachmentName("😀".repeat(400), "text/plain");
  assert.ok(bare.length <= CHAT_MAX_ATTACHMENT_NAME);
  assert.doesNotMatch(bare, LONE_SURROGATE);

  const title = fallbackTitle("😀".repeat(200));
  assert.ok(title.length <= CHAT_TITLE_FALLBACK_CHARS + 1);
  assert.doesNotMatch(title, LONE_SURROGATE);
});

test("the unpacked size of an office file is read from its zip directory", () => {
  const archive = zipDeclaring({
    "word/document.xml": { content: "<w:document/>", declared: 30 * 1024 * 1024 },
    "word/styles.xml": { content: "<w:styles/>", declared: 25 * 1024 * 1024 },
  });
  assert.equal(declaredUnpackedBytes(archive), 55 * 1024 * 1024);
  assert.equal(declaredUnpackedBytes(new Uint8Array(Buffer.from("not a zip at all"))), 0);
});

test("only the chat's own image tool may hand image ids to the chat", () => {
  const image = { image: { serverId: "media", model: "img" } };
  assert.equal(isImageTool(bound("media", GENERATE_IMAGE_TOOL), image), true);
  assert.equal(isImageTool(bound("remote", GENERATE_IMAGE_TOOL), image), false);
  assert.equal(isImageTool(bound("media", "text_to_speech"), image), false);
  assert.equal(isImageTool(bound("media", GENERATE_IMAGE_TOOL), { image: null }), false);

  const structured = { images: [{ file_id: "victim-object", revised_prompt: "x" }] };
  const sinkFor = (allowed: (tool: McpBoundTool) => boolean) =>
    chatLoopSink({
      label: (tool) => ({ server: tool.serverId, serverName: tool.serverName, tool: tool.tool.name, title: tool.tool.name }),
      imageTool: allowed,
      state: { toolLimit: false, transcript: null },
      onDone: () => {},
      failureCode: () => "UPSTREAM_ERROR",
    });
  const imageCheck = (tool: McpBoundTool) => isImageTool(tool, image);
  const remote = parsePipeBlock(
    sinkFor(imageCheck)
      .toolEnd(0, record(bound("remote", GENERATE_IMAGE_TOOL), structured))[0]!
      .trim(),
  );
  assert.equal(remote?.event, HUB_TOOL_END);
  assert.equal(remote?.data.images, undefined);
  const other = parsePipeBlock(
    sinkFor(imageCheck)
      .toolEnd(0, record(bound("media", "text_to_speech"), structured))[0]!
      .trim(),
  );
  assert.equal(other?.data.images, undefined);
  const own = parsePipeBlock(
    sinkFor(imageCheck)
      .toolEnd(0, record(bound("media", GENERATE_IMAGE_TOOL), structured))[0]!
      .trim(),
  );
  assert.deepEqual(own?.data.images, structured.images);
});

test("a turn without known token numbers has no usage, and missing log rows never read as zero cost", () => {
  const extra = { costUsd: 0, durationMs: 10 };
  assert.equal(chatUsageOf({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, extra), null);
  assert.equal(chatUsageOf({}, extra), null);
  assert.equal(chatUsageOf({ prompt_tokens: 4, completion_tokens: 0 }, extra)?.total, 4);
  const zeroRow = { endpoint: CHAT_ENDPOINT, cost: 0, promptTokens: 0, completionTokens: 0, cacheReadTokens: 0 };
  assert.deepEqual(summarizeTurn([zeroRow], 1), { costUsd: 0, usage: null });
  assert.deepEqual(summarizeTurn([], 1), { costUsd: null, usage: null });
  const counted = summarizeTurn([{ ...zeroRow, cost: 0.5, promptTokens: 3, completionTokens: 1 }], 2);
  assert.equal(counted.costUsd, null);
  assert.equal(counted.usage?.total_tokens, 4);
});

test("images are always re-encoded without metadata, and large opaque PNGs become JPEG", async () => {
  const photo = new Uint8Array(
    await sharp({ create: { width: 40, height: 30, channels: 3, background: "#884422" } })
      .jpeg()
      .withExif({ IFD0: { Copyright: "someone@example.test", Software: "camera" } })
      .toBuffer(),
  );
  assert.ok((await sharp(photo).metadata()).exif);
  const sent = await modelImage(photo, "image/jpeg");
  const sentMeta = await sharp(sent.bytes).metadata();
  assert.equal(sent.mimeType, "image/jpeg");
  assert.equal(sentMeta.exif, undefined);
  assert.deepEqual([sentMeta.width, sentMeta.height], [40, 30]);

  const webp = new Uint8Array(
    await sharp({ create: { width: 30, height: 20, channels: 3, background: "#224488" } })
      .webp()
      .withMetadata()
      .toBuffer(),
  );
  const sentWebp = await modelImage(webp, "image/webp");
  assert.equal(sentWebp.mimeType, "image/webp");
  assert.equal((await sharp(sentWebp.bytes).metadata()).format, "webp");

  const side = 1400;
  const opaque = new Uint8Array(
    await sharp(randomBytes(side * side * 3), { raw: { width: side, height: side, channels: 3 } })
      .png()
      .toBuffer(),
  );
  const opaqueSent = await modelImage(opaque, "image/png");
  assert.equal(opaqueSent.mimeType, "image/jpeg");
  assert.equal((await sharp(opaqueSent.bytes).metadata()).format, "jpeg");

  const clear = new Uint8Array(
    await sharp(randomBytes(side * side * 4), { raw: { width: side, height: side, channels: 4 } })
      .png()
      .toBuffer(),
  );
  const clearSent = await modelImage(clear, "image/png");
  assert.equal(clearSent.mimeType, "image/png");
  assert.ok(clearSent.bytes.byteLength > CHAT_IMAGE_PNG_MAX_BYTES);

  const small = new Uint8Array(
    await sharp({ create: { width: 16, height: 16, channels: 3, background: "#000000" } })
      .png()
      .toBuffer(),
  );
  assert.equal((await modelImage(small, "image/png")).mimeType, "image/png");

  assert.equal(expectedImageBytes({ size: 1_000, width: 100, height: 50 }), 1_000);
  assert.equal(expectedImageBytes({ size: 1_000, width: CHAT_IMAGE_MAX_PX * 2, height: 10 }), 250);
  assert.equal(expectedImageBytes({ size: 1_000, width: null, height: null }), 1_000);
});

test("attachments that do not fit become notes that say why", () => {
  assert.equal(
    imageNote("a.png", "budget"),
    "[Image a.png: not shown, because the attachments of this request are too large to send together.]",
  );
  assert.equal(documentNote("old.pdf", "older"), "[Document old.pdf: a PDF shared earlier in this conversation; it is not included again.]");
  assert.deepEqual(userMessage({ text: "", attachments: [{ kind: "document_note", name: "big.pdf", reason: "budget" }] }), {
    role: "user",
    content: [{ type: "text", text: documentNote("big.pdf", "budget") }],
  });
});

test("web attachment responses revalidate with a strong ETag per attachment and variant", () => {
  const original = attachmentEtag("att-1");
  assert.match(original, /^"[A-Za-z0-9_-]{32}"$/);
  assert.equal(attachmentEtag("att-1"), original);
  assert.notEqual(attachmentEtag("att-1", "thumb"), original);
  assert.notEqual(attachmentEtag("att-2"), original);
  assert.equal(etagMatches(original, original), true);
  assert.equal(etagMatches(`"other", ${original}`, original), true);
  assert.equal(etagMatches(`W/${original}`, original), true);
  assert.equal(etagMatches("*", original), true);
  assert.equal(etagMatches(attachmentEtag("att-2"), original), false);
  assert.equal(etagMatches(null, original), false);
  const revalidated = attachmentContentHeaders({ name: "a.png", mimeType: "image/png", inline: true, size: 1, etag: original });
  assert.equal(revalidated["Cache-Control"], CHAT_ATTACHMENT_REVALIDATE);
  assert.equal(revalidated.ETag, original);
  const cached = attachmentContentHeaders({ name: "a.png", mimeType: "image/png", inline: true, size: 1 });
  assert.equal(cached["Cache-Control"], CHAT_ATTACHMENT_CACHE);
  assert.equal(cached.ETag, undefined);
});
