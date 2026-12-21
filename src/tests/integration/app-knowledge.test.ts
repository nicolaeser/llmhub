import assert from "node:assert/strict";
import { test, afterAll, afterEach, beforeAll } from "bun:test";
import db from "@/lib/db/prisma";
import { PERMISSIONS as P } from "@/lib/auth/permissions";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { stopLocalCatalogTasks } from "@/lib/gateway/catalog/catalog-tasks";
import { createProvider } from "@/lib/providers/connections";
import { forgetKnowledgeAccess } from "@/lib/rag/access";
import { consoleFileOwner } from "@/lib/rag/stores";
import { GET as knowledgeGet, POST as knowledgePost } from "@/app/api/app/v1/knowledge/route";
import { DELETE as storeDelete, GET as storeGet } from "@/app/api/app/v1/knowledge/[id]/route";
import { GET as storeFiles } from "@/app/api/app/v1/knowledge/[id]/files/route";
import { GET as activityGet } from "@/app/api/app/v1/knowledge/activity/route";
import { GET as accessGet } from "@/app/api/app/v1/knowledge/access/route";
import { PUT as accessSettingsPut } from "@/app/api/app/v1/knowledge/access/settings/route";
import { PUT as accessPolicyPut } from "@/app/api/app/v1/knowledge/access/policies/[orgId]/route";
import { POST as patternsPost } from "@/app/api/app/v1/knowledge/crawl/patterns/route";
import { POST as previewPost } from "@/app/api/app/v1/knowledge/[id]/crawl/preview/route";
import { POST as documentsMove } from "@/app/api/app/v1/knowledge/[id]/documents/move/route";
import { POST as documentsRemove } from "@/app/api/app/v1/knowledge/[id]/documents/remove/route";
import { POST as folderPost } from "@/app/api/app/v1/knowledge/[id]/folders/route";
import { DELETE as folderDelete, PATCH as folderPatch } from "@/app/api/app/v1/knowledge/[id]/folders/[folderId]/route";
import { POST as textPost } from "@/app/api/app/v1/knowledge/[id]/texts/route";
import { GET as textGet, PUT as textPut } from "@/app/api/app/v1/knowledge/[id]/texts/[fileId]/route";
import { GET as sourcesGet } from "@/app/api/app/v1/knowledge/[id]/sources/route";
import { DELETE as sourceDelete } from "@/app/api/app/v1/knowledge/[id]/sources/[sourceId]/route";
import { POST as sourceRun } from "@/app/api/app/v1/knowledge/[id]/sources/[sourceId]/run/route";
import { POST as crawlPost } from "@/app/api/app/v1/knowledge/[id]/sources/crawl/route";
import { PUT as crawlPut } from "@/app/api/app/v1/knowledge/[id]/sources/crawl/[sourceId]/route";
import { GET as connectionsGet, POST as connectionsPost } from "@/app/api/app/v1/knowledge/[id]/connections/route";
import {
  DELETE as connectionDelete,
  PATCH as connectionPatch,
} from "@/app/api/app/v1/knowledge/[id]/connections/[connectionId]/route";
import { POST as connectionBrowse } from "@/app/api/app/v1/knowledge/[id]/connections/[connectionId]/browse/route";
import { DELETE as connectionOAuthDelete } from "@/app/api/app/v1/knowledge/[id]/connections/[connectionId]/oauth/route";
import { PUT as connectionSitePut } from "@/app/api/app/v1/knowledge/[id]/connections/[connectionId]/site/route";
import { GET as playgroundKnowledge } from "@/app/api/app/v1/playground/knowledge/route";
import { appCall as call, appSignIn, signedInWithRole } from "./support/app-api";
import { closeDatabase, ownerSession, uniqueName } from "./support/database";
import { enrollTotp, givePassword } from "./support/factors";
import { preserveSetting, TestData } from "./support/fixtures";
import type { Permission } from "@/types/auth";

