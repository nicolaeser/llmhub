"use client";

import { useState } from "react";
import type { useOverlayState } from "@heroui/react";
import { Users } from "lucide-react";
import { useTranslations } from "next-intl";
import ChoiceCards from "@/components/console/choice-cards";
import FormDialog from "@/components/console/form-dialog";
import { MCP_ACCESS_LEVELS } from "@/schemas/mcp";
import type { McpAccessLevel } from "@/types/mcp";
import { useAccessText } from "./access-text";
import { levelCounts, type AccessPolicy } from "./access-view";

export default function AccessDefaultDialog({
  state,
  serverName,
  policy,
  pending,
  onSave,
}: {
  state: ReturnType<typeof useOverlayState>;
  serverName: string;
  policy: AccessPolicy;
  pending: boolean;
  onSave: (level: McpAccessLevel, close: () => void) => void;
}) {
  const t = useTranslations("McpAccess");
  const text = useAccessText();
  const [level, setLevel] = useState<McpAccessLevel>(policy.defaultAccess);
  const counts = levelCounts(policy);

  return (
    <FormDialog
      state={state}
      size="lg"
      icon={Users}
      title={t("defaultDialog.title", { name: serverName })}
      description={t("defaultDialog.description")}
      submitLabel={t("defaultDialog.submit")}
      pending={pending}
      isSubmitDisabled={level === policy.defaultAccess}
      onSubmit={(close) => onSave(level, close)}
    >
      <ChoiceCards
        label={t("defaultDialog.label")}
        value={level}
        columns={2}
        options={MCP_ACCESS_LEVELS.map((item) => ({
          id: item,
          label: text.level(item),
          hint:
            item === "none"
              ? t("panel.defaultSummary", { level: item })
              : t("grant.levelOption", {
                  hint: t("grant.levelHint", { level: item }),
                  count: t("grant.levelCount", { count: counts[item] }),
                }),
        }))}
        onChange={setLevel}
        isDisabled={pending}
      />
    </FormDialog>
  );
}
