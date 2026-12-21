import assert from "node:assert/strict";
import { test } from "bun:test";
import { withKnowledgePermissions } from "@/lib/bootstrap/knowledge-permissions";
import { companyEnabled, userAllowed } from "@/lib/rag/access";
import { folderDepth, subtreeIds, textFilename } from "@/lib/rag/folders";
import { normalizeKnowledgeSettings } from "@/lib/settings/enterprise";
import { knowledgeSettingsSchema, textDocumentSchema, createFolderSchema } from "@/schemas/rag";
import {
  ALL,
  childFolders,
  filtersActive,
  folderDocumentCount,
  folderPathLabel,
  matchesFilters,
  typeOptions,
} from "@/app/(app)/knowledge/_components/documents-view";
import { applyMarkdownFormat } from "@/app/(app)/knowledge/_components/markdown-format";
import { busyStoreIds, detailBusy, mergeStores } from "@/app/(app)/knowledge/_components/store-activity";
import { expiryPreview, meterPercent, meterTone } from "@/app/(app)/knowledge/_components/store-expiry";
import type { KnowledgeDocumentView, KnowledgeFolderView } from "@/types/knowledge";
import type { VectorStoreView } from "@/types/rag";

function folder(id: string, parentId: string | null, name = id): KnowledgeFolderView {
  return { id, storeId: "vs_1", parentId, name, createdAt: "2026-12-01T00:00:00.000Z" };
}

function document(fileId: string, patch: Partial<KnowledgeDocumentView> = {}): KnowledgeDocumentView {
  return {
    fileId,
    storeId: "vs_1",
    folderId: null,
    sourceId: null,
    origin: "file",
    filename: `${fileId}.pdf`,
    title: fileId,
    externalId: "",
    contentType: "",
    status: "completed",
    error: null,
    bytes: 1,
    usageBytes: 1,
    chunkCount: 1,
    createdBy: "u1",
    createdByName: "Ada",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...patch,
  };
}

test("the permission upgrade adds knowledge permissions next to the tenancy ones only", () => {
  assert.deepEqual(withKnowledgePermissions(["tenancy:read", "tenancy:manage"]), [
    "tenancy:read",
    "tenancy:manage",
    "knowledge:read",
    "knowledge:manage",
  ]);
  assert.deepEqual(withKnowledgePermissions(["tenancy:read", "keys:read"]), ["keys:read", "tenancy:read", "knowledge:read"]);
  assert.equal(withKnowledgePermissions(["tenancy:read", "knowledge:read"]), null);
  assert.equal(withKnowledgePermissions(["keys:read", "unknown:perm"]), null);
});

test("company access follows the policy, then the platform mode, and user lists only when restricted", () => {
  const all = normalizeKnowledgeSettings({});
  const selected = normalizeKnowledgeSettings({ access: "selected", storage_limit_mb: "12", store_limit_mb: -3 });
  assert.deepEqual(all, { access: "all", storage_limit_mb: null, company_limit_mb: null, store_limit_mb: null });
  assert.deepEqual(selected, { access: "selected", storage_limit_mb: 12, company_limit_mb: null, store_limit_mb: null });
  assert.equal(companyEnabled(all, null), true);
  assert.equal(companyEnabled(selected, null), false);
  assert.equal(companyEnabled(selected, { enabled: true }), true);
  assert.equal(companyEnabled(all, { enabled: false }), false);
  assert.equal(userAllowed(null, "u1"), true);
  assert.equal(userAllowed({ restrictUsers: false, userIds: [] }, "u1"), true);
  assert.equal(userAllowed({ restrictUsers: true, userIds: ["u2"] }, "u1"), false);
  assert.equal(userAllowed({ restrictUsers: true, userIds: ["u1"] }, "u1"), true);
});

test("knowledge inputs reject slashes in folder names, empty texts, and unknown access modes", () => {
  assert.equal(createFolderSchema.safeParse({ storeId: "vs_1", parentId: null, name: "a/b" }).success, false);
  assert.equal(createFolderSchema.safeParse({ storeId: "vs_1", parentId: null, name: " Guides " }).success, true);
  assert.equal(textDocumentSchema.safeParse({ storeId: "vs_1", folderId: null, title: "T", content: "   " }).success, false);
  assert.equal(
    knowledgeSettingsSchema.safeParse({ access: "some", storage_limit_mb: null, company_limit_mb: null, store_limit_mb: null }).success,
    false,
  );
});

test("folder helpers measure depth, collect subtrees, and slug text names", () => {
  const folders = [folder("a", null), folder("b", "a"), folder("c", "b"), folder("d", null)];
  assert.equal(folderDepth(folders, null), 0);
  assert.equal(folderDepth(folders, "c"), 3);
  assert.deepEqual(subtreeIds(folders, "a"), ["a", "b", "c"]);
  assert.deepEqual(subtreeIds([folder("x", "y"), folder("y", "x")], "x"), ["x", "y"]);
  assert.equal(textFilename("Release Notes: Über Füchse!"), "release-notes-uber-fuchse.md");
  assert.equal(textFilename("???"), "text.md");
});