const UPSTREAM = "https://knowledge-upstream.test/v1";
const DIMS = 8;
const realFetch = globalThis.fetch;
const MANAGE: Permission[] = [P.KNOWLEDGE_READ, P.KNOWLEDGE_MANAGE, P.TENANCY_READ, P.PLAYGROUND_USE];

function vector(text: string): number[] {
  const out = new Array<number>(DIMS).fill(0);
  for (let i = 0; i < text.length; i++) out[i % DIMS]! += text.charCodeAt(i) % 31;
  const norm = Math.hypot(...out) || 1;
  return out.map((value) => value / norm);
}

beforeAll(() => {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${UPSTREAM}/embeddings`) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input: string[] };
      return Response.json({
        object: "list",
        data: body.input.map((text, index) => ({ object: "embedding", index, embedding: vector(text) })),
        usage: { prompt_tokens: body.input.length, total_tokens: body.input.length },
      });
    }
    return Response.json({ error: { message: "offline" } }, { status: 404 });
  }) as typeof fetch;
});

afterEach(() => forgetKnowledgeAccess());

afterAll(async () => {
  globalThis.fetch = realFetch;
  await closeDatabase();
});

async function embeddingModel() {
  const owner = await ownerSession();
  const alias = uniqueName("embed");
  const created = await runAsPrincipal(owner, () =>
    createProvider({ name: uniqueName("upstream"), kind: "openai_compat", baseUrl: UPSTREAM, apiKey: "sk-upstream" }),
  );
  stopLocalCatalogTasks();
  await db.orm.public.ModelGroup.create({
    alias,
    deployments: (deployments) =>
      deployments.create([{ kind: "openai_compat", providerId: created.provider.id, model: "text-embedding-3-small" }]),
  });
  return {
    alias,
    cleanup: async () => {
      await db.orm.public.ModelGroup.where({ alias }).deleteAndCount();
      await db.orm.public.ProviderConnection.where({ id: created.provider.id }).deleteAndCount();
      await db.orm.public.User.where({ id: owner.user.id }).deleteAndCount();
    },
  };
}

async function companySignedIn(data: TestData, orgId: string, permissions: readonly Permission[], roleIds: string[]) {
  const role = await db.orm.public.Role.create({ name: uniqueName("role"), permissions: [...permissions] });
  roleIds.push(role.id);
  const user = await data.user({ orgId });
  await db.orm.public.User.where({ id: user.id }).update({ roleId: role.id });
  const password = await givePassword(user.id);
  const { secret } = await enrollTotp(user.id);
  return { user, token: await appSignIn(user.email, password, secret) };
}

function storeInput(orgId: string, model: string) {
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
  };
}

async function purgeStores(ids: string[]) {
  for (const id of ids) {
    await db.orm.public.StoredObject.where({ owner: consoleFileOwner(id) }).deleteAndCount();
    await db.orm.public.VectorStore.where({ id }).deleteAndCount();
  }
}

function rawStore(orgId: string, model = "it-embed") {
  return db.orm.public.VectorStore.create({ id: uniqueName("vs"), orgId, name: uniqueName("kb"), embeddingModel: model });
}

type Data = Record<string, unknown>;

test("the app API covers a knowledge base's detail, folders, text documents, bulk moves and removals, and crawl checks", async () => {
  const data = new TestData();
  const roleIds: string[] = [];
  const model = await embeddingModel();
  const storeIds: string[] = [];
  try {
    const org = await data.org();
    const { token } = await signedInWithRole(data, MANAGE, roleIds);
    const created = await call(knowledgePost, { method: "POST", token, body: storeInput(org.id, model.alias) });
    assert.equal(created.status, 200, JSON.stringify(created));
    const storeId = (created.data!.store as { id: string }).id;
    storeIds.push(storeId);
    const params = { id: storeId };

    const detail = await call(storeGet, { token, params });
    assert.equal(detail.status, 200);
    assert.deepEqual([(detail.data!.detail as Data).folders, (detail.data!.detail as Data).documents], [[], []]);
    assert.equal(detail.data?.canManage, true);
    const polled = await call(storeGet, { token, params, search: "?setup=0" });
    assert.deepEqual([polled.data?.models, polled.data?.vectorHealth], [[], null]);
    assert.equal((await call(storeGet, { token, params, search: "?setup=maybe" })).status, 400);

    const guides = await call(folderPost, { method: "POST", token, params, body: { parentId: null, name: "Guides" } });
    assert.equal(guides.status, 200, JSON.stringify(guides));
    const guidesId = (guides.data!.folder as { id: string }).id;
    const deep = await call(folderPost, { method: "POST", token, params, body: { parentId: guidesId, name: "Deep" } });
    const deepId = (deep.data!.folder as { id: string }).id;
    assert.equal((await call(folderPost, { method: "POST", token, params, body: { parentId: null, name: "Guides" } })).code, "FOLDER_EXISTS");
    const folderParams = { id: storeId, folderId: deepId };
    const renamed = await call(folderPatch, { method: "PATCH", token, params: folderParams, body: { name: "Deeper" } });
    assert.ok((renamed.data!.folders as { id: string; name: string }[]).some((row) => row.id === deepId && row.name === "Deeper"));
    const moved = await call(folderPatch, { method: "PATCH", token, params: folderParams, body: { parentId: null } });
    assert.ok((moved.data!.folders as { id: string; parentId: string | null }[]).some((row) => row.id === deepId && row.parentId === null));
    for (const body of [{}, { name: "x", parentId: null }]) {
      assert.equal((await call(folderPatch, { method: "PATCH", token, params: folderParams, body })).status, 422);
    }

    const text = await call(textPost, {
      method: "POST",
      token,
      params,
      body: { folderId: guidesId, title: "Readme", content: "hello knowledge" },
    });
    assert.equal(text.status, 200, JSON.stringify(text));
    const fileId = (text.data!.document as { fileId: string }).fileId;
    assert.equal(text.data?.replaced, null);
    const read = await call(textGet, { token, params: { id: storeId, fileId } });
    assert.deepEqual([(read.data!.text as Data).title, (read.data!.text as Data).content], ["Readme", "hello knowledge"]);
    const replaced = await call(textPut, {
      method: "PUT",
      token,
      params: { id: storeId, fileId },
      body: { folderId: guidesId, title: "Readme", content: "second version" },
    });
    assert.equal(replaced.data?.replaced, fileId);
    const nextId = (replaced.data!.document as { fileId: string }).fileId;
    assert.notEqual(nextId, fileId);

    const shifted = await call(documentsMove, { method: "POST", token, params, body: { fileIds: [nextId], folderId: deepId } });
    assert.equal(shifted.data?.moved, 1);
    const files = await call(storeFiles, { token, params });
    const listed = files.data?.documents as { fileId: string; folderId: string | null }[];
    assert.deepEqual(listed.map((row) => [row.fileId, row.folderId]), [[nextId, deepId]]);
    const activity = await call(activityGet, { token, search: `?storeIds=${storeId}` });
    assert.equal(activity.status, 200);
    assert.equal((await call(documentsRemove, { method: "POST", token, params, body: { fileIds: [nextId] } })).data?.removed, 1);
    const dropped = await call(folderDelete, { method: "DELETE", token, params: { id: storeId, folderId: guidesId } });
    assert.deepEqual(dropped.data?.folderIds, [guidesId]);
    assert.deepEqual((await call(sourcesGet, { token, params })).data?.sources, []);

    const patterns = await call(patternsPost, {
      method: "POST",
      token,
      body: { include: [{ type: "glob", value: "/docs/**" }], exclude: [{ type: "regex", value: "(" }], url: "https://example.com/docs/a" },
    });
    assert.deepEqual([(patterns.data!.include as Data[])[0]?.ok, (patterns.data!.exclude as Data[])[0]?.ok, patterns.data?.url], [true, false, null]);
    const verdict = await call(patternsPost, {
      method: "POST",
      token,
      body: { include: [{ type: "glob", value: "/docs/**" }], exclude: [], url: "https://example.com/blog/a" },
    });
    assert.equal(verdict.data?.url, "not_included");
    const blocked = { mode: "single", url: "http://127.0.0.1/" };
    assert.equal((await call(previewPost, { method: "POST", token, params, body: blocked })).code, "CRAWL_URL_BLOCKED");
    assert.equal(
      (await call(crawlPost, { method: "POST", token, params, body: { config: blocked } })).code,
      "CRAWL_URL_BLOCKED",
    );

    assert.equal((await call(storeDelete, { method: "DELETE", token, params })).status, 200);
    assert.equal((await call(storeGet, { token, params })).code, "NOT_FOUND");
  } finally {
    await purgeStores(storeIds);
    await data.cleanup();
    if (roleIds.length) await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
    await model.cleanup();
  }
});

test("sources and connections stay bound to the knowledge base in the path and to its company", async () => {
  const data = new TestData();
  const roleIds: string[] = [];
  const storeIds: string[] = [];
  const orgIds: string[] = [];
  try {
    const orgA = await data.org();
    const orgB = await data.org();
    orgIds.push(orgA.id, orgB.id);
    const [storeA, storeB] = [await rawStore(orgA.id), await rawStore(orgB.id)];
    storeIds.push(storeA.id, storeB.id);
    const sourceB = await db.orm.public.KnowledgeSource.create({
      storeId: storeB.id,
      kind: "crawl",
      name: "b",
      config: { mode: "single", url: "https://example.com/" },
    });
    const { token } = await signedInWithRole(data, MANAGE, roleIds);
    const crawl = { config: { mode: "single", url: "https://example.com/" } };
    const wrongStore = { id: storeA.id, sourceId: sourceB.id };
    assert.equal((await call(crawlPut, { method: "PUT", token, params: wrongStore, body: crawl })).code, "SOURCE_NOT_FOUND");
    assert.equal((await call(sourceRun, { method: "POST", token, params: wrongStore })).code, "SOURCE_NOT_FOUND");
    assert.equal((await call(sourceDelete, { method: "DELETE", token, params: wrongStore })).code, "SOURCE_NOT_FOUND");
    assert.equal(
      (await db.orm.public.KnowledgeSource.where({ id: sourceB.id }).aggregate((a) => ({ total: a.count() }))).total,
      1,
    );

    const connection = {
      provider: "webdav",
      name: "Team share",
      config: { baseUrl: "https://dav.example.com/remote.php/dav", username: "reader" },
      secret: { password: "dav-secret-value" },
    };
    const created = await call(connectionsPost, { method: "POST", token, params: { id: storeA.id }, body: connection });
    assert.equal(created.status, 200, JSON.stringify(created));
    assert.equal(JSON.stringify(created.data).includes("dav-secret-value"), false);
    const connectionId = (created.data!.connection as { id: string }).id;
    const listedA = await call(connectionsGet, { token, params: { id: storeA.id } });
    assert.ok((listedA.data!.connections as { id: string }[]).some((row) => row.id === connectionId));
    const listedB = await call(connectionsGet, { token, params: { id: storeB.id } });
    assert.equal((listedB.data!.connections as { id: string }[]).some((row) => row.id === connectionId), false);
    const otherCompany = { id: storeB.id, connectionId };
    const rename = { name: "Renamed", config: connection.config, secret: {} };
    assert.equal((await call(connectionPatch, { method: "PATCH", token, params: otherCompany, body: rename })).code, "NOT_FOUND");
    assert.equal((await call(connectionDelete, { method: "DELETE", token, params: otherCompany })).code, "NOT_FOUND");
    assert.equal(
      (await call(connectionBrowse, { method: "POST", token, params: otherCompany, body: { location: {} } })).code,
      "NOT_FOUND",
    );
    assert.equal((await call(connectionOAuthDelete, { method: "DELETE", token, params: otherCompany })).code, "NOT_FOUND");
    assert.equal(
      (await call(connectionSitePut, { method: "PUT", token, params: otherCompany, body: { siteId: "s1" } })).code,
      "NOT_FOUND",
    );
    const own = { id: storeA.id, connectionId };
    assert.equal((await call(connectionOAuthDelete, { method: "DELETE", token, params: own })).code, "VALIDATION");
    assert.equal((await call(connectionSitePut, { method: "PUT", token, params: own, body: { siteId: "s1" } })).code, "VALIDATION");
    const patched = await call(connectionPatch, { method: "PATCH", token, params: own, body: rename });
    assert.equal((patched.data!.connection as { name: string }).name, "Renamed");
    assert.equal((await call(connectionDelete, { method: "DELETE", token, params: own })).status, 200);
  } finally {
    if (orgIds.length) await db.orm.public.KnowledgeConnection.where((row) => row.orgId.in(orgIds)).deleteAndCount();
    await purgeStores(storeIds);
    await data.cleanup();
    if (roleIds.length) await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  }
});

test("company access limits are platform-only on the app API and switch a company's knowledge bases off and on", async () => {
  const data = new TestData();
  const roleIds: string[] = [];
  const storeIds: string[] = [];
  const restoreEnterprise = await preserveSetting("enterprise");
  try {
    const orgA = await data.org();
    const orgB = await data.org();
    const [storeA, storeB] = [await rawStore(orgA.id), await rawStore(orgB.id)];
    storeIds.push(storeA.id, storeB.id);
    const governor = await signedInWithRole(data, [...MANAGE, P.SETTINGS_MANAGE], roleIds);
    const member = await companySignedIn(data, orgA.id, MANAGE, roleIds);

    assert.equal((await call(storeGet, { token: member.token, params: { id: storeB.id } })).code, "NOT_FOUND");
    assert.equal((await call(storeGet, { token: member.token, params: { id: storeA.id } })).status, 200);
    const offered = await call(playgroundKnowledge, { token: member.token });
    assert.deepEqual(
      (offered.data!.knowledgeBases as { id: string }[]).map((row) => row.id),
      [storeA.id],
    );
    assert.match(String((await call(accessGet, { token: member.token })).code), /^(FORBIDDEN|PLATFORM_ONLY)$/);
    assert.equal((await call(accessGet, { token: governor.token })).status, 200);

    const selected = { access: "selected", storage_limit_mb: null, company_limit_mb: null, store_limit_mb: null };
    assert.equal((await call(accessSettingsPut, { method: "PUT", token: governor.token, body: selected })).status, 200);
    forgetKnowledgeAccess();
    assert.equal((await call(storeGet, { token: member.token, params: { id: storeA.id } })).code, "KNOWLEDGE_DISABLED");
    assert.equal(((await call(knowledgeGet, { token: member.token })).data!.access as { enabled: boolean }).enabled, false);

    const policy = { enabled: true, storageLimitMb: null, userLimitMb: null, restrictUsers: false, userIds: [] };
    const saved = await call(accessPolicyPut, { method: "PUT", token: governor.token, params: { orgId: orgA.id }, body: policy });
    assert.equal(saved.status, 200, JSON.stringify(saved));
    forgetKnowledgeAccess();
    assert.equal((await call(storeGet, { token: member.token, params: { id: storeA.id } })).status, 200);
  } finally {
    await restoreEnterprise();
    await purgeStores(storeIds);
    await data.cleanup();
    if (roleIds.length) await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  }
});
