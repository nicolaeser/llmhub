import assert from "node:assert/strict";
import { test } from "bun:test";
import { deflateRawSync } from "node:zlib";
import { attachmentContentHeaders, detectAttachmentType, sanitizeAttachmentName } from "@/lib/chat/attachments";
import {
  CHAT_ATTACHMENT_CACHE,
  CHAT_DISPLAY_BYTES,
  CHAT_MAX_ATTACHMENT_NAME,
  CHAT_MAX_PREVIEW,
  CHAT_MAX_SELECTED,
  CHAT_MAX_SYSTEM_CHARS,
} from "@/lib/chat/constants";
import { displayText, messageView, previewOf } from "@/lib/chat/messages";
import { mergeSettings, storedSettings } from "@/lib/chat/settings";
import type { Row } from "@/lib/db/types";
import type { ChatMessagePart, ChatSettingsResolved } from "@/types/chat";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function zip(files: Record<string, string>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.from(content);
    const data = deflateRawSync(raw);
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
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

function bytes(...values: number[]): Uint8Array {
  return new Uint8Array([...values, ...new Array(32).fill(0)]);
}

function text(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "utf8"));
}

function messageRow(patch: Partial<Row<"ChatMessage">> = {}): Row<"ChatMessage"> {
  return {
    id: "m1",
    conversationId: "c1",
    seq: 1,
    role: "assistant",
    model: "",
    parts: [],
    transcript: [{ role: "assistant", content: "model-facing" }],
    usage: {},
    finish: "",
    error: {},
    createdAt: new Date("2026-12-09T10:00:00.000Z"),
    ...patch,
  } as Row<"ChatMessage">;
}

const DEFAULTS: ChatSettingsResolved = { system: "", serverIds: [], knowledgeIds: [], imageGeneration: false, reasoning: "off" };

test("stored settings read any Json value into the resolved shape", () => {
  assert.deepEqual(storedSettings(null), DEFAULTS);
  assert.deepEqual(storedSettings([1, 2]), DEFAULTS);
  assert.deepEqual(storedSettings("text"), DEFAULTS);
  assert.deepEqual(
    storedSettings({ system: 42, serverIds: "s1", knowledgeIds: [1, null], imageGeneration: "yes", reasoning: "max", extra: true }),
    DEFAULTS,
  );
  assert.deepEqual(
    storedSettings({
      system: "Be brief.",
      serverIds: ["s1", " s2 ", "s1", "", 7],
      knowledgeIds: ["vs_1"],
      imageGeneration: true,
      reasoning: "high",
    }),
    { system: "Be brief.", serverIds: ["s1", "s2"], knowledgeIds: ["vs_1"], imageGeneration: true, reasoning: "high" },
  );
  assert.equal(storedSettings({ system: "x".repeat(CHAT_MAX_SYSTEM_CHARS + 10) }).system.length, CHAT_MAX_SYSTEM_CHARS);
  const many = Array.from({ length: CHAT_MAX_SELECTED + 5 }, (_, index) => `s${index}`);
  assert.equal(storedSettings({ serverIds: many }).serverIds.length, CHAT_MAX_SELECTED);
});

test("merging settings replaces only the keys the patch names", () => {
  const current: ChatSettingsResolved = { system: "Old", serverIds: ["a", "b"], knowledgeIds: ["k"], imageGeneration: true, reasoning: "low" };
  assert.deepEqual(mergeSettings(current), current);
  assert.deepEqual(mergeSettings(current, {}), current);
  assert.deepEqual(mergeSettings(current, { serverIds: [] }), { ...current, serverIds: [] });
  assert.deepEqual(mergeSettings(current, { system: "New", reasoning: "off", imageGeneration: false }), {
    ...current,
    system: "New",
    reasoning: "off",
    imageGeneration: false,
  });
  assert.deepEqual(mergeSettings(current, { knowledgeIds: ["k2", "k2"], system: undefined }), { ...current, knowledgeIds: ["k2"] });
});

