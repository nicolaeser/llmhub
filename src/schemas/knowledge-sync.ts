import { z } from "zod";
import { S3_PRESET_IDS } from "@/lib/s3/presets";
import type { ConnectionProvider, SourceSchedule } from "@/types/knowledge";
import type { ProviderInfo } from "@/types/knowledge-sync";

export const CONNECTION_PROVIDERS = [
  "s3",
  "webdav",
  "git",
  "google_drive",
  "onedrive",
  "confluence",
  "notion",
  "wikijs",
] as const satisfies readonly ConnectionProvider[];

export const SYNC_SCHEDULES = ["manual", "daily", "weekly", "monthly"] as const satisfies readonly SourceSchedule[];

export const MAX_GLOBS = 20;
export const MAX_GLOB_LENGTH = 200;
export const MAX_FILE_MB = 100;
export const DEFAULT_FILE_MB = 25;

export const PROVIDER_INFO: Record<ConnectionProvider, ProviderInfo> = {
  s3: { provider: "s3", authType: "static", oauth: false, baseUrl: "optional" },
  webdav: { provider: "webdav", authType: "static", oauth: false, baseUrl: "required" },
  git: { provider: "git", authType: "static", oauth: false, baseUrl: "optional" },
  google_drive: { provider: "google_drive", authType: "oauth", oauth: true, baseUrl: "none" },
  onedrive: { provider: "onedrive", authType: "oauth", oauth: true, baseUrl: "none" },
  confluence: { provider: "confluence", authType: "static", oauth: false, baseUrl: "required" },
  notion: { provider: "notion", authType: "static", oauth: false, baseUrl: "none" },
  wikijs: { provider: "wikijs", authType: "static", oauth: false, baseUrl: "required" },
};

export const SECRET_FIELDS: Record<ConnectionProvider, readonly string[]> = {
  s3: ["secretAccessKey"],
  webdav: ["password"],
  git: ["token"],
  google_drive: ["clientSecret"],
  onedrive: ["clientSecret"],
  confluence: ["token"],
  notion: ["token"],
  wikijs: ["apiKey"],
};

const short = z.string().trim().max(200);
const urlText = z.string().trim().max(2048);
const slugText = z.string().trim().max(512);

export const providerConfigSchemas = {
  s3: z.object({
    preset: z.enum(S3_PRESET_IDS).default("custom"),
    endpoint: urlText.default(""),
    region: z.string().trim().max(64).default("us-east-1"),
    addressing: z.enum(["auto", "path", "virtual-hosted"]).default("auto"),
    accessKeyId: z.string().trim().min(1).max(256),
  }),
  webdav: z.object({
    flavor: z.enum(["webdav", "nextcloud"]).default("webdav"),
    baseUrl: urlText.min(1),
    username: z.string().trim().min(1).max(256),
  }),
  git: z.object({
    flavor: z.enum(["github", "gitlab"]),
    baseUrl: urlText.default(""),
  }),
  google_drive: z.object({
    clientId: z.string().trim().min(1).max(512),
  }),
  onedrive: z.object({
    mode: z.enum(["delegated", "app"]).default("delegated"),
    tenantId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9][A-Za-z0-9.-]*$/),
    clientId: z.string().trim().min(1).max(128),
  }),
  confluence: z.object({
    flavor: z.enum(["cloud", "datacenter"]),
    baseUrl: urlText.min(1),
    email: z.string().trim().max(320).default(""),
  }),
  notion: z.object({}),
  wikijs: z.object({
    baseUrl: urlText.min(1),
  }),
} satisfies Record<ConnectionProvider, z.ZodType>;

export const secretInputSchema = z.record(z.string().min(1).max(64), z.string().max(8192)).default({});

const connectionStoreIdSchema = z.string().trim().min(1).max(64);

export const connectionStoreSchema = connectionStoreIdSchema;

export const connectionCreateSchema = z.object({
  storeId: connectionStoreIdSchema,
  provider: z.enum(CONNECTION_PROVIDERS),
  name: z.string().trim().min(1).max(80),
  config: z.record(z.string(), z.unknown()).default({}),
  secret: secretInputSchema,
  internal: z.boolean().default(false),
});

