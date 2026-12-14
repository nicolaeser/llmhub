import { appRoute } from "@/lib/app-api/http";
import { createEmbedWidget, loadEmbedWidgets } from "@/lib/embed/widgets";
import { embedWidgetCreateBodySchema } from "@/schemas/app/embed";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: null }, () => loadEmbedWidgets());

export const POST = appRoute({ permission: null, body: embedWidgetCreateBodySchema }, ({ body }) =>
  createEmbedWidget(body),
);
