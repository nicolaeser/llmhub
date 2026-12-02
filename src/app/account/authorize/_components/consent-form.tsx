"use client";

import { useEffect, useState, useTransition } from "react";
import {
  Alert,
  Avatar,
  Button,
  Card,
  Checkbox,
  Chip,
  Description,
  Label,
  ListBox,
  Select,
  Separator,
  Spinner,
} from "@heroui/react";
import { LibraryBig, Plug, Server, ShieldCheck } from "lucide-react";
import { useTranslations } from "next-intl";
import IconTile from "@/components/console/icon-tile";
import { SectionLoading } from "@/components/console/page-status";
import { useErrorToast } from "@/components/console/use-error-toast";
import SystemPermissionsField from "@/components/mcp/system-permissions-field";
import { isActionFail } from "@/lib/http/action-result";
import { levelRank } from "@/lib/mcp/resolve";
import { tokenTargetKey } from "@/lib/mcp/token-target";
import type { Permission } from "@/types/auth";
import type {
  McpAccessLevel,
  McpEndpointScope,
  McpTokenTarget,
} from "@/types/mcp";
import type {
  OAuthConsentServers,
  OAuthConsentView,
  OAuthLifetime,
} from "@/types/oauth";
import {
  approveConsentAction,
  denyConsentAction,
  loadConsentServersAction,
} from "../_action";

const GRANT_LEVELS = [
  "read",
  "write",
  "all",
] as const satisfies readonly McpAccessLevel[];

type GrantLevel = (typeof GRANT_LEVELS)[number];

type Loaded = { key: string; data: OAuthConsentServers | null };

function levelsUpTo(max: McpAccessLevel): GrantLevel[] {
  return GRANT_LEVELS.filter((level) => levelRank(level) <= levelRank(max));
}

function endpointKind(
  endpoint: McpEndpointScope,
): "server" | "kb" | "kbOne" | "system" {
  return endpoint.kind === "kb" && endpoint.storeId ? "kbOne" : endpoint.kind;
}

const ENDPOINT_ICONS = {
  server: Server,
  kb: LibraryBig,
  kbOne: LibraryBig,
  system: ShieldCheck,
} as const;

function initialChoice(data: OAuthConsentServers): Record<string, GrantLevel> {
  const chosen: Record<string, GrantLevel> = {};
  for (const server of data.servers) {
    const levels = levelsUpTo(server.maxAccess);
    const lowest = levels.find((level) => levelRank(level) >= levelRank(server.usefulFrom)) ?? levels[0];
    if (lowest) chosen[server.id] = lowest;
  }
  return chosen;
}

