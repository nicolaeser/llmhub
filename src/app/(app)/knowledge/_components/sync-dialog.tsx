"use client";

import { useState, useTransition } from "react";
import { Alert, Button, Card, Description, Input, Label, NumberField, Spinner, Switch, TextField, toast, useOverlayState } from "@heroui/react";
import { FolderSync, Link2, Plus } from "lucide-react";
import { useTranslations } from "next-intl";
import ChoiceCards from "@/components/console/choice-cards";
import IconTile from "@/components/console/icon-tile";
import { LoadError, SectionLoading } from "@/components/console/page-status";
import StepDialog from "@/components/console/step-dialog";
import { useErrorToast } from "@/components/console/use-error-toast";
import { useActionData } from "@/lib/hooks/use-action-data";
import { isActionFail } from "@/lib/http/action-result";
import { DEFAULT_FILE_MB, MAX_FILE_MB, MAX_GLOBS, SYNC_SCHEDULES } from "@/schemas/knowledge-sync";
import type { ConnectionProvider, KnowledgeConnectionView, KnowledgeSourceEditProps, SourceSchedule } from "@/types/knowledge";
import type { KnowledgeConnectionList } from "@/types/knowledge-sync";
import { createSyncSourceAction, listKnowledgeConnectionsAction, updateSyncSourceAction } from "../_action";
import ConnectionForm from "./connection-form";
import { ConnectionStatusChip, ConnectionSummary, PROVIDER_ICONS } from "./connection-meta";
import { ProviderGallery, ReauthNotice, usesSignIn, useSignIn } from "./connections-dialog";
import FolderPicker from "./folder-picker";
import SyncLocation, { locationOf, locationReady, useLocationLabel, type SyncLocationValue } from "./sync-location";

type ConnectionPane = { kind: "pick" } | { kind: "gallery" } | { kind: "form"; provider: ConnectionProvider };

