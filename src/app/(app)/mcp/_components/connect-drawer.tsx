"use client";

import { useState, type ReactNode } from "react";
import { Alert, Card, Disclosure, Drawer, Label, ListBox, Radio, RadioGroup, Select, Separator, Tabs } from "@heroui/react";
import { Blocks, LibraryBig, SearchX, ShieldCheck, type LucideIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import ChoiceCards from "@/components/console/choice-cards";
import EmptyState from "@/components/console/empty-state";
import IconTile from "@/components/console/icon-tile";
import { KEY_PLACEHOLDER, MODEL_PLACEHOLDER, type ConnectShell, type GuideCode } from "@/components/connect/connect-guides";
import { CodeBlock, useDetectedShell, ValueRow } from "@/components/connect/connect-parts";
import {
  MCP_AUTH_MODES,
  MCP_TOOLS,
  mcpAuthMode,
  mcpSetup,
  mcpTool,
  setupUsesShell,
  TOKEN_PLACEHOLDER,
  type McpAuthMode,
  type McpEntry,
  type McpSetupStep,
} from "./mcp-guides";
import { knowledgeGuide } from "./knowledge-guides";
import EndpointLine from "./endpoint-line";
import { useActionData } from "@/lib/hooks/use-action-data";
import { useOrigin } from "@/lib/hooks/use-origin";
import { setSearchParams, useSearchParam } from "@/lib/hooks/use-search-param";
import { MAX_KNOWLEDGE_SERVER_STORES } from "@/schemas/mcp";
import { loadMcpTokenKnowledgeBasesAction } from "../_action";
import ConnectTokenPanel, { type ConnectToken } from "./connect-token";
import { CONNECT_KB, connectParams, connectTargetOf, entryNameOf, serverSlugs, targetPath, type ConnectTarget } from "./connect-target";

const HELP_TOPICS = ["noTools", "auth", "network", "sse"] as const;

export type ConnectServer = { id: string; name: string; description: string };

export type ConnectStore = { id: string; name: string };

const STORE_ALL = "all";

function ToolPicker({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const t = useTranslations("Mcp.connect");
  return (
    <RadioGroup value={value} onChange={onChange} aria-label={t("tool")} className="gap-2">
      <Label>{t("tool")}</Label>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {MCP_TOOLS.map((tool) => {
          const selected = tool.id === value;
          return (
            <Card
              key={tool.id}
              variant="secondary"
              className={selected ? "border border-accent bg-accent/8 p-0" : "border border-transparent p-0"}
            >
              <Radio value={tool.id} className="mt-0 h-full w-full">
                <Radio.Content className="h-full w-full items-center justify-center px-2 py-2.5 text-center">
                  <Label className="min-w-0 text-sm break-words">{t("toolName", { tool: tool.id })}</Label>
                </Radio.Content>
              </Radio>
            </Card>
          );
        })}
      </div>
    </RadioGroup>
  );
}

function ShellSwitch({ shell, onChange }: { shell: ConnectShell; onChange: (shell: ConnectShell) => void }) {
  const t = useTranslations("Mcp.connect");
  return (
    <Tabs selectedKey={shell} onSelectionChange={(next) => onChange(next === "windows" ? "windows" : "posix")} className="w-fit max-w-full">
      <Tabs.ListContainer>
        <Tabs.List className="w-fit min-w-0" aria-label={t("shell")}>
          {(["posix", "windows"] as const).map((id) => (
            <Tabs.Tab key={id} id={id} className="w-auto whitespace-nowrap">
              {t("shellName", { shell: id })}
              <Tabs.Indicator />
            </Tabs.Tab>
          ))}
        </Tabs.List>
      </Tabs.ListContainer>
    </Tabs>
  );
}

function SectionTitle({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-sm font-semibold text-foreground">{children}</h3>
      {aside}
    </div>
  );
}

function StoreSelect({ stores, value, onChange }: { stores: ConnectStore[]; value: string | null; onChange: (id: string | null) => void }) {
  const t = useTranslations("Mcp.connect");
  const items = [{ id: STORE_ALL, name: t("storeAll") }, ...stores];
  return (
    <Select fullWidth selectedKey={value ?? STORE_ALL} onSelectionChange={(key) => onChange(key === STORE_ALL ? null : String(key))}>
      <Label>{t("store")}</Label>
      <Select.Trigger>
        <Select.Value />
        <Select.Indicator />
      </Select.Trigger>
      <Select.Popover>
        <ListBox aria-label={t("store")}>
          {items.map((item) => (
            <ListBox.Item key={item.id} id={item.id} textValue={item.name || item.id}>
              {item.name || item.id}
              <ListBox.ItemIndicator />
            </ListBox.Item>
          ))}
        </ListBox>
      </Select.Popover>
    </Select>
  );
}

function fileMimeType(fileName: string): string {
  if (fileName.endsWith(".json")) return "application/json";
  if (fileName.endsWith(".toml")) return "application/toml";
  if (fileName.endsWith(".yaml") || fileName.endsWith(".yml")) return "application/yaml";
  if (fileName.endsWith(".py")) return "text/x-python";
  return "text/plain; charset=utf-8";
}

function downloadableCode(code: GuideCode): GuideCode & { mimeType?: string } {
  if (code.download) return { ...code, mimeType: fileMimeType(code.download) };
  if (!code.file) return code;
  const baseName = code.file.split("/").pop()?.trim();
  if (!baseName || !baseName.includes(".")) return code;
  return { ...code, download: baseName, mimeType: fileMimeType(baseName) };
}

function Steps({ steps, tool }: { steps: McpSetupStep[]; tool: string }) {
  const t = useTranslations("Mcp.connect");
  const tConnect = useTranslations("Connect");
  const tCommon = useTranslations("Common");
  const rich = {
    b: (chunks: ReactNode) => <span className="font-semibold text-foreground">{chunks}</span>,
    code: (chunks: ReactNode) => <code className="rounded bg-foreground/5 px-1 font-mono text-xs break-words">{chunks}</code>,
  };
  const missingToken = steps.some(
    (step) => step.code?.text.includes(TOKEN_PLACEHOLDER) || step.fields?.some((field) => field.value.includes(TOKEN_PLACEHOLDER)),
  );
  return (
    <div className="space-y-3">
      <ol className="space-y-5">
        {steps.map((step, index) => (
          <li key={step.id} className="flex gap-3">
            <span
              className="grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold text-muted tabular-nums ring-1 ring-border ring-inset"
              aria-hidden
            >
              {index + 1}
            </span>
            <div className="min-w-0 flex-1 space-y-3 pt-0.5">
              <p className="text-sm text-foreground">{t.rich(`steps.${tool}.${step.id}`, rich)}</p>
              {step.code ? (
                <CodeBlock code={downloadableCode(step.code)} copyLabel={tCommon("copy")} downloadLabel={tConnect("setup.download")} />
              ) : null}
              {step.fields ? (
                <Card variant="secondary" className="gap-4">
                  {step.fields.map((field) => (
                    <ValueRow key={field.id} label={t("field", { field: field.id })} value={field.value} copyLabel={tCommon("copy")} />
                  ))}
                </Card>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
      {missingToken ? <p className="text-xs text-muted">{t("tokenMissing")}</p> : null}
    </div>
  );
}

function Help({ auth, sse }: { auth: McpAuthMode; sse: string }) {
  const t = useTranslations("Mcp.connect");
  return (
    <Disclosure>
      <Disclosure.Heading>
        <Disclosure.Trigger className="flex w-full items-center justify-between gap-2 py-1 text-sm font-medium text-foreground">
          {t("help")}
          <Disclosure.Indicator />
        </Disclosure.Trigger>
      </Disclosure.Heading>
      <Disclosure.Content>
        <Disclosure.Body className="space-y-4 pt-3">
          {HELP_TOPICS.map((topic) => (
            <div key={topic} className="space-y-1">
              <p className="text-sm font-medium text-foreground">{t(`topics.${topic}.title`, { mode: auth })}</p>
              <p className="text-sm text-muted">{t(`topics.${topic}.body`, { mode: auth })}</p>
              {topic === "sse" ? <EndpointLine url={sse} copyLabel={t("sse")} /> : null}
            </div>
          ))}
        </Disclosure.Body>
      </Disclosure.Content>
    </Disclosure>
  );
}

function FileSearch({ stores, shell }: { stores: ConnectStore[]; shell: ConnectShell }) {
  const t = useTranslations("Mcp.connect");
  const tConnect = useTranslations("Connect");
  const tCommon = useTranslations("Common");
  const origin = useOrigin();
  const code = knowledgeGuide("openaiPython", { origin, key: KEY_PLACEHOLDER, model: MODEL_PLACEHOLDER, stores, shell }).steps.find(
    (step) => step.id === "responses",
  )?.code;
  if (!code) return null;
  return (
    <Disclosure>
      <Disclosure.Heading>
        <Disclosure.Trigger className="flex w-full items-center justify-between gap-2 py-1 text-sm font-medium text-foreground">
          {t("fileSearch")}
          <Disclosure.Indicator />
        </Disclosure.Trigger>
      </Disclosure.Heading>
      <Disclosure.Content>
        <Disclosure.Body className="space-y-3 pt-3">
          <p className="text-sm text-muted">{t("fileSearchHint", { key: KEY_PLACEHOLDER, model: MODEL_PLACEHOLDER })}</p>
          <CodeBlock code={downloadableCode(code)} copyLabel={tCommon("copy")} downloadLabel={tConnect("setup.download")} />
        </Disclosure.Body>
      </Disclosure.Content>
    </Disclosure>
  );
}

function mergeStores(primary: ConnectStore[], fallback: ConnectStore[]): ConnectStore[] {
  const byId = new Map<string, ConnectStore>();
  for (const store of primary) byId.set(store.id, store);
  for (const store of fallback) {
    const existing = byId.get(store.id);
    if (!existing || (!existing.name && store.name)) byId.set(store.id, store);
  }
  return [...byId.values()];
}

function iconOf(target: ConnectTarget): LucideIcon {
  if (target.kind === "system") return ShieldCheck;
  return target.kind === "kb" ? LibraryBig : Blocks;
}

function ConnectBody({
  target,
  servers,
  stores,
  canIssue,
  handoff,
}: {
  target: ConnectTarget;
  servers: ConnectServer[];
  stores: ConnectStore[];
  canIssue: boolean;
  handoff: ConnectToken | null;
}) {
  const t = useTranslations("Mcp.connect");
  const tBuiltIn = useTranslations("Mcp.builtIn");
  const origin = useOrigin();
  const detectedShell = useDetectedShell();
  const [shellChoice, setShellChoice] = useState<ConnectShell | null>(null);
  const [token, setToken] = useState<ConnectToken | null>(handoff);
  const tool = mcpTool(useSearchParam("tool"));
  const auth = mcpAuthMode(useSearchParam("auth") ?? "oauth");
  const kb = target.kind === "kb";
  const grantable = useActionData(() => (kb && canIssue ? loadMcpTokenKnowledgeBasesAction({ kind: "self" }) : Promise.resolve([])));
  const knownStores = mergeStores(
    (grantable.data ?? []).map((store) => ({ id: store.id, name: store.name })),
    stores,
  );
  const storeId = target.kind === "kb" ? target.storeId : null;
  const storeList =
    storeId && !knownStores.some((store) => store.id === storeId) ? [...knownStores, { id: storeId, name: storeId }] : knownStores;
  const storeName = storeList.find((store) => store.id === storeId)?.name ?? "";
  const server = target.kind === "server" ? servers.find((row) => row.id === target.serverId) : null;

  if (target.kind === "server" && !server) {
    return (
      <Drawer.Body>
        <EmptyState icon={SearchX} title={t("missing")} description={t("missingHint")} />
      </Drawer.Body>
    );
  }

  const title =
    target.kind === "server"
      ? (server?.name ?? "")
      : target.kind === "system"
        ? tBuiltIn("name", { id: "system" })
        : storeName || tBuiltIn("name", { id: "kb" });
  const path = targetPath(target);
  const entry: McpEntry = {
    name: entryNameOf(target, { slugs: serverSlugs(servers), storeName }),
    url: `${origin}${path}`,
    sse: `${origin}${path}/sse`,
  };
  const shell = shellChoice ?? detectedShell;
  const toolName = t("toolName", { tool: tool.id });
  const steps = mcpSetup(tool.id, { origin, entry, auth, token: auth === "key" ? (token?.secret ?? "") : "", shell });
  const kbIds =
    kb && canIssue && grantable.data
      ? storeId
        ? grantable.data.some((store) => store.id === storeId)
          ? [storeId]
          : []
        : grantable.data.map((store) => store.id).slice(0, MAX_KNOWLEDGE_SERVER_STORES)
      : null;
  const Icon = iconOf(target);

  return (
    <>
      <Drawer.Header className="pr-10">
        <div className="flex min-w-0 items-start gap-3">
          <IconTile icon={Icon} size="lg" />
          <div className="min-w-0 flex-1 space-y-1">
            <Drawer.Heading className="break-words">{t("title", { name: title })}</Drawer.Heading>
            <p className="text-sm text-muted">{server?.description || t("description")}</p>
          </div>
        </div>
      </Drawer.Header>
      <Drawer.Body className="space-y-6">
        <Card variant="secondary" className="gap-1">
          <span className="text-xs text-muted">{t("address")}</span>
          <EndpointLine url={entry.url} copyLabel={t("copyAddress")} />
        </Card>
        {kb ? (
          <div className="space-y-1">
            <StoreSelect
              stores={storeList}
              value={storeId}
              onChange={(id) => {
                setToken(null);
                setSearchParams(connectParams({ kind: "kb", storeId: id }));
              }}
            />
            <p className="text-xs text-muted">{t("storeHint", { all: storeId ? "no" : "yes" })}</p>
          </div>
        ) : null}
        <ToolPicker value={tool.id} onChange={(next) => setSearchParams({ tool: mcpTool(next).id })} />
        <div className="space-y-3">
          <ChoiceCards
            label={t("auth")}
            value={auth}
            columns={2}
            options={[...MCP_AUTH_MODES]
              .reverse()
              .map((mode) => ({ id: mode, label: t("authOption", { mode }), hint: t("authHint", { mode }) }))}
            onChange={(next) => setSearchParams({ auth: next === "key" ? "token" : null })}
          />
          {auth === "oauth" && !canIssue ? (
            <Alert status="warning">
              <Alert.Indicator />
              <Alert.Content>
                <Alert.Description>{t("oauthNeedsPermission")}</Alert.Description>
              </Alert.Content>
            </Alert>
          ) : null}
          {auth === "key" ? (
            <ConnectTokenPanel
              key={`${tool.id}:${storeId ?? ""}`}
              target={target}
              title={title}
              toolName={toolName}
              canIssue={canIssue}
              knowledgeStoreIds={kbIds}
              token={token}
              onToken={setToken}
            />
          ) : null}
        </div>
        <Separator />
        <section className="space-y-4" aria-label={t("setup", { tool: toolName })}>
          <SectionTitle aside={setupUsesShell(tool.id, auth) ? <ShellSwitch shell={shell} onChange={setShellChoice} /> : undefined}>
            {t("setup", { tool: toolName })}
          </SectionTitle>
          <Steps steps={steps} tool={tool.id} />
        </section>
        <Separator />
        <Help auth={auth} sse={entry.sse} />
        {kb ? (
          <>
            <Separator />
            <FileSearch stores={storeId ? storeList.filter((store) => store.id === storeId) : storeList} shell={shell} />
          </>
        ) : null}
      </Drawer.Body>
    </>
  );
}

export default function ConnectDrawer({
  servers,
  stores,
  canIssue,
  handoff = null,
  onClosed,
}: {
  servers: ConnectServer[];
  stores: ConnectStore[];
  canIssue: boolean;
  handoff?: ConnectToken | null;
  onClosed?: () => void;
}) {
  const tCommon = useTranslations("Common");
  const target = connectTargetOf(useSearchParam("connect"), useSearchParam("store"));
  const close = () => {
    setSearchParams({ connect: null, store: null, tool: null, auth: null });
    onClosed?.();
  };
  const bodyKey = target ? `${target.kind}:${target.kind === "server" ? target.serverId : target.kind === "kb" ? CONNECT_KB : ""}` : "";

  return (
    <Drawer.Backdrop variant="blur" isOpen={Boolean(target)} onOpenChange={(open) => (open ? undefined : close())}>
      <Drawer.Content placement="right">
        <Drawer.Dialog className="w-full sm:w-xl">
          <Drawer.CloseTrigger aria-label={tCommon("close")} />
          {target ? <ConnectBody key={bodyKey} target={target} servers={servers} stores={stores} canIssue={canIssue} handoff={handoff} /> : null}
        </Drawer.Dialog>
      </Drawer.Content>
    </Drawer.Backdrop>
  );
}
