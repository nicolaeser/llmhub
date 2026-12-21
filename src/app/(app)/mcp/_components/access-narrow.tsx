"use client";

import { Button, Chip, Table } from "@heroui/react";
import { SearchCheck } from "lucide-react";
import { useTranslations } from "next-intl";
import RowCard, { RowCards, TABLE_FROM_LG } from "@/components/console/row-cards";
import { useActionData } from "@/lib/hooks/use-action-data";
import { isActionFail } from "@/lib/http/action-result";
import { MCP_RULE_ACCESS } from "@/schemas/mcp";
import type { McpRuleAccess } from "@/types/mcp";
import { loadConnectedAppsAction, loadMcpTokensAction } from "../_action";
import { TOKEN_SUBJECT } from "./access-why";

export type NarrowEntry = {
  id: string;
  kind: "token" | "oauth";
  name: string;
  owner: string;
  access: McpRuleAccess;
  subject: string | null;
};

async function loadEntries(serverId: string): Promise<NarrowEntry[]> {
  const [tokens, apps] = await Promise.all([loadMcpTokensAction(), loadConnectedAppsAction()]);
  const fromTokens: NarrowEntry[] = isActionFail(tokens)
    ? []
    : tokens.tokens.flatMap((token) => {
        const server = token.servers.find((item) => item.serverId === serverId);
        return server
          ? [
              {
                id: token.id,
                kind: "token" as const,
                name: token.name,
                owner: token.owner.label,
                access: server.access,
                subject: `${TOKEN_SUBJECT}:${token.id}`,
              },
            ]
          : [];
      });
  const fromApps: NarrowEntry[] = isActionFail(apps)
    ? []
    : apps.grants.flatMap((grant) => {
        const server = grant.servers.find((item) => item.id === serverId);
        const access = server ? (MCP_RULE_ACCESS.find((level) => level === server.access) ?? "inherit") : "inherit";
        return server ? [{ id: grant.id, kind: "oauth" as const, name: grant.clientName, owner: grant.targetName, access, subject: null }] : [];
      });
  return [...fromTokens, ...fromApps];
}

export function useNarrowEntries(serverId: string) {
  return useActionData(() => loadEntries(serverId));
}

export default function AccessNarrow({ entries, onCheck }: { entries: NarrowEntry[]; onCheck: ((subject: string) => void) | null }) {
  const t = useTranslations("McpAccess");

  if (!entries.length) return null;

  const kind = (entry: NarrowEntry) => (
    <Chip size="sm" variant="soft">
      {t("kind", { kind: entry.kind })}
    </Chip>
  );
  const level = (entry: NarrowEntry) => <span className="text-sm">{t("tokenLevel", { access: entry.access })}</span>;
  const check = (entry: NarrowEntry) =>
    onCheck && entry.subject ? (
      <Button
        size="sm"
        variant="tertiary"
        aria-label={t("narrow.checkLabel", { name: entry.name })}
        onPress={() => entry.subject && onCheck(entry.subject)}
      >
        <SearchCheck size={14} aria-hidden />
        {t("narrow.check")}
      </Button>
    ) : null;

  return (
    <section className="space-y-4" aria-labelledby="mcp-access-narrow">
      <div className="space-y-1">
        <h2 id="mcp-access-narrow" className="text-base font-semibold text-foreground">
          {t("narrow.title")}
        </h2>
        <p className="text-sm text-muted">{t("narrow.hint")}</p>
      </div>
      <RowCards label={t("narrow.title")}>
        {entries.map((entry) => (
          <RowCard
            key={`${entry.kind}:${entry.id}`}
            title={entry.name || t("clients.unnamed")}
            description={entry.owner}
            aside={kind(entry)}
            details={[{ label: t("narrow.columns.level"), value: level(entry) }]}
            actions={check(entry)}
          />
        ))}
      </RowCards>
      <Table aria-label={t("narrow.title")} className={TABLE_FROM_LG}>
        <Table.ScrollContainer>
          <Table.Content aria-label={t("narrow.title")} className="min-w-xl">
            <Table.Header>
              <Table.Column isRowHeader>{t("narrow.columns.name")}</Table.Column>
              <Table.Column>{t("narrow.columns.kind")}</Table.Column>
              <Table.Column>{t("narrow.columns.owner")}</Table.Column>
              <Table.Column>{t("narrow.columns.level")}</Table.Column>
              <Table.Column>
                <span className="sr-only">{t("narrow.columns.actions")}</span>
              </Table.Column>
            </Table.Header>
            <Table.Body>
              {entries.map((entry) => (
                <Table.Row key={`${entry.kind}:${entry.id}`} id={`${entry.kind}:${entry.id}`}>
                  <Table.Cell>
                    <span className="text-sm font-medium break-words text-foreground">{entry.name || t("clients.unnamed")}</span>
                  </Table.Cell>
                  <Table.Cell>{kind(entry)}</Table.Cell>
                  <Table.Cell>
                    <span className="text-sm break-words">{entry.owner}</span>
                  </Table.Cell>
                  <Table.Cell>{level(entry)}</Table.Cell>
                  <Table.Cell>
                    <div className="flex justify-end">{check(entry)}</div>
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table.Content>
        </Table.ScrollContainer>
      </Table>
    </section>
  );
}
