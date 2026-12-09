import { z } from "zod";
import { BUDGET_MODES, budgetPeriod, MAX_OVERRUN_PCT } from "@/lib/utils/budget";
import { budgetAlertsSchema, temporaryBudgetSchema } from "@/schemas/management";
import type { BudgetKind } from "@/types/structure";

export const BUDGET_HOLDERS = {
  companies: "org",
  departments: "team",
  projects: "project",
  people: "member",
  keys: "key",
  "console-users": "user",
} as const satisfies Record<string, BudgetKind>;

const holder = z.enum(Object.keys(BUDGET_HOLDERS) as [keyof typeof BUDGET_HOLDERS, ...(keyof typeof BUDGET_HOLDERS)[]]);
const id = z.string().trim().min(1).max(64);

export const budgetParamsSchema = z
  .object({ holder, id })
  .strict()
  .transform((value) => ({ kind: BUDGET_HOLDERS[value.holder] as BudgetKind, id: value.id }));

export const boostParamsSchema = z
  .object({ holder, id, boostId: id })
  .strict()
  .transform((value) => ({ kind: BUDGET_HOLDERS[value.holder] as BudgetKind, id: value.id, boostId: value.boostId }));

export const appBudgetSchema = z
  .object({
    maxBudget: z.number().min(0).max(1_000_000_000),
    budgetDuration: z
      .string()
      .trim()
      .max(20)
      .refine(
        (value) => budgetPeriod(value) !== null,
        "use hourly, daily, weekly, monthly, an hour count like 5h, or a day count like 30d",
      ),
    budgetMode: z.enum(BUDGET_MODES).optional(),
    overrunPct: z.number().int().min(1).max(MAX_OVERRUN_PCT).nullable().optional(),
  })
  .strict()
  .refine((value) => value.budgetMode !== "hard" || value.overrunPct == null, {
    message: "overrunPct applies only to soft budgets",
    path: ["overrunPct"],
  });

export const appBoostSchema = temporaryBudgetSchema;

export const appBudgetAlertsSchema = budgetAlertsSchema;
