"use client";

import { Button, Card, Disclosure } from "@heroui/react";
import { LibraryBig, PlugZap, ShieldCheck } from "lucide-react";
import { useTranslations } from "next-intl";
import IconTile from "@/components/console/icon-tile";
import { SectionLoading } from "@/components/console/page-status";
import EndpointLine from "./endpoint-line";
import { useActionData } from "@/lib/hooks/use-action-data";
import { useOrigin } from "@/lib/hooks/use-origin";
import { setSearchParams } from "@/lib/hooks/use-search-param";
import { loadMcpTokenKnowledgeBasesAction } from "../_action";
import { connectParams, targetPath, type ConnectTarget } from "./connect-target";
import SectionHeading from "./section-heading";

const SYSTEM: ConnectTarget = { kind: "system" };

const ALL_KNOWLEDGE: ConnectTarget = { kind: "kb", storeId: null };

function ConnectButton({ name, target }: { name: string; target: ConnectTarget }) {
  const tList = useTranslations("Mcp.list");
  return (
    <Button size="sm" variant="secondary" aria-label={tList("connectLabel", { name })} onPress={() => setSearchParams(connectParams(target))}>
      <PlugZap size={14} aria-hidden />
      {tList("connect")}
    </Button>
  );
}

function EndpointRow({ name, target }: { name: string; target: ConnectTarget }) {
  const tList = useTranslations("Mcp.list");
  const origin = useOrigin();
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0 flex-1 basis-48">
        <EndpointLine url={`${origin}${targetPath(target)}`} copyLabel={tList("copyEndpoint", { name })} />
      </div>
      <ConnectButton name={name} target={target} />
    </div>
  );
}

function KnowledgeCard() {
  const t = useTranslations("Mcp.builtIn");
  const tKnowledge = useTranslations("McpAccess.knowledge");
  const bases = useActionData(() => loadMcpTokenKnowledgeBasesAction({ kind: "self" }));
  const name = t("name", { id: "kb" });
  const list = bases.data ?? [];

  return (
    <Card<"li"> render={(props) => <li {...props} />} className="gap-3">
      <div className="flex min-w-0 items-start gap-3">
        <IconTile icon={LibraryBig} />
        <div className="min-w-0 flex-1 space-y-1">
          <Card.Title>{name}</Card.Title>
          <Card.Description>{tKnowledge("hint")}</Card.Description>
        </div>
      </div>
      {bases.pending && !bases.data ? (
        <SectionLoading rows={2} />
      ) : bases.error ? null : list.length ? (
        <ul aria-label={tKnowledge("list")} className="flex flex-col divide-y divide-border">
          {list.map((base) => (
            <li key={base.id} className="space-y-1 py-3 first:pt-0">
              <p className="text-sm font-medium break-words text-foreground">{base.name || base.id}</p>
              <EndpointRow name={base.name || base.id} target={{ kind: "kb", storeId: base.id }} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted">{tKnowledge("empty")}</p>
      )}
      <Disclosure>
        <Disclosure.Heading>
          <Disclosure.Trigger className="flex w-full items-center justify-between gap-2 py-1 text-sm font-medium text-foreground">
            {tKnowledge("advanced")}
            <Disclosure.Indicator />
          </Disclosure.Trigger>
        </Disclosure.Heading>
        <Disclosure.Content>
          <Disclosure.Body className="space-y-2 pt-2">
            <p className="text-sm font-medium text-foreground">{tKnowledge("shared")}</p>
            <p className="text-sm text-muted">{tKnowledge("sharedHint")}</p>
            <EndpointRow name={name} target={ALL_KNOWLEDGE} />
          </Disclosure.Body>
        </Disclosure.Content>
      </Disclosure>
    </Card>
  );
}

export default function BuiltInEndpoints() {
  const t = useTranslations("Mcp.builtIn");
  const name = t("name", { id: "system" });
  return (
    <section className="space-y-3" aria-labelledby="mcp-built-in">
      <SectionHeading id="mcp-built-in" title={t("title")} hint={t("description")} />
      <ul className="grid items-start gap-3 md:grid-cols-2">
        <Card<"li"> render={(props) => <li {...props} />} className="gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <IconTile icon={ShieldCheck} />
            <div className="min-w-0 flex-1 space-y-1">
              <Card.Title>{name}</Card.Title>
              <Card.Description>{t("hint", { id: "system" })}</Card.Description>
            </div>
          </div>
          <EndpointRow name={name} target={SYSTEM} />
        </Card>
        <KnowledgeCard />
      </ul>
    </section>
  );
}
