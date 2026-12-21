"use client";

import { useState, useTransition, type ReactNode } from "react";
import { Button, Description, Input, Label, ListBox, Select, Switch, TextField, type useOverlayState } from "@heroui/react";
import { Plus, Settings2, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";
import FormDialog from "@/components/console/form-dialog";
import { useErrorToast } from "@/components/console/use-error-toast";
import { isActionFail } from "@/lib/http/action-result";
import type { HostedSessionApply, HostedSessionLogin, HostedSessionTokenSource } from "@/types/mcp";
import type { McpHostedToolsView } from "@/types/mcp-verify";
import { updateHostedConnectionAction } from "../../_action";

type PairRow = { key: string; name: string; value: string };
type TokenRow = { key: string; id: string; from: HostedSessionTokenSource["from"]; name: string };
type ApplyRow = { key: string; in: HostedSessionApply["in"]; name: string; source: string; prefix: string };

const TOKEN_SOURCES = ["body", "header", "cookie"] as const;
const APPLY_TARGETS = ["header", "cookie", "query"] as const;
const LOGIN_METHODS = ["POST", "GET"] as const;
const LOGIN_ENCODINGS = ["json", "form"] as const;
const MAX_ROWS = 10;

const ROW = "flex flex-wrap items-end gap-2";

let rowCounter = 0;

function rowKey(): string {
  rowCounter += 1;
  return `row-${rowCounter}`;
}

function pairs(record: Record<string, string> | undefined): PairRow[] {
  return Object.entries(record ?? {}).map(([name, value]) => ({ key: rowKey(), name, value }));
}

function recordOf(rows: PairRow[]): Record<string, string> {
  return Object.fromEntries(rows.filter((row) => row.name.trim()).map((row) => [row.name.trim(), row.value]));
}

function tokenRows(session: HostedSessionLogin | null): TokenRow[] {
  if (!session) return [{ key: rowKey(), id: "token", from: "body", name: "" }];
  return Object.entries(session.tokens).map(([id, token]) => ({ key: rowKey(), id, from: token.from, name: token.name }));
}

function applyRows(session: HostedSessionLogin | null): ApplyRow[] {
  if (!session) return [{ key: rowKey(), in: "header", name: "Authorization", source: "token", prefix: "Bearer " }];
  return session.apply.map((entry) => ({ key: rowKey(), in: entry.in, name: entry.name, source: entry.source, prefix: entry.prefix ?? "" }));
}

function rowLabel(index: number): string | undefined {
  return index === 0 ? undefined : "md:sr-only";
}

function ChoiceField<T extends string>({
  label,
  value,
  options,
  optionLabel,
  onChange,
  isDisabled,
  labelClassName,
}: {
  label: string;
  value: T;
  options: readonly T[];
  optionLabel: (option: T) => string;
  onChange: (value: T) => void;
  isDisabled: boolean;
  labelClassName?: string;
}) {
  return (
    <Select
      className="min-w-0 grow basis-32"
      selectedKey={value}
      onSelectionChange={(key) => {
        const next = options.find((option) => option === String(key));
        if (next) onChange(next);
      }}
      isDisabled={isDisabled}
    >
      <Label className={labelClassName}>{label}</Label>
      <Select.Trigger>
        <Select.Value />
        <Select.Indicator />
      </Select.Trigger>
      <Select.Popover>
        <ListBox aria-label={label}>
          {options.map((option) => (
            <ListBox.Item key={option} id={option} textValue={optionLabel(option)}>
              {optionLabel(option)}
              <ListBox.ItemIndicator />
            </ListBox.Item>
          ))}
        </ListBox>
      </Select.Popover>
    </Select>
  );
}

function RowSection({
  title,
  hint,
  addLabel,
  canAdd,
  onAdd,
  isDisabled,
  children,
}: {
  title: string;
  hint: string;
  addLabel: string;
  canAdd: boolean;
  onAdd: () => void;
  isDisabled: boolean;
  children: ReactNode;
}) {
  return (
    <div className="space-y-2">
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">{title}</p>
        <p className="text-xs text-muted">{hint}</p>
      </div>
      <div className="flex flex-col gap-4 md:gap-2">{children}</div>
      <Button size="sm" variant="secondary" isDisabled={isDisabled || !canAdd} onPress={onAdd}>
        <Plus size={14} aria-hidden />
        {addLabel}
      </Button>
    </div>
  );
}

function RemoveButton({ label, onPress, isDisabled }: { label: string; onPress: () => void; isDisabled: boolean }) {
  return (
    <Button isIconOnly variant="ghost" aria-label={label} isDisabled={isDisabled} onPress={onPress}>
      <Trash2 size={14} aria-hidden />
    </Button>
  );
}

function PairRows({
  rows,
  onChange,
  nameLabel,
  valueLabel,
  namePlaceholder,
  valuePlaceholder,
  removeLabel,
  isDisabled,
}: {
  rows: PairRow[];
  onChange: (rows: PairRow[]) => void;
  nameLabel: string;
  valueLabel: string;
  namePlaceholder: string;
  valuePlaceholder: string;
  removeLabel: string;
  isDisabled: boolean;
}) {
  function update(key: string, patch: Partial<PairRow>) {
    onChange(rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  }
  return rows.map((row, index) => (
    <div key={row.key} className={ROW}>
      <TextField className="min-w-0 grow basis-40" value={row.name} onChange={(name) => update(row.key, { name })} isDisabled={isDisabled}>
        <Label className={rowLabel(index)}>{nameLabel}</Label>
        <Input autoComplete="off" spellCheck={false} placeholder={namePlaceholder} />
      </TextField>
      <TextField className="min-w-0 grow basis-40" value={row.value} onChange={(value) => update(row.key, { value })} isDisabled={isDisabled}>
        <Label className={rowLabel(index)}>{valueLabel}</Label>
        <Input autoComplete="off" spellCheck={false} placeholder={valuePlaceholder} />
      </TextField>
      <RemoveButton label={removeLabel} isDisabled={isDisabled} onPress={() => onChange(rows.filter((item) => item.key !== row.key))} />
    </div>
  ));
}

export default function ConnectionDialog({
  state,
  hosted,
  onSaved,
}: {
  state: ReturnType<typeof useOverlayState>;
  hosted: McpHostedToolsView;
  onSaved: (hosted: McpHostedToolsView) => void;
}) {
  const t = useTranslations("Mcp.connection");
  const tCommon = useTranslations("Common");
  const showError = useErrorToast();
  const current = hosted.sessionConfig;
  const [headers, setHeaders] = useState<PairRow[]>(() => pairs(hosted.headers));
  const [sessionOn, setSessionOn] = useState(Boolean(current));
  const [method, setMethod] = useState<HostedSessionLogin["method"]>(current?.method ?? "POST");
  const [path, setPath] = useState(current?.path ?? "");
  const [encoding, setEncoding] = useState<HostedSessionLogin["encoding"]>(current?.encoding ?? "json");
  const [fields, setFields] = useState<PairRow[]>(() =>
    current
      ? pairs(current.fields)
      : [
          { key: rowKey(), name: "username", value: "{username}" },
          { key: rowKey(), name: "password", value: "{password}" },
        ],
  );
  const [tokens, setTokens] = useState<TokenRow[]>(() => tokenRows(current));
  const [apply, setApply] = useState<ApplyRow[]>(() => applyRows(current));
  const [ttl, setTtl] = useState(current?.ttlSeconds ? String(current.ttlSeconds) : "");
  const [saving, startSave] = useTransition();
  const sessionAllowed = hosted.sessionAllowed || Boolean(current);
  const tokenIds = [...new Set(tokens.map((row) => row.id.trim()).filter(Boolean))];
  const sessionReady =
    !sessionOn ||
    (path.trim().startsWith("/") &&
      tokenIds.length > 0 &&
      tokens.every((row) => row.id.trim() && row.name.trim()) &&
      apply.length > 0 &&
      apply.every((row) => row.name.trim() && tokenIds.includes(row.source)));

  function sessionValue(): HostedSessionLogin | null {
    if (!sessionOn) return null;
    const seconds = Number(ttl);
    return {
      method,
      path: path.trim(),
      encoding,
      fields: recordOf(fields),
      tokens: Object.fromEntries(tokens.map((row) => [row.id.trim(), { from: row.from, name: row.name.trim() }])),
      apply: apply.map((row) => ({ in: row.in, name: row.name.trim(), source: row.source, ...(row.prefix ? { prefix: row.prefix } : {}) })),
      ...(ttl.trim() && Number.isFinite(seconds) ? { ttlSeconds: Math.trunc(seconds) } : {}),
    };
  }

  function save(close: () => void) {
    startSave(async () => {
      const result = await updateHostedConnectionAction({ serverId: hosted.serverId, headers: recordOf(headers), session: sessionValue() });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onSaved(result);
      close();
    });
  }

  function updateToken(key: string, patch: Partial<TokenRow>) {
    setTokens((rows) => rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  }

  function updateApply(key: string, patch: Partial<ApplyRow>) {
    setApply((rows) => rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  }

  return (
    <FormDialog
      state={state}
      size="lg"
      icon={Settings2}
      title={t("title")}
      description={t("description")}
      submitLabel={tCommon("save")}
      pending={saving}
      isSubmitDisabled={!sessionReady}
      onSubmit={save}
    >
      <RowSection
        title={t("headers")}
        hint={t("headersHint")}
        addLabel={t("addHeader")}
        canAdd={headers.length < 20}
        onAdd={() => setHeaders((rows) => [...rows, { key: rowKey(), name: "", value: "" }])}
        isDisabled={saving}
      >
        <PairRows
          rows={headers}
          onChange={setHeaders}
          nameLabel={t("headerName")}
          valueLabel={t("headerValue")}
          namePlaceholder="Notion-Version"
          valuePlaceholder="2022-06-28"
          removeLabel={t("remove")}
          isDisabled={saving}
        />
      </RowSection>
      <Switch isSelected={sessionOn} onChange={setSessionOn} isDisabled={saving || !sessionAllowed}>
        <Switch.Content>
          <Switch.Control>
            <Switch.Thumb />
          </Switch.Control>
          <Label>{t("session")}</Label>
        </Switch.Content>
        <Description>{sessionAllowed ? t("sessionHint") : t("sessionNeedsBasic")}</Description>
      </Switch>
      {sessionOn ? (
        <div className="space-y-4">
          <div className={ROW}>
            <ChoiceField
              label={t("method")}
              value={method}
              options={LOGIN_METHODS}
              optionLabel={(option) => option}
              onChange={setMethod}
              isDisabled={saving}
            />
            <TextField className="min-w-0 grow-3 basis-56" value={path} onChange={setPath} isDisabled={saving} isRequired>
              <Label>{t("path")}</Label>
              <Input autoComplete="off" spellCheck={false} placeholder="/access/ticket" />
            </TextField>
            <ChoiceField
              label={t("encoding")}
              value={encoding}
              options={LOGIN_ENCODINGS}
              optionLabel={(option) => t("encodingOption", { encoding: option })}
              onChange={setEncoding}
              isDisabled={saving}
            />
          </div>
          <RowSection
            title={t("fields")}
            hint={t("fieldsHint")}
            addLabel={t("addField")}
            canAdd={fields.length < 20}
            onAdd={() => setFields((rows) => [...rows, { key: rowKey(), name: "", value: "" }])}
            isDisabled={saving}
          >
            <PairRows
              rows={fields}
              onChange={setFields}
              nameLabel={t("fieldName")}
              valueLabel={t("fieldValue")}
              namePlaceholder="username"
              valuePlaceholder="{username}"
              removeLabel={t("remove")}
              isDisabled={saving}
            />
          </RowSection>
          <RowSection
            title={t("tokens")}
            hint={t("tokensHint")}
            addLabel={t("addToken")}
            canAdd={tokens.length < MAX_ROWS}
            onAdd={() => setTokens((rows) => [...rows, { key: rowKey(), id: "", from: "body", name: "" }])}
            isDisabled={saving}
          >
            {tokens.map((row, index) => (
              <div key={row.key} className={ROW}>
                <TextField className="min-w-0 grow basis-28" value={row.id} onChange={(id) => updateToken(row.key, { id })} isDisabled={saving}>
                  <Label className={rowLabel(index)}>{t("tokenId")}</Label>
                  <Input autoComplete="off" spellCheck={false} placeholder="ticket" />
                </TextField>
                <ChoiceField
                  label={t("tokenFrom")}
                  value={row.from}
                  options={TOKEN_SOURCES}
                  optionLabel={(option) => t("tokenFromOption", { from: option })}
                  onChange={(from) => updateToken(row.key, { from })}
                  isDisabled={saving}
                  labelClassName={rowLabel(index)}
                />
                <TextField
                  className="min-w-0 grow-2 basis-40"
                  value={row.name}
                  onChange={(name) => updateToken(row.key, { name })}
                  isDisabled={saving}
                >
                  <Label className={rowLabel(index)}>{t("tokenName")}</Label>
                  <Input autoComplete="off" spellCheck={false} placeholder={row.from === "body" ? "/data/ticket" : "Set-Cookie"} />
                </TextField>
                <RemoveButton
                  label={t("remove")}
                  isDisabled={saving || tokens.length < 2}
                  onPress={() => setTokens((rows) => rows.filter((item) => item.key !== row.key))}
                />
              </div>
            ))}
          </RowSection>
          <RowSection
            title={t("apply")}
            hint={t("applyHint")}
            addLabel={t("addApply")}
            canAdd={apply.length < MAX_ROWS}
            onAdd={() => setApply((rows) => [...rows, { key: rowKey(), in: "header", name: "", source: tokenIds[0] ?? "", prefix: "" }])}
            isDisabled={saving}
          >
            {apply.map((row, index) => (
              <div key={row.key} className={ROW}>
                <ChoiceField
                  label={t("applyIn")}
                  value={row.in}
                  options={APPLY_TARGETS}
                  optionLabel={(option) => t("applyInOption", { target: option })}
                  onChange={(target) => updateApply(row.key, { in: target })}
                  isDisabled={saving}
                  labelClassName={rowLabel(index)}
                />
                <TextField
                  className="min-w-0 grow-2 basis-36"
                  value={row.name}
                  onChange={(name) => updateApply(row.key, { name })}
                  isDisabled={saving}
                >
                  <Label className={rowLabel(index)}>{t("applyName")}</Label>
                  <Input autoComplete="off" spellCheck={false} placeholder="CSRFPreventionToken" />
                </TextField>
                <ChoiceField
                  label={t("applySource")}
                  value={tokenIds.includes(row.source) ? row.source : (tokenIds[0] ?? "")}
                  options={tokenIds}
                  optionLabel={(option) => option}
                  onChange={(source) => updateApply(row.key, { source })}
                  isDisabled={saving || !tokenIds.length}
                  labelClassName={rowLabel(index)}
                />
                <TextField
                  className="min-w-0 grow basis-28"
                  value={row.prefix}
                  onChange={(prefix) => updateApply(row.key, { prefix })}
                  isDisabled={saving}
                >
                  <Label className={rowLabel(index)}>{t("applyPrefix")}</Label>
                  <Input autoComplete="off" spellCheck={false} placeholder={t("applyPrefixPlaceholder")} />
                </TextField>
                <RemoveButton
                  label={t("remove")}
                  isDisabled={saving || apply.length < 2}
                  onPress={() => setApply((rows) => rows.filter((item) => item.key !== row.key))}
                />
              </div>
            ))}
          </RowSection>
          <TextField className="max-w-xs" value={ttl} onChange={setTtl} isDisabled={saving} inputMode="numeric">
            <Label>{t("ttl")}</Label>
            <Input type="number" min={60} max={86400} placeholder="3600" />
            <Description>{t("ttlHint")}</Description>
          </TextField>
        </div>
      ) : null}
    </FormDialog>
  );
}
