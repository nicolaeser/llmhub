import { appRoute } from "@/lib/app-api/http";
import { deleteEmbedWidget, updateEmbedWidget } from "@/lib/embed/widgets";
import { embedWidgetUpdateBodySchema } from "@/schemas/app/embed";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  { permission: null, params: idParamsSchema, body: embedWidgetUpdateBodySchema },
  ({ params, body }) => updateEmbedWidget({ ...body, id: params.id }),
);

export const DELETE = appRoute({ permission: null, params: idParamsSchema }, ({ params }) =>
  deleteEmbedWidget({ id: params.id }),
);
