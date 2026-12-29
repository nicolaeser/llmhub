import assert from "node:assert/strict";
import { test, afterAll, beforeAll } from "bun:test";
import { deflateRawSync } from "node:zlib";
import { cookies } from "next/headers";
import sharp from "sharp";
import { GET as webAttachmentContent } from "@/app/internal-api/chat/attachments/[id]/content/route";
import { SESSION_COOKIE } from "@/lib/auth/cookie";
import { createSession } from "@/lib/auth/session";
import { env } from "@/lib/env";
import db from "@/lib/db/prisma";
import type { Row } from "@/lib/db/types";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { AuthError } from "@/lib/auth/errors";
import { removeUserWithInternalKeys } from "@/lib/auth/user-removal";
import { adoptChatPermission, CHAT_PERMISSION_ADOPTED } from "@/lib/bootstrap/chat-permission";
import { chatPrincipal } from "@/lib/chat/access";
import {
  attachmentBytes,
  attachmentContent,
  bindAttachments,
  claimAttachments,
  purgeChatAttachments,
  saveAttachmentText,
  storeGeneratedImage,
  uploadAttachment,
} from "@/lib/chat/attachments";
import {
  CHAT_ATTACHMENT_CACHE,
  CHAT_ATTACHMENT_REVALIDATE,
  CHAT_MAX_OFFICE_UNPACKED_BYTES,
  CHAT_MAX_ATTACHMENT_BYTES,
  CHAT_MAX_MODEL_ID,
  CHAT_OBJECT_KIND,
  CHAT_ORPHAN_GRACE_MS,
  CHAT_PAGE_SIZE,
  CHAT_THUMB_PX,
  CHAT_UNBOUND_TTL_MS,
} from "@/lib/chat/constants";
import { createConversation, deleteConversation, getConversation, listConversations, updateConversation } from "@/lib/chat/conversations";
import { chatModelInfo, loadChatSetup } from "@/lib/chat/setup";
import * as principals from "@/lib/gateway/access/principal";
import { stopLocalCatalogTasks } from "@/lib/gateway/catalog/catalog-tasks";
import { putObject } from "@/lib/gateway/storage/objects";
import { ApiProblem } from "@/lib/http/problem";
import { createProvider } from "@/lib/providers/connections";
import type { AuthenticatedSession, Permission } from "@/types/auth";
import type { ChatAttachment } from "@/types/chat";
import { spyDuringTest } from "../support/test-spies";
import { closeDatabase, ownerSession, uniqueName } from "./support/database";
import { sessionOf, TestData } from "./support/fixtures";
import { setRequestHeaders } from "./support/next-request.mjs";

const data = new TestData();
const alias = uniqueName("chat-model");
const subscriptionAlias = uniqueName("chat-subscription");
const subscriptionId = `Subscription/${subscriptionAlias}`;
const longAlias = uniqueName("chat-long").padEnd(CHAT_MAX_MODEL_ID, "a");
const internalAlias = uniqueName("chat-internal");
const disabledAlias = uniqueName("chat-disabled");
const embeddingAlias = uniqueName("chat-specialty");
const providerIds: string[] = [];
const userIds: string[] = [];
const roleIds: string[] = [];
let owner: AuthenticatedSession;

async function chatSession(permissions: readonly Permission[] = ["chat:use"]): Promise<AuthenticatedSession> {
  const user = await data.user();
  userIds.push(user.id);
  return sessionOf(user, { permissions });
}

function as<T>(session: AuthenticatedSession, fn: () => Promise<T>): Promise<T> {
  return runAsPrincipal(session, fn);
}

async function rejectsProblem(promise: Promise<unknown>, code: string, field?: string) {
  await assert.rejects(promise, (err: unknown) => {
    if (!(err instanceof ApiProblem) || err.code !== code) return false;
    if (!field) return true;
    return Boolean(err.options.errors?.some((entry) => entry.pointer === `#/${field}` || entry.parameter === field));
  });
}

async function rejectsCode(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (err: unknown) => err instanceof Error && (err instanceof AuthError ? err.code === code : err.message === code));
}

async function png(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 40, g: 90, b: 200 } } })
    .png()
    .toBuffer();
}

function form(bytes: Uint8Array, name: string, type = "application/octet-stream"): FormData {
  const body = new FormData();
  body.append("file", new File([new Uint8Array(bytes)], name, { type }));
  return body;
}

function textForm(content: string, name: string): FormData {
  return form(new Uint8Array(Buffer.from(content, "utf8")), name, "text/plain");
}

async function attachmentRow(id: string): Promise<Row<"ChatAttachment"> | null> {
  return db.orm.public.ChatAttachment.where({ id }).first();
}

async function objectExists(id: string): Promise<boolean> {
  return Boolean(await db.orm.public.StoredObject.where({ id }).select("id").first());
}

async function conversationRow(userId: string, patch: Partial<Row<"ChatConversation">> = {}) {
  const at = patch.updatedAt ?? new Date();
  return db.orm.public.ChatConversation.create({
    userId,
    model: alias,
    title: patch.title ?? "",
    pinned: patch.pinned ?? false,
    runId: patch.runId ?? "",
    runLeaseUntil: patch.runLeaseUntil ?? null,
    createdAt: at,
    updatedAt: at,
  });
}

async function messageRow(conversationId: string, seq: number, role: "user" | "assistant", finish = "stop") {
  return db.orm.public.ChatMessage.create({
    conversationId,
    seq,
    role,
    model: role === "assistant" ? alias : "",
    parts: [{ type: "text", text: `${role} ${seq}` }],
    transcript: role === "assistant" ? [{ role: "assistant", content: `${role} ${seq}` }] : [],
    finish: role === "assistant" ? finish : "",
  });
}

