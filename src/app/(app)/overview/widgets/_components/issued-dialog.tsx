"use client";

import { Alert, Button, Modal, Surface, type useOverlayState } from "@heroui/react";
import { Check, ExternalLink } from "lucide-react";
import { useTranslations } from "next-intl";
import CopyButton from "@/components/console/copy-button";
import IconTile from "@/components/console/icon-tile";
import type { EmbedConfig } from "@/types/embed";
import { iframeSnippet } from "./widget-view";

export type IssuedWidget = { url: string; config: EmbedConfig; origins: string[] };

export default function IssuedDialog({
  state,
  issued,
}: {
  state: ReturnType<typeof useOverlayState>;
  issued: IssuedWidget | null;
}) {
  const t = useTranslations("Embed");
  const tCommon = useTranslations("Common");
  const title = issued ? issued.config.title.trim() || t(`metrics.${issued.config.metric}.label`) : "";
  const snippet = issued ? iframeSnippet(issued.url, issued.config, title || t("issued.frameTitle")) : "";

  return (
    <Modal.Backdrop variant="blur" isDismissable={false} isOpen={state.isOpen} onOpenChange={state.setOpen}>
      <Modal.Container>
        <Modal.Dialog className="max-w-2xl">
          {({ close }) => (
            <>
              <Modal.Header className="flex-row items-start gap-3">
                <IconTile icon={Check} tone="success" />
                <div className="min-w-0 flex-1">
                  <Modal.Heading>{t("issued.title")}</Modal.Heading>
                  <p className="text-sm break-words text-muted">{title}</p>
                </div>
              </Modal.Header>
              <Modal.Body className="space-y-5">
                <Alert status="warning">
                  <Alert.Indicator />
                  <Alert.Content className="min-w-0">
                    <Alert.Title>{t("issued.warningTitle")}</Alert.Title>
                    <Alert.Description>{t("issued.warning")}</Alert.Description>
                  </Alert.Content>
                </Alert>
                {issued ? (
                  <>
                    <section className="space-y-2" aria-label={t("issued.url")}>
                      <p className="text-sm font-medium text-foreground">{t("issued.url")}</p>
                      <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-start">
                        <Surface variant="secondary" className="min-w-0 flex-1 rounded-lg px-3 py-2">
                          <code className="font-mono text-sm break-all">{issued.url}</code>
                        </Surface>
                        <div className="flex shrink-0 gap-2">
                          <CopyButton text={issued.url} label={t("issued.copyUrl")} variant="secondary" />
                          <Button
                            isIconOnly
                            size="sm"
                            variant="secondary"
                            aria-label={t("issued.openDirect")}
                            onPress={() => window.open(issued.url, "_blank", "noopener,noreferrer")}
                          >
                            <ExternalLink size={14} aria-hidden />
                          </Button>
                        </div>
                      </div>
                    </section>
                    <section className="space-y-2" aria-label={t("issued.snippet")}>
                      <div className="space-y-1">
                        <p className="text-sm font-medium text-foreground">{t("issued.snippet")}</p>
                        <p className="text-xs text-muted">{t("issued.snippetHint")}</p>
                      </div>
                      <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-start">
                        <Surface variant="secondary" className="min-w-0 flex-1 rounded-lg px-3 py-2">
                          <code className="font-mono text-xs break-all">{snippet}</code>
                        </Surface>
                        <CopyButton text={snippet} label={t("issued.copySnippet")} variant="secondary" />
                      </div>
                    </section>
                    {issued.origins.length ? (
                      <p className="text-sm break-words text-muted">
                        {t("page.originsList", { origins: issued.origins.join(", ") })}
                      </p>
                    ) : (
                      <Alert status="default">
                        <Alert.Indicator />
                        <Alert.Content className="min-w-0">
                          <Alert.Description>{t("issued.noOrigins")}</Alert.Description>
                        </Alert.Content>
                      </Alert>
                    )}
                  </>
                ) : null}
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
