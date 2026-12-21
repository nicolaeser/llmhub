import assert from "node:assert/strict";
import { test, afterAll, afterEach, beforeAll } from "bun:test";
import { cookies } from "next/headers";
import db from "@/lib/db/prisma";
import { env } from "@/lib/env";
import { SESSION_COOKIE } from "@/lib/auth/cookie";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { createSession } from "@/lib/auth/session";
import { adoptKnowledgePermissions, KNOWLEDGE_PERMISSIONS_ADOPTED } from "@/lib/bootstrap/knowledge-permissions";
import { stopLocalCatalogTasks } from "@/lib/gateway/catalog/catalog-tasks";
import { GateError } from "@/lib/gateway/errors";
import { createKey } from "@/lib/keys/manage";
import { createProvider } from "@/lib/providers/connections";
import { assertKnowledgeEnabled, forgetKnowledgeAccess } from "@/lib/rag/access";
import { addManualDocument } from "@/lib/rag/documents";
import { kickIngest } from "@/lib/rag/ingest";
import {
  createKnowledge,
  createKnowledgeFolder,
  deleteKnowledge,
  deleteKnowledgeFolder,
  loadKnowledge,
  loadKnowledgeAccess,
  loadKnowledgeStore,
  moveKnowledgeDocuments,
  moveKnowledgeFolder,
  readKnowledgeText,
  removeKnowledgeDocuments,
  renameKnowledgeFolder,
  runKnowledgeSource,
  saveKnowledgeText,
  updateKnowledge,
  updateKnowledgePolicy,
  updateKnowledgeSettings,
} from "@/lib/rag/knowledge";
import { attachFiles, consoleFileOwner } from "@/lib/rag/stores";
import { GET as listStoresRoute } from "@/app/api/v1/vector_stores/route";
import { POST as searchRoute } from "@/app/api/v1/vector_stores/[id]/search/route";
import { POST as uploadRoute } from "@/app/internal-api/knowledge/[id]/files/route";
import type { AuthenticatedSession, Permission } from "@/types/auth";
import type { JsonMap } from "@/types/gateway";
import type { VectorStoreView } from "@/types/rag";
import { closeDatabase, ownerSession, uniqueName } from "./support/database";
import { preserveSetting, sessionOf, TestData } from "./support/fixtures";
import { setRequestHeaders } from "./support/next-request.mjs";

const ORIGIN = new URL(env.NEXT_PUBLIC_APP_URL).origin;
const UPSTREAM = "https://knowledge-upstream.test/v1";
const DIMS = 8;
const realFetch = globalThis.fetch;
const MANAGE: Permission[] = ["knowledge:read", "knowledge:manage", "tenancy:read"];

type Hold = { release: () => void; reached: Promise<void>; passed: Promise<void> };

let embedCalls = 0;
let hold: { gate: Promise<void>; reached: () => void; passed: () => void } | null = null;

function vector(text: string): number[] {
  const out = new Array<number>(DIMS).fill(0);
  for (let i = 0; i < text.length; i++) out[i % DIMS]! += text.charCodeAt(i) % 31;
  const norm = Math.hypot(...out) || 1;
  return out.map((value) => value / norm);
}

function holdNextEmbedding(): Hold {
  let release = () => {};
  let reached = () => {};
  let passed = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const reachedPromise = new Promise<void>((resolve) => (reached = resolve));
  const passedPromise = new Promise<void>((resolve) => (passed = resolve));
  hold = { gate, reached, passed };
  return { release, reached: reachedPromise, passed: passedPromise };
}

