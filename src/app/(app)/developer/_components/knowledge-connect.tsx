"use client";

import { useState, useTransition, type ReactNode } from "react";
import { Alert, buttonVariants, Card, Input, Label, RadioGroup, Separator, TextField } from "@heroui/react";
import { Blocks, FileSearch, KeyRound } from "lucide-react";
import { useTranslations } from "next-intl";
import IconTile from "@/components/console/icon-tile";
import MultiPicker from "@/components/console/multi-picker";
import { Link } from "@/i18n/routing";
import { useOrigin } from "@/lib/hooks/use-origin";
import { setSearchParams, useSearchParam } from "@/lib/hooks/use-search-param";
import type { ConnectGuideData } from "@/types/api-ref";
import { KEY_PLACEHOLDER, MODEL_PLACEHOLDER, type ConnectShell, type GuideCode } from "./connect-guides";
import { CodeBlock, KeyField, Section, ShellTabs, StepItem, ToolCard, useDetectedShell, ValueRow } from "./connect-parts";
import { MCP_TOOLS_LIST, type KnowledgeStoreRef } from "./mcp-guides";
import {
  KNOWLEDGE_CLIENTS,
  knowledgeClient,
  knowledgeClientShell,
  knowledgeGuide,
  knowledgeGuideEntries,
  STORE_PLACEHOLDER,
  vectorStoresUrl,
  type KnowledgeStep,
} from "./knowledge-guides";
import { useStoredKey } from "./stored-key";

const STORE_ID = /^vs_[A-Za-z0-9_-]{1,64}$/;
const SEARCH_TOOL = "search_knowledge";
const CHAT_EXTENSION_EXAMPLE = '{"type": "file_search", "vector_store_ids": ["vs_…"]}';

type KnowledgeCheck = { key: string; stores: string } & ({ ok: true; mcp: number; readable: number; total: number } | { ok: false });

type McpAnswer = { ok: boolean; search: boolean };

async function readableStore(origin: string, key: string, id: string): Promise<boolean> {
  const res = await fetch(`${vectorStoresUrl(origin)}/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${key}` } });
  return res.ok;
}

async function mcpAnswer(url: string, key: string): Promise<McpAnswer> {
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(MCP_TOOLS_LIST),
  });
  const body = (await res.json().catch(() => null)) as { result?: { tools?: { name?: unknown }[] } } | null;
  const tools = Array.isArray(body?.result?.tools) ? body.result.tools : null;
  return { ok: res.status === 404 || Boolean(res.ok && tools), search: Boolean(tools?.some((tool) => tool.name === SEARCH_TOOL)) };
}

async function checkKnowledge(origin: string, key: string, refs: KnowledgeStoreRef[]): Promise<KnowledgeCheck> {
  const stores = refs.map((ref) => ref.id).join(",");
  try {
    const answers = await Promise.all(knowledgeGuideEntries({ origin, stores: refs }).map((entry) => mcpAnswer(entry.url, key)));
    if (answers.some((answer) => !answer.ok)) return { key, stores, ok: false };
    const mcp = answers.filter((answer) => answer.search).length;
    const readable = (await Promise.all(refs.map((ref) => readableStore(origin, key, ref.id)))).filter(Boolean).length;
    return { key, stores, ok: true, mcp, readable, total: refs.length };
  } catch {
    return { key, stores, ok: false };
  }
}

