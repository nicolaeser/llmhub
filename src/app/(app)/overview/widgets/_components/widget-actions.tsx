"use client";

import { useTransition } from "react";
import { Button, Dropdown, Spinner, toast, useOverlayState } from "@heroui/react";
import { MoreHorizontal, Pencil, Power, RefreshCw, Trash2, type LucideIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import ConfirmDialog from "@/components/console/confirm-dialog";
import { useErrorToast } from "@/components/console/use-error-toast";
import { isActionFail } from "@/lib/http/action-result";
import type { EmbedWidgetIssued, EmbedWidgetsPayload, EmbedWidgetView } from "@/types/embed";
import { deleteEmbedWidgetAction, rotateEmbedWidgetAction, setEmbedWidgetEnabledAction } from "../_action";

type MenuAction = "edit" | "rotate" | "toggle" | "delete";

const ICONS: Record<MenuAction, LucideIcon> = {
  edit: Pencil,
  rotate: RefreshCw,
  toggle: Power,
  delete: Trash2,
};

export type WidgetHandlers = {
  onEdit: (widget: EmbedWidgetView) => void;
  onChanged: (payload: EmbedWidgetsPayload) => void;
  onIssued: (issued: EmbedWidgetIssued, widget: EmbedWidgetView) => void;
};

export default function WidgetActions({
  widget,
  name,
  handlers,
}: {
  widget: EmbedWidgetView;
  name: string;
  handlers: WidgetHandlers;
}) {
  const t = useTranslations("Embed.page");
  const tCommon = useTranslations("Common");
  const showError = useErrorToast();
  const [busy, start] = useTransition();
  const rotateState = useOverlayState();
  const deleteState = useOverlayState();
  const actions: MenuAction[] = widget.own
    ? ["edit", "rotate", "toggle", "delete"]
    : [...(widget.enabled ? (["toggle"] as const) : []), "delete"];

  function rotate() {
    start(async () => {
      const result = await rotateEmbedWidgetAction({ id: widget.id });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      handlers.onIssued(result, widget);
    });
  }

  function toggle() {
    start(async () => {
      const result = await setEmbedWidgetEnabledAction({ id: widget.id, enabled: !widget.enabled });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      handlers.onChanged(result);
      toast(t("toggled", { enabled: String(!widget.enabled) }), { variant: "success" });
    });
  }

  function remove() {
    start(async () => {
      const result = await deleteEmbedWidgetAction({ id: widget.id });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      handlers.onChanged(result);
      toast(t("deleted"), { variant: "success" });
    });
  }

  function choose(action: MenuAction) {
    if (action === "edit") handlers.onEdit(widget);
    else if (action === "rotate") rotateState.open();
    else if (action === "toggle") toggle();
    else deleteState.open();
  }

  function label(action: MenuAction): string {
    return t("menuItem", { action: action === "toggle" ? (widget.enabled ? "disable" : "enable") : action });
  }

  return (
    <div className="flex items-center justify-end">
      <Dropdown>
        <Button isIconOnly size="sm" variant="ghost" isPending={busy} aria-label={t("menu", { name })}>
          {({ isPending }) => (isPending ? <Spinner color="current" size="sm" /> : <MoreHorizontal size={14} aria-hidden />)}
        </Button>
        <Dropdown.Popover placement="bottom end">
          <Dropdown.Menu
            aria-label={t("menu", { name })}
            onAction={(key) => {
              const action = actions.find((item) => item === key);
              if (action) choose(action);
            }}
          >
            {actions.map((action) => {
              const Icon = ICONS[action];
              return (
                <Dropdown.Item
                  key={action}
                  id={action}
                  textValue={label(action)}
                  variant={action === "delete" ? "danger" : "default"}
                >
                  <Icon size={14} aria-hidden />
                  {label(action)}
                </Dropdown.Item>
              );
            })}
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown>
      <ConfirmDialog
        state={rotateState}
        status="warning"
        title={t("rotateTitle", { name })}
        description={t("rotateDescription")}
        confirmLabel={t("rotate")}
        cancelLabel={tCommon("cancel")}
        pending={busy}
        onConfirm={rotate}
      />
      <ConfirmDialog
        state={deleteState}
        title={t("deleteTitle", { name })}
        description={t("deleteDescription")}
        confirmLabel={tCommon("delete")}
        cancelLabel={tCommon("cancel")}
        pending={busy}
        onConfirm={remove}
      />
    </div>
  );
}
