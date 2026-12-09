"use client";

import { useState, useTransition } from "react";
import { Button, Card, Chip, Label, Spinner, Switch, toast } from "@heroui/react";
import { Globe, Pencil, Play, RefreshCw, Trash2 } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import ConfirmDialog from "@/components/console/confirm-dialog";
import IconTile from "@/components/console/icon-tile";
import { useErrorToast } from "@/components/console/use-error-toast";
import { useClock } from "@/lib/hooks/use-clock";
import { isActionFail } from "@/lib/http/action-result";
import type { KnowledgeSourceView, SourceStatus } from "@/types/knowledge";
import type { VectorStoreView } from "@/types/rag";
import { deleteKnowledgeSourceAction, runKnowledgeSourceAction } from "../_action";

const STATUS_COLOR = {
  idle: "default",
  queued: "accent",
  running: "warning",
  failed: "danger",
} as const satisfies Record<SourceStatus, "default" | "accent" | "warning" | "danger">;

function SourceDelete({
  source,
  pending,
  onConfirm,
}: {
  source: KnowledgeSourceView;
  pending: boolean;
  onConfirm: (removeDocuments: boolean) => void;
}) {
  const t = useTranslations("Knowledge.sources");
  const tCommon = useTranslations("Common");
  const [removeDocuments, setRemoveDocuments] = useState(false);
  return (
    <ConfirmDialog
      title={t("deleteConfirm", { name: source.name })}
      description={t("deleteHint")}
      confirmLabel={tCommon("delete")}
      cancelLabel={tCommon("cancel")}
      pending={pending}
      onConfirm={() => onConfirm(removeDocuments)}
      body={
        <Switch isSelected={removeDocuments} onChange={setRemoveDocuments}>
          <Switch.Content>
            <Switch.Control>
              <Switch.Thumb />
            </Switch.Control>
            <Label>{t("removeDocuments", { count: source.documents })}</Label>
          </Switch.Content>
        </Switch>
      }
    >
      <Button isIconOnly size="sm" variant="danger-soft" aria-label={t("delete", { name: source.name })} isPending={pending}>
        <Trash2 size={14} aria-hidden />
      </Button>
    </ConfirmDialog>
  );
}

export default function SourcesPanel({
  store,
  sources,
  canManage,
  onSource,
  onRemoved,
  onEdit,
}: {
  store: VectorStoreView;
  sources: KnowledgeSourceView[];
  canManage: boolean;
  onSource: (source: KnowledgeSourceView) => void;
  onRemoved: (result: { id: string; removedDocuments: number; store: VectorStoreView }) => void;
  onEdit: (source: KnowledgeSourceView) => void;
}) {
  const t = useTranslations("Knowledge.sources");
  const format = useFormatter();
  const now = useClock(30_000);
  const showError = useErrorToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [, start] = useTransition();

  if (!sources.length) return null;

  function run(source: KnowledgeSourceView) {
    setBusy(source.id);
    start(async () => {
      const result = await runKnowledgeSourceAction({ storeId: store.id, id: source.id });
      setBusy(null);
      if (isActionFail(result)) return showError(result.error);
      onSource(result.source);
      toast(t("queued"), { variant: "success" });
    });
  }

  function remove(source: KnowledgeSourceView, removeDocuments: boolean) {
    setBusy(source.id);
    start(async () => {
      const result = await deleteKnowledgeSourceAction({ storeId: store.id, id: source.id, removeDocuments });
      setBusy(null);
      if (isActionFail(result)) return showError(result.error);
      onRemoved(result);
      toast(t("deleted"), { variant: "success" });
    });
  }

  return (
    <Card>
      <Card.Header>
        <Card.Title>{t("title")}</Card.Title>
        <Card.Description>{t("subtitle")}</Card.Description>
      </Card.Header>
      <Card.Content>
        <ul className="divide-y divide-border">
          {sources.map((source) => {
            const active = source.status === "queued" || source.status === "running";
            return (
              <li key={source.id} className="flex flex-wrap items-start gap-3 py-3">
                <IconTile icon={source.kind === "crawl" ? Globe : RefreshCw} size="sm" tone="neutral" />
                <div className="min-w-0 flex-1 basis-64 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-medium break-words text-foreground">{source.name}</p>
                    <Chip size="sm" variant="soft" color={STATUS_COLOR[source.status]}>
                      {active ? <Spinner size="sm" color="current" /> : null}
                      {t("status", { status: source.status })}
                    </Chip>
                  </div>
                  <p className="text-xs break-words text-muted">
                    {t("kindLine", {
                      kind: source.kind,
                      provider: source.provider ?? "",
                      connection: source.connectionName,
                      schedule: source.schedule,
                    })}
                  </p>
                  <p className="text-xs text-muted tabular-nums">
                    {t("stats", {
                      documents: source.documents,
                      added: source.stats.added,
                      updated: source.stats.updated,
                      removed: source.stats.removed,
                      failed: source.stats.failed,
                    })}
                  </p>
                  <p className="text-xs text-muted">
                    {t("runs", {
                      hasLast: source.lastRunAt ? "true" : "false",
                      last: source.lastRunAt ? format.relativeTime(new Date(source.lastRunAt), now) : "",
                      hasNext: source.nextRunAt && source.schedule !== "manual" ? "true" : "false",
                      next: source.nextRunAt ? format.relativeTime(new Date(source.nextRunAt), now) : "",
                    })}
                  </p>
                  {source.status === "failed" && source.lastError ? (
                    <p className="text-xs break-words text-danger">{source.lastError}</p>
                  ) : null}
                </div>
                {canManage ? (
                  <div className="flex items-center gap-1">
                    <Button
                      isIconOnly
                      size="sm"
                      variant="ghost"
                      aria-label={t("run", { name: source.name })}
                      isDisabled={active || busy === source.id}
                      onPress={() => run(source)}
                    >
                      <Play size={14} aria-hidden />
                    </Button>
                    <Button
                      isIconOnly
                      size="sm"
                      variant="ghost"
                      aria-label={t("edit", { name: source.name })}
                      onPress={() => onEdit(source)}
                    >
                      <Pencil size={14} aria-hidden />
                    </Button>
                    <SourceDelete source={source} pending={busy === source.id} onConfirm={(remove_) => remove(source, remove_)} />
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      </Card.Content>
    </Card>
  );
}
