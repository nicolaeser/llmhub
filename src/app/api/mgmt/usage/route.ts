import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadUsage } from "@/lib/usage/dashboard";
import { labelKeyOfGroup, loadCostExplorer } from "@/lib/usage/explorer";
import { managementRoute, readQuery, respond } from "@/lib/management/http";
import { serializeUsage } from "@/lib/management/serialize";
import { usageQuerySchema } from "@/schemas/management";

export const dynamic = "force-dynamic";

export const GET = managementRoute(PERMISSIONS.SPEND_READ, async ({ req }) => {
  const query = readQuery(req, usageQuerySchema);
  const groupLabelKey = labelKeyOfGroup(query.group_by);
  const common = {
    days: query.days,
    model: query.model,
    teamId: query.team_id,
    orgId: query.org_id,
    projectId: query.project_id,
    memberId: query.member_id,
    keyId: query.key_id,
    userId: query.user_id,
  };
  const wantsExplorer = Boolean(query.group_by || query.breakdown_by);
  const [usage, explorer] = await Promise.all([
    loadUsage({
      ...common,
      labelKey: groupLabelKey || query.label?.key || "",
      labelValue: query.label?.value ?? "",
    }),
    wantsExplorer
      ? loadCostExplorer({
          ...common,
          labelKey: query.label?.key ?? "",
          labelValue: query.label?.value ?? "",
          groupBy: query.group_by ?? "model",
          breakdownBy: query.breakdown_by ?? undefined,
          metric: query.metric,
        })
      : Promise.resolve(undefined),
  ]);
  return respond(serializeUsage(usage, explorer));
});
