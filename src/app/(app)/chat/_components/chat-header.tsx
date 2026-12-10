"use client";

import { useState, type ReactNode } from "react";
import { Button, Chip, Dropdown, Separator, Skeleton, Spinner, Tooltip, useOverlayState } from "@heroui/react";
import {
  MoreHorizontal,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  SlidersHorizontal,
  SquarePen,
  Trash2,
  type LucideIcon,
} from "lucide-react";
import { useTranslations } from "next-intl";
import ConfirmDialog from "@/components/console/confirm-dialog";
import { useMediaQuery } from "@/lib/hooks/use-media-query";
import type { ChatConversation } from "@/types/chat";
import { COARSE_POINTER } from "./chat-view";
import RenameDialog from "./rename-dialog";

type HeaderAction = "new" | "rename" | "pin" | "delete";

const ICONS: Record<HeaderAction, LucideIcon> = { new: SquarePen, rename: Pencil, pin: Pin, delete: Trash2 };

export default function ChatHeader({
  conversation,
  knownTitle,
  pending,
  running,
  toolCount,
  modelPicker,
  canConfigure,
  onOpenList,
  onOpenTools,
  onNew,
  onRename,
  onPin,
  onDelete,
}: {
  conversation: ChatConversation | null;
  knownTitle: string | null;
  pending: boolean;
  running: boolean;
  toolCount: number;
  modelPicker: ReactNode;
  canConfigure: boolean;
  onOpenList: () => void;
  onOpenTools: () => void;
  onNew: () => void;
  onRename: (title: string) => Promise<boolean>;
  onPin: (pinned: boolean) => void;
  onDelete: () => Promise<boolean>;
}) {
  const t = useTranslations("Chat.header");
  const tSidebar = useTranslations("Chat.sidebar");
  const tCommon = useTranslations("Common");
  const coarse = useMediaQuery(COARSE_POINTER);
  const renameState = useOverlayState();
  const deleteState = useOverlayState();
  const [renameKey, setRenameKey] = useState(0);
  const [deleting, setDeleting] = useState(false);
  const title = conversation
    ? conversation.title || tSidebar("untitled")
    : knownTitle !== null
      ? knownTitle || tSidebar("untitled")
      : t("newChat");
  const actions: HeaderAction[] = conversation ? ["new", "rename", "pin", "delete"] : ["new"];
  const menuLabel = t("menu");

  function choose(action: HeaderAction) {
    if (action === "new") onNew();
    else if (action === "pin") onPin(!conversation?.pinned);
    else if (action === "rename") {
      setRenameKey((current) => current + 1);
      renameState.open();
    } else deleteState.open();
  }

  return (
    <>
      <header className="flex h-14 shrink-0 items-center gap-1.5 px-3 sm:gap-2 sm:px-4">
        <Tooltip delay={400} closeDelay={0} isDisabled={coarse}>
          <Button isIconOnly size="sm" variant="ghost" aria-label={t("openList")} onPress={onOpenList} className="lg:hidden">
            <PanelLeftOpen size={16} aria-hidden />
          </Button>
          <Tooltip.Content placement="bottom start">{t("openList")}</Tooltip.Content>
        </Tooltip>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {pending && knownTitle === null ? (
            <>
              <h1 className="sr-only">{t("loading")}</h1>
              <Skeleton aria-hidden className="h-4 w-40 rounded-lg" />
            </>
          ) : (
            <h1 className="truncate text-base font-semibold tracking-tight text-foreground">{title}</h1>
          )}
          {conversation?.pinned ? (
            <>
              <Pin size={14} aria-hidden className="shrink-0 text-muted" />
              <span className="sr-only">{t("pinned")}</span>
            </>
          ) : null}
          {running ? (
            <>
              <Spinner size="sm" aria-hidden />
              <span className="sr-only">{t("running")}</span>
            </>
          ) : null}
        </div>
        <div className="hidden min-w-0 items-center @2xl:flex">{modelPicker}</div>
        <Button
          size="sm"
          variant="ghost"
          aria-label={t("tools", { count: toolCount })}
          isDisabled={!canConfigure}
          onPress={onOpenTools}
          className="hidden @2xl:inline-flex"
        >
          <SlidersHorizontal size={16} aria-hidden />
          {t("toolsLabel")}
          {toolCount ? (
            <Chip size="sm" variant="soft" color="accent">
              {toolCount}
            </Chip>
          ) : null}
        </Button>
        <Dropdown>
          <Button isIconOnly size="sm" variant="ghost" aria-label={menuLabel}>
            <MoreHorizontal size={16} aria-hidden />
          </Button>
          <Dropdown.Popover placement="bottom end">
            <Dropdown.Menu
              aria-label={menuLabel}
              onAction={(key) => {
                const action = actions.find((item) => item === key);
                if (action) choose(action);
              }}
            >
              {actions.map((action) => {
                const Icon = action === "pin" && conversation?.pinned ? PinOff : ICONS[action];
                const label = t("action", { action, pinned: String(Boolean(conversation?.pinned)) });
                return (
                  <Dropdown.Item key={action} id={action} textValue={label} variant={action === "delete" ? "danger" : "default"}>
                    <Icon size={14} aria-hidden />
                    {label}
                  </Dropdown.Item>
                );
              })}
            </Dropdown.Menu>
          </Dropdown.Popover>
        </Dropdown>
      </header>
      <Separator />
      {conversation ? (
        <>
          <RenameDialog key={renameKey} state={renameState} title={conversation.title} onRename={onRename} />
          <ConfirmDialog
            state={deleteState}
            title={tSidebar("deleteTitle", { title })}
            description={tSidebar("deleteDescription")}
            confirmLabel={tCommon("delete")}
            cancelLabel={tCommon("cancel")}
            pending={deleting}
            onConfirm={async () => {
              setDeleting(true);
              await onDelete();
              setDeleting(false);
            }}
          />
        </>
      ) : null}
    </>
  );
}