beforeAll(() => {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${UPSTREAM}/embeddings`) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input: string[] };
      embedCalls += 1;
      const waiting = hold;
      if (waiting) {
        hold = null;
        waiting.reached();
        await waiting.gate;
        waiting.passed();
      }
      return Response.json({
        object: "list",
        data: body.input.map((text, index) => ({ object: "embedding", index, embedding: vector(text) })),
        usage: { prompt_tokens: body.input.length, total_tokens: body.input.length },
      });
    }
    return Response.json({ error: { message: "offline" } }, { status: 404 });
  }) as typeof fetch;
});

afterEach(() => {
  hold = null;
  forgetKnowledgeAccess();
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await closeDatabase();
});

async function embeddingModel(owner: AuthenticatedSession): Promise<{ alias: string; cleanup: () => Promise<void> }> {
  const alias = uniqueName("embed");
  const created = await runAsPrincipal(owner, () =>
    createProvider({ name: uniqueName("upstream"), kind: "openai_compat", baseUrl: UPSTREAM, apiKey: "sk-upstream" }),
  );
  stopLocalCatalogTasks();
  await db.orm.public.ModelGroup.create({
    alias,
    deployments: (relation) => relation.create([{ kind: "openai_compat", providerId: created.provider.id, model: "text-embedding-3-small" }]),
  });
  return {
    alias,
    cleanup: async () => {
      await db.orm.public.ModelGroup.where({ alias }).deleteAndCount();
      await db.orm.public.ProviderConnection.where({ id: created.provider.id }).deleteAndCount();
    },
  };
}

async function companyUser(data: TestData, orgId: string, permissions: Permission[] = MANAGE) {
  const user = await data.user({ orgId });
  return { user, session: sessionOf(user, { permissions }) };
}

function storeInput(orgId: string, model: string, extra: Record<string, unknown> = {}) {
  return {
    orgId,
    projectId: null,
    name: uniqueName("kb"),
    description: "",
    embeddingModel: model,
    embeddingDimensions: 0,
    rerankModel: "",
    ocrModel: "",
    chunkMaxTokens: 400,
    chunkOverlapTokens: 0,
    expiresAfterDays: null,
    ...extra,
  };
}

async function purgeStores(ids: string[]) {
  for (const id of ids) {
    await db.orm.public.StoredObject.where({ owner: consoleFileOwner(id) }).deleteAndCount();
    await db.orm.public.VectorStore.where({ id }).deleteAndCount();
  }
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() - started > timeoutMs) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function rejectsWith(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (err: unknown) => err instanceof Error && err.message === code);
}

function bearer(secret: string, path: string, method: "GET" | "POST", body?: JsonMap): Request {
  return new Request(`http://hub.local${path}`, {
    method,
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

test("roles that could manage companies gain knowledge permissions exactly once", async () => {
  const restoreMarker = await preserveSetting(KNOWLEDGE_PERMISSIONS_ADOPTED);
  const roles = await Promise.all([
    db.orm.public.Role.create({ name: uniqueName("role"), permissions: ["tenancy:read", "tenancy:manage"] }),
    db.orm.public.Role.create({ name: uniqueName("role"), permissions: ["tenancy:read", "keys:read"] }),
    db.orm.public.Role.create({ name: uniqueName("role"), permissions: ["keys:read"] }),
  ]);
  try {
    await db.orm.public.Setting.where({ key: KNOWLEDGE_PERMISSIONS_ADOPTED }).deleteAndCount();
    assert.ok((await adoptKnowledgePermissions()) >= 2);
    const after = await db.orm.public.Role.where((role) => role.id.in(roles.map((row) => row.id))).all();
    const byId = new Map(after.map((role) => [role.id, role]));
    assert.deepEqual(byId.get(roles[0]!.id)?.permissions, ["tenancy:read", "tenancy:manage", "knowledge:read", "knowledge:manage"]);
    assert.deepEqual(byId.get(roles[1]!.id)?.permissions, ["keys:read", "tenancy:read", "knowledge:read"]);
    assert.deepEqual(byId.get(roles[2]!.id)?.permissions, ["keys:read"]);
    assert.equal(byId.get(roles[0]!.id)?.revision, roles[0]!.revision + 1);

    await db.orm.public.Role.where({ id: roles[1]!.id }).update({ permissions: ["keys:read", "tenancy:read"] });
    assert.equal(await adoptKnowledgePermissions(), 0);
    const kept = await db.orm.public.Role.where({ id: roles[1]!.id }).firstOrThrow();
    assert.deepEqual(kept.permissions, ["keys:read", "tenancy:read"]);
  } finally {
    await db.orm.public.Role.where((role) => role.id.in(roles.map((row) => row.id))).deleteAndCount();
    await restoreMarker();
  }
});

test("feature access limits knowledge bases to enabled companies and listed users, for the console and API keys", async () => {
  const owner = await ownerSession();
  const data = new TestData();
  const restoreEnterprise = await preserveSetting("enterprise");
  try {
    const orgA = await data.org();
    const orgB = await data.org();
    const allowed = await companyUser(data, orgA.id);
    const other = await companyUser(data, orgA.id);
    const outsider = await companyUser(data, orgB.id);

    assert.equal((await runAsPrincipal(outsider.session, () => loadKnowledge())).access.enabled, true);
    await rejectsWith(
      runAsPrincipal(allowed.session, () => loadKnowledgeAccess()),
      "FORBIDDEN",
    );

    await runAsPrincipal(owner, () =>
      updateKnowledgeSettings({ access: "selected", storage_limit_mb: null, company_limit_mb: null, store_limit_mb: null }),
    );
    await runAsPrincipal(owner, () =>
      updateKnowledgePolicy({
        orgId: orgA.id,
        enabled: true,
        storageLimitMb: null,
        userLimitMb: null,
        restrictUsers: true,
        userIds: [allowed.user.id, outsider.user.id],
      }),
    );
    const access = await runAsPrincipal(owner, () => loadKnowledgeAccess());
    const policyA = access.policies.find((row) => row.orgId === orgA.id);
    assert.deepEqual([policyA?.enabled, policyA?.userIds], [true, [allowed.user.id]]);
    assert.equal(access.policies.find((row) => row.orgId === orgB.id)?.enabled, false);

    assert.equal((await runAsPrincipal(allowed.session, () => loadKnowledge())).access.enabled, true);
    const blocked = await runAsPrincipal(other.session, () => loadKnowledge());
    assert.deepEqual([blocked.access.enabled, blocked.stores, blocked.canManage], [false, [], false]);
    await rejectsWith(
      runAsPrincipal(other.session, () => createKnowledge(storeInput(orgA.id, ""))),
      "KNOWLEDGE_DISABLED",
    );
    await rejectsWith(
      runAsPrincipal(outsider.session, () => loadKnowledgeStore("vs_missing")),
      "KNOWLEDGE_DISABLED",
    );
    assert.equal((await runAsPrincipal(owner, () => loadKnowledge())).access.enabled, true);

    await assert.rejects(assertKnowledgeEnabled(orgB.id), (err: unknown) => err instanceof GateError && err.status === 403);
    await assertKnowledgeEnabled(orgA.id);
    await assertKnowledgeEnabled(null);

    const projectB = await data.project(orgB.id);
    const keyB = await runAsPrincipal(owner, () => createKey({ alias: uniqueName("key"), projectId: projectB.id }));
    const projectA = await data.project(orgA.id);
    const keyA = await runAsPrincipal(owner, () => createKey({ alias: uniqueName("key"), projectId: projectA.id }));
    const refused = await listStoresRoute(bearer(keyB.key.key, "/api/v1/vector_stores", "GET"));
    assert.equal(refused.status, 403);
    assert.equal(((await refused.json()) as { error: { code: string } }).error.code, "permission_denied");
    const listed = await listStoresRoute(bearer(keyA.key.key, "/api/v1/vector_stores", "GET"));
    assert.equal(listed.status, 200);
  } finally {
    await data.cleanup();
    await restoreEnterprise();
  }
});

test("console stores, folders, text documents, storage limits, and expiry behave and purge their payloads", async () => {
  const owner = await ownerSession();
  const data = new TestData();
  const restoreEnterprise = await preserveSetting("enterprise");
  const model = await embeddingModel(owner);
  const storeIds: string[] = [];
  try {
    const org = await data.org();
    const { store } = await runAsPrincipal(owner, () => createKnowledge(storeInput(org.id, model.alias, { expiresAfterDays: 30 })));
    storeIds.push(store.id);
    assert.equal(store.embeddingModel, model.alias);

    const guides = (await runAsPrincipal(owner, () => createKnowledgeFolder({ storeId: store.id, parentId: null, name: "Guides" }))).folder;
    const deep = (await runAsPrincipal(owner, () => createKnowledgeFolder({ storeId: store.id, parentId: guides.id, name: "Deep" }))).folder;
    await rejectsWith(
      runAsPrincipal(owner, () => createKnowledgeFolder({ storeId: store.id, parentId: null, name: "guides" })),
      "FOLDER_EXISTS",
    );
    await rejectsWith(
      runAsPrincipal(owner, () => moveKnowledgeFolder({ storeId: store.id, id: guides.id, parentId: deep.id })),
      "FOLDER_CYCLE",
    );
    const renamed = await runAsPrincipal(owner, () => renameKnowledgeFolder({ storeId: store.id, id: deep.id, name: "Deeper" }));
    assert.equal(renamed.folders.find((folder) => folder.id === deep.id)?.name, "Deeper");

    const created = await runAsPrincipal(owner, () =>
      saveKnowledgeText({ storeId: store.id, folderId: deep.id, title: "Release notes", content: "# Notes\n\nThe fox jumps." }),
    );
    assert.deepEqual(
      [created.document.origin, created.document.folderId, created.document.filename, created.document.createdBy],
      ["text", deep.id, "release-notes.md", owner.user.id],
    );
    const read = await runAsPrincipal(owner, () => readKnowledgeText({ storeId: store.id, fileId: created.document.fileId }));
    assert.equal(read.text.content, "# Notes\n\nThe fox jumps.");
    const edited = await runAsPrincipal(owner, () =>
      saveKnowledgeText({
        storeId: store.id,
        folderId: deep.id,
        title: "Release notes",
        content: "# Notes\n\nThe fox sleeps.",
        fileId: created.document.fileId,
      }),
    );
    assert.equal(edited.replaced, created.document.fileId);
    assert.equal(
      (await db.orm.public.StoredObject.where({ id: created.document.fileId }).aggregate((aggregate) => ({ rows: aggregate.count() }))).rows,
      0,
    );
    const ingestBy = (await db.orm.public.VectorStoreFile.where({ storeId: store.id, fileId: edited.document.fileId }).firstOrThrow())
      .ingestBy as JsonMap;
    assert.deepEqual([ingestBy.kind, ingestBy.storeId], ["store", store.id]);

    const moved = await runAsPrincipal(owner, () =>
      moveKnowledgeDocuments({ storeId: store.id, fileIds: [edited.document.fileId], folderId: guides.id }),
    );
    assert.equal(moved.moved, 1);

    await runAsPrincipal(owner, () =>
      updateKnowledge({
        id: store.id,
        name: store.name,
        description: "",
        rerankModel: "",
        ocrModel: "",
        expiresAfterDays: 30,
        storageLimitMb: 1,
      }),
    );
    const big = "x".repeat(1_100_000);
    await rejectsWith(
      runAsPrincipal(owner, () => saveKnowledgeText({ storeId: store.id, folderId: null, title: "Big", content: big })),
      "STORAGE_LIMIT_REACHED",
    );
    await runAsPrincipal(owner, () =>
      updateKnowledge({
        id: store.id,
        name: store.name,
        description: "",
        rerankModel: "",
        ocrModel: "",
        expiresAfterDays: 30,
        storageLimitMb: null,
      }),
    );
    await runAsPrincipal(owner, () =>
      updateKnowledgePolicy({ orgId: org.id, enabled: true, storageLimitMb: 1, userLimitMb: null, restrictUsers: false, userIds: [] }),
    );
    await rejectsWith(
      runAsPrincipal(owner, () => saveKnowledgeText({ storeId: store.id, folderId: null, title: "Big", content: big })),
      "STORAGE_LIMIT_REACHED",
    );
    await runAsPrincipal(owner, () =>
      updateKnowledgePolicy({ orgId: org.id, enabled: true, storageLimitMb: null, userLimitMb: null, restrictUsers: false, userIds: [] }),
    );

    const longAgo = new Date(Date.now() - 100 * 86_400_000);
    await db.orm.public.VectorStore.where({ id: store.id }).update({ lastActiveAt: longAgo, expiresAt: new Date(Date.now() + 86_400_000) });
    const unchanged = await runAsPrincipal(owner, () =>
      updateKnowledge({
        id: store.id,
        name: store.name,
        description: "",
        rerankModel: "",
        ocrModel: "",
        expiresAfterDays: 30,
      }),
    );
    assert.ok(Date.parse(unchanged.store.expiresAt ?? "") < Date.now() + 2 * 86_400_000);
    const shortened = await runAsPrincipal(owner, () =>
      updateKnowledge({
        id: store.id,
        name: store.name,
        description: "",
        rerankModel: "",
        ocrModel: "",
        expiresAfterDays: 7,
      }),
    );
    const expiresAt = Date.parse(shortened.store.expiresAt ?? "");
    assert.ok(expiresAt > Date.now() + 6 * 86_400_000 && expiresAt < Date.now() + 8 * 86_400_000);

    const inDeep = await runAsPrincipal(owner, () =>
      saveKnowledgeText({ storeId: store.id, folderId: deep.id, title: "Inside", content: "Nested text" }),
    );
    const removed = await runAsPrincipal(owner, () => deleteKnowledgeFolder({ storeId: store.id, id: guides.id }));
    assert.deepEqual(new Set(removed.folderIds), new Set([guides.id, deep.id]));
    assert.equal(removed.removed, 2);
    assert.equal(
      (
        await db.orm.public.StoredObject.where((object) => object.id.in([inDeep.document.fileId, edited.document.fileId])).aggregate(
          (aggregate) => ({ rows: aggregate.count() }),
        )
      ).rows,
      0,
    );
    assert.equal(
      (await db.orm.public.KnowledgeFolder.where({ storeId: store.id }).aggregate((aggregate) => ({ rows: aggregate.count() }))).rows,
      0,
    );

    const last = await runAsPrincipal(owner, () => saveKnowledgeText({ storeId: store.id, folderId: null, title: "Last", content: "Bye" }));
    const bulk = await runAsPrincipal(owner, () => removeKnowledgeDocuments({ storeId: store.id, fileIds: [last.document.fileId] }));
    assert.equal(bulk.removed, 1);
    await runAsPrincipal(owner, () => saveKnowledgeText({ storeId: store.id, folderId: null, title: "Kept", content: "Stay" }));
    await runAsPrincipal(owner, () => deleteKnowledge(store.id));
    assert.equal(
      (await db.orm.public.StoredObject.where({ owner: consoleFileOwner(store.id) }).aggregate((aggregate) => ({ rows: aggregate.count() })))
        .rows,
      0,
    );
  } finally {
    await purgeStores(storeIds);
    await model.cleanup();
    await data.cleanup();
    await restoreEnterprise();
  }
});

test("a company session cannot read or change another company's stores, folders, sources, or files", async () => {
  const owner = await ownerSession();
  const data = new TestData();
  const model = await embeddingModel(owner);
  const storeIds: string[] = [];
  try {
    const orgA = await data.org();
    const orgB = await data.org();
    const { session } = await companyUser(data, orgA.id);
    const own = (await runAsPrincipal(session, () => createKnowledge(storeInput(orgA.id, model.alias)))).store;
    const foreign = (await runAsPrincipal(owner, () => createKnowledge(storeInput(orgB.id, model.alias)))).store;
    storeIds.push(own.id, foreign.id);
    await rejectsWith(
      runAsPrincipal(session, () => createKnowledge(storeInput(orgB.id, model.alias))),
      "FORBIDDEN",
    );
    const folder = (await runAsPrincipal(owner, () => createKnowledgeFolder({ storeId: foreign.id, parentId: null, name: "B" }))).folder;
    const text = await runAsPrincipal(owner, () => saveKnowledgeText({ storeId: foreign.id, folderId: null, title: "B", content: "secret" }));
    const source = await db.orm.public.KnowledgeSource.create({ storeId: foreign.id, kind: "crawl", name: "B site" });

    await rejectsWith(
      runAsPrincipal(session, () => loadKnowledgeStore(foreign.id)),
      "NOT_FOUND",
    );
    await rejectsWith(
      runAsPrincipal(session, () => deleteKnowledge(foreign.id)),
      "NOT_FOUND",
    );
    await rejectsWith(
      runAsPrincipal(session, () => createKnowledgeFolder({ storeId: foreign.id, parentId: null, name: "x" })),
      "NOT_FOUND",
    );
    await rejectsWith(
      runAsPrincipal(session, () => createKnowledgeFolder({ storeId: own.id, parentId: folder.id, name: "x" })),
      "FOLDER_NOT_FOUND",
    );
    await rejectsWith(
      runAsPrincipal(session, () => renameKnowledgeFolder({ storeId: own.id, id: folder.id, name: "x" })),
      "FOLDER_NOT_FOUND",
    );
    await rejectsWith(
      runAsPrincipal(session, () => deleteKnowledgeFolder({ storeId: own.id, id: folder.id })),
      "FOLDER_NOT_FOUND",
    );
    await rejectsWith(
      runAsPrincipal(session, () => runKnowledgeSource({ storeId: own.id, id: source.id })),
      "SOURCE_NOT_FOUND",
    );
    await rejectsWith(
      runAsPrincipal(session, () => readKnowledgeText({ storeId: own.id, fileId: text.document.fileId })),
      "NOT_FOUND",
    );
    await rejectsWith(
      runAsPrincipal(session, () => moveKnowledgeDocuments({ storeId: own.id, fileIds: [text.document.fileId], folderId: folder.id })),
      "FOLDER_NOT_FOUND",
    );
    const removed = await runAsPrincipal(session, () => removeKnowledgeDocuments({ storeId: own.id, fileIds: [text.document.fileId] }));
    assert.equal(removed.removed, 0);
    assert.equal(
      (await db.orm.public.StoredObject.where({ id: text.document.fileId }).aggregate((aggregate) => ({ rows: aggregate.count() }))).rows,
      1,
    );
    const visible = await runAsPrincipal(session, () => loadKnowledge());
    assert.deepEqual(
      visible.stores.map((store) => store.id),
      [own.id],
    );
  } finally {
    await purgeStores(storeIds);
    await model.cleanup();
    await data.cleanup();
  }
});

test("the upload route files a document, ingest indexes it for a blocked uploader, bills the project, and search finds it", async () => {
  const owner = await ownerSession();
  const data = new TestData();
  const model = await embeddingModel(owner);
  const storeIds: string[] = [];
  const roleIds: string[] = [];
  try {
    const org = await data.org();
    const project = await data.project(org.id);
    const { store } = await runAsPrincipal(owner, () => createKnowledge(storeInput(org.id, model.alias, { projectId: project.id })));
    storeIds.push(store.id);
    const folder = (await runAsPrincipal(owner, () => createKnowledgeFolder({ storeId: store.id, parentId: null, name: "Docs" }))).folder;

    const role = await db.orm.public.Role.create({ name: uniqueName("role"), permissions: MANAGE });
    roleIds.push(role.id);
    const uploader = await data.user({ orgId: org.id });
    await db.orm.public.User.where({ id: uploader.id }).update({ roleId: role.id });
    const { cookie } = await createSession(uploader.id, "TOTP", { ipAddress: null, userAgent: null });
    setRequestHeaders({});
    (await cookies()).set(SESSION_COOKIE, cookie);

    const form = new FormData();
    form.append("file", new File(["# Fox guide\n\nThe quick brown fox jumps over the lazy dog."], "guide.md", { type: "text/markdown" }));
    form.append("folderId", folder.id);
    const res = await uploadRoute(
      new Request(`${ORIGIN}/internal-api/knowledge/${store.id}/files`, { method: "POST", headers: { origin: ORIGIN }, body: form }),
      { params: Promise.resolve({ id: store.id }) },
    );
    assert.equal(res.status, 200, await res.clone().text());
    const uploaded = (await res.json()) as { store: VectorStoreView; document: { fileId: string; folderId: string; createdBy: string } };
    assert.deepEqual([uploaded.document.folderId, uploaded.document.createdBy], [folder.id, uploader.id]);

    await db.orm.public.User.where({ id: uploader.id }).update({ blocked: true });
    kickIngest();
    const row = await waitFor(
      () => db.orm.public.VectorStoreFile.where({ storeId: store.id, fileId: uploaded.document.fileId }).firstOrThrow(),
      (value) => value.status !== "in_progress",
    );
    assert.equal(row.status, "completed", JSON.stringify(row.lastError));
    assert.ok(row.chunkCount > 0 && row.bytes > 0);
    const usage = await db.orm.public.UsageDaily.where({ projectId: project.id, model: model.alias }).first();
    assert.ok(usage, "embedding usage is booked to the store's project");

    await db.orm.public.VectorStore.where({ id: store.id }).update({ storageLimitMb: 1 });
    await db.orm.public.User.where({ id: uploader.id }).update({ blocked: false });
    const tooBig = new FormData();
    tooBig.append("file", new File(["y".repeat(1_200_000)], "big.txt", { type: "text/plain" }));
    const limited = await uploadRoute(
      new Request(`${ORIGIN}/internal-api/knowledge/${store.id}/files`, { method: "POST", headers: { origin: ORIGIN }, body: tooBig }),
      { params: Promise.resolve({ id: store.id }) },
    );
    assert.equal(limited.status, 422);
    assert.equal(((await limited.json()) as { code: string }).code, "STORAGE_LIMIT_REACHED");

    const key = await runAsPrincipal(owner, () => createKey({ alias: uniqueName("key"), projectId: project.id }));
    const found = await searchRoute(bearer(key.key.key, `/api/v1/vector_stores/${store.id}/search`, "POST", { query: "quick brown fox" }), {
      params: Promise.resolve({ id: store.id }),
    });
    assert.equal(found.status, 200, await found.clone().text());
    const hits = ((await found.json()) as { data: { file_id: string }[] }).data;
    assert.equal(hits[0]?.file_id, uploaded.document.fileId);
  } finally {
    await purgeStores(storeIds);
    await db.orm.public.UsageDaily.where({ model: model.alias }).deleteAndCount();
    await db.orm.public.RequestLog.where({ model: model.alias }).deleteAndCount();
    await model.cleanup();
    await data.cleanup();
    await db.orm.public.Role.where((role) => role.id.in(roleIds)).deleteAndCount();
  }
});

test("re-attaching a file while it ingests lets only the newest generation write chunks", async () => {
  const owner = await ownerSession();
  const data = new TestData();
  const model = await embeddingModel(owner);
  const storeIds: string[] = [];
  try {
    const org = await data.org();
    const { store } = await runAsPrincipal(owner, () =>
      createKnowledge(storeInput(org.id, model.alias, { chunkMaxTokens: 4000, chunkOverlapTokens: 0 })),
    );
    storeIds.push(store.id);
    const row = await db.orm.public.VectorStore.where({ id: store.id }).firstOrThrow();
    const text = Array.from({ length: 120 }, (_, i) => `Sentence number ${i} talks about foxes and dogs.`).join(" ");
    const stalled = holdNextEmbedding();
    const calls = embedCalls;
    const first = await addManualDocument({
      store: row,
      origin: "text",
      filename: "foxes.md",
      title: "Foxes",
      contentType: "text/markdown",
      payload: new TextEncoder().encode(text),
      folderId: null,
      createdBy: owner.user.id,
    });
    await stalled.reached;
    const before = await db.orm.public.VectorStoreFile.where({ storeId: store.id, fileId: first.fileId }).firstOrThrow();
    await attachFiles({
      store: row,
      fileOwner: consoleFileOwner(store.id),
      snapshot: { kind: "store", storeId: store.id, orgId: org.id, actor: owner.user.id },
      files: [{ fileId: first.fileId, chunk: { type: "static", maxTokens: 100, overlapTokens: 0 }, attributes: {} }],
      batchId: "",
    });
    kickIngest();
    const winner = await waitFor(
      () => db.orm.public.VectorStoreFile.where({ storeId: store.id, fileId: first.fileId }).firstOrThrow(),
      (value) => value.status === "completed",
    );
    assert.equal(winner.status, "completed");
    assert.equal(winner.generation, before.generation + 1);
    const winnerChunks = (
      await db.orm.public.VectorChunk.where({ storeId: store.id, fileId: first.fileId }).aggregate((aggregate) => ({ rows: aggregate.count() }))
    ).rows;
    assert.ok(winnerChunks > 1);

    stalled.release();
    await stalled.passed;
    await new Promise((resolve) => setTimeout(resolve, 500));
    const settled = await db.orm.public.VectorStoreFile.where({ storeId: store.id, fileId: first.fileId }).firstOrThrow();
    assert.deepEqual([settled.status, settled.chunkCount, settled.generation], ["completed", winnerChunks, winner.generation]);
    assert.equal(
      (
        await db.orm.public.VectorChunk.where({ storeId: store.id, fileId: first.fileId }).aggregate((aggregate) => ({
          rows: aggregate.count(),
        }))
      ).rows,
      winnerChunks,
    );
    assert.ok(embedCalls > calls);
  } finally {
    await purgeStores(storeIds);
    await db.orm.public.UsageDaily.where({ model: model.alias }).deleteAndCount();
    await db.orm.public.RequestLog.where({ model: model.alias }).deleteAndCount();
    await model.cleanup();
    await data.cleanup();
  }
});
