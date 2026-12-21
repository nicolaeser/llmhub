"use client";

import type { ReactNode } from "react";
import { Button, Chip, Disclosure, Modal, Surface } from "@heroui/react";
import { useTranslations } from "next-intl";
import type { McpHostedToolView } from "@/types/mcp-verify";
import { exampleText, paramRows } from "./hosted-tool-view";
import VerificationBadge from "./verification-badge";

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-sm font-medium text-foreground">{title}</h3>
      {children}
    </section>
  );
}

function Fact({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="min-w-0 text-sm break-words text-foreground">{value}</dd>
    </div>
  );
}

function Code({ text }: { text: string }) {
  return (
    <Surface variant="secondary" className="min-w-0 rounded-xl">
      <div className="overflow-x-auto px-4 py-3">
        <pre className="font-mono text-xs leading-relaxed whitespace-pre">{text}</pre>
      </div>
    </Surface>
  );
}

export default function HostedToolDialog({
  tool,
  isOpen,
  onOpenChange,
}: {
  tool: McpHostedToolView | null;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations("Mcp");
  const tCommon = useTranslations("Common");
  const params = tool ? paramRows(tool) : [];
  const headers = Object.entries(tool?.headers ?? {});
  const response = tool?.response;

  return (
    <Modal.Backdrop variant="blur" isOpen={isOpen && tool !== null} onOpenChange={onOpenChange}>
      <Modal.Container>
        <Modal.Dialog className="max-w-2xl">
          {({ close }) => (
            <>
              <Modal.Header>
                <Modal.Heading className="break-words">{tool?.title || tool?.name}</Modal.Heading>
                {tool ? (
                  <p className="font-mono text-xs break-all text-muted">
                    {tool.method} {tool.path}
                  </p>
                ) : null}
              </Modal.Header>
              <Modal.Body>
                {tool ? (
                  <div className="flex flex-col gap-5">
                    <div className="flex flex-wrap items-center gap-2">
                      <Chip size="sm" variant="soft">
                        {t("action", { action: tool.action })}
                      </Chip>
                      <VerificationBadge verification={tool.verification} />
                      {tool.verification?.code ? (
                        <span className="text-xs text-muted">{t("errors.code", { code: tool.verification.code })}</span>
                      ) : null}
                    </div>
                    {tool.description ? <p className="text-sm break-words text-muted">{tool.description}</p> : null}
                    <Section title={t("toolDetail.params")}>
                      {params.length ? (
                        <ul className="flex flex-col gap-3">
                          {params.map((param) => (
                            <li key={param.arg} className="flex flex-col gap-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-mono text-xs break-all text-foreground">{param.arg}</span>
                                {param.name !== param.arg ? (
                                  <span className="font-mono text-xs break-all text-muted">
                                    {t("toolDetail.wireName", { name: param.name })}
                                  </span>
                                ) : null}
                                <Chip size="sm" variant="soft">
                                  {t("toolDetail.location", { location: param.location })}
                                </Chip>
                                {param.style ? (
                                  <Chip size="sm" variant="soft">
                                    {t("toolDetail.style", { style: param.style, explode: String(param.explode ?? true) })}
                                  </Chip>
                                ) : null}
                                {param.required ? (
                                  <Chip size="sm" variant="soft" color="accent">
                                    {t("toolDetail.required")}
                                  </Chip>
                                ) : null}
                                {param.type ? <span className="font-mono text-xs text-muted">{param.type}</span> : null}
                              </div>
                              {param.description ? <p className="text-xs break-words text-muted">{param.description}</p> : null}
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="text-sm text-muted">{t("toolDetail.noParams")}</p>
                      )}
                    </Section>
                    {tool.body || headers.length ? (
                      <Section title={t("toolDetail.request")}>
                        <dl className="flex flex-col gap-1">
                          {tool.body ? (
                            <Fact label={t("toolDetail.encoding")} value={t("toolDetail.encodingName", { encoding: tool.body.encoding })} />
                          ) : null}
                          {tool.body?.contentType ? (
                            <Fact
                              label={t("toolDetail.contentType")}
                              value={<code className="font-mono text-xs">{tool.body.contentType}</code>}
                            />
                          ) : null}
                          {tool.body?.root ? (
                            <Fact label={t("toolDetail.root")} value={<code className="font-mono text-xs">{tool.body.root}</code>} />
                          ) : null}
                          {tool.body?.into ? (
                            <Fact label={t("toolDetail.into")} value={<code className="font-mono text-xs">{tool.body.into}</code>} />
                          ) : null}
                          {tool.body?.files?.length ? (
                            <Fact
                              label={t("toolDetail.files")}
                              value={<code className="font-mono text-xs break-all">{tool.body.files.join(", ")}</code>}
                            />
                          ) : null}
                          {headers.map(([name, value]) => (
                            <Fact
                              key={name}
                              label={t("toolDetail.header", { name })}
                              value={<code className="font-mono text-xs break-all">{value}</code>}
                            />
                          ))}
                        </dl>
                        {tool.body?.fixed ? (
                          <>
                            <p className="text-sm text-muted">{t("toolDetail.fixed")}</p>
                            <Code text={exampleText(tool.body.fixed)} />
                          </>
                        ) : null}
                      </Section>
                    ) : null}
                    <Section title={t("toolDetail.response")}>
                      <dl className="flex flex-col gap-1">
                        <Fact label={t("toolDetail.kind")} value={t("toolDetail.kindName", { kind: response?.kind ?? "json" })} />
                        {response?.accept ? (
                          <Fact label={t("toolDetail.accept")} value={<code className="font-mono text-xs">{response.accept}</code>} />
                        ) : null}
                        {response?.items ? (
                          <Fact label={t("toolDetail.items")} value={<code className="font-mono text-xs break-all">{response.items}</code>} />
                        ) : null}
                        {response?.pagination ? (
                          <Fact
                            label={t("toolDetail.pagination")}
                            value={t("toolDetail.paginationKind", {
                              kind: response.pagination.kind,
                              named: String(Boolean(response.pagination.param)),
                              param: response.pagination.param ?? "",
                            })}
                          />
                        ) : null}
                        {response?.headers?.length ? (
                          <Fact
                            label={t("toolDetail.responseHeaders")}
                            value={<code className="font-mono text-xs break-all">{response.headers.join(", ")}</code>}
                          />
                        ) : null}
                        <Fact
                          label={t("toolDetail.outputSchema")}
                          value={t("toolDetail.outputSchemaState", { known: String(Boolean(response?.outputSchema)) })}
                        />
                      </dl>
                      {response?.outputSchema ? (
                        <Disclosure>
                          <Disclosure.Heading>
                            <Disclosure.Trigger className="flex w-full items-center justify-between gap-2 text-left text-sm font-medium text-foreground">
                              {t("toolDetail.showSchema")}
                              <Disclosure.Indicator />
                            </Disclosure.Trigger>
                          </Disclosure.Heading>
                          <Disclosure.Content>
                            <Disclosure.Body>
                              <Code text={exampleText(response.outputSchema)} />
                            </Disclosure.Body>
                          </Disclosure.Content>
                        </Disclosure>
                      ) : null}
                    </Section>
                    {tool.examples?.length ? (
                      <Section title={t("toolDetail.examples", { count: tool.examples.length })}>
                        {tool.examples.map((example, index) => (
                          <Code key={index} text={exampleText(example)} />
                        ))}
                      </Section>
                    ) : null}
                  </div>
                ) : null}
              </Modal.Body>
              <Modal.Footer>
                <Button variant="tertiary" onPress={close}>
                  {tCommon("close")}
                </Button>
              </Modal.Footer>
            </>
          )}
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
