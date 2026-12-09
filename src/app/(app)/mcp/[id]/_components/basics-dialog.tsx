"use client";

import { useState, useTransition } from "react";
import { Alert, Button, Description, Input, Label, Switch, TextField, toast, type useOverlayState } from "@heroui/react";
import { Pencil } from "lucide-react";
import { useTranslations } from "next-intl";
import FormDialog from "@/components/console/form-dialog";
import { useErrorToast } from "@/components/console/use-error-toast";
import { isActionFail } from "@/lib/http/action-result";
import { urlToken } from "@/schemas/mcp";
import type { McpServerInput, McpServerView } from "@/types/mcp";
import { updateMcpServerAction } from "../../_action";
import { serverInputOf } from "../../_components/server-view";

export default function BasicsDialog({
  state,
  server,
  onSaved,
}: {
  state: ReturnType<typeof useOverlayState>;
  server: McpServerView;
  onSaved: (server: McpServerView) => void;
}) {
  const t = useTranslations("Mcp");
  const tCommon = useTranslations("Common");
  const showError = useErrorToast();
  const [name, setName] = useState(server.name);
  const [description, setDescription] = useState(server.description);
  const [url, setUrl] = useState(server.url);
  const [internal, setInternal] = useState(server.internal);
  const [moved, setMoved] = useState<Partial<McpServerInput>>({});
  const [pending, start] = useTransition();
  const hosted = server.kind === "hosted";
  const tokenInUrl = urlToken(url);

  function moveToken() {
    if (!tokenInUrl) return;
    setUrl(tokenInUrl.url);
    setMoved({ authType: "query", authHeader: tokenInUrl.name, secret: tokenInUrl.value });
  }

  function save(close: () => void) {
    start(async () => {
      const result = await updateMcpServerAction(
        serverInputOf(server, { name: name.trim(), description: description.trim(), url: url.trim(), internal, ...moved }),
      );
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onSaved(result.server);
      toast(t("form.saved", { mode: "edit" }), { variant: "success" });
      if (result.server.lastError) toast.danger(t("errors.code", { code: result.server.lastError }));
      close();
    });
  }

  return (
    <FormDialog
      state={state}
      size="md"
      icon={Pencil}
      title={t("form.title", { mode: "edit", name: server.name })}
      description={t("server.basics.description")}
      submitLabel={tCommon("save")}
      pending={pending}
      isSubmitDisabled={!name.trim() || !url.trim()}
      onSubmit={save}
    >
      <TextField fullWidth isRequired value={name} onChange={setName} isDisabled={pending}>
        <Label>{t("form.name")}</Label>
        <Input />
        <Description>{t("form.nameHint")}</Description>
      </TextField>
      <TextField fullWidth isRequired value={url} onChange={setUrl} isDisabled={pending}>
        <Label>{hosted ? t("builder.baseUrl") : t("form.url")}</Label>
        <Input inputMode="url" placeholder={hosted ? "https://api.example.com" : "https://mcp.example.com/mcp"} />
        <Description>{hosted ? t("builder.baseHint") : t("form.urlHint")}</Description>
      </TextField>
      {tokenInUrl ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{t("form.urlTokenTitle", { name: tokenInUrl.name })}</Alert.Title>
            <Alert.Description>{t("form.urlToken")}</Alert.Description>
          </Alert.Content>
          <Button size="sm" variant="secondary" isDisabled={pending} onPress={moveToken}>
            {t("form.urlTokenMove")}
          </Button>
        </Alert>
      ) : null}
      <TextField fullWidth value={description} onChange={setDescription} isDisabled={pending}>
        <Label>{t("form.descriptionField")}</Label>
        <Input />
        <Description>{t("form.descriptionHint")}</Description>
      </TextField>
      <Switch isSelected={internal} onChange={setInternal} isDisabled={pending}>
        <Switch.Content>
          <Switch.Control>
            <Switch.Thumb />
          </Switch.Control>
          <Label>{t("form.internal")}</Label>
        </Switch.Content>
        <Description>{t("form.internalHint")}</Description>
      </Switch>
    </FormDialog>
  );
}
