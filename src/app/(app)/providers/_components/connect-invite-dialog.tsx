"use client";

import { Alert, Button, Modal, Surface, type useOverlayState } from "@heroui/react";
import { Check } from "lucide-react";
import { useTranslations } from "next-intl";
import CopyButton from "@/components/console/copy-button";
import IconTile from "@/components/console/icon-tile";

export default function ConnectInviteDialog({
  state,
  invite,
  label,
}: {
  state: ReturnType<typeof useOverlayState>;
  invite: string | null;
  label: string;
}) {
  const t = useTranslations("HubConnect.invite");
  const tCommon = useTranslations("Common");

  return (
    <Modal.Backdrop variant="blur" isDismissable={false} isOpen={state.isOpen} onOpenChange={state.setOpen}>
      <Modal.Container>
        <Modal.Dialog className="max-w-2xl">
          {({ close }) => (
            <>
              <Modal.Header className="flex-row items-start gap-3">
                <IconTile icon={Check} tone="success" />
                <div className="min-w-0 flex-1">
                  <Modal.Heading>{t("title")}</Modal.Heading>
                  <p className="text-sm text-muted">{t("description", { label })}</p>
                </div>
              </Modal.Header>
              <Modal.Body className="space-y-4">
                <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-start">
                  <Surface variant="secondary" className="min-w-0 flex-1 rounded-lg px-3 py-2">
                    <code className="font-mono text-sm break-all">{invite}</code>
                  </Surface>
                  {invite ? <CopyButton text={invite} label={t("copy")} /> : null}
                </div>
                <ol className="list-decimal space-y-1 pl-5 text-sm text-muted">
                  <li>{t("steps.send", { label })}</li>
                  <li>{t("steps.open")}</li>
                  <li>{t("steps.paste")}</li>
                </ol>
                <Alert status="warning">
                  <Alert.Indicator />
                  <Alert.Content className="min-w-0">
                    <Alert.Title>{t("onceTitle")}</Alert.Title>
                    <Alert.Description>{t("onceHint")}</Alert.Description>
                  </Alert.Content>
                </Alert>
              </Modal.Body>
              <Modal.Footer>
                <Button onPress={close}>{tCommon("done")}</Button>
              </Modal.Footer>
            </>
          )}
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