test("a message view maps empty columns to null and never carries the transcript", () => {
  const view = messageView(messageRow());
  assert.deepEqual(view, {
    id: "m1",
    role: "assistant",
    createdAt: "2026-12-09T10:00:00.000Z",
    model: null,
    parts: [],
    usage: null,
    finish: null,
    error: null,
  });
  assert.equal("transcript" in view, false);
  assert.equal(JSON.stringify(view).includes("model-facing"), false);

  const done = messageView(
    messageRow({
      model: "gpt-test",
      parts: [
        { type: "text", text: "Hello" },
        { type: "reasoning", text: "Thinking", durationMs: 1200 },
        { type: "unknown", text: "dropped" },
        "garbage",
        {
          type: "image",
          attachment: { id: "a1", name: "cat.png", mimeType: "image/png", size: 10, kind: "image", width: 4, height: 3 },
          prompt: "a cat",
        },
        { type: "image", attachment: null, prompt: null },
        {
          type: "tool",
          callId: "c1",
          server: "s1",
          serverName: "Docs",
          tool: "search",
          title: "Search",
          arguments: "{}",
          status: "weird",
          output: null,
          durationMs: null,
        },
      ],
      usage: { prompt: 10, completion: 5, total: 15, cached: null, reasoning: 2, costUsd: 0.001, durationMs: 900 },
      finish: "stop",
      error: {},
    }),
  );
  assert.equal(done.model, "gpt-test");
  assert.deepEqual(done.usage, { prompt: 10, completion: 5, total: 15, cached: null, reasoning: 2, costUsd: 0.001, durationMs: 900 });
  assert.equal(done.finish, "stop");
  assert.deepEqual(
    done.parts.map((part) => part.type),
    ["text", "reasoning", "image", "tool"],
  );
  const tool = done.parts.find((part) => part.type === "tool");
  assert.equal(tool?.type === "tool" ? tool.status : null, "error");

  const failed = messageView(
    messageRow({ role: "user", finish: "error", error: { code: "INTERRUPTED", detail: "The answer was interrupted." } }),
  );
  assert.equal(failed.role, "user");
  assert.equal(failed.finish, "error");
  assert.deepEqual(failed.error, { code: "INTERRUPTED", detail: "The answer was interrupted." });
  assert.equal(messageView(messageRow({ finish: "bogus" })).finish, null);
});

test("the preview is the first text of a message on one line, cut to the preview length", () => {
  const parts: ChatMessagePart[] = [
    { type: "reasoning", text: "hidden", durationMs: null },
    { type: "text", text: "   " },
    { type: "text", text: "  Hello\n\n  world\tagain  " },
    { type: "text", text: "second" },
  ];
  assert.equal(previewOf(parts), "Hello world again");
  assert.equal(previewOf([]), "");
  assert.equal(previewOf([{ type: "citation", index: 1, title: "t", source: "s", url: null, snippet: null }]), "");
  const long = previewOf([{ type: "text", text: "ä".repeat(CHAT_MAX_PREVIEW * 2) }]);
  assert.equal([...long].length, CHAT_MAX_PREVIEW);
  assert.ok(long.endsWith("…"));
  const exact = "x".repeat(CHAT_MAX_PREVIEW);
  assert.equal(previewOf([{ type: "text", text: exact }]), exact);
  const markdown =
    "## Summary\n\nI read **readme.md** and `notes.txt`:\n- see [the *guide*](https://example.test/guide)\n1. ~~old~~ step\n> quote";
  assert.equal(previewOf([{ type: "text", text: markdown }]), "Summary I read readme.md and notes.txt: see the guide old step quote");
});

test("display text is cut on a character boundary within the byte budget", () => {
  assert.equal(displayText("short"), "short");
  const fits = "a".repeat(CHAT_DISPLAY_BYTES);
  assert.equal(displayText(fits), fits);
  for (const unit of ["a", "ä", "€", "😀", "a😀"]) {
    const long = unit.repeat(Math.ceil(CHAT_DISPLAY_BYTES / Buffer.byteLength(unit)) + 3);
    const cut = displayText(long);
    assert.ok(Buffer.byteLength(cut, "utf8") <= CHAT_DISPLAY_BYTES, unit);
    assert.ok(cut.endsWith("…"), unit);
    assert.ok(!cut.includes("\uFFFD"), unit);
    assert.equal(Buffer.from(cut, "utf8").toString("utf8"), cut, unit);
    assert.ok(long.startsWith(cut.slice(0, -1)), unit);
    assert.ok(Buffer.byteLength(cut, "utf8") > CHAT_DISPLAY_BYTES - 8, unit);
  }
});

