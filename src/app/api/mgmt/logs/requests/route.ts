import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadLogs } from "@/lib/gateway/request-logs/explorer";
import { managementRoute, readQuery, respondList } from "@/lib/management/http";
import { serializeRequestLog } from "@/lib/management/serialize";
import { logsQuerySchema } from "@/schemas/management";
import { storedLabel } from "@/lib/usage/labels";

export const dynamic = "force-dynamic";

export const GET = managementRoute(PERMISSIONS.SPEND_READ, async ({ req }) => {
  const query = readQuery(req, logsQuerySchema);
  const logs = await loadLogs({
      page: query.page,
      pageSize: query.page_size,
      filters: {
        model: query.model,
        requestedModel: query.requested_model,
        endpoint: query.endpoint,
        keyId: query.key_id,
        userId: query.user_id,
        label: query.label ? storedLabel(query.label) : "",
        session: query.session,
        status: query.status === undefined ? "" : String(query.status),
        from: query.from,
        to: query.to,
      },
    });
  return respondList(logs.requests.map(serializeRequestLog), {
    page: logs.page,
    page_size: logs.pageSize,
    total: logs.requestTotal,
  });
});
