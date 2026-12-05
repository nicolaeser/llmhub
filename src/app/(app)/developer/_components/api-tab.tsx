"use client";

import { Fragment, useMemo, useState, type ReactNode } from "react";
import { Button, buttonVariants, Card, Chip, Disclosure, SearchField, Separator, Table, Tabs, useOverlayState } from "@heroui/react";
import { ArrowRight, Code2 } from "lucide-react";
import { useTranslations } from "next-intl";
import CopyButton from "@/components/console/copy-button";
import EmptyState from "@/components/console/empty-state";
import PageStatus from "@/components/console/page-status";
import RowCard, { RowCards, TABLE_FROM_LG } from "@/components/console/row-cards";
import { CodeBlock } from "@/components/connect/connect-parts";
import { loadApiRefAction, loadConnectGuideAction } from "../_action";
import { Link } from "@/i18n/routing";
import { useActionData } from "@/lib/hooks/use-action-data";
import { useOrigin } from "@/lib/hooks/use-origin";
import { GATEWAY_ERRORS } from "@/lib/gateway/errors";
import { ANTHROPIC_LEGACY_VERSION, ANTHROPIC_VERSION } from "@/lib/gateway/endpoints/openapi";
import { API_PREFIX, APP_API_PREFIX, MANAGEMENT_PREFIX, SUBSCRIPTION_PREFIX } from "@/lib/gateway/api-paths";
import { MCP_ENDPOINT_PATH, MCP_KB_PATH, MCP_SYSTEM_PATH } from "@/lib/mcp/endpoint-paths";
import { PROBLEMS } from "@/lib/http/problem-codes";
import TryEndpoint from "./try-endpoint";
import type { OpenApiPath } from "@/types/api-ref";

const CHAT_CURL_BODY =
  '\'{"model":"my-alias","messages":[{"role":"user","content":"Hello"}]}\'';
const MESSAGES_CURL_BODY =
  '\'{"model":"my-alias","max_tokens":256,"messages":[{"role":"user","content":"Hello"}]}\'';
const EXAMPLE_STYLES = ["openai", "anthropic", "management"] as const;

type BaseRow = { id: string; group: "sdk" | "mcp"; url: string };

const ERROR_EXAMPLES = {
  openai: {
    error: {
      message: "model not allowed for this key",
      type: "permission_error",
      param: "model",
      code: "model_access_denied",
    },
  },
  anthropic: {
    type: "error",
    error: { type: "permission_error", message: "model not allowed for this key" },
    request_id: "req_0123456789abcdef01234567",
  },
  management: {
    title: "Validation failed",
    status: 422,
    detail: "Validation failed",
    instance: `${MANAGEMENT_PREFIX}/teams`,
    code: "VALIDATION",
    request_id: "req_0123456789abcdef01234567",
    errors: [{ pointer: "#/alias", detail: "Too small: expected string to have >=1 characters" }],
  },
} as const;

function openedOnErrorCode(): boolean {
  try {
    return window.location.hash.startsWith("#error-");
  } catch {
    return false;
  }
}