beforeAll(async () => {
  owner = await ownerSession();
  const created = await runAsPrincipal(owner, () =>
    createProvider({ name: uniqueName("upstream"), kind: "openai_compat", baseUrl: "http://upstream.chat-data.test/v1", apiKey: "sk-upstream" }),
  );
  stopLocalCatalogTasks();
  const providerId = created.provider.id;
  providerIds.push(providerId);
  const subscription = await db.orm.public.ProviderConnection.create({
    name: uniqueName("chat-account"),
    kind: "codex",
    discovered: [{ id: "gpt-5.1-codex", contextLength: 131_072 }],
    login: (relation) => relation.create({ tokens: "", expiresAt: new Date(Date.now() + 3_600_000) }),
  });
  providerIds.push(subscription.id);
  const internal = await db.orm.public.ProviderConnection.create({ name: uniqueName("private"), kind: "openai_compat", internal: true });
  providerIds.push(internal.id);
  await db.orm.public.ModelGroup.create({
    alias,
    deployments: (relation) => relation.create([{ kind: "openai_compat", providerId, model: "gpt-4o-mini" }]),
  });
  for (const modelAlias of [subscriptionAlias, longAlias, disabledAlias]) {
    await db.orm.public.ModelGroup.create({
      alias: modelAlias,
      enabled: modelAlias !== disabledAlias,
      displayName: modelAlias === longAlias ? "Long alias" : "Plan model",
      vendor: "Example AI",
      deployments: (relation) => relation.create([{ kind: subscription.kind, providerId: subscription.id, model: "gpt-5.1-codex" }]),
    });
  }
  await db.orm.public.ModelGroup.create({
    alias: internalAlias,
    deployments: (relation) => relation.create([{ kind: internal.kind, providerId: internal.id, model: "gpt-4o-mini" }]),
  });
  await db.orm.public.ModelGroup.create({
    alias: embeddingAlias,
    deployments: (relation) => relation.create([{ kind: subscription.kind, providerId: subscription.id, model: "text-embedding-3-small" }]),
  });
});

afterAll(async () => {
  stopLocalCatalogTasks();
  if (userIds.length) {
    await db.orm.public.ChatConversation.where((row) => row.userId.in(userIds)).deleteAndCount();
    await db.orm.public.StoredObject.where({ kind: CHAT_OBJECT_KIND })
      .where((row) => row.owner.in(userIds))
      .deleteAndCount();
  }
  await db.orm.public.ModelGroup.where((row) =>
    row.alias.in([alias, subscriptionAlias, longAlias, internalAlias, disabledAlias, embeddingAlias]),
  ).deleteAndCount();
  if (providerIds.length) await db.orm.public.ProviderConnection.where((row) => row.id.in(providerIds)).deleteAndCount();
  await data.cleanup();
  if (roleIds.length) await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  await db.orm.public.GatewayAuditLog.where({ actor: owner.user.id }).deleteAndCount();
  await db.orm.public.User.where({ id: owner.user.id }).deleteAndCount();
  await closeDatabase();
});

test("every chat service refuses a person without chat:use and delegated credentials", async () => {
  const keysOnly = await chatSession(["keys:read"]);
  const allowed = await chatSession();
  const managementKey: AuthenticatedSession = { ...allowed, secondFactor: "MANAGEMENT_KEY" };
  for (const session of [keysOnly, managementKey]) {
    await rejectsCode(as(session, loadChatSetup), "FORBIDDEN");
    await rejectsCode(
      as(session, () => listConversations()),
      "FORBIDDEN",
    );
    await rejectsCode(
      as(session, () => createConversation({ model: alias })),
      "FORBIDDEN",
    );
    await rejectsCode(
      as(session, () => getConversation("c1")),
      "FORBIDDEN",
    );
    await rejectsCode(
      as(session, () => updateConversation("c1", { pinned: true })),
      "FORBIDDEN",
    );
    await rejectsCode(
      as(session, () => deleteConversation("c1")),
      "FORBIDDEN",
    );
    await rejectsCode(
      as(session, async () => uploadAttachment(textForm("hello", "a.txt"))),
      "FORBIDDEN",
    );
    await rejectsCode(
      as(session, () => attachmentContent("a1")),
      "FORBIDDEN",
    );
  }
  await rejectsCode(listConversations(), "Unauthorized");
});

test("chat offers a subscription with a stable ID and route facts and keeps API models selectable", async () => {
  const session = await chatSession(["chat:use", "providers:read"]);
  const setup = await as(session, loadChatSetup);
  assert.deepEqual(
    setup.models.filter((model) => model.id === subscriptionAlias || model.id.endsWith(`/${subscriptionAlias}`)),
    [
      {
        id: subscriptionId,
        route: "subscription",
        label: "Plan model",
        provider: "Example AI",
        vision: true,
        tools: true,
        reasoning: true,
        contextTokens: 131_072,
      },
    ],
  );
  assert.ok(setup.models.some((model) => model.id === alias));

  const created = await as(session, () => createConversation({ model: subscriptionId }));
  assert.equal(created.model, subscriptionId);
  const onApi = await as(session, () => updateConversation(created.id, { model: alias }));
  assert.equal(onApi.model, alias);
  const onSubscription = await as(session, () => updateConversation(created.id, { model: subscriptionId }));
  assert.equal(onSubscription.model, subscriptionId);
  assert.equal((await as(session, loadChatSetup)).defaultModel, subscriptionId);
});

