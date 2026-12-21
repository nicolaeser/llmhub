"use client";

import { Chip } from "@heroui/react";
import { BookOpen, Cloud, Cloudy, Database, GitBranch, Globe, NotebookText, Server, type LucideIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import type { ConnectionProvider, ConnectionStatus, KnowledgeConnectionView } from "@/types/knowledge";

export const PROVIDER_ICONS: Record<ConnectionProvider, LucideIcon> = {
  s3: Database,
  webdav: Server,
  git: GitBranch,
  google_drive: Cloud,
  onedrive: Cloudy,
  confluence: BookOpen,
  notion: NotebookText,
  wikijs: Globe,
};

const STATUS_COLORS: Record<ConnectionStatus, "success" | "danger" | "warning" | undefined> = {
  connected: "success",
  error: "danger",
  needs_auth: "warning",
  unverified: undefined,
};

export function ConnectionStatusChip({ status }: { status: ConnectionStatus }) {
  const t = useTranslations("KnowledgeSync");
  return (
    <Chip size="sm" variant="soft" color={STATUS_COLORS[status]}>
      {t("status", { status })}
    </Chip>
  );
}

export function selectKey(value: string): string {
  return value.replace(/-/g, "_");
}

export function ConnectionSummary({
  connection,
}: {
  connection: Pick<KnowledgeConnectionView, "provider" | "config" | "sources" | "authMode">;
}) {
  const t = useTranslations("KnowledgeSync");
  const account = typeof connection.config.account === "string" ? connection.config.account : "";
  return [
    t("providers.name", { provider: connection.provider }),
    t("form.mode", { mode: connection.authMode, provider: connection.provider }),
    account,
    t("connections.sources", { count: connection.sources }),
  ]
    .filter(Boolean)
    .join(" · ");
}
