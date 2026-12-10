"use client";

import { useState } from "react";
import { FieldError, Input, Label, TextField, type useOverlayState } from "@heroui/react";
import { PencilLine } from "lucide-react";
import { useTranslations } from "next-intl";
import FormDialog from "@/components/console/form-dialog";
import { CHAT_MAX_TITLE } from "@/lib/chat/constants";

export default function RenameDialog({
  state,
  title,
  onRename,
}: {
  state: ReturnType<typeof useOverlayState>;
  title: string;
  onRename: (title: string) => Promise<boolean>;
}) {
  const t = useTranslations("Chat.rename");
  const [value, setValue] = useState(title);
  const [pending, setPending] = useState(false);
  const trimmed = value.trim();

  return (
    <FormDialog
      state={state}
      size="sm"
      icon={PencilLine}
      title={t("title")}
      description={t("description")}
      submitLabel={t("submit")}
      pending={pending}
      isSubmitDisabled={!trimmed || trimmed === title.trim()}
      onSubmit={async (close) => {
        setPending(true);
        const saved = await onRename(trimmed);
        setPending(false);
        if (saved) close();
      }}
    >
      <TextField
        autoFocus
        fullWidth
        value={value}
        onChange={setValue}
        maxLength={CHAT_MAX_TITLE}
        isRequired
        isInvalid={value.length > 0 && !trimmed}
        isDisabled={pending}
      >
        <Label>{t("label")}</Label>
        <Input autoComplete="off" placeholder={t("placeholder")} />
        <FieldError>{t("required")}</FieldError>
      </TextField>
    </FormDialog>
  );
}