export default function KnowledgeConnect({ data, canSeeMcp }: { data: ConnectGuideData; canSeeMcp: boolean }) {
  const t = useTranslations("Connect");
  const tCommon = useTranslations("Common");
  const origin = useOrigin();
  const client = knowledgeClient(useSearchParam("tool"));
  const linked = useSearchParam("store") ?? "";
  const detectedShell = useDetectedShell();
  const [shellChoice, setShellChoice] = useState<ConnectShell | null>(null);
  const [apiKey, setApiKey] = useStoredKey(false);
  const [picked, setPicked] = useState<string[]>(() => (STORE_ID.test(linked) ? [linked] : []));
  const [typed, setTyped] = useState(() => (STORE_ID.test(linked) ? linked : ""));
  const [check, setCheck] = useState<KnowledgeCheck | null>(null);
  const [checking, startCheck] = useTransition();
  const shell = shellChoice ?? detectedShell;
  const key = apiKey.trim();
  const listed = data.knowledgeBases.length > 0;
  const storeIds = listed ? picked : STORE_ID.test(typed.trim()) ? [typed.trim()] : [];
  const stores = storeIds.map((id) => ({ id, name: data.knowledgeBases.find((base) => base.id === id)?.name ?? "" }));
  const model = data.models.api[0] ?? MODEL_PLACEHOLDER;
  const guide = knowledgeGuide(client, { origin, key: key || KEY_PLACEHOLDER, model, stores, shell });
  const clientName = t(`knowledge.clients.${client}.name`);
  const manage = canSeeMcp ? "yes" : "no";
  const currentCheck = check && check.key === key && check.stores === storeIds.join(",") ? check : null;

  function runCheck() {
    if (!key || checking) return;
    startCheck(async () => {
      setCheck(await checkKnowledge(origin, key, stores));
    });
  }

  const rich = {
    b: (chunks: ReactNode) => <span className="font-semibold text-foreground">{chunks}</span>,
    code: (chunks: ReactNode) => <code className="rounded bg-foreground/5 px-1 font-mono text-xs break-words">{chunks}</code>,
    knowledge: (chunks: ReactNode) => (
      <Link href="/knowledge" className="text-accent">
        {chunks}
      </Link>
    ),
    mcp: (chunks: ReactNode) => (
      <Link href="/mcp" className="text-accent">
        {chunks}
      </Link>
    ),
    models: (chunks: ReactNode) => (
      <Link href="/developer?tab=connect" className="text-accent">
        {chunks}
      </Link>
    ),
  };

  function stepText(step: KnowledgeStep) {
    return t.rich(`knowledge.clients.${client}.steps.${step.id}`, rich);
  }

  function codeBlock(code: GuideCode) {
    return (
      <>
        <CodeBlock code={code} copyLabel={tCommon("copy")} downloadLabel={t("setup.download")} />
        {code.text.includes(KEY_PLACEHOLDER) ? (
          <p className="text-xs text-muted">{t("setup.replaceKey", { placeholder: KEY_PLACEHOLDER })}</p>
        ) : null}
        {code.text.includes(STORE_PLACEHOLDER) ? <p className="text-xs text-muted">{t("knowledge.replaceStore", { placeholder: STORE_PLACEHOLDER })}</p> : null}
      </>
    );
  }

  return (
    <div className="space-y-6">
      <p className="max-w-3xl text-sm text-muted">{t("knowledge.intro")}</p>

      <Section number={1} title={t("knowledge.prepare.title")} description={t("knowledge.prepare.description")}>
        <div className="grid gap-3 md:grid-cols-2">
          {(["mcp", "fileSearch"] as const).map((path) => (
            <Card key={path} variant="secondary" className="flex-row items-start gap-3 p-4">
              <IconTile icon={path === "mcp" ? Blocks : FileSearch} />
              <div className="min-w-0 flex-1 space-y-1">
                <p className="text-sm font-medium text-foreground">{t("knowledge.prepare.path", { path })}</p>
                <p className="text-sm text-muted">{t.rich("knowledge.prepare.pathBody", { ...rich, path, manage })}</p>
              </div>
            </Card>
          ))}
        </div>
        <Separator />
        {listed ? (
          <MultiPicker
            label={t("knowledge.prepare.stores")}
            description={t("knowledge.prepare.storesHint")}
            placeholder={t("knowledge.prepare.storesPlaceholder")}
            searchLabel={t("knowledge.prepare.storesPlaceholder")}
            emptyLabel={t("knowledge.prepare.storesEmpty")}
            items={data.knowledgeBases.map((base) => ({ id: base.id, label: base.name || base.id, detail: base.id }))}
            selected={picked}
            onChange={setPicked}
          />
        ) : (
          <TextField fullWidth value={typed} onChange={setTyped} className="max-w-md">
            <Label>{t("knowledge.prepare.storeId")}</Label>
            <Input placeholder={STORE_PLACEHOLDER} className="font-mono" />
          </TextField>
        )}
        {storeIds.length ? (
          <Card variant="secondary" className="gap-4">
            {storeIds.map((id) => (
              <ValueRow
                key={id}
                label={data.knowledgeBases.find((base) => base.id === id)?.name || t("knowledge.prepare.storeId")}
                value={id}
                copyLabel={tCommon("copy")}
              />
            ))}
          </Card>
        ) : (
          <Alert status="default">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Description>{t.rich("knowledge.prepare.none", rich)}</Alert.Description>
            </Alert.Content>
          </Alert>
        )}
      </Section>

      <Section number={2} title={t("pick.title")} description={t("knowledge.pick")}>
        <RadioGroup value={client} onChange={(next) => setSearchParams({ tool: knowledgeClient(next) })} aria-label={t("pick.title")}>
          <div className="grid grid-cols-2 gap-2 xl:grid-cols-3">
            {KNOWLEDGE_CLIENTS.map((id) => (
              <ToolCard
                key={id}
                id={id}
                label={t(`knowledge.clients.${id}.name`)}
                hint={t(`knowledge.clients.${id}.hint`)}
                selected={id === client}
              />
            ))}
          </div>
        </RadioGroup>
        <Separator />
        <div className="space-y-3">
          <KeyField value={apiKey} onChange={setApiKey} checking={checking} onCheck={runCheck} />
          <p className="text-xs text-muted">{t("access.keyHint")}</p>
          {currentCheck ? (
            <Alert status={!currentCheck.ok ? "danger" : currentCheck.mcp || currentCheck.readable ? "success" : "warning"}>
              <Alert.Indicator />
              <Alert.Content>
                <Alert.Title>{t("result.title", { ok: currentCheck.ok ? "yes" : "no" })}</Alert.Title>
                <Alert.Description>
                  {currentCheck.ok
                    ? t("knowledge.result", { mcp: currentCheck.mcp, readable: currentCheck.readable, total: currentCheck.total })
                    : t("knowledge.resultFail")}
                </Alert.Description>
              </Alert.Content>
            </Alert>
          ) : null}
          {data.canCreateKey ? (
            <Link href="/keys" className={buttonVariants({ size: "sm", variant: "secondary" })}>
              <KeyRound size={14} aria-hidden />
              {t("access.createKey")}
            </Link>
          ) : null}
        </div>
      </Section>

      <Section
        number={3}
        title={t("setup.title", { tool: clientName })}
        description={t(`knowledge.clients.${client}.about`)}
        actions={knowledgeClientShell(client) ? <ShellTabs shell={shell} onChange={setShellChoice} /> : undefined}
      >
        <ol className="space-y-6" aria-label={t("setup.title", { tool: clientName })}>
          {guide.steps.map((step, index) => (
            <StepItem key={step.id} index={index}>
              <p className="text-sm text-foreground">{stepText(step)}</p>
              {step.code ? codeBlock(step.code) : null}
              {step.fields ? (
                <Card variant="secondary" className="gap-4">
                  {step.fields.map((field) => (
                    <ValueRow
                      key={`${field.entry ?? ""}:${field.id}`}
                      label={field.entry ? t("mcp.fieldOf", { label: t("mcp.fields", { field: field.id }), name: field.entry }) : t("mcp.fields", { field: field.id })}
                      value={field.value}
                      copyLabel={tCommon("copy")}
                    />
                  ))}
                </Card>
              ) : null}
            </StepItem>
          ))}
        </ol>
        {guide.notes.length ? (
          <div className="space-y-2">
            <Separator />
            <p className="pt-2 text-sm font-medium">{t("setup.notes")}</p>
            <ul className="list-disc space-y-1 pl-5 text-sm text-muted">
              {guide.notes.map((note) => (
                <li key={note}>{note === "persist" ? t("persist", { shell }) : t.rich(`knowledge.notes.${note}`, { ...rich, example: CHAT_EXTENSION_EXAMPLE })}</li>
              ))}
            </ul>
          </div>
        ) : null}
      </Section>
    </div>
  );
}
