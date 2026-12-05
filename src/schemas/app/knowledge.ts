import { z } from "zod";
import { MAX_MATCH_URL_LENGTH, MAX_PATTERN_LENGTH, MAX_PATTERNS } from "@/lib/rag/crawl/patterns";
import { crawlPreviewSchema, createCrawlSourceSchema, updateCrawlSourceSchema } from "@/schemas/knowledge-crawl";
import {
  browseSchema,
  connectionCreateSchema,
  connectionSiteSchema,
  connectionUpdateSchema,
  syncSourceCreateSchema,
  syncSourceUpdateSchema,
} from "@/schemas/knowledge-sync";
import { knowledgeServerSchema } from "@/schemas/mcp";
import {
  createFolderSchema,
  knowledgePolicySchema,
  knowledgeSettingsSchema,
  moveDocumentsSchema,
  removeDocumentsSchema,
  textDocumentSchema,
} from "@/schemas/rag";
import { bodyOf, flagSchema, idParam } from "@/schemas/app/strict";

const MAX_ACTIVITY_QUERY = 200 * 130;

export const storeDetailQuerySchema = z.object({ setup: flagSchema.optional() }).strict();

export const storeActivityQuerySchema = z.object({ storeIds: z.string().trim().max(MAX_ACTIVITY_QUERY).default("") }).strict();

export const documentParamsSchema = z.object({ id: idParam, fileId: idParam }).strict();

export const folderParamsSchema = z.object({ id: idParam, folderId: idParam }).strict();

export const sourceParamsSchema = z.object({ id: idParam, sourceId: idParam }).strict();

export const connectionParamsSchema = z.object({ id: idParam, connectionId: idParam }).strict();

export const orgParamsSchema = z.object({ orgId: idParam }).strict();

export const sourceDeleteQuerySchema = z.object({ removeDocuments: flagSchema.optional() }).strict();

export const removeDocumentsBodySchema = bodyOf(removeDocumentsSchema, ["storeId"]);

export const moveDocumentsBodySchema = bodyOf(moveDocumentsSchema, ["storeId"]);

export const textDocumentBodySchema = bodyOf(textDocumentSchema, ["storeId", "fileId"]);

export const createFolderBodySchema = bodyOf(createFolderSchema, ["storeId"]);

export const folderPatchBodySchema = bodyOf(
  z.object({ name: z.string().max(200).optional(), parentId: z.string().max(200).nullable().optional() }),
).superRefine((value, ctx) => {
  if (("name" in value) === ("parentId" in value)) {
    ctx.addIssue({ code: "custom", path: [], message: "send either name or parentId" });
  }
});

export const crawlPreviewBodySchema = bodyOf(crawlPreviewSchema, ["storeId"]);

const patternItem = z.object({ type: z.enum(["glob", "regex"]), value: z.string().max(MAX_PATTERN_LENGTH) }).strict();

export const crawlPatternCheckBodySchema = bodyOf(
  z.object({
    include: z.array(patternItem).max(MAX_PATTERNS).default([]),
    exclude: z.array(patternItem).max(MAX_PATTERNS).default([]),
    url: z.string().max(MAX_MATCH_URL_LENGTH).optional(),
  }),
);

export const crawlSourceCreateBodySchema = bodyOf(createCrawlSourceSchema, ["storeId"]);

export const crawlSourceUpdateBodySchema = bodyOf(updateCrawlSourceSchema, ["id"]);

export const syncSourceCreateBodySchema = bodyOf(syncSourceCreateSchema, ["storeId"]);

export const syncSourceUpdateBodySchema = bodyOf(syncSourceUpdateSchema, ["id"]);

export const connectionCreateBodySchema = bodyOf(connectionCreateSchema, ["storeId"]);

export const connectionUpdateBodySchema = bodyOf(connectionUpdateSchema, ["id"]);

export const connectionSiteBodySchema = bodyOf(connectionSiteSchema, ["id"]);

export const browseBodySchema = bodyOf(browseSchema, ["connectionId"]);

export const knowledgeSettingsBodySchema = bodyOf(knowledgeSettingsSchema);

export const knowledgePolicyBodySchema = bodyOf(knowledgePolicySchema, ["orgId"]);

export const knowledgeServerBodySchema = bodyOf(knowledgeServerSchema);