test("a full-length subscription alias round-trips through the bounded chat model ID", async () => {
  const session = await chatSession(["chat:use", "providers:read"]);
  const setup = await as(session, loadChatSetup);
  const model = setup.models.find((choice) => choice.label === "Long alias");
  assert.ok(model && model.id.length <= CHAT_MAX_MODEL_ID);
  assert.equal(model.route, "subscription");
  const created = await as(session, () => createConversation({ model: model.id }));
  assert.equal((await chatModelInfo(session, created.model))?.alias, longAlias);
});

async function assertUnavailableModels(session: AuthenticatedSession, models: string[]) {
  const setup = await as(session, loadChatSetup);
  assert.ok(setup.models.some((choice) => choice.id === alias));
  const created = await as(session, () => createConversation({ model: alias }));
  for (const model of models) {
    assert.ok(!setup.models.some((choice) => choice.id === model), model);
    await rejectsProblem(
      as(session, () => createConversation({ model })),
      "VALIDATION",
      "model",
    );
    await rejectsProblem(
      as(session, () => updateConversation(created.id, { model })),
      "VALIDATION",
      "model",
    );
  }
  assert.equal((await as(session, () => getConversation(created.id))).model, alias);
}

test("chat excludes internal, disabled and non-chat models from setup, create and patch", async () => {
  const session = await chatSession(["chat:use", "providers:read"]);
  await assertUnavailableModels(session, [internalAlias, `Subscription/${disabledAlias}`, `Subscription/${embeddingAlias}`, subscriptionAlias]);
});

test("chat requires providers:read in the platform workspace to list or select a subscription model", async () => {
  const session = await chatSession(["chat:use", "providers:read", "tenancy:read"]);
  const company = { ...session, workspaceOrgId: (await data.org()).id };
  for (const limited of [await chatSession(), company]) {
    await assertUnavailableModels(limited, [subscriptionId]);
    assert.throws(() => chatPrincipal(limited, "conversation", "subscription"), AuthError);
  }
});

test("chat respects the caller's model allowlist for subscription aliases in setup, create and patch", async () => {
  const session = await chatSession(["chat:use", "providers:read"]);
  const principal = principals.consolePrincipal(session);
  spyDuringTest(principals, "consolePrincipal").mockReturnValue({ ...principal, models: [alias] });
  await assertUnavailableModels(session, [subscriptionId]);
});

test("conversations are created, renamed, pinned, configured, and deleted without reordering the list", async () => {
  const session = await chatSession();
  await rejectsProblem(
    as(session, () => createConversation({ model: uniqueName("missing") })),
    "VALIDATION",
    "model",
  );
  await rejectsProblem(
    as(session, () => createConversation({ model: alias, extra: true })),
    "VALIDATION",
  );
  await rejectsProblem(
    as(session, () => createConversation({})),
    "VALIDATION",
    "model",
  );

  const created = await as(session, () => createConversation({ model: alias, settings: { system: "Be brief.", reasoning: "low" } }));
  assert.equal(created.title, "");
  assert.equal(created.model, alias);
  assert.equal(created.pinned, false);
  assert.equal(created.running, false);
  assert.equal(created.messageCount, 0);
  assert.equal(created.settings.system, "Be brief.");
  assert.equal(created.settings.reasoning, "low");
  assert.deepEqual(created.settings.knowledgeIds, []);
  assert.equal("messages" in created, false);
  assert.equal((await db.orm.public.ChatConversation.where({ id: created.id }).firstOrThrow()).titleSource, "none");

  const titled = await as(session, () => createConversation({ model: alias, title: "  Trip plan  " }));
  assert.equal(titled.title, "Trip plan");
  assert.equal((await db.orm.public.ChatConversation.where({ id: titled.id }).firstOrThrow()).titleSource, "user");

  const renamed = await as(session, () => updateConversation(created.id, { title: "Renamed", pinned: true }));
  assert.equal(renamed.title, "Renamed");
  assert.equal(renamed.pinned, true);
  assert.equal(renamed.updatedAt, created.updatedAt);
  assert.equal("messages" in renamed, false);
  const stored = await db.orm.public.ChatConversation.where({ id: created.id }).firstOrThrow();
  assert.equal(stored.titleSource, "user");
  assert.equal(stored.updatedAt.toISOString(), created.updatedAt);

  const configured = await as(session, () => updateConversation(created.id, { settings: { serverIds: ["s1"], imageGeneration: true } }));
  assert.deepEqual(configured.settings, { ...created.settings, serverIds: ["s1"], imageGeneration: true });
  const narrowed = await as(session, () => updateConversation(created.id, { settings: { serverIds: [] } }));
  assert.deepEqual(narrowed.settings, { ...created.settings, serverIds: [], imageGeneration: true });
  await rejectsProblem(
    as(session, () => updateConversation(created.id, { model: uniqueName("missing") })),
    "VALIDATION",
    "model",
  );
  await rejectsProblem(
    as(session, () => updateConversation(created.id, { title: "" })),
    "VALIDATION",
    "title",
  );
  await rejectsProblem(
    as(session, () => updateConversation(created.id, { color: "red" })),
    "VALIDATION",
  );
  assert.deepEqual(await as(session, () => updateConversation(created.id, {})), narrowed);

  const loaded = await as(session, () => getConversation(created.id));
  assert.deepEqual(loaded.messages, []);
  assert.equal(loaded.title, "Renamed");

  await as(session, () => deleteConversation(created.id));
  await rejectsCode(
    as(session, () => getConversation(created.id)),
    "NOT_FOUND",
  );
  await rejectsCode(
    as(session, () => deleteConversation(created.id)),
    "NOT_FOUND",
  );
});

