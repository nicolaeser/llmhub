import { appRoute } from "@/lib/app-api/http";
import { rotateEmbedWidget } from "@/lib/embed/widgets";
import { emptyBodySchema } from "@/schemas/app/auth";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: null, params: idParamsSchema, body: emptyBodySchema },
  ({ params }) => rotateEmbedWidget({ id: params.id }),
);
