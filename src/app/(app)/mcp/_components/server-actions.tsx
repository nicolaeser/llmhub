"use client";

import { useTransition } from "react";
import { Button, Dropdown, Spinner, toast, useOverlayState } from "@heroui/react";
import { ArrowRight, ListPlus, MoreHorizontal, Pencil, PlugZap, Power, Trash2, type LucideIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import ConfirmDialog from "@/components/console/confirm-dialog";
import { useErrorToast } from "@/components/console/use-error-toast";
import { useRouter } from "@/i18n/routing";
import { setSearchParams } from "@/lib/hooks/use-search-param";
import { isActionFail } from "@/lib/http/action-result";
import type { McpServerView } from "@/types/mcp";
import { deleteMcpServerAction, setMcpServerEnabledAction } from "../_action";
import { connectParams } from "./connect-target";
import { serverHref } from "./next-step";

type MenuAction = "open" | "connect" | "edit" | "extend" | "toggle" | "delete";

const ICONS: Record<MenuAction, LucideIcon> = {
  open: ArrowRight,
  connect: PlugZap,
  edit: Pencil,
  extend: ListPlus,
  toggle: Power,
  delete: Trash2,
};

export default function ServerMenu({
  server,
  manages,
  detail = false,
  label,
  onChanged,
  onDeleted,
  onEdit,
  onExtend,
}: {
  server: McpServerView;
  manages: boolean;
  detail?: boolean;
  label?: string;
  onChanged: (server: McpServerView) => void;
  onDeleted: (id: string) => void;
  onEdit?: () => void;
  onExtend?: (server: McpServerView) => void;
}) {
  const t = useTranslations("Mcp");
  const tCommon = useTranslations("Common");
  const router = useRouter();
  const showError = useErrorToast();
  const [busy, start] = useTransition();
  const deleteState = useOverlayState();

  const actions: MenuAction[] = [
    ...(detail ? [] : (["open"] as const)),
    ...(server.enabled ? (["connect"] as const) : []),
    ...(manages && onEdit ? (["edit"] as const) : []),
    ...(manages && onExtend && server.kind === "hosted" ? (["extend"] as const) : []),
    ...(manages ? (["toggle", "delete"] as const) : []),
  ];

  function toggle() {
    start(async () => {
      const result = await setMcpServerEnabledAction({ id: server.id, enabled: !server.enabled });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onChanged(result.server);
      toast(t("list.toggled", { enabled: String(result.server.enabled) }), { variant: "success" });
    });
  }

  function remove() {
    start(async () => {
      const result = await deleteMcpServerAction(server.id);
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onDeleted(result.id);
      toast(t("form.deleted"), { variant: "success" });
    });
  }

  function choose(action: MenuAction) {
    if (action === "open") router.push(serverHref(server.id));
    else if (action === "connect") setSearchParams(connectParams({ kind: "server", serverId: server.id }));
    else if (action === "edit") onEdit?.();
    else if (action === "extend") onExtend?.(server);
    else if (action === "toggle") toggle();
    else deleteState.open();
  }

  function itemLabel(action: MenuAction): string {
    return t("server.menuItem", { action: action === "toggle" ? (server.enabled ? "disable" : "enable") : action });
  }

  const menuLabel = t("list.menu", { name: server.name });

  return (
    <>
      <Dropdown>
        {label ? (
          <Button variant="tertiary" isPending={busy} aria-label={menuLabel}>
            {({ isPending }) => (
              <>
                {isPending ? <Spinner color="current" size="sm" /> : <MoreHorizontal size={16} aria-hidden />}
                {label}
              </>
            )}
          </Button>
        ) : (
          <Button isIconOnly size="sm" variant="ghost" isPending={busy} aria-label={menuLabel}>
            {({ isPending }) => (isPending ? <Spinner color="current" size="sm" /> : <MoreHorizontal size={14} aria-hidden />)}
          </Button>
        )}
        <Dropdown.Popover placement="bottom end">
          <Dropdown.Menu
            aria-label={menuLabel}
            onAction={(key) => {
              const action = actions.find((item) => item === key);
              if (action) choose(action);
            }}
          >
            {actions.map((action) => {
              const Icon = ICONS[action];
              return (
                <Dropdown.Item key={action} id={action} textValue={itemLabel(action)} variant={action === "delete" ? "danger" : "default"}>
                  <Icon size={14} aria-hidden />
                  {itemLabel(action)}
                </Dropdown.Item>
              );
            })}
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown>
      {manages ? (
        <ConfirmDialog
          state={deleteState}
          title={t("card.deleteTitle", { name: server.name })}
          description={t("card.deleteConfirm")}
          confirmLabel={tCommon("delete")}
          cancelLabel={tCommon("cancel")}
          pending={busy}
          onConfirm={remove}
        />
      ) : null}
    </>
  );
}