test("the list puts pinned first, then the newest, pages with a cursor, and searches titles", async () => {
  const session = await chatSession();
  const other = await chatSession();
  const base = Date.UTC(2026, 11, 1, 12, 0, 0);
  const plain = [];
  for (let index = 0; index < CHAT_PAGE_SIZE + 3; index += 1) {
    plain.push(await conversationRow(session.user.id, { title: `Topic ${index}`, updatedAt: new Date(base + Math.floor(index / 2) * 60_000) }));
  }
  const pinnedOld = await conversationRow(session.user.id, { title: "100% pinned", pinned: true, updatedAt: new Date(base - 86_400_000) });
  const pinnedNew = await conversationRow(session.user.id, { title: "Pinned new", pinned: true, updatedAt: new Date(base - 3_600_000) });
  await conversationRow(other.user.id, { title: "Topic other" });

  const expected = [
    pinnedNew,
    pinnedOld,
    ...[...plain].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || (a.id < b.id ? 1 : -1)),
  ].map((row) => row.id);

  const first = await as(session, () => listConversations());
  assert.equal(first.rows.length, CHAT_PAGE_SIZE);
  assert.ok(first.nextCursor);
  const second = await as(session, () => listConversations({ cursor: first.nextCursor! }));
  assert.equal(second.nextCursor, null);
  assert.deepEqual(
    [...first.rows, ...second.rows].map((row) => row.id),
    expected,
  );
  assert.deepEqual(Object.keys(first.rows[0]!).sort(), ["createdAt", "id", "messageCount", "model", "pinned", "preview", "title", "updatedAt"]);

  const search = await as(session, () => listConversations({ q: "topic 1" }));
  assert.deepEqual(
    search.rows.map((row) => row.title).sort(),
    plain
      .map((row) => row.title)
      .filter((title) => title.toLowerCase().includes("topic 1"))
      .sort(),
  );
  assert.deepEqual(
    (await as(session, () => listConversations({ q: "0% PIN" }))).rows.map((row) => row.id),
    [pinnedOld.id],
  );
  assert.deepEqual(
    (await as(session, () => listConversations({ q: "%" }))).rows.map((row) => row.id),
    [pinnedOld.id],
  );
  assert.deepEqual((await as(session, () => listConversations({ q: "_" }))).rows, []);
  assert.deepEqual((await as(session, () => listConversations({ q: "other" }))).rows, []);

  const manyPinned = await chatSession();
  const pinnedRows = [];
  for (let index = 0; index < CHAT_PAGE_SIZE + 1; index += 1) {
    pinnedRows.push(await conversationRow(manyPinned.user.id, { pinned: true, updatedAt: new Date(base + index * 1000) }));
  }
  const tail = [
    await conversationRow(manyPinned.user.id, { updatedAt: new Date(base + 999_000) }),
    await conversationRow(manyPinned.user.id, { updatedAt: new Date(base - 999_000) }),
  ];
  const pinnedFirst = await as(manyPinned, () => listConversations());
  assert.equal(pinnedFirst.rows.length, CHAT_PAGE_SIZE);
  assert.ok(pinnedFirst.rows.every((row) => row.pinned));
  const pinnedSecond = await as(manyPinned, () => listConversations({ cursor: pinnedFirst.nextCursor! }));
  assert.equal(pinnedSecond.nextCursor, null);
  assert.deepEqual(
    [...pinnedFirst.rows, ...pinnedSecond.rows].map((row) => row.id),
    [...[...pinnedRows].reverse(), ...tail].map((row) => row.id),
  );

  await rejectsProblem(
    as(session, () => listConversations({ cursor: "garbage" })),
    "VALIDATION",
    "cursor",
  );
  await rejectsProblem(
    as(session, () => listConversations({ q: "x".repeat(201) })),
    "VALIDATION",
    "q",
  );
  await rejectsProblem(
    as(session, () => listConversations({ page: 2 })),
    "VALIDATION",
  );
});

test("another person, the owner, and unknown ids get NOT_FOUND for a conversation and its attachments", async () => {
  const alice = await chatSession();
  const bob = await chatSession();
  const conversation = await as(alice, () => createConversation({ model: alias }));
  const attachment = await as(alice, async () => uploadAttachment(textForm("private notes", "notes.txt")));
  for (const intruder of [bob, owner]) {
    await rejectsCode(
      as(intruder, () => getConversation(conversation.id)),
      "NOT_FOUND",
    );
    await rejectsCode(
      as(intruder, () => updateConversation(conversation.id, { title: "Mine now" })),
      "NOT_FOUND",
    );
    await rejectsCode(
      as(intruder, () => deleteConversation(conversation.id)),
      "NOT_FOUND",
    );
    await rejectsCode(
      as(intruder, () => attachmentContent(attachment.id)),
      "NOT_FOUND",
    );
    assert.equal(
      (await as(intruder, () => listConversations())).rows.some((row) => row.id === conversation.id),
      false,
    );
    await rejectsProblem(claimAttachments(intruder.user.id, [attachment.id]), "VALIDATION", "attachmentIds");
  }
  await rejectsCode(
    as(alice, () => getConversation(uniqueName("missing"))),
    "NOT_FOUND",
  );
  await rejectsCode(
    as(alice, () => getConversation("x".repeat(500))),
    "NOT_FOUND",
  );
  await rejectsCode(
    as(alice, () => attachmentContent(uniqueName("missing"))),
    "NOT_FOUND",
  );
  const kept = await db.orm.public.ChatConversation.where({ id: conversation.id }).firstOrThrow();
  assert.equal(kept.title, "");
  assert.ok(await attachmentRow(attachment.id));
});

