"use client";

import { useSyncExternalStore, type ReactNode } from "react";
import { Button, Card, Description, InputGroup, Label, Radio, Spinner, Surface, Tabs, TextField } from "@heroui/react";
import { Download, KeyRound } from "lucide-react";
import { useTranslations } from "next-intl";
import CopyButton from "@/components/console/copy-button";
import { KEY_PLACEHOLDER, type ConnectShell, type GuideCode } from "./connect-guides";

const noSubscription = () => () => {};

function detectShell(): ConnectShell {
  return /Windows/i.test(navigator.userAgent) ? "windows" : "posix";
}

export function useDetectedShell(): ConnectShell {
  return useSyncExternalStore(noSubscription, detectShell, () => "posix" as const);
}

export function downloadFile(fileName: string, text: string, mimeType = "application/json") {
  const body = text.endsWith("\n") ? text : `${text}\n`;
  const url = URL.createObjectURL(new Blob([body], { type: mimeType }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}

export function CodeBlock({
  code,
  copyLabel,
  downloadLabel,
  mimeType,
}: {
  code: GuideCode & { mimeType?: string };
  copyLabel: string;
  downloadLabel: string;
  mimeType?: string;
}) {
  return (
    <Surface variant="secondary" className="min-w-0 rounded-xl">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 pt-2">
        {code.file ? <code className="min-w-0 font-mono text-xs break-words text-muted">{code.file}</code> : <span />}
        <div className="flex flex-wrap items-center gap-1">
          {code.download ? (
            <Button
              size="sm"
              variant="ghost"
              onPress={() => downloadFile(code.download!, code.text, mimeType ?? code.mimeType ?? "application/json")}
            >
              <Download size={14} aria-hidden />
              {downloadLabel}
            </Button>
          ) : null}
          <CopyButton text={code.text} label={copyLabel} showLabel />
        </div>
      </div>
      <div className="overflow-x-auto px-4 pt-1 pb-4">
        <pre className="font-mono text-xs leading-relaxed whitespace-pre">{code.text}</pre>
      </div>
    </Surface>
  );
}

export function ValueRow({
  label,
  value,
  hint,
  copyLabel,
  iconOnly = false,
}: {
  label: string;
  value: string;
  hint?: ReactNode;
  copyLabel: string;
  iconOnly?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">{label}</p>
        <code className="mt-0.5 block font-mono text-sm break-all">{value}</code>
        {hint ? <p className="mt-1 text-xs text-muted">{hint}</p> : null}
      </div>
      <CopyButton text={value} label={copyLabel} variant="secondary" showLabel={!iconOnly} />
    </div>
  );
}

export function ToolCard({ id, label, hint, selected }: { id: string; label: string; hint?: string; selected: boolean }) {
  return (
    <Card variant="secondary" className={selected ? "border border-accent bg-accent/8 p-0" : "border border-transparent p-0"}>
      <Radio value={id} className="mt-0 h-full w-full">
        <Radio.Content className={hint ? "h-full w-full items-start gap-3 p-3" : "h-full w-full items-center gap-2 px-3 py-2"}>
          <Radio.Control>
            <Radio.Indicator />
          </Radio.Control>
          <span className="min-w-0 flex-1 space-y-1">
            <Label className="break-words">{label}</Label>
            {hint ? <span className="hidden text-xs font-normal text-muted sm:block">{hint}</span> : null}
          </span>
        </Radio.Content>
      </Radio>
    </Card>
  );
}

export function ShellTabs({ shell, onChange }: { shell: ConnectShell; onChange: (shell: ConnectShell) => void }) {
  const t = useTranslations("Connect");
  return (
    <Tabs selectedKey={shell} onSelectionChange={(next) => onChange(next === "windows" ? "windows" : "posix")} className="w-fit max-w-full">
      <Tabs.ListContainer>
        <Tabs.List className="w-fit min-w-0" aria-label={t("setup.shell")}>
          {(["posix", "windows"] as const).map((id) => (
            <Tabs.Tab key={id} id={id} className="w-auto whitespace-nowrap">
              {t("setup.shellName", { shell: id })}
              <Tabs.Indicator />
            </Tabs.Tab>
          ))}
        </Tabs.List>
      </Tabs.ListContainer>
    </Tabs>
  );
}

export function KeyField({
  value,
  onChange,
  checking,
  onCheck,
  label,
  description,
}: {
  value: string;
  onChange: (value: string) => void;
  checking: boolean;
  onCheck: () => void;
  label?: string;
  description?: ReactNode;
}) {
  const t = useTranslations("Connect");
  return (
    <div className="flex flex-wrap items-start gap-2">
      <TextField fullWidth value={value} onChange={onChange} type="password" className="min-w-0 flex-1 basis-56">
        <Label>{label ?? t("access.key")}</Label>
        <InputGroup fullWidth>
          <InputGroup.Prefix>
            <KeyRound size={16} aria-hidden />
          </InputGroup.Prefix>
          <InputGroup.Input type="password" autoComplete="off" spellCheck={false} placeholder={KEY_PLACEHOLDER} />
        </InputGroup>
        {description ? <Description>{description}</Description> : null}
      </TextField>
      <Button className="mt-6" variant="secondary" isPending={checking} isDisabled={!value.trim()} onPress={onCheck}>
        {({ isPending }) => (
          <>
            {isPending ? <Spinner color="current" size="sm" /> : null}
            {t("access.check")}
          </>
        )}
      </Button>
    </div>
  );
}

export function StepItem({ index, children }: { index: number; children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span
        className="grid size-6 shrink-0 place-items-center rounded-full bg-foreground/5 text-xs font-semibold text-muted tabular-nums"
        aria-hidden
      >
        {index + 1}
      </span>
      <div className="min-w-0 flex-1 space-y-3 pt-0.5">{children}</div>
    </li>
  );
}