test("the documents view filters by search, origin, extension, and creator and walks folder trails", () => {
  const folders = [folder("a", null, "Guides"), folder("b", "a", "Deep"), folder("z", null, "Archive")];
  const docs = [
    document("one", { folderId: "b", origin: "text", filename: "notes.md", title: "Release notes" }),
    document("two", { folderId: null, createdBy: "u2" }),
    document("three", { folderId: "a", origin: "url", filename: "page.html", externalId: "https://example.test/fox" }),
  ];
  const none = { query: "", type: ALL, creator: ALL };
  assert.equal(filtersActive(none), false);
  assert.deepEqual(
    docs.filter((doc) => matchesFilters(doc, { ...none, query: "release" })).map((doc) => doc.fileId),
    ["one"],
  );
  assert.deepEqual(
    docs.filter((doc) => matchesFilters(doc, { ...none, query: "example.test" })).map((doc) => doc.fileId),
    ["three"],
  );
  assert.deepEqual(
    docs.filter((doc) => matchesFilters(doc, { ...none, type: "origin:url" })).map((doc) => doc.fileId),
    ["three"],
  );
  assert.deepEqual(
    docs.filter((doc) => matchesFilters(doc, { ...none, type: "ext:pdf" })).map((doc) => doc.fileId),
    ["two"],
  );
  assert.deepEqual(
    docs.filter((doc) => matchesFilters(doc, { ...none, creator: "u2" })).map((doc) => doc.fileId),
    ["two"],
  );
  assert.deepEqual(typeOptions(docs), { origins: ["file", "text", "url"], extensions: ["html", "md", "pdf"] });
  assert.deepEqual(
    childFolders(folders, null).map((row) => row.name),
    ["Archive", "Guides"],
  );
  assert.equal(folderPathLabel(folders, "b"), "Guides / Deep");
  assert.equal(folderDocumentCount(folders, docs, "a"), 2);
});

test("markdown formatting wraps the selection or prefixes the selected lines", () => {
  assert.deepEqual(applyMarkdownFormat("say hi now", 4, 6, "bold"), { text: "say **hi** now", start: 6, end: 8 });
  assert.deepEqual(applyMarkdownFormat("a\nb", 0, 3, "bullets"), { text: "- a\n- b", start: 0, end: 7 });
  assert.deepEqual(applyMarkdownFormat("a\nb", 2, 3, "numbers"), { text: "a\n1. b", start: 2, end: 6 });
  const link = applyMarkdownFormat("docs", 0, 4, "link");
  assert.equal(link.text, "[docs](https://)");
  assert.equal(link.text.slice(link.start, link.end), "https://");
  assert.equal(applyMarkdownFormat("Title", 2, 2, "heading").text, "## Title");
});

test("expiry previews anchor at now when the policy changes, and meters grade near and full", () => {
  const now = new Date("2026-12-01T00:00:00.000Z");
  assert.equal(expiryPreview(null, null, now), null);
  assert.equal(expiryPreview(null, 7, now)?.toISOString(), "2026-12-08T00:00:00.000Z");
  const editing = { expiresAfterDays: 30, expiresAt: "2026-12-20T00:00:00.000Z" };
  assert.equal(expiryPreview(editing, 30, now)?.toISOString(), "2026-12-20T00:00:00.000Z");
  assert.equal(expiryPreview(editing, 7, now)?.toISOString(), "2026-12-08T00:00:00.000Z");
  assert.equal(meterPercent(5, null), null);
  assert.equal(meterPercent(50, 100), 50);
  assert.equal(meterPercent(150, 100), 100);
  assert.deepEqual([meterTone(null), meterTone(79), meterTone(80), meterTone(100)], ["accent", "accent", "warning", "danger"]);
});

test("live status polls only while a store or one of its sources is busy", () => {
  const stores = [
    { id: "a", status: "completed", activeSources: 0 },
    { id: "b", status: "in_progress", activeSources: 0 },
    { id: "c", status: "completed", activeSources: 1 },
  ] as VectorStoreView[];
  assert.deepEqual(busyStoreIds(stores), ["b", "c"]);
  const merged = mergeStores(stores, [{ ...stores[1]!, status: "completed" }]);
  assert.deepEqual(
    merged.map((store) => store.status),
    ["completed", "completed", "completed"],
  );
  assert.deepEqual(
    mergeStores(stores, [], ["b"]).map((store) => store.id),
    ["a", "c"],
  );
  assert.equal(detailBusy([{ status: "completed" }], [{ status: "idle" }]), false);
  assert.equal(detailBusy([{ status: "in_progress" }], []), true);
  assert.equal(detailBusy([], [{ status: "running" }]), true);
});
