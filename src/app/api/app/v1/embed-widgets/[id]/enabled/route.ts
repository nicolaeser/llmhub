import { appRoute } from "@/lib/app-api/http";
import { setEmbedWidgetEnabled } from "@/lib/embed/widgets";
import { embedWidgetEnabledBodySchema } from "@/schemas/app/embed";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  { permission: null, params: idParamsSchema, body: embedWidgetEnabledBodySchema },
  ({ params, body }) => setEmbedWidgetEnabled({ ...body, id: params.id }),
);