test("attachment types come from the bytes and the extension, never from the client type", () => {
  const png = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  assert.deepEqual(detectAttachmentType("photo.png", png), { mimeType: "image/png", kind: "image" });
  assert.deepEqual(detectAttachmentType("photo.txt", png), { mimeType: "image/png", kind: "image" });
  assert.deepEqual(detectAttachmentType("a.jpg", bytes(0xff, 0xd8, 0xff, 0xe0)), { mimeType: "image/jpeg", kind: "image" });
  assert.deepEqual(detectAttachmentType("a.gif", text("GIF89a......")), { mimeType: "image/gif", kind: "image" });
  assert.deepEqual(detectAttachmentType("a.webp", text("RIFF....WEBPVP8 ")), { mimeType: "image/webp", kind: "image" });
  assert.deepEqual(detectAttachmentType("paper", text("%PDF-1.7\n")), { mimeType: "application/pdf", kind: "document" });
  assert.deepEqual(detectAttachmentType("Report.DOCX", zip({ "word/document.xml": "<w:document/>" })), { mimeType: DOCX, kind: "document" });
  assert.deepEqual(detectAttachmentType("sheet.xlsx", zip({ "xl/workbook.xml": "<workbook/>" })), { mimeType: XLSX, kind: "document" });
  assert.equal(detectAttachmentType("fake.docx", zip({ "content.xml": "<x/>" })), null);
  assert.equal(detectAttachmentType("archive.zip", zip({ "word/document.xml": "<w:document/>" })), null);
  assert.equal(detectAttachmentType("sheet.xlsx", text("plain text pretending")), null);
  assert.deepEqual(detectAttachmentType("notes.md", text("# Title\n")), { mimeType: "text/markdown", kind: "document" });
  assert.deepEqual(detectAttachmentType("data.CSV", text("a,b\n1,2\n")), { mimeType: "text/csv", kind: "document" });
  assert.deepEqual(detectAttachmentType("data.json", text('{"a":1}')), { mimeType: "application/json", kind: "document" });
  assert.deepEqual(detectAttachmentType("page.html", text("<p>Hi</p>")), { mimeType: "text/html", kind: "document" });
  assert.deepEqual(detectAttachmentType("README", text("plain words")), { mimeType: "text/plain", kind: "document" });
  assert.equal(detectAttachmentType("logo.svg", text("<svg xmlns='http://www.w3.org/2000/svg'/>")), null);
  assert.equal(detectAttachmentType("tool.exe", bytes(0x4d, 0x5a, 0x90, 0x00)), null);
  assert.equal(detectAttachmentType("notes.txt", bytes(0x00, 0x01, 0x02, 0x03)), null);
  assert.equal(detectAttachmentType("empty.txt", new Uint8Array()), null);
});

test("stored attachment names lose paths and control characters and stay short", () => {
  assert.equal(sanitizeAttachmentName("../../etc/passwd", "text/plain"), "passwd");
  assert.equal(sanitizeAttachmentName("C:\\Users\\someone\\report.pdf", "application/pdf"), "report.pdf");
  assert.equal(sanitizeAttachmentName("in\u202Egnp.exe", "image/png"), "ingnp.exe");
  assert.equal(sanitizeAttachmentName("a\u0000b\r\nc\td.txt", "text/plain"), "ab c d.txt");
  assert.equal(sanitizeAttachmentName("...hidden.md", "text/markdown"), "hidden.md");
  assert.equal(sanitizeAttachmentName("", "image/png"), "file.png");
  assert.equal(sanitizeAttachmentName("///", "application/pdf"), "file.pdf");
  assert.equal(sanitizeAttachmentName("Übersicht 2026.xlsx", XLSX), "Übersicht 2026.xlsx");
  const long = sanitizeAttachmentName(`${"ä".repeat(400)}.docx`, DOCX);
  assert.equal([...long].length, CHAT_MAX_ATTACHMENT_NAME);
  assert.ok(long.endsWith(".docx"));
  const noExtension = sanitizeAttachmentName("x".repeat(500), "text/plain");
  assert.equal(noExtension.length, CHAT_MAX_ATTACHMENT_NAME);
});

test("attachment responses are private, sandboxed, and name the file safely", () => {
  const headers = attachmentContentHeaders({ name: 'Bericht "Q4" – März.pdf', mimeType: "application/pdf", inline: false, size: 42 });
  assert.equal(headers["Content-Type"], "application/pdf");
  assert.equal(headers["Content-Length"], "42");
  assert.equal(
    headers["Content-Disposition"],
    `attachment; filename="Bericht _Q4_ _ M_rz.pdf"; filename*=UTF-8''Bericht%20%22Q4%22%20%E2%80%93%20M%C3%A4rz.pdf`,
  );
  assert.equal(headers["Cache-Control"], CHAT_ATTACHMENT_CACHE);
  assert.equal(headers["X-Content-Type-Options"], "nosniff");
  assert.equal(headers["Content-Security-Policy"], "default-src 'none'; sandbox");
  assert.equal(headers["Cross-Origin-Resource-Policy"], "same-origin");
  const image = attachmentContentHeaders({ name: "it's (1).png", mimeType: "image/png", inline: true, size: 1 });
  assert.equal(image["Content-Disposition"], `inline; filename="it's (1).png"; filename*=UTF-8''it%27s%20%281%29.png`);
});