export default function ConsentForm({ view }: { view: OAuthConsentView }) {
  const t = useTranslations("OAuth.consent");
  const tAccess = useTranslations("Mcp.access");
  const showError = useErrorToast();
  const [target, setTarget] = useState<McpTokenTarget>(
    view.targets[0]?.target ?? { kind: "self" },
  );
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [chosen, setChosen] = useState<Record<string, GrantLevel>>({});
  const [bases, setBases] = useState<string[]>([]);
  const [permissions, setPermissions] = useState<Permission[]>([]);
  const [lifetime, setLifetime] = useState<OAuthLifetime>(view.defaultLifetime);
  const [leaving, setLeaving] = useState(false);
  const [approving, startApprove] = useTransition();
  const [denying, startDeny] = useTransition();
  const currentKey = tokenTargetKey(target);
  const pending = approving || denying || leaving;

  useEffect(() => {
    if (!view.canIssue) return;
    let active = true;
    loadConsentServersAction({ requestId: view.requestId, target }).then(
      (result) => {
        if (!active) return;
        if (isActionFail(result)) {
          showError(result.error);
          setLoaded({
            key: currentKey,
            data: { servers: [], knowledgeBases: [], locked: false },
          });
          setChosen({});
          setBases([]);
          return;
        }
        setLoaded({ key: currentKey, data: result });
        setChosen(initialChoice(result));
        setBases(result.knowledgeBases.map((base) => base.id));
      },
    );
    return () => {
      active = false;
    };
  }, [view.canIssue, view.requestId, currentKey, target, showError]);

  const servers = loaded?.key === currentKey ? loaded.data : null;
  const selected = Object.entries(chosen);
  const endpoint = endpointKind(view.endpoint);
  const knowledgeEndpoint = endpoint === "kb" || endpoint === "kbOne";
  const pickedBases = bases.filter((id) =>
    servers?.knowledgeBases.some((base) => base.id === id),
  );
  const endpointName =
    endpoint === "kbOne"
      ? (servers?.knowledgeBases[0]?.name ?? "")
      : endpoint === "server"
        ? (servers?.servers[0]?.name ?? "")
        : "";
  const grants =
    endpoint === "system"
      ? permissions.length
      : knowledgeEndpoint
        ? pickedBases.length
        : selected.length;
  const client = view.client.name || t("unnamed");
  const kind =
    view.client.redirectScheme === "https"
      ? "web"
      : view.client.loopback
        ? "loopback"
        : "app";

  function leave(redirect: string) {
    setLeaving(true);
    window.location.assign(redirect);
  }

  function approve() {
    startApprove(async () => {
      const result = await approveConsentAction({
        requestId: view.requestId,
        target,
        servers:
          knowledgeEndpoint || endpoint === "system"
            ? []
            : selected.map(([id, access]) => ({ id, access })),
        knowledgeBases: knowledgeEndpoint ? pickedBases : [],
        systemPermissions: endpoint === "system" ? permissions : [],
        lifetimeDays: lifetime,
      });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      leave(result.redirect);
    });
  }

  function deny() {
    startDeny(async () => {
      const result = await denyConsentAction(view.requestId);
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      leave(result.redirect);
    });
  }

  if (leaving) {
    return (
      <Alert status="accent">
        <Alert.Indicator>
          <Spinner size="sm" color="current" />
        </Alert.Indicator>
        <Alert.Content>
          <Alert.Title>{t("returning")}</Alert.Title>
          <Alert.Description>{t("returningHint")}</Alert.Description>
        </Alert.Content>
      </Alert>
    );
  }

  const endpointIcon = ENDPOINT_ICONS[endpoint];

  return (
    <div className="space-y-5">
      <Card variant="secondary">
        <Card.Content className="space-y-3">
          <div className="flex items-start gap-3">
            {view.client.logo ? (
              <Avatar size="md">
                <Avatar.Image src={view.client.logo} alt="" />
                <Avatar.Fallback>
                  <Plug size={16} aria-hidden />
                </Avatar.Fallback>
              </Avatar>
            ) : (
              <IconTile
                icon={Plug}
                size="lg"
                tone={view.client.verified ? "accent" : "warning"}
              />
            )}
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm font-medium break-words text-foreground">
                  {client}
                </p>
                <Chip
                  size="sm"
                  variant="soft"
                  color={view.client.verified ? "success" : "warning"}
                >
                  {view.client.verified ? t("verified") : t("unverified")}
                </Chip>
              </div>
              <p className="text-sm break-words text-muted">
                {view.client.verified
                  ? t("verifiedHint", {
                      host: new URL(view.client.clientId).host,
                    })
                  : t("unverifiedHint", {
                      loopback: view.client.loopback ? "yes" : "no",
                    })}
              </p>
              <p className="text-sm break-words text-muted">
                {t("returnsTo", {
                  kind,
                  host: view.client.redirectHost,
                  scheme: view.client.redirectScheme,
                })}
              </p>
            </div>
          </div>
        </Card.Content>
      </Card>

      {view.client.loopback ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>
              {t("loopbackWarning", { host: view.client.redirectHost })}
            </Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}

      <p className="text-sm break-words text-muted">
        {t("signedInAs", {
          name: view.account.name,
          email: view.account.email,
        })}
      </p>

      {!view.canIssue ? (
        <Alert status="danger">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>{t("noPermission")}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : (
        <>
          <div className="flex items-start gap-3">
            <IconTile icon={endpointIcon} size="sm" />
            <div className="min-w-0 space-y-0.5">
              <p className="text-sm font-medium break-words text-foreground">
                {t("endpoint", {
                  kind: endpoint,
                  server: endpointName,
                  named: endpointName ? "yes" : "no",
                })}
              </p>
              <p className="text-sm text-muted">
                {t("endpointHint", { kind: endpoint })}
              </p>
            </div>
          </div>

          {view.targets.length > 1 ? (
            <Select
              fullWidth
              selectedKey={currentKey}
              onSelectionChange={(key) => {
                const next = view.targets.find(
                  (option) => tokenTargetKey(option.target) === String(key),
                );
                if (next && String(key) !== currentKey) setTarget(next.target);
              }}
              isDisabled={pending}
            >
              <Label>{t("owner")}</Label>
              <Select.Trigger>
                <Select.Value />
                <Select.Indicator />
              </Select.Trigger>
              <Select.Popover>
                <ListBox aria-label={t("owner")}>
                  {view.targets.map((option) => (
                    <ListBox.Item
                      key={tokenTargetKey(option.target)}
                      id={tokenTargetKey(option.target)}
                      textValue={option.label}
                    >
                      <div className="min-w-0">
                        <p className="break-words">
                          {option.target.kind === "self"
                            ? t("ownerSelf", { name: option.label })
                            : option.label}
                        </p>
                        <p className="text-xs text-muted">
                          {t("ownerKind", {
                            kind: option.target.kind,
                            company: option.detail,
                          })}
                        </p>
                      </div>
                      <ListBox.ItemIndicator />
                    </ListBox.Item>
                  ))}
                </ListBox>
              </Select.Popover>
              <Description>{t("ownerHint")}</Description>
            </Select>
          ) : null}

          {endpoint === "system" ? (
            <div className="space-y-3">
              <p className="text-sm text-muted">{t("systemHint")}</p>
              <SystemPermissionsField
                choices={view.systemChoices}
                value={permissions}
                onChange={setPermissions}
                isDisabled={pending}
              />
            </div>
          ) : knowledgeEndpoint ? (
            <fieldset className="space-y-3">
              <legend className="mb-2 text-sm font-medium text-foreground">
                {t("knowledgeBases")}
              </legend>
              {servers === null ? (
                <SectionLoading rows={2} />
              ) : servers.knowledgeBases.length === 0 ? (
                <Alert status="warning">
                  <Alert.Indicator />
                  <Alert.Content>
                    <Alert.Description>
                      {servers.locked
                        ? t("noKnowledgeBase")
                        : t("noKnowledgeBases")}
                    </Alert.Description>
                  </Alert.Content>
                </Alert>
              ) : (
                servers.knowledgeBases.map((base) => (
                  <Card key={base.id} variant="secondary">
                    <Card.Content>
                      {servers.locked ? (
                        <div className="min-w-0">
                          <p className="text-sm font-medium break-words text-foreground">
                            {base.name || base.id}
                          </p>
                          {base.description ? (
                            <p className="text-sm break-words text-muted">
                              {base.description}
                            </p>
                          ) : null}
                        </div>
                      ) : (
                        <Checkbox
                          isSelected={bases.includes(base.id)}
                          onChange={(on) =>
                            setBases((current) =>
                              on
                                ? [
                                    ...current.filter((id) => id !== base.id),
                                    base.id,
                                  ]
                                : current.filter((id) => id !== base.id),
                            )
                          }
                          isDisabled={pending}
                        >
                          <Checkbox.Content>
                            <Checkbox.Control>
                              <Checkbox.Indicator />
                            </Checkbox.Control>
                            <Label className="break-words">
                              {base.name || base.id}
                            </Label>
                          </Checkbox.Content>
                          {base.description ? (
                            <Description>{base.description}</Description>
                          ) : null}
                        </Checkbox>
                      )}
                    </Card.Content>
                  </Card>
                ))
              )}
            </fieldset>
          ) : (
            <fieldset className="space-y-3">
              <legend className="mb-2 text-sm font-medium text-foreground">
                {t("servers")}
              </legend>
              {servers === null ? (
                <SectionLoading rows={2} />
              ) : servers.servers.length === 0 ? (
                <Alert status="warning">
                  <Alert.Indicator />
                  <Alert.Content>
                    <Alert.Description>
                      {t("noServer")}
                    </Alert.Description>
                  </Alert.Content>
                </Alert>
              ) : (
                servers.servers.map((server) => {
                  const access = chosen[server.id];
                  const levels = levelsUpTo(server.maxAccess);
                  return (
                    <Card key={server.id} variant="secondary">
                      <Card.Content className="space-y-3">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <p className="text-sm font-medium break-words text-foreground">
                              {server.name}
                            </p>
                            {server.description ? (
                              <p className="text-xs break-words text-muted">
                                {server.description}
                              </p>
                            ) : null}
                          </div>
                          <Chip size="sm" variant="soft" className="shrink-0">
                            {t("ceiling", {
                              level: tAccess("level", {
                                access: server.maxAccess,
                              }),
                            })}
                          </Chip>
                        </div>
                        {access !== undefined && levels.length > 1 ? (
                          <Select
                            fullWidth
                            selectedKey={access}
                            onSelectionChange={(key) => {
                              const next = levels.find(
                                (level) => level === String(key),
                              );
                              if (next)
                                setChosen((current) => ({
                                  ...current,
                                  [server.id]: next,
                                }));
                            }}
                            isDisabled={pending}
                          >
                            <Label>
                              {t("accessFor", { server: server.name })}
                            </Label>
                            <Select.Trigger>
                              <Select.Value />
                              <Select.Indicator />
                            </Select.Trigger>
                            <Select.Popover>
                              <ListBox
                                aria-label={t("accessFor", {
                                  server: server.name,
                                })}
                              >
                                {levels.map((level) => (
                                  <ListBox.Item
                                    key={level}
                                    id={level}
                                    textValue={tAccess("level", {
                                      access: level,
                                    })}
                                  >
                                    <div className="flex min-w-0 flex-col">
                                      <Label>
                                        {tAccess("level", { access: level })}
                                      </Label>
                                      <Description>
                                        {tAccess("levelHint", {
                                          access: level,
                                          context: "rule",
                                        })}
                                      </Description>
                                    </div>
                                    <ListBox.ItemIndicator />
                                  </ListBox.Item>
                                ))}
                              </ListBox>
                            </Select.Popover>
                          </Select>
                        ) : null}
                      </Card.Content>
                    </Card>
                  );
                })
              )}
            </fieldset>
          )}

          <Select
            fullWidth
            selectedKey={String(lifetime)}
            onSelectionChange={(key) => {
              const next = view.lifetimes.find(
                (days) => String(days) === String(key),
              );
              if (next) setLifetime(next);
            }}
            isDisabled={pending}
          >
            <Label>{t("lifetime")}</Label>
            <Select.Trigger>
              <Select.Value />
              <Select.Indicator />
            </Select.Trigger>
            <Select.Popover>
              <ListBox aria-label={t("lifetime")}>
                {view.lifetimes.map((days) => (
                  <ListBox.Item
                    key={days}
                    id={String(days)}
                    textValue={t("lifetimeOption", { days })}
                  >
                    {t("lifetimeOption", { days })}
                    <ListBox.ItemIndicator />
                  </ListBox.Item>
                ))}
              </ListBox>
            </Select.Popover>
            <Description>{t("lifetimeHint")}</Description>
          </Select>
        </>
      )}

      <Separator />
      <div className={view.canIssue ? "flex flex-col-reverse gap-3 sm:grid sm:grid-cols-2" : "flex flex-col"}>
        <Button
          fullWidth
          variant="secondary"
          onPress={deny}
          isPending={denying}
          isDisabled={pending}
        >
          {({ isPending }) => (
            <>
              {isPending ? <Spinner size="sm" color="current" /> : null}
              {t("deny")}
            </>
          )}
        </Button>
        {view.canIssue ? (
          <Button
            fullWidth
            onPress={approve}
            isPending={approving}
            isDisabled={pending || !servers || grants === 0}
          >
            {({ isPending }) => (
              <>
                {isPending ? <Spinner size="sm" color="current" /> : null}
                {t("allow")}
              </>
            )}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
