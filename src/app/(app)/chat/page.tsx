"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { Alert, Button, buttonVariants, Skeleton, Spinner } from "@heroui/react";
import { Boxes, FileUp, RotateCcw } from "lucide-react";
import { useTranslations } from "next-intl";
import EmptyState from "@/components/console/empty-state";
import IconTile from "@/components/console/icon-tile";
import { Link } from "@/i18n/routing";
import { useMediaQuery } from "@/lib/hooks/use-media-query";
import { useConsoleScope } from "../_components/console-scope";
import { useConsoleUser } from "../_components/console-user";
import { canOpen } from "../_components/nav-data";
import ChatComposer from "./_components/chat-composer";
import ChatEmpty from "./_components/chat-empty";
import ChatHeader from "./_components/chat-header";
import ChatSidebar from "./_components/chat-sidebar";
import { ComposerSkeleton, ThreadSkeleton } from "./_components/chat-skeleton";
import ChatThread from "./_components/chat-thread";
import { attachmentHref, COARSE_POINTER } from "./_components/chat-view";
import ModelPicker from "./_components/model-picker";
import ToolSheet from "./_components/tool-sheet";
import { useChat } from "./_components/use-chat";

function draggingFiles(event: DragEvent<HTMLElement>): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

export default function ChatPage() {
  const t = useTranslations("Chat");
  const tCommon = useTranslations("Common");
  const tError = useTranslations("Error");
  const chat = useChat();
  const { user, permissions } = useConsoleUser();
  const { kind } = useConsoleScope();
  const coarse = useMediaQuery(COARSE_POINTER);
  const [listOpen, setListOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [focusSignal, setFocusSignal] = useState(0);
  const [dragDepth, setDragDepth] = useState(0);
  const startNew = useRef(chat.startNew);
  const setup = chat.setup.data;
  const models = setup?.models ?? [];
  const currentModel = models.find((model) => model.id === chat.model) ?? null;
  const labels = useMemo(() => new Map((setup?.models ?? []).map((model) => [model.id, model.label])), [setup?.models]);
  const modelLabel = useCallback((id: string) => labels.get(id) ?? id, [labels]);
  const settled = chat.view === "new" || chat.view === "ready";
  const empty = settled && chat.messages.length === 0;
  const noModels = Boolean(setup) && models.length === 0;
  const canManage = canOpen(permissions, "/models", kind);
  const dragging = dragDepth > 0 && chat.canCompose;
  const canAct = !chat.streaming && !chat.remoteRunning && chat.online && chat.modelKnown;

  useEffect(() => {
    startNew.current = chat.startNew;
  });

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey) return;
      if (event.key.toLowerCase() !== "o") return;
      event.preventDefault();
      startNew.current();
      setFocusSignal((current) => current + 1);
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);

  function composeNow() {
    setFocusSignal((current) => current + 1);
  }

  function focusComposer() {
    if (!coarse) composeNow();
  }

  function newChat() {
    chat.startNew();
    focusComposer();
  }

  function dragEnter(event: DragEvent<HTMLDivElement>) {
    if (!draggingFiles(event)) return;
    event.preventDefault();
    setDragDepth((current) => current + 1);
  }

  function dragLeave(event: DragEvent<HTMLDivElement>) {
    if (!draggingFiles(event)) return;
    setDragDepth((current) => Math.max(0, current - 1));
  }

  function dragOver(event: DragEvent<HTMLDivElement>) {
    if (!draggingFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = chat.canCompose ? "copy" : "none";
  }

  function drop(event: DragEvent<HTMLDivElement>) {
    if (!draggingFiles(event)) return;
    event.preventDefault();
    setDragDepth(0);
    if (chat.canCompose) {
      chat.addFiles(Array.from(event.dataTransfer.files));
      focusComposer();
    }
  }

  const modelPicker = setup ? (
    <ModelPicker
      models={models}
      value={chat.model}
      onChange={(id) => {
        chat.chooseModel(id);
        focusComposer();
      }}
      isDisabled={chat.streaming}
    />
  ) : (
    <Skeleton aria-hidden className="h-8 w-36 rounded-xl" />
  );

  const composer = setup ? (
    <ChatComposer
      draft={chat.draft}
      limits={setup.limits}
      isNew={chat.view === "new"}
      canCompose={chat.canCompose}
      canSend={chat.canSend}
      streaming={chat.streaming || chat.remoteRunning}
      stopping={chat.stopping}
      online={chat.online}
      toolCount={chat.toolCount}
      focusSignal={focusSignal}
      modelPicker={modelPicker}
      onTextChange={chat.setDraftText}
      onFiles={chat.addFiles}
      onRemoveUpload={chat.removeUpload}
      onSend={() => {
        void chat.send();
        composeNow();
      }}
      onStop={chat.stop}
      onOpenTools={() => setToolsOpen(true)}
    />
  ) : null;

  const notices = (
    <>
      {chat.remoteRunning ? (
        <p role="status" className="flex items-center justify-center gap-2 text-xs text-muted">
          <Spinner size="sm" aria-hidden />
          {t("remoteRunning")}
        </p>
      ) : null}
      {noModels ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{t("noModels.title")}</Alert.Title>
            <Alert.Description>{t("noModels.description", { canManage: String(canManage) })}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : setup && chat.model && !chat.modelKnown ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{t("modelMissing.title", { model: chat.model })}</Alert.Title>
            <Alert.Description>{t("modelMissing.description")}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
    </>
  );

  function body() {
    if (chat.setup.error && !setup) {
      return (
        <div className="flex min-h-0 flex-1 items-start justify-center overflow-y-auto px-4 pt-10 sm:px-6">
          <Alert status="danger" className="w-full max-w-3xl">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Title>{t("setupFailed")}</Alert.Title>
              <Alert.Description>{tError("code", { code: chat.setup.error })}</Alert.Description>
            </Alert.Content>
            <Button size="sm" variant="danger-soft" isPending={chat.setup.pending} onPress={chat.setup.reload}>
              {({ isPending }) => (
                <>
                  {isPending ? <Spinner color="current" size="sm" /> : <RotateCcw size={14} aria-hidden />}
                  {tCommon("retry")}
                </>
              )}
            </Button>
          </Alert>
        </div>
      );
    }

    if (!setup || chat.view === "booting" || chat.view === "loading") {
      return (
        <>
          <output aria-live="polite" className="sr-only">
            {tCommon("loading")}
          </output>
          <ThreadSkeleton />
          <ComposerSkeleton />
        </>
      );
    }

    if (noModels && empty) {
      return (
        <div className="flex min-h-0 flex-1 items-start justify-center overflow-y-auto px-4 pt-10 sm:px-6">
          <div className="w-full max-w-xl">
            <EmptyState
              icon={Boxes}
              title={t("noModels.title")}
              description={t("noModels.description", { canManage: String(canManage) })}
              action={
                canManage ? (
                  <Link href="/models" className={buttonVariants()}>
                    {t("noModels.action")}
                  </Link>
                ) : undefined
              }
            />
          </div>
        </div>
      );
    }

    if (chat.view === "failed") {
      return (
        <div className="flex min-h-0 flex-1 items-start justify-center overflow-y-auto px-4 pt-10 sm:px-6">
          <Alert status="danger" className="w-full max-w-3xl">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Title>{t("openFailed")}</Alert.Title>
              <Alert.Description>{tError("code", { code: chat.failure ?? "REQUEST_FAILED" })}</Alert.Description>
            </Alert.Content>
            <Button size="sm" variant="danger-soft" onPress={chat.retryOpen}>
              <RotateCcw size={14} aria-hidden />
              {tCommon("retry")}
            </Button>
          </Alert>
        </div>
      );
    }

    if (empty) {
      return (
        <ChatEmpty
          name={user.username}
          features={{
            tools: setup.servers.filter((server) => !server.needsSignIn).length,
            knowledge: setup.knowledge.length,
            images: setup.imageGeneration.available,
            documents: setup.limits.acceptedTypes.some((type) => !type.startsWith("image/")),
          }}
          onPick={(prompt) => {
            chat.setDraftText(prompt);
            composeNow();
          }}
        >
          <div className="flex w-full flex-col gap-3">
            {notices}
            {composer}
          </div>
        </ChatEmpty>
      );
    }

    return (
      <>
        <ChatThread
          key={chat.openId ?? "new"}
          messages={chat.messages}
          streamingId={chat.streamingId}
          attachmentHref={attachmentHref}
          canAct={canAct}
          onRetry={chat.retry}
          onEdit={chat.edit}
          modelLabel={modelLabel}
        />
        <div className="shrink-0 pb-3 sm:pb-4">
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-4 sm:px-6">
            {notices}
            {composer}
          </div>
        </div>
      </>
    );
  }

  return (
    <div data-fill-page className="flex min-h-0 flex-1">
      <ChatSidebar
        chat={chat}
        drawerOpen={listOpen}
        onDrawerChange={(open) => {
          setListOpen(open);
          if (!open) focusComposer();
        }}
      />
      <div
        className="@container relative flex min-w-0 flex-1 flex-col"
        onDragEnter={dragEnter}
        onDragLeave={dragLeave}
        onDragOver={dragOver}
        onDrop={drop}
      >
        <ChatHeader
          conversation={chat.conversation ?? null}
          knownTitle={chat.openId ? (chat.list.data?.rows.find((row) => row.id === chat.openId)?.title ?? null) : null}
          pending={chat.view === "booting" || chat.view === "loading"}
          running={chat.streaming || chat.remoteRunning}
          toolCount={chat.toolCount}
          modelPicker={modelPicker}
          canConfigure={Boolean(setup && chat.settings)}
          onOpenList={() => setListOpen(true)}
          onOpenTools={() => setToolsOpen(true)}
          onNew={newChat}
          onRename={(title) => (chat.conversation ? chat.rename(chat.conversation.id, title) : Promise.resolve(false))}
          onPin={(pinned) => {
            if (chat.conversation) void chat.setPinned(chat.conversation.id, pinned);
          }}
          onDelete={() => (chat.conversation ? chat.remove(chat.conversation.id) : Promise.resolve(false))}
        />
        {body()}
        {dragging ? (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-background/80 p-6 backdrop-blur-sm"
          >
            <div className="flex w-full max-w-md flex-col items-center gap-3 rounded-3xl border-2 border-dashed border-accent bg-accent/8 px-6 py-10 text-center">
              <IconTile icon={FileUp} size="lg" />
              <p className="text-base font-semibold text-foreground">{t("drop.title")}</p>
              <p className="text-sm text-muted">
                {t("drop.description", {
                  count: setup?.limits.maxAttachments ?? 0,
                  megabytes: Math.floor((setup?.limits.maxAttachmentBytes ?? 0) / (1024 * 1024)),
                })}
              </p>
            </div>
          </div>
        ) : null}
      </div>
      {setup && chat.settings ? (
        <ToolSheet
          open={toolsOpen}
          onOpenChange={(open) => {
            setToolsOpen(open);
            if (!open) focusComposer();
          }}
          setup={setup}
          settings={chat.settings}
          model={currentModel}
          isNew={!chat.conversation}
          onChange={chat.changeSettings}
        />
      ) : null}
    </div>
  );
}
