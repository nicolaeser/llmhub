"use client";

import { Button, Chip, Spinner } from "@heroui/react";
import { BadgeCheck, Plug, Trash2 } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import ConfirmDialog from "@/components/console/confirm-dialog";
import IconTile from "@/components/console/icon-tile";
import { useClock } from "@/lib/hooks/use-clock";
import type { OAuthGrantView } from "@/types/oauth";

export function scopeKey(scope: string): "read" | "write" {
  return scope === "mcp:write" ? "write" : "read";
}

export default function GrantList({
  grants,
  showUser,
  pendingId,
  onRevoke,
}: {
  grants: OAuthGrantView[];
  showUser: boolean;
  pendingId: string | null;
  onRevoke: (grant: OAuthGrantView) => void;
}) {
  const t = useTranslations("OAuthApps");
  const tCommon = useTranslations("Common");
  const format = useFormatter();
  const now = useClock(30_000);

  return (
    <ul className="divide-y divide-border">
      {grants.map((grant) => {
        const name = grant.client.name || grant.client.host || t("unnamed");
        return (
          <li key={grant.id} className="flex flex-wrap items-start gap-3 py-3">
            <IconTile icon={grant.client.kind === "metadata" ? BadgeCheck : Plug} tone={grant.client.kind === "metadata" ? "success" : "accent"} />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-sm font-medium break-words text-foreground">{name}</p>
              <p className="text-xs break-words text-muted">
                {t("grantMeta", {
                  host: grant.client.host || "-",
                  key: grant.key.alias || grant.key.prefix,
                  withUser: String(Boolean(showUser && grant.user)),
                  user: grant.user?.username ?? "",
                })}
              </p>
              <p className="text-xs text-muted">
                {t("grantTimes", {
                  created: format.dateTime(new Date(grant.createdAt), { dateStyle: "medium" }),
                  usedFlag: String(Boolean(grant.lastUsedAt)),
                  used: grant.lastUsedAt ? format.relativeTime(new Date(grant.lastUsedAt), now) : "",
                })}
              </p>
              <div className="flex flex-wrap gap-1 pt-1">
                <Chip size="sm" variant="soft">
                  {t("resource", { resource: grant.resource ?? "other" })}
                </Chip>
                {grant.scopes.map((scope) => (
                  <Chip key={scope} size="sm" variant="soft" color={scope === "mcp:write" ? "warning" : "default"}>
                    {t("scope", { scope: scopeKey(scope) })}
                  </Chip>
                ))}
              </div>
            </div>
            <ConfirmDialog
              title={t("revokeTitle", { name })}
              description={t("revokeDescription")}
              confirmLabel={t("revoke")}
              cancelLabel={tCommon("cancel")}
              pending={pendingId === grant.id}
              onConfirm={() => onRevoke(grant)}
            >
              <Button isIconOnly size="sm" variant="ghost" aria-label={t("revokeLabel", { name })} isDisabled={pendingId !== null}>
                {pendingId === grant.id ? <Spinner color="current" size="sm" /> : <Trash2 size={14} aria-hidden />}
              </Button>
            </ConfirmDialog>
          </li>
        );
      })}
    </ul>
  );
}