function globsOf(text: string): string[] {
  return text
    .split(/[,\n]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .slice(0, MAX_GLOBS);
}

function globText(value: unknown): string {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").join(", ") : "";
}

function ConnectionNotice({ storeId, connection }: { storeId: string; connection: KnowledgeConnectionView }) {
  const t = useTranslations("KnowledgeSync");
  const tError = useTranslations("Error");
  const { signIn, pending } = useSignIn(storeId);
  if (connection.status === "needs_auth") {
    return (
      <Alert status="warning">
        <Alert.Indicator />
        <Alert.Content className="min-w-0 gap-3">
          <div>
            <Alert.Title>{t("sync.needsAuthTitle")}</Alert.Title>
            <Alert.Description>{t("sync.needsAuth")}</Alert.Description>
            {connection.grant ? <ReauthNotice connection={connection} /> : null}
          </div>
          {usesSignIn(connection) ? (
            <Button size="sm" onPress={() => signIn(connection.id)} isPending={pending}>
              {({ isPending }) => (
                <>
                  {isPending ? <Spinner color="current" size="sm" /> : <Link2 size={14} aria-hidden />}
                  {t("connections.connect")}
                </>
              )}
            </Button>
          ) : null}
        </Alert.Content>
      </Alert>
    );
  }
  if (connection.status === "error") {
    return (
      <Alert status="danger">
        <Alert.Indicator />
        <Alert.Content>
          <Alert.Title>{t("sync.errorTitle")}</Alert.Title>
          <Alert.Description>{tError("code", { code: connection.lastError || "CONNECTION_UNREACHABLE" })}</Alert.Description>
        </Alert.Content>
      </Alert>
    );
  }
  return null;
}

function ConnectionChoice({
  connection,
  selected,
  onSelect,
  isDisabled,
}: {
  connection: KnowledgeConnectionView;
  selected: boolean;
  onSelect: () => void;
  isDisabled: boolean;
}) {
  const t = useTranslations("KnowledgeSync");
  return (
    <Card
      variant="secondary"
      className={
        selected ? "flex-row items-center gap-3 border border-accent bg-accent/8" : "flex-row items-center gap-3 border border-transparent"
      }
    >
      <IconTile icon={PROVIDER_ICONS[connection.provider]} tone={selected ? "accent" : "neutral"} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm font-medium break-words text-foreground">{connection.name}</p>
          <ConnectionStatusChip status={connection.status} />
        </div>
        <p className="text-xs break-words text-muted">
          <ConnectionSummary connection={connection} />
        </p>
      </div>
      <Button size="sm" variant={selected ? "primary" : "secondary"} onPress={onSelect} isDisabled={isDisabled} aria-pressed={selected}>
        {selected ? t("sync.chosen") : t("connections.pick")}
      </Button>
    </Card>
  );
}

function SyncFlow({
  props,
  list,
}: {
  props: KnowledgeSourceEditProps;
  list: KnowledgeConnectionList & { update: (next: KnowledgeConnectionList) => void };
}) {
  const t = useTranslations("KnowledgeSync");
  const labelOf = useLocationLabel();
  const showError = useErrorToast();
  const state = useOverlayState({ isOpen: props.isOpen, onOpenChange: props.onOpenChange });
  const editing = props.source;
  const stored = editing?.config ?? {};
  const [connectionId, setConnectionId] = useState(
    () => editing?.connectionId ?? list.connections.find((item) => item.status === "connected")?.id ?? list.connections[0]?.id ?? "",
  );
  const [pane, setPane] = useState<ConnectionPane>({ kind: "pick" });
  const [location, setLocation] = useState<SyncLocationValue>(() => locationOf(stored));
  const [name, setName] = useState(editing?.name ?? "");
  const [folderId, setFolderId] = useState<string | null>(editing ? editing.folderId : props.folderId);
  const [include, setInclude] = useState(globText(stored.include));
  const [exclude, setExclude] = useState(globText(stored.exclude));
  const [maxFileMb, setMaxFileMb] = useState(typeof stored.maxFileMb === "number" ? stored.maxFileMb : DEFAULT_FILE_MB);
  const [schedule, setSchedule] = useState<SourceSchedule>(editing?.schedule ?? "daily");
  const [autoRemove, setAutoRemove] = useState(editing?.autoRemove ?? true);
  const [runNow, setRunNow] = useState(true);
  const [pending, start] = useTransition();
  const connection = list.connections.find((item) => item.id === connectionId) ?? null;
  const usable = Boolean(connection && connection.status !== "needs_auth");
  const ready = Boolean(connection && locationReady(connection, location));
  const sizeValid = Number.isInteger(maxFileMb) && maxFileMb >= 1 && maxFileMb <= MAX_FILE_MB;
  const shown = editing && connection ? [connection] : list.connections;

  function choose(id: string) {
    if (id === connectionId) return;
    setConnectionId(id);
    setLocation({});
  }

  function submit(close: () => void) {
    if (!connection) return;
    const fallbackName = `${connection.name} · ${labelOf(connection.provider, location)}`.slice(0, 120);
    const shared = {
      folderId,
      name: name.trim() || fallbackName,
      location,
      include: globsOf(include),
      exclude: globsOf(exclude),
      maxFileMb,
      schedule,
      autoRemove,
    };
    start(async () => {
      const result = editing
        ? await updateSyncSourceAction({ id: editing.id, ...shared })
        : await createSyncSourceAction({ ...shared, storeId: props.storeId, connectionId: connection.id, runNow });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      toast(editing ? t("sync.updated") : t("sync.created"), { variant: "success" });
      props.onSourceSaved(result.source);
      close();
    });
  }

  const connectionStep = (() => {
    if (pane.kind === "gallery") {
      return (
        <div className="flex flex-col gap-4">
          <ProviderGallery onPick={(provider) => setPane({ kind: "form", provider })} />
          <div className="flex justify-end">
            <Button variant="tertiary" onPress={() => setPane({ kind: "pick" })}>
              {t("back")}
            </Button>
          </div>
        </div>
      );
    }
    if (pane.kind === "form") {
      return (
        <ConnectionForm
          storeId={props.storeId}
          provider={pane.provider}
          editing={null}
          meta={list}
          onCancel={() => setPane({ kind: "gallery" })}
          onSaved={(saved) => {
            list.update({ ...list, connections: [saved, ...list.connections] });
            setConnectionId(saved.id);
            setLocation({});
            setPane({ kind: "pick" });
          }}
        />
      );
    }
    return (
      <div className="flex flex-col gap-3">
        {shown.length ? (
          shown.map((item) => (
            <ConnectionChoice
              key={item.id}
              connection={item}
              selected={item.id === connectionId}
              onSelect={() => choose(item.id)}
              isDisabled={pending || Boolean(editing)}
            />
          ))
        ) : (
          <Alert status="default">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Title>{t("sync.noConnectionsTitle")}</Alert.Title>
              <Alert.Description>{t("sync.noConnections")}</Alert.Description>
            </Alert.Content>
          </Alert>
        )}
        {connection ? <ConnectionNotice storeId={props.storeId} connection={connection} /> : null}
        {editing ? null : (
          <div>
            <Button size="sm" variant="secondary" onPress={() => setPane({ kind: "gallery" })} isDisabled={pending}>
              <Plus size={14} aria-hidden />
              {t("connections.add")}
            </Button>
          </div>
        )}
      </div>
    );
  })();

  return (
    <StepDialog
      state={state}
      title={editing ? t("sync.editTitle", { name: editing.name }) : t("sync.title")}
      description={t("sync.description")}
      icon={FolderSync}
      size="xl"
      submitLabel={editing ? t("sync.save") : t("sync.submit")}
      submitIcon={<FolderSync size={16} aria-hidden />}
      pending={pending}
      isSubmitDisabled={!usable || !ready || !sizeValid}
      onSubmit={submit}
      steps={[
        {
          id: "connection",
          title: t("sync.stepConnection"),
          description: t("sync.stepConnectionHint"),
          isValid: usable && pane.kind === "pick",
          content: connectionStep,
        },
        {
          id: "location",
          title: t("sync.stepLocation"),
          description: t("sync.stepLocationHint"),
          isValid: ready,
          content: connection ? (
            <SyncLocation key={connection.id} connection={connection} value={location} onChange={setLocation} isDisabled={pending} />
          ) : null,
        },
        {
          id: "options",
          title: t("sync.stepOptions"),
          optional: true,
          isValid: sizeValid,
          content: (
            <div className="flex flex-col gap-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <TextField fullWidth value={name} onChange={setName} isDisabled={pending} maxLength={120}>
                  <Label>{t("sync.name")}</Label>
                  <Input autoComplete="off" placeholder={connection ? `${connection.name} · ${labelOf(connection.provider, location)}` : ""} />
                </TextField>
                <FolderPicker
                  label={t("sync.folder")}
                  rootLabel={t("sync.folderRoot")}
                  folders={props.folders}
                  value={folderId}
                  onChange={setFolderId}
                  isDisabled={pending}
                />
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <TextField fullWidth value={include} onChange={setInclude} isDisabled={pending}>
                  <Label>{t("sync.include")}</Label>
                  <Input autoComplete="off" spellCheck={false} placeholder="docs/**, *.md" />
                  <Description>{t("sync.includeHint")}</Description>
                </TextField>
                <TextField fullWidth value={exclude} onChange={setExclude} isDisabled={pending}>
                  <Label>{t("sync.exclude")}</Label>
                  <Input autoComplete="off" spellCheck={false} placeholder="drafts/**, *.tmp" />
                  <Description>{t("sync.excludeHint")}</Description>
                </TextField>
              </div>
              <Alert status="default">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Title>{t("sync.typesTitle")}</Alert.Title>
                  <Alert.Description>{t("sync.types")}</Alert.Description>
                </Alert.Content>
              </Alert>
              <NumberField fullWidth value={maxFileMb} onChange={setMaxFileMb} minValue={1} maxValue={MAX_FILE_MB} isDisabled={pending}>
                <Label>{t("sync.maxFileMb")}</Label>
                <NumberField.Group>
                  <NumberField.DecrementButton />
                  <NumberField.Input />
                  <NumberField.IncrementButton />
                </NumberField.Group>
                <Description>{t("sync.maxFileMbHint", { max: MAX_FILE_MB })}</Description>
              </NumberField>
              <ChoiceCards
                label={t("sync.schedule")}
                value={schedule}
                columns={2}
                onChange={setSchedule}
                isDisabled={pending}
                options={SYNC_SCHEDULES.map((id) => ({
                  id,
                  label: t("sync.scheduleOption", { schedule: id }),
                  hint: t("sync.scheduleHint", { schedule: id }),
                }))}
              />
              <Switch isSelected={autoRemove} onChange={setAutoRemove} isDisabled={pending}>
                <Switch.Content>
                  <Switch.Control>
                    <Switch.Thumb />
                  </Switch.Control>
                  <Label>{t("sync.autoRemove")}</Label>
                </Switch.Content>
                <Description>{t("sync.autoRemoveHint")}</Description>
              </Switch>
              {editing ? null : (
                <Switch isSelected={runNow} onChange={setRunNow} isDisabled={pending}>
                  <Switch.Content>
                    <Switch.Control>
                      <Switch.Thumb />
                    </Switch.Control>
                    <Label>{t("sync.runNow")}</Label>
                  </Switch.Content>
                </Switch>
              )}
            </div>
          ),
        },
      ]}
    />
  );
}

function SyncLoader(props: KnowledgeSourceEditProps) {
  const t = useTranslations("KnowledgeSync");
  const state = useOverlayState({ isOpen: props.isOpen, onOpenChange: props.onOpenChange });
  const load = useActionData(() => listKnowledgeConnectionsAction(props.storeId));
  if (load.data) return <SyncFlow props={props} list={{ ...load.data, update: load.setData }} />;
  return (
    <StepDialog
      state={state}
      title={t("sync.title")}
      description={t("sync.description")}
      icon={FolderSync}
      size="xl"
      submitLabel={t("sync.submit")}
      isSubmitDisabled
      onSubmit={() => undefined}
      steps={[
        {
          id: "connection",
          title: t("sync.stepConnection"),
          isValid: false,
          content: load.error ? <LoadError state={load} /> : <SectionLoading rows={3} />,
        },
      ]}
    />
  );
}

export default function SyncDialog(props: KnowledgeSourceEditProps) {
  if (!props.isOpen) return null;
  return <SyncLoader {...props} />;
}
