import { z } from "zod";

type Definition = { type: string; shape?: Record<string, unknown>; in?: z.ZodType; innerType?: z.ZodType };

const WRAPPERS = new Set(["default", "prefault", "optional", "nullable", "readonly", "catch", "nonoptional"]);

export function objectKeys(schema: z.ZodType): string[] {
  const def = schema._zod.def as unknown as Definition;
  if (def.type === "object" && def.shape) return Object.keys(def.shape);
  if (def.type === "pipe" && def.in) return objectKeys(def.in);
  if (WRAPPERS.has(def.type) && def.innerType) return objectKeys(def.innerType);
  throw new Error(`no object shape in a ${def.type} schema`);
}

export function bodyOf(schema: z.ZodType, pathKeys: readonly string[] = []) {
  const allowed = new Set(objectKeys(schema).filter((key) => !pathKeys.includes(key)));
  return z.record(z.string(), z.unknown()).superRefine((value, ctx) => {
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) ctx.addIssue({ code: "custom", path: [key], message: `unknown field "${key}"` });
    }
    const parsed = schema.safeParse(value);
    if (parsed.success) return;
    for (const issue of parsed.error.issues) {
      if (issue.path.length && pathKeys.includes(String(issue.path[0]))) continue;
      if (issue.code === "unrecognized_keys") {
        for (const key of issue.keys) {
          ctx.addIssue({ code: "custom", path: [...issue.path, key], message: `unknown field "${key}"` });
        }
        continue;
      }
      ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
    }
  });
}

export const idParam = z.string().trim().min(1).max(128);

export const idParamsSchema = z.object({ id: idParam }).strict();

export const flagSchema = z.enum(["true", "false", "1", "0"]).transform((value) => value === "true" || value === "1");
