"use client";

import { Alert, Button, Card, Modal, type useOverlayState } from "@heroui/react";
import { ArrowRight, KeyRound } from "lucide-react";
import { useTranslations } from "next-intl";
import CopyButton from "@/components/console/copy-button";
import IconTile from "@/components/console/icon-tile";
import { Link } from "@/i18n/routing";
import { useOrigin } from "@/lib/hooks/use-origin";
import { mcpEndpointPath } from "@/lib/mcp/endpoint-paths";
import { kbServerName, SYSTEM_ENTRY_NAME, uniqueSlugs } from "@/lib/mcp/server-slug";
import type { McpEndpointScope, McpIssuedToken, McpTokenView } from "@/types/mcp";

export type ShownToken = McpIssuedToken & { rotated: boolean };

type TokenEndpoint = { id: string; name: string; title: string; url: string };

function tokenEndpoints(origin: string, token: Pick<McpTokenView, "servers" | "knowledgeBases" | "systemPermissions">): TokenEndpoint[] {
  const rows: { id: string; slug: string; title: string; scope: McpEndpointScope }[] = [
    ...token.servers.map((server) => ({
      id: server.serverId,
      slug: server.name || server.serverId,
      title: server.name,
      scope: { kind: "server" as const, serverId: server.serverId },
    })),
    ...token.knowledgeBases.map((base) => ({
      id: base.id,
      slug: kbServerName(base.name),
      title: base.name,
      scope: { kind: "kb" as const, storeId: base.id },
    })),
    ...(token.systemPermissions.length ? [{ id: SYSTEM_ENTRY_NAME, slug: SYSTEM_ENTRY_NAME, title: "LLM Hub", scope: { kind: "system" as const } }] : []),
  ];
  const names = uniqueSlugs(rows.map((row) => ({ id: row.id, name: row.slug })));
  return rows.map((row) => ({ id: row.id, name: names.get(row.id) ?? row.slug, title: row.title, url: `${origin}${mcpEndpointPath(row.scope)}` }));
}

function clientConfig(origin: string, issued: McpIssuedToken): string {
  const servers = Object.fromEntries(
    tokenEndpoints(origin, issued.token).map((endpoint) => [
      endpoint.name,
      { type: "http", url: endpoint.url, headers: { Authorization: `Bearer ${issued.secret}` } },
    ]),
  );
  return JSON.stringify({ mcpServers: servers }, null, 2);
}

export default function TokenSecretDialog({
  state,
  shown,
}: {
  state: ReturnType<typeof useOverlayState>;
  shown: ShownToken | null;
}) {
  const t = useTranslations("Mcp.tokens.secret");
  const origin = useOrigin();
  const rotated = shown?.rotated ? "yes" : "no";
  const config = shown ? clientConfig(origin, shown) : "";

  return (
    <Modal.Backdrop variant="blur" isDismissable={false} isOpen={state.isOpen} onOpenChange={state.setOpen}>
      <Modal.Container>
        <Modal.Dialog className="max-w-2xl">
          {({ close }) => (
            <>
              <Modal.Header className="flex-row items-center gap-3">
                <IconTile icon={KeyRound} tone="success" />
                <div className="min-w-0 space-y-1">
                  <Modal.Heading className="break-words">{t("title", { name: shown?.token.name ?? "", rotated })}</Modal.Heading>
                  <p className="text-sm text-muted">{t("subtitle", { rotated })}</p>
                </div>
              </Modal.Header>
              <Modal.Body className="space-y-4">
                <Alert status="warning">
                  <Alert.Indicator />
                  <Alert.Content>
                    <Alert.Title>{t("onceTitle")}</Alert.Title>
                    <Alert.Description>{t("onceHint")}</Alert.Description>
                  </Alert.Content>
                </Alert>
                <div className="space-y-2">
                  <p className="text-sm font-medium text-foreground">{t("tokenLabel")}</p>
                  <Card variant="secondary" className="flex-row flex-wrap items-center justify-between gap-3">
                    <code className="min-w-0 flex-1 basis-60 font-mono text-sm break-all text-foreground">{shown?.secret}</code>
                    <CopyButton text={shown?.secret ?? ""} label={t("copyToken")} variant="secondary" showLabel />
                  </Card>
                </div>
                <div className="space-y-2">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground">{t("endpoints")}</p>
                    <p className="text-xs text-muted">{t("endpointsHint")}</p>
                  </div>
                  <ul className="space-y-2">
                    {(shown ? tokenEndpoints(origin, shown.token) : []).map((endpoint) => (
                      <li key={endpoint.url}>
                        <Card variant="secondary" className="flex-row items-center justify-between gap-3">
                          <div className="min-w-0">
                            <p className="text-sm font-medium break-words text-foreground">{endpoint.title || t("removed")}</p>
                            <code className="font-mono text-xs break-all text-muted">{endpoint.url}</code>
                          </div>
                          <CopyButton text={endpoint.url} label={t("copyUrl", { name: endpoint.title || endpoint.name })} />
                        </Card>
                      </li>
                    ))}
                  </ul>
                </div>
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground">{t("config")}</p>
                      <p className="text-xs text-muted">{t("configHint")}</p>
                    </div>
                    <CopyButton text={config} label={t("copyConfig")} />
                  </div>
                  <Card variant="secondary">
                    <pre className="max-h-64 overflow-x-auto overflow-y-auto font-mono text-xs whitespace-pre text-foreground">{config}</pre>
                  </Card>
                </div>
              </Modal.Body>
              <Modal.Footer className="flex-wrap gap-2">
                <Link
                  href="/developer?tab=connect&mode=mcp"
                  className="inline-flex items-center gap-1 text-sm font-medium text-accent"
                  onClick={close}
                >
                  {t("guides")}
                  <ArrowRight size={14} aria-hidden />
                </Link>
                <Button onPress={close}>{t("done")}</Button>
              </Modal.Footer>
            </>
          )}
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