test("an uploaded image keeps its true size and type and serves the original and a stripped preview", async () => {
  const session = await chatSession();
  const original = await png(1024, 640);
  const uploaded = await as(session, async () => uploadAttachment(form(original, "../shots/screen\u202e.png", "text/plain")));
  assert.deepEqual(
    { ...uploaded, id: "" },
    { id: "", name: "screen.png", mimeType: "image/png", size: original.byteLength, kind: "image", width: 1024, height: 640 },
  );
  const row = await attachmentRow(uploaded.id);
  assert.equal(row?.messageId, null);
  assert.equal(row?.origin, "upload");

  const full = await as(session, () => attachmentContent(uploaded.id));
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("content-type"), "image/png");
  assert.match(full.headers.get("content-disposition") ?? "", /^inline; filename="screen\.png"/);
  assert.equal(full.headers.get("cache-control"), CHAT_ATTACHMENT_CACHE);
  assert.equal(full.headers.get("x-content-type-options"), "nosniff");
  assert.equal(full.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  assert.equal(full.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), original);

  const thumb = await as(session, () => attachmentContent(uploaded.id, "thumb"));
  assert.equal(thumb.headers.get("content-type"), "image/webp");
  assert.match(thumb.headers.get("content-disposition") ?? "", /^inline; filename="screen\.webp"/);
  const preview = await sharp(Buffer.from(await thumb.arrayBuffer())).metadata();
  assert.equal(preview.format, "webp");
  assert.equal(preview.width, CHAT_THUMB_PX);
  assert.equal(preview.height, 320);
  await rejectsProblem(
    as(session, () => attachmentContent(uploaded.id, "huge" as "thumb")),
    "VALIDATION",
    "variant",
  );

  const rotated = await sharp({ create: { width: 300, height: 200, channels: 3, background: { r: 200, g: 40, b: 40 } } })
    .jpeg()
    .withExif({ IFD0: { Copyright: "someone@example.test", Software: "camera" } })
    .withMetadata({ orientation: 6 })
    .toBuffer();
  const photo = await as(session, async () => uploadAttachment(form(rotated, "photo.jpg", "image/jpeg")));
  assert.equal(photo.width, 200);
  assert.equal(photo.height, 300);
  const photoThumb = await as(session, () => attachmentContent(photo.id, "thumb"));
  const photoPreview = await sharp(Buffer.from(await photoThumb.arrayBuffer())).metadata();
  assert.equal(photoPreview.width, 200);
  assert.equal(photoPreview.height, 300);
  assert.equal(photoPreview.exif, undefined);
  assert.equal(photoPreview.orientation, undefined);

  const small = await as(session, async () => uploadAttachment(form(await png(40, 20), "tiny.png")));
  const smallPreview = await sharp(Buffer.from(await (await as(session, () => attachmentContent(small.id, "thumb"))).arrayBuffer())).metadata();
  assert.equal(smallPreview.width, 40);
  assert.equal(smallPreview.height, 20);
});