export const connectionUpdateSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(80),
  config: z.record(z.string(), z.unknown()).default({}),
  secret: secretInputSchema,
  internal: z.boolean().default(false),
});

export const connectionIdSchema = z.string().trim().min(1).max(64);

export const oauthStartSchema = z.object({ id: connectionIdSchema, storeId: connectionStoreIdSchema });

export const oauthCallbackSchema = z.object({
  code: z.string().max(4096).default(""),
  state: z.string().max(512).default(""),
  error: z.string().max(200).default(""),
});

const glob = z.string().trim().min(1).max(MAX_GLOB_LENGTH);

export const globListSchema = z.array(glob).max(MAX_GLOBS).default([]);

export const sourceLocationSchemas = {
  s3: z.object({ bucket: z.string().trim().min(3).max(63).regex(/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/), prefix: slugText.default("") }),
  webdav: z.object({ path: slugText.default("/") }),
  git: z.object({
    repo: z.string().trim().min(1).max(300).regex(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/),
    ref: z.string().trim().max(255).regex(/^[^\s~^:?*[\\]*$/).default(""),
    path: slugText.default(""),
  }),
  google_drive: z.object({
    folderId: z.string().trim().max(200).regex(/^[A-Za-z0-9_-]*$/).default("root"),
    driveId: z.string().trim().max(200).regex(/^[A-Za-z0-9_-]*$/).default(""),
    label: short.default(""),
  }),
  onedrive: z.object({
    siteId: z.string().trim().max(300).regex(/^[A-Za-z0-9,._-]*$/).default(""),
    driveId: z.string().trim().max(200).regex(/^[A-Za-z0-9!_-]*$/).default(""),
    folderId: z.string().trim().max(200).regex(/^[A-Za-z0-9!_-]*$/).default(""),
    label: short.default(""),
  }),
  confluence: z.object({ spaceKey: z.string().trim().min(1).max(255).regex(/^[A-Za-z0-9_~.-]+$/), label: short.default("") }),
  notion: z.object({
    rootType: z.enum(["all", "page", "database"]).default("all"),
    rootId: z.string().trim().max(64).regex(/^[A-Za-z0-9-]*$/).default(""),
    label: short.default(""),
  }),
  wikijs: z.object({
    locale: z.string().trim().max(16).regex(/^[A-Za-z0-9_-]*$/).default(""),
    pathPrefix: slugText.default(""),
  }),
} satisfies Record<ConnectionProvider, z.ZodType>;

export const syncFilterSchema = z.object({
  include: globListSchema,
  exclude: globListSchema,
  maxFileMb: z.number().int().min(1).max(MAX_FILE_MB).default(DEFAULT_FILE_MB),
});

export const syncSourceCreateSchema = z.object({
  storeId: z.string().trim().min(1).max(64),
  folderId: z.string().trim().max(64).nullable().default(null),
  connectionId: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(120),
  location: z.record(z.string(), z.unknown()).default({}),
  include: globListSchema,
  exclude: globListSchema,
  maxFileMb: z.number().int().min(1).max(MAX_FILE_MB).default(DEFAULT_FILE_MB),
  schedule: z.enum(SYNC_SCHEDULES).default("manual"),
  autoRemove: z.boolean().default(true),
  runNow: z.boolean().default(true),
});

export const syncSourceUpdateSchema = z.object({
  id: z.string().trim().min(1).max(64),
  folderId: z.string().trim().max(64).nullable().default(null),
  name: z.string().trim().min(1).max(120),
  location: z.record(z.string(), z.unknown()).default({}),
  include: globListSchema,
  exclude: globListSchema,
  maxFileMb: z.number().int().min(1).max(MAX_FILE_MB).default(DEFAULT_FILE_MB),
  schedule: z.enum(SYNC_SCHEDULES).default("manual"),
  autoRemove: z.boolean().default(true),
});

export const browseSchema = z.object({
  connectionId: z.string().trim().min(1).max(64),
  location: z.record(z.string(), z.string().max(1024)).default({}),
});
