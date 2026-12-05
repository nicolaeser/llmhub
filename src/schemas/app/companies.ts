import { z } from "zod";
import { MAX_PAUSE_HOURS } from "@/lib/keys/pause";
import { mcpInstallationSchema } from "@/schemas/mcp";
import { usageReportSchema } from "@/schemas/reports";
import { bodyOf, idParam } from "@/schemas/app/strict";

const alias = z.string().trim().min(1).max(200);
const optionalId = z.string().trim().max(64);
const rpm = z.number().int().min(0).max(1_000_000);
const tpm = z.number().int().min(0).max(1_000_000_000);
const email = z
  .string()
  .trim()
  .max(254)
  .refine((value) => !value || value.includes("@"), "invalid email");

export const companyParamsSchema = z.object({ id: idParam }).strict();

export const nodeParamsSchema = z.object({ id: idParam, nodeId: idParam }).strict();

export const reportParamsSchema = z.object({ id: idParam, reportId: idParam }).strict();

export const companyServerParamsSchema = z.object({ id: idParam, serverId: idParam }).strict();

export const companyWriteSchema = z.object({ alias }).strict();

export const locateQuerySchema = z.object({ kind: z.enum(["org", "team", "project", "member"]), id: idParam }).strict();

export const labelKeysSchema = z.object({ keys: z.array(z.string().max(200)).max(100) }).strict();

export const pauseHoursSchema = z.object({ hours: z.number().int().min(0).max(MAX_PAUSE_HOURS).default(0) }).strict();

const departmentFields = { alias, rpm, tpm };
export const departmentCreateSchema = z
  .object({ ...departmentFields, rpm: rpm.default(0), tpm: tpm.default(0) })
  .strict();
export const departmentUpdateSchema = z.object(departmentFields).strict();

const projectFields = { alias, teamId: optionalId, owner: z.string().trim().max(200) };
export const projectCreateSchema = z
  .object({ ...projectFields, teamId: optionalId.default(""), owner: projectFields.owner.default("") })
  .strict();
export const projectUpdateSchema = z.object(projectFields).strict();

const personFields = { alias, email, teamId: optionalId, blocked: z.boolean(), logContent: z.boolean() };
export const personCreateSchema = z
  .object({
    ...personFields,
    email: email.default(""),
    teamId: optionalId.default(""),
    blocked: z.boolean().default(false),
    logContent: z.boolean().default(true),
  })
  .strict();
export const personUpdateSchema = z.object(personFields).strict();

export const usageReportBodySchema = bodyOf(usageReportSchema, ["id", "orgId"]);

export const companyInstallationSchema = bodyOf(mcpInstallationSchema, ["serverId", "orgId"]);
