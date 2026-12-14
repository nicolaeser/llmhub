import { embedWidgetEnabledSchema, embedWidgetInputSchema, embedWidgetUpdateSchema } from "@/schemas/embed";
import { bodyOf } from "@/schemas/app/strict";

export const embedWidgetCreateBodySchema = embedWidgetInputSchema.strict();

export const embedWidgetUpdateBodySchema = bodyOf(embedWidgetUpdateSchema, ["id"]);

export const embedWidgetEnabledBodySchema = bodyOf(embedWidgetEnabledSchema, ["id"]);