export default function ApiTab({ canSeeMcp }: { canSeeMcp: boolean }) {
  const t = useTranslations("ApiRef");
  const tCommon = useTranslations("Common");
  const origin = useOrigin();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<OpenApiPath | null>(null);
  const [example, setExample] = useState<string>("openai");
  const [errorShape, setErrorShape] = useState<string>("openai");
  const [codesOpen, setCodesOpen] = useState(openedOnErrorCode);
  const tryState = useOverlayState();
  const page = useActionData(loadApiRefAction);
  const guide = useActionData(loadConnectGuideAction);
  const paths = page.data?.paths;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!paths || !q) return paths ?? [];
    return paths.filter(
      (p) =>
        p.method.toLowerCase().includes(q) ||
        p.path.toLowerCase().includes(q) ||
        p.summary.toLowerCase().includes(q) ||
        p.style.includes(q) ||
        (p.headers ?? []).some((header) => header.name.includes(q)),
    );
  }, [paths, query]);

  if (!page.data) {
    return <PageStatus state={page} layout="panels" />;
  }

  const { models, canTry } = page.data;
  const hasSubscriptions = (guide.data?.models.subscription.length ?? 0) > 0;

  const curl =
    example === "anthropic"
      ? t("curlAnthropic", { origin, version: ANTHROPIC_VERSION, body: MESSAGES_CURL_BODY })
      : example === "management"
        ? t("curlManagement", { origin })
        : t("curl", { origin, body: CHAT_CURL_BODY });

  const bases: BaseRow[] = [
    { id: "openai", group: "sdk", url: `${origin}${API_PREFIX}/v1` },
    { id: "anthropic", group: "sdk", url: `${origin}${API_PREFIX}` },
    ...(hasSubscriptions
      ? [
          { id: "subscriptionOpenai", group: "sdk" as const, url: `${origin}${SUBSCRIPTION_PREFIX}/v1` },
          { id: "subscriptionAnthropic", group: "sdk" as const, url: `${origin}${SUBSCRIPTION_PREFIX}` },
        ]
      : []),
    { id: "management", group: "sdk", url: `${origin}${MANAGEMENT_PREFIX}` },
    { id: "app", group: "sdk", url: `${origin}${APP_API_PREFIX}` },
    { id: "mcpServer", group: "mcp", url: `${origin}${MCP_ENDPOINT_PATH}/{serverId}` },
    { id: "mcpKnowledge", group: "mcp", url: `${origin}${MCP_KB_PATH}` },
    { id: "mcpSystem", group: "mcp", url: `${origin}${MCP_SYSTEM_PATH}` },
  ];

  const hintTags = {
    account: (chunks: ReactNode) => (
      <Link href="/account" className="text-accent">
        {chunks}
      </Link>
    ),
    code: (chunks: ReactNode) => <code className="font-mono">{chunks}</code>,
  };

  const tryable = (row: OpenApiPath) => canTry && row.style !== "app";

  function styleChip(row: OpenApiPath) {
    return (
      <Chip size="sm" variant="soft" color={row.style === "management" ? "accent" : "default"}>
        {t("style", { style: row.style })}
      </Chip>
    );
  }

  function headerList(row: OpenApiPath) {
    if (!row.headers?.length) return null;
    return (
      <span className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted">
        {row.headers.map((header) => (
          <span key={header.name}>
            {t.rich("header", {
              direction: header.direction,
              name: header.name,
              code: (chunks) => <code className="font-mono">{chunks}</code>,
            })}
          </span>
        ))}
      </span>
    );
  }

  function tryButton(row: OpenApiPath) {
    return (
      <Button
        size="sm"
        variant="secondary"
        aria-label={t("tryAria", { method: row.method, path: row.path })}
        onPress={() => {
          setSelected(row);
          tryState.open();
        }}
      >
        {tCommon("test")}
      </Button>
    );
  }

  function baseRow(row: BaseRow) {
    return (
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 py-3 lg:grid-cols-[11rem_minmax(0,1fr)_auto] lg:items-start">
        <p className="text-sm font-medium lg:pt-1.5">{t("base.name", { base: row.id })}</p>
        <div className="col-span-2 row-start-2 min-w-0 lg:col-span-1 lg:col-start-2 lg:row-start-1 lg:pt-1.5">
          <code className="block font-mono text-sm break-all">{row.url}</code>
          <p className="mt-1 text-xs text-muted">
            {t.rich("base.hint", {
              ...hintTags,
              base: row.id,
              version: ANTHROPIC_VERSION,
              legacy: ANTHROPIC_LEGACY_VERSION,
            })}
          </p>
        </div>
        <div className="col-start-2 row-start-1 justify-self-end lg:col-start-3">
          <CopyButton text={row.url} label={tCommon("copy")} variant="secondary" />
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <Card render={(props) => <section {...props} />} aria-label={t("base.title")}>
        <Card.Header className="flex-row flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 basis-64">
            <Card.Title>{t("base.title")}</Card.Title>
            <Card.Description>{t("base.description")}</Card.Description>
          </div>
          <Link href="/developer?tab=connect" className={buttonVariants({ size: "sm", variant: "secondary" })}>
            {t("base.connect")}
            <ArrowRight size={14} aria-hidden />
          </Link>
        </Card.Header>
        <Card.Content className="gap-0">
          {bases
            .filter((row) => row.group === "sdk")
            .map((row, index) => (
              <Fragment key={row.id}>
                {index ? <Separator /> : null}
                {baseRow(row)}
              </Fragment>
            ))}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-4 pb-1">
            <p className="text-xs font-medium text-muted">{t("base.mcpTitle")}</p>
            {canSeeMcp ? (
              <Link href="/mcp" className="inline-flex items-center gap-1 text-xs text-accent">
                {t("base.mcpLink")}
                <ArrowRight size={14} aria-hidden />
              </Link>
            ) : null}
          </div>
          {bases
            .filter((row) => row.group === "mcp")
            .map((row, index) => (
              <Fragment key={row.id}>
                {index ? <Separator /> : null}
                {baseRow(row)}
              </Fragment>
            ))}
        </Card.Content>
      </Card>

      <Card render={(props) => <section {...props} />} aria-label={t("examplesLabel")}>
        <Card.Header className="flex-row flex-wrap items-center justify-between gap-3">
          <Card.Title>{t("examplesLabel")}</Card.Title>
          <Tabs selectedKey={example} onSelectionChange={(key) => setExample(String(key))} className="w-fit max-w-full">
            <Tabs.ListContainer>
              <Tabs.List className="w-fit min-w-0" aria-label={t("examplesLabel")}>
                {EXAMPLE_STYLES.map((style) => (
                  <Tabs.Tab key={style} id={style} className="w-auto whitespace-nowrap">
                    {t("curlTitle", { style })}
                    <Tabs.Indicator />
                  </Tabs.Tab>
                ))}
              </Tabs.List>
            </Tabs.ListContainer>
          </Tabs>
        </Card.Header>
        <CodeBlock code={{ text: curl }} copyLabel={tCommon("copy")} downloadLabel={tCommon("copy")} />
      </Card>

      <section className="space-y-3" aria-labelledby="api-endpoints">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0 flex-1 basis-64">
            <h2 id="api-endpoints" className="text-base font-semibold tracking-tight text-foreground">
              {t("endpoints")}
            </h2>
            <p className="mt-1 text-sm text-muted">{t("headersHint", { count: page.data.paths.length })}</p>
          </div>
          <SearchField value={query} onChange={setQuery} aria-label={t("searchPlaceholder")} className="w-full sm:max-w-xs">
            <SearchField.Group>
              <SearchField.SearchIcon />
              <SearchField.Input placeholder={t("searchPlaceholder")} />
              <SearchField.ClearButton aria-label={tCommon("close")} />
            </SearchField.Group>
          </SearchField>
        </div>
        {filtered.length === 0 ? (
          <EmptyState icon={Code2} title={t("empty")} />
        ) : (
          <>
            <RowCards label={t("endpoints")}>
              {filtered.map((row) => (
                <RowCard
                  key={`${row.method}:${row.path}`}
                  title={<code className="font-mono text-xs break-words">{row.path}</code>}
                  description={row.summary}
                  details={
                    row.headers?.length
                      ? [{ label: t("columns.headers"), value: headerList(row), wide: true }]
                      : []
                  }
                  chips={
                    <>
                      <Chip size="sm" variant="soft">
                        {row.method}
                      </Chip>
                      {styleChip(row)}
                    </>
                  }
                  actions={tryable(row) ? tryButton(row) : undefined}
                />
              ))}
            </RowCards>
            <Table className={TABLE_FROM_LG}>
              <Table.ScrollContainer>
                <Table.Content aria-label={t("endpoints")}>
                  <Table.Header>
                    <Table.Column isRowHeader>{t("columns.method")}</Table.Column>
                    <Table.Column>{t("columns.path")}</Table.Column>
                    <Table.Column>{t("columns.style")}</Table.Column>
                    <Table.Column>{t("columns.summary")}</Table.Column>
                    {canTry ? <Table.Column>{tCommon("actions")}</Table.Column> : null}
                  </Table.Header>
                  <Table.Body>
                    {filtered.map((row) => (
                      <Table.Row key={`${row.method}:${row.path}`} id={`${row.method}:${row.path}`}>
                        <Table.Cell>
                          <Chip size="sm" variant="soft">
                            {row.method}
                          </Chip>
                        </Table.Cell>
                        <Table.Cell>
                          <code className="font-mono text-xs">{row.path}</code>
                        </Table.Cell>
                        <Table.Cell>{styleChip(row)}</Table.Cell>
                        <Table.Cell>
                          <span className="block">{row.summary}</span>
                          {headerList(row)}
                        </Table.Cell>
                        {canTry ? <Table.Cell>{tryable(row) ? tryButton(row) : null}</Table.Cell> : null}
                      </Table.Row>
                    ))}
                  </Table.Body>
                </Table.Content>
              </Table.ScrollContainer>
            </Table>
          </>
        )}
      </section>

      <section className="space-y-3" id="errors" aria-labelledby="api-errors">
        <div>
          <h2 id="api-errors" className="text-base font-semibold tracking-tight text-foreground">
            {t("errorsTitle")}
          </h2>
          <p className="mt-1 text-sm text-muted">{t("errorsHint")}</p>
        </div>
        <Card>
          <Card.Header className="flex-row flex-wrap items-center justify-between gap-3">
            <Card.Description className="min-w-0 flex-1 basis-64">{t("errorShapeHint", { style: errorShape })}</Card.Description>
            <Tabs selectedKey={errorShape} onSelectionChange={(key) => setErrorShape(String(key))} className="w-fit max-w-full">
              <Tabs.ListContainer>
                <Tabs.List className="w-fit min-w-0" aria-label={t("errorShapesLabel")}>
                  {EXAMPLE_STYLES.map((style) => (
                    <Tabs.Tab key={style} id={style} className="w-auto whitespace-nowrap">
                      {t("errorShape", { style })}
                      <Tabs.Indicator />
                    </Tabs.Tab>
                  ))}
                </Tabs.List>
              </Tabs.ListContainer>
            </Tabs>
          </Card.Header>
          <CodeBlock
            code={{
              text: JSON.stringify(
                errorShape === "management"
                  ? { type: `${origin}/api-ref#error-VALIDATION`, ...ERROR_EXAMPLES.management }
                  : errorShape === "anthropic"
                    ? ERROR_EXAMPLES.anthropic
                    : ERROR_EXAMPLES.openai,
                null,
                2,
              ),
            }}
            copyLabel={tCommon("copy")}
            downloadLabel={tCommon("copy")}
          />
          <Separator />
          <Disclosure isExpanded={codesOpen} onExpandedChange={setCodesOpen}>
            <Disclosure.Heading className="min-w-0">
              <Disclosure.Trigger className="flex w-full min-w-0 items-center gap-3 py-1 text-left text-sm font-medium">
                <span className="min-w-0 flex-1">
                  {t("allCodes", { count: Object.keys(PROBLEMS).length + Object.keys(GATEWAY_ERRORS).length })}
                </span>
                <Disclosure.Indicator />
              </Disclosure.Trigger>
            </Disclosure.Heading>
            <Disclosure.Content>
              <Disclosure.Body className="px-0">
                <div className="grid items-start gap-5 pt-2 xl:grid-cols-2">
                  <RowCards label={t("problemCodes")}>
                    {Object.entries(PROBLEMS).map(([code, spec]) => (
                      <RowCard
                        key={code}
                        title={<code className="font-mono text-xs break-words">{code}</code>}
                        description={spec.title}
                        aside={
                          <Chip size="sm" variant="soft">
                            {t("statusCode", { status: spec.status })}
                          </Chip>
                        }
                      />
                    ))}
                  </RowCards>
                  <Table className={TABLE_FROM_LG}>
                    <Table.ScrollContainer>
                      <Table.Content aria-label={t("problemCodes")}>
                        <Table.Header>
                          <Table.Column isRowHeader>{t("problemCodes")}</Table.Column>
                          <Table.Column>{t("columns.status")}</Table.Column>
                          <Table.Column>{t("columns.title")}</Table.Column>
                        </Table.Header>
                        <Table.Body>
                          {Object.entries(PROBLEMS).map(([code, spec]) => (
                            <Table.Row key={code} id={code}>
                              <Table.Cell>
                                <code id={`error-${code}`} className="font-mono text-xs">
                                  {code}
                                </code>
                              </Table.Cell>
                              <Table.Cell>{t("statusCode", { status: spec.status })}</Table.Cell>
                              <Table.Cell>{spec.title}</Table.Cell>
                            </Table.Row>
                          ))}
                        </Table.Body>
                      </Table.Content>
                    </Table.ScrollContainer>
                  </Table>
                  <Table>
                    <Table.ScrollContainer>
                      <Table.Content aria-label={t("gatewayCodes")}>
                        <Table.Header>
                          <Table.Column isRowHeader>{t("gatewayCodes")}</Table.Column>
                          <Table.Column>{t("columns.status")}</Table.Column>
                        </Table.Header>
                        <Table.Body>
                          {Object.entries(GATEWAY_ERRORS).map(([code, status]) => (
                            <Table.Row key={code} id={code}>
                              <Table.Cell>
                                <code className="font-mono text-xs">{code}</code>
                              </Table.Cell>
                              <Table.Cell>{t("statusCode", { status })}</Table.Cell>
                            </Table.Row>
                          ))}
                        </Table.Body>
                      </Table.Content>
                    </Table.ScrollContainer>
                  </Table>
                </div>
              </Disclosure.Body>
            </Disclosure.Content>
          </Disclosure>
        </Card>
      </section>

      {selected && canTry ? (
        <TryEndpoint key={`${selected.method}:${selected.path}`} endpoint={selected} models={models} state={tryState} />
      ) : null}
    </div>
  );
}