test("documents are stored with their text, PDFs wait for OCR, and documents have no preview", async () => {
  const session = await chatSession();
  const notes = await as(session, async () => uploadAttachment(textForm("# Plan\n\nBuy milk.", "plan.md")));
  assert.equal(notes.kind, "document");
  assert.equal(notes.mimeType, "text/markdown");
  assert.equal(notes.width, null);
  const notesRow = await attachmentRow(notes.id);
  assert.equal(notesRow?.text, "# Plan\n\nBuy milk.");
  assert.equal(notesRow?.textState, "ready");
  assert.equal(notesRow?.thumb, null);

  const page = await as(session, async () =>
    uploadAttachment(textForm("<html><body><h1>Title</h1><script>alert(1)</script><p>Body text</p></body></html>", "page.html")),
  );
  const pageRow = await attachmentRow(page.id);
  assert.equal(page.mimeType, "text/html");
  assert.match(pageRow?.text ?? "", /Title/);
  assert.doesNotMatch(pageRow?.text ?? "", /alert/);
  const served = await as(session, () => attachmentContent(page.id));
  assert.equal(served.headers.get("content-type"), "text/html");
  assert.match(served.headers.get("content-disposition") ?? "", /^attachment; filename="page\.html"/);
  assert.equal(served.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  await rejectsCode(
    as(session, () => attachmentContent(page.id, "thumb")),
    "NOT_FOUND",
  );

  const pdf = await as(session, async () =>
    uploadAttachment(form(new Uint8Array(Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n")), "paper.pdf", "application/pdf")),
  );
  assert.equal(pdf.mimeType, "application/pdf");
  const pdfRow = await attachmentRow(pdf.id);
  assert.equal(pdfRow?.textState, "");
  assert.equal(pdfRow?.text, null);
  await saveAttachmentText(pdf.id, "Recognized text", "ready");
  const recognized = await attachmentRow(pdf.id);
  assert.equal(recognized?.text, "Recognized text");
  assert.equal(recognized?.textState, "ready");
  const bytes = await attachmentBytes({ objectId: pdfRow!.objectId });
  assert.match(Buffer.from(bytes ?? []).toString("utf8"), /^%PDF-1\.4/);
});

test("oversized, unsupported, broken, and missing files are refused and nothing is stored", async () => {
  const session = await chatSession();
  const before = await db.orm.public.ChatAttachment.where({ userId: session.user.id }).select("id").all();
  const oversized = new Uint8Array(CHAT_MAX_ATTACHMENT_BYTES + 1);
  oversized.set(Buffer.from("plain text"));
  await rejectsProblem(
    as(session, async () => uploadAttachment(form(oversized, "big.txt"))),
    "PAYLOAD_TOO_LARGE",
  );
  await rejectsProblem(
    as(session, async () => uploadAttachment(form(new Uint8Array([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0]), "tool.exe"))),
    "VALIDATION",
    "file",
  );
  await rejectsProblem(
    as(session, async () => uploadAttachment(textForm("<svg xmlns='http://www.w3.org/2000/svg'/>", "logo.svg"))),
    "VALIDATION",
    "file",
  );
  const real = await png(64, 64);
  await rejectsProblem(
    as(session, async () => uploadAttachment(form(real.subarray(0, Math.floor(real.byteLength / 2)), "cut.png"))),
    "VALIDATION",
    "file",
  );
  await rejectsProblem(
    as(session, async () => uploadAttachment(form(new Uint8Array(Buffer.from("PK\u0003\u0004garbage")), "report.docx"))),
    "VALIDATION",
    "file",
  );
  await rejectsProblem(
    as(session, async () => uploadAttachment(new FormData())),
    "VALIDATION",
    "file",
  );
  await rejectsProblem(
    as(session, async () => uploadAttachment(form(new Uint8Array(), "empty.txt"))),
    "VALIDATION",
    "file",
  );
  const after = await db.orm.public.ChatAttachment.where({ userId: session.user.id }).select("id").all();
  assert.equal(after.length, before.length);
  assert.equal((await db.orm.public.StoredObject.where({ kind: CHAT_OBJECT_KIND, owner: session.user.id }).select("id").all()).length, 0);
});

test("claiming takes only the person's own unbound uploads in order, and binding happens once", async () => {
  const session = await chatSession();
  const other = await chatSession();
  const [first, second, foreign] = await Promise.all([
    as(session, async () => uploadAttachment(textForm("one", "one.txt"))),
    as(session, async () => uploadAttachment(textForm("two", "two.txt"))),
    as(other, async () => uploadAttachment(textForm("three", "three.txt"))),
  ]);
  assert.deepEqual(await claimAttachments(session.user.id, []), []);
  assert.deepEqual(
    (await claimAttachments(session.user.id, [second.id, first.id])).map((row) => row.id),
    [second.id, first.id],
  );
  await rejectsProblem(claimAttachments(session.user.id, [first.id, first.id]), "VALIDATION", "attachmentIds");
  await rejectsProblem(claimAttachments(session.user.id, [first.id, foreign.id]), "VALIDATION", "attachmentIds");
  await rejectsProblem(claimAttachments(session.user.id, [first.id, uniqueName("missing")]), "VALIDATION", "attachmentIds");

  const conversation = await conversationRow(session.user.id);
  const message = await messageRow(conversation.id, 1, "user");
  await db.transaction((tx) => bindAttachments(tx, [first.id], { conversationId: conversation.id, messageId: message.id }));
  const bound = await attachmentRow(first.id);
  assert.equal(bound?.conversationId, conversation.id);
  assert.equal(bound?.messageId, message.id);
  await rejectsProblem(claimAttachments(session.user.id, [first.id]), "VALIDATION", "attachmentIds");
  await rejectsProblem(
    db.transaction((tx) => bindAttachments(tx, [first.id, second.id], { conversationId: conversation.id, messageId: message.id })),
    "VALIDATION",
    "attachmentIds",
  );
  assert.equal((await attachmentRow(second.id))?.messageId, null);
});

test("deleting a conversation removes its attachment rows and stored objects but nothing else", async () => {
  const session = await chatSession();
  const conversation = await as(session, () => createConversation({ model: alias }));
  const message = await messageRow(conversation.id, 1, "user");
  const answer = await messageRow(conversation.id, 2, "assistant");
  const uploaded = await as(session, async () => uploadAttachment(textForm("context", "context.txt")));
  const loose = await as(session, async () => uploadAttachment(textForm("unbound", "loose.txt")));
  await bindAttachments(db, [uploaded.id], { conversationId: conversation.id, messageId: message.id });
  const generated: ChatAttachment = await storeGeneratedImage({
    userId: session.user.id,
    conversationId: conversation.id,
    messageId: answer.id,
    name: "generated image.png",
    mimeType: "image/png",
    payload: new Uint8Array(await png(600, 300)),
  });
  assert.equal(generated.kind, "image");
  assert.equal(generated.width, 600);
  const generatedRow = await attachmentRow(generated.id);
  assert.equal(generatedRow?.origin, "generated");
  assert.ok(generatedRow?.thumb);
  const thumb = await as(session, () => attachmentContent(generated.id, "thumb"));
  assert.equal(thumb.headers.get("content-type"), "image/webp");

  const objects = [(await attachmentRow(uploaded.id))!.objectId, generatedRow!.objectId];
  const looseObject = (await attachmentRow(loose.id))!.objectId;
  await as(session, () => deleteConversation(conversation.id));
  assert.equal(await db.orm.public.ChatConversation.where({ id: conversation.id }).first(), null);
  assert.equal((await db.orm.public.ChatMessage.where({ conversationId: conversation.id }).all()).length, 0);
  assert.equal(await attachmentRow(uploaded.id), null);
  assert.equal(await attachmentRow(generated.id), null);
  for (const id of objects) assert.equal(await objectExists(id), false);
  assert.ok(await attachmentRow(loose.id));
  assert.equal(await objectExists(looseObject), true);
});

test("the sweep removes stale unbound uploads and old orphaned objects, never bound or fresh ones", async () => {
  const session = await chatSession();
  const now = new Date();
  const stale = await as(session, async () => uploadAttachment(textForm("stale", "stale.txt")));
  const fresh = await as(session, async () => uploadAttachment(textForm("fresh", "fresh.txt")));
  const kept = await as(session, async () => uploadAttachment(textForm("kept", "kept.txt")));
  const conversation = await conversationRow(session.user.id);
  const message = await messageRow(conversation.id, 1, "user");
  await bindAttachments(db, [kept.id], { conversationId: conversation.id, messageId: message.id });
  const longAgo = new Date(now.getTime() - CHAT_UNBOUND_TTL_MS - 60_000);
  await db.orm.public.ChatAttachment.where((row) => row.id.in([stale.id, kept.id])).updateAndCount({ createdAt: longAgo });
  const keptObject = (await attachmentRow(kept.id))!.objectId;
  await db.orm.public.StoredObject.where({ id: keptObject }).updateAndCount({ createdAt: longAgo });

  const orphan = await putObject({ kind: CHAT_OBJECT_KIND, owner: session.user.id, filename: "orphan.txt", payload: Buffer.from("orphan") });
  const young = await putObject({ kind: CHAT_OBJECT_KIND, owner: session.user.id, filename: "young.txt", payload: Buffer.from("young") });
  await db.orm.public.StoredObject.where({ id: orphan.id }).updateAndCount({
    createdAt: new Date(now.getTime() - CHAT_ORPHAN_GRACE_MS - 60_000),
  });
  const staleObject = (await attachmentRow(stale.id))!.objectId;

  assert.ok((await purgeChatAttachments(now)) >= 2);
  assert.equal(await attachmentRow(stale.id), null);
  assert.equal(await objectExists(staleObject), false);
  assert.equal(await objectExists(orphan.id), false);
  assert.ok(await attachmentRow(fresh.id));
  assert.ok(await attachmentRow(kept.id));
  assert.equal(await objectExists(keptObject), true);
  assert.equal(await objectExists(young.id), true);
});

test("reading a conversation whose run lease died finalizes the unfinished answer once", async () => {
  const session = await chatSession();
  const dead = await conversationRow(session.user.id, { runId: "run-dead", runLeaseUntil: new Date(Date.now() - 60_000) });
  await messageRow(dead.id, 1, "user");
  await messageRow(dead.id, 2, "assistant", "stop");
  await messageRow(dead.id, 3, "user");
  const unfinished = await messageRow(dead.id, 4, "assistant", "");
  const loaded = await as(session, () => getConversation(dead.id));
  assert.equal(loaded.running, false);
  assert.deepEqual(
    loaded.messages?.map((message) => [message.role, message.finish]),
    [
      ["user", null],
      ["assistant", "stop"],
      ["user", null],
      ["assistant", "error"],
    ],
  );
  assert.deepEqual(loaded.messages?.at(-1)?.error, { code: "INTERRUPTED", detail: "The answer was interrupted." });
  assert.equal(loaded.messages?.at(-1)?.id, unfinished.id);
  assert.equal(
    loaded.messages?.some((message) => "transcript" in message),
    false,
  );
  const cleared = await db.orm.public.ChatConversation.where({ id: dead.id }).firstOrThrow();
  assert.equal(cleared.runId, "");
  assert.equal(cleared.runLeaseUntil, null);
  assert.equal(cleared.updatedAt.getTime(), dead.updatedAt.getTime());

  const live = await conversationRow(session.user.id, { runId: "run-live", runLeaseUntil: new Date(Date.now() + 60_000) });
  await messageRow(live.id, 1, "user");
  await messageRow(live.id, 2, "assistant", "");
  const running = await as(session, () => getConversation(live.id));
  assert.equal(running.running, true);
  assert.equal(running.messages?.at(-1)?.finish, null);
  assert.equal((await db.orm.public.ChatConversation.where({ id: live.id }).firstOrThrow()).runId, "run-live");
  assert.equal((await as(session, () => listConversations())).rows.length, 2);
});

test("removing a person removes their conversations, messages, and attachment rows", async () => {
  const session = await chatSession();
  const conversation = await as(session, () => createConversation({ model: alias }));
  const message = await messageRow(conversation.id, 1, "user");
  const uploaded = await as(session, async () => uploadAttachment(textForm("mine", "mine.txt")));
  await bindAttachments(db, [uploaded.id], { conversationId: conversation.id, messageId: message.id });
  const objectId = (await attachmentRow(uploaded.id))!.objectId;
  await removeUserWithInternalKeys(session.user.id);
  assert.equal(await db.orm.public.ChatConversation.where({ id: conversation.id }).first(), null);
  assert.equal(await db.orm.public.ChatMessage.where({ id: message.id }).first(), null);
  assert.equal(await attachmentRow(uploaded.id), null);
  assert.equal(await objectExists(objectId), true);
  await db.orm.public.StoredObject.where({ id: objectId }).updateAndCount({ createdAt: new Date(Date.now() - CHAT_ORPHAN_GRACE_MS - 60_000) });
  await purgeChatAttachments();
  assert.equal(await objectExists(objectId), false);
});

test("every role gains chat:use exactly once and a later removal stays removed", async () => {
  const rollback = new Error("rollback");
  await assert.rejects(
    db.transaction(async (tx) => {
      const roles = [
        await tx.orm.public.Role.create({ name: uniqueName("role"), permissions: ["keys:read", "settings:read"] }),
        await tx.orm.public.Role.create({ name: uniqueName("role"), permissions: [] }),
        await tx.orm.public.Role.create({ name: uniqueName("role"), permissions: ["playground:use", "chat:use"] }),
      ];
      await tx.orm.public.Setting.where({ key: CHAT_PERMISSION_ADOPTED }).deleteAndCount();
      assert.ok((await adoptChatPermission(tx)) >= 2);
      const adopted = new Map(
        (await tx.orm.public.Role.where((role) => role.id.in(roles.map((row) => row.id))).all()).map((role) => [role.id, role]),
      );
      assert.deepEqual(adopted.get(roles[0]!.id)?.permissions, ["keys:read", "settings:read", "chat:use"]);
      assert.deepEqual(adopted.get(roles[1]!.id)?.permissions, ["chat:use"]);
      assert.deepEqual(adopted.get(roles[2]!.id)?.permissions, ["playground:use", "chat:use"]);
      assert.equal(adopted.get(roles[0]!.id)?.revision, roles[0]!.revision + 1);
      assert.equal(adopted.get(roles[2]!.id)?.revision, roles[2]!.revision);
      assert.ok(await tx.orm.public.Setting.where({ key: CHAT_PERMISSION_ADOPTED }).first());

      await tx.orm.public.Role.where({ id: roles[0]!.id }).updateAndCount({ permissions: ["keys:read", "settings:read"] });
      assert.equal(await adoptChatPermission(tx), 0);
      const kept = await tx.orm.public.Role.where({ id: roles[0]!.id }).firstOrThrow();
      assert.deepEqual(kept.permissions, ["keys:read", "settings:read"]);
      throw rollback;
    }),
    (err: unknown) => err === rollback,
  );
});

function officeZip(files: Record<string, { content: string; declared?: number }>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, file] of Object.entries(files)) {
    const raw = Buffer.from(file.content);
    const packed = deflateRawSync(raw);
    const declared = file.declared ?? raw.length;
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(declared, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(declared, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, packed);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + packed.length;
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

test("an office file whose zip directory declares too many unpacked bytes is refused before extraction", async () => {
  const session = await chatSession();
  const documentXml = "<w:document><w:body><w:p><w:r><w:t>Quarterly plan</w:t></w:r></w:p></w:body></w:document>";
  const fine = await as(session, async () => uploadAttachment(form(officeZip({ "word/document.xml": { content: documentXml } }), "plan.docx")));
  assert.match((await attachmentRow(fine.id))?.text ?? "", /Quarterly plan/);
  const half = Math.floor(CHAT_MAX_OFFICE_UNPACKED_BYTES / 2) + 1;
  const bomb = officeZip({
    "word/document.xml": { content: documentXml, declared: half },
    "word/styles.xml": { content: "<w:styles/>", declared: half },
  });
  await rejectsProblem(
    as(session, async () => uploadAttachment(form(bomb, "bomb.docx"))),
    "VALIDATION",
    "file",
  );
  const sheet = officeZip({ "xl/workbook.xml": { content: "<workbook/>", declared: CHAT_MAX_OFFICE_UNPACKED_BYTES + 1 } });
  await rejectsProblem(
    as(session, async () => uploadAttachment(form(sheet, "sheet.xlsx"))),
    "VALIDATION",
    "file",
  );
  const rows = await db.orm.public.ChatAttachment.where({ userId: session.user.id }).select("id").all();
  assert.deepEqual(
    rows.map((row) => row.id),
    [fine.id],
  );
  assert.equal((await db.orm.public.StoredObject.where({ kind: CHAT_OBJECT_KIND, owner: session.user.id }).select("id").all()).length, 1);
});

async function signedIn(permissions: Permission[]): Promise<AuthenticatedSession> {
  const role = await db.orm.public.Role.create({ name: uniqueName("chat-role"), permissions });
  roleIds.push(role.id);
  const user = await data.user();
  userIds.push(user.id);
  await db.orm.public.User.where({ id: user.id }).updateAndCount({ roleId: role.id });
  const { cookie } = await createSession(user.id, "TOTP", { ipAddress: null, userAgent: null });
  setRequestHeaders({});
  (await cookies()).set(SESSION_COOKIE, cookie);
  return sessionOf(user, { permissions });
}

function contentRequest(id: string, init: { variant?: string; etag?: string } = {}): [Request, { params: Promise<{ id: string }> }] {
  const origin = new URL(env.NEXT_PUBLIC_APP_URL).origin;
  const url = new URL(`/internal-api/chat/attachments/${id}/content`, origin);
  if (init.variant) url.searchParams.set("variant", init.variant);
  const headers: Record<string, string> = { "sec-fetch-site": "same-origin" };
  if (init.etag) headers["if-none-match"] = init.etag;
  return [new Request(url, { headers }), { params: Promise.resolve({ id }) }];
}

test("the web attachment route revalidates every read with a strong ETag and answers 304 only to the owner", async () => {
  const alice = await signedIn(["chat:use"]);
  const image = await png(80, 40);
  const uploaded = await as(alice, async () => uploadAttachment(form(image, "chart.png")));
  const first = await webAttachmentContent(...contentRequest(uploaded.id));
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), CHAT_ATTACHMENT_REVALIDATE);
  const etag = first.headers.get("etag") ?? "";
  assert.match(etag, /^"[^"]+"$/);
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), image);

  const again = await webAttachmentContent(...contentRequest(uploaded.id, { etag }));
  assert.equal(again.status, 304);
  assert.equal(again.headers.get("cache-control"), CHAT_ATTACHMENT_REVALIDATE);
  assert.equal(again.headers.get("etag"), etag);
  assert.equal((await again.arrayBuffer()).byteLength, 0);

  const thumb = await webAttachmentContent(...contentRequest(uploaded.id, { variant: "thumb", etag }));
  assert.equal(thumb.status, 200);
  assert.notEqual(thumb.headers.get("etag"), etag);
  assert.equal(thumb.headers.get("cache-control"), CHAT_ATTACHMENT_REVALIDATE);

  const app = await as(alice, () => attachmentContent(uploaded.id));
  assert.equal(app.headers.get("cache-control"), CHAT_ATTACHMENT_CACHE);
  assert.equal(app.headers.get("etag"), null);

  await signedIn(["chat:use"]);
  const foreign = await webAttachmentContent(...contentRequest(uploaded.id, { etag }));
  assert.equal(foreign.status, 404);
  assert.equal(foreign.headers.get("etag"), null);

  setRequestHeaders({});
  const anonymous = await webAttachmentContent(...contentRequest(uploaded.id, { etag }));
  assert.equal(anonymous.status, 401);
});
