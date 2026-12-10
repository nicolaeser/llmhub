"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  Chip,
  Description,
  Drawer,
  Label,
  Separator,
  Switch,
  TextArea,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
} from "@heroui/react";
import { Blocks, Brain, Globe, ImagePlus, LibraryBig, Server, type LucideIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import IconTile from "@/components/console/icon-tile";
import { Link } from "@/i18n/routing";
import { CHAT_MAX_SYSTEM_CHARS, CHAT_REASONING_LEVELS } from "@/lib/chat/constants";
import { BELOW_MD, useMediaQuery } from "@/lib/hooks/use-media-query";
import type { ChatModel, ChatServerKind, ChatSettings, ChatSettingsResolved, ChatSetup } from "@/types/chat";

const KIND_ICONS: Record<ChatServerKind, LucideIcon> = {
  remote: Globe,
  hosted: Server,
  media: ImagePlus,
  knowledge: LibraryBig,
};

function Section({
  title,
  description,
  count,
  children,
}: {
  title: string;
  description: string;
  count?: number;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <h3 id={headingId} className="text-sm font-semibold text-foreground">
            {title}
          </h3>
          {count ? (
            <Chip size="sm" variant="soft" color="accent">
              {count}
            </Chip>
          ) : null}
        </div>
        <p className="text-xs text-muted">{description}</p>
      </div>
      {children}
    </section>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="rounded-xl bg-foreground/5 px-3 py-2.5 text-xs text-muted">{children}</p>;
}

function ToggleRow({
  icon,
  active,
  name,
  meta,
  isSelected,
  isDisabled,
  onChange,
}: {
  icon: LucideIcon;
  active: boolean;
  name: string;
  meta: ReactNode;
  isSelected: boolean;
  isDisabled?: boolean;
  onChange: (selected: boolean) => void;
}) {
  const nameId = useId();
  const metaId = useId();
  const tile = <IconTile icon={icon} size="sm" tone={active ? "accent" : "neutral"} />;
  const text = (
    <span className="flex min-w-0 flex-1 flex-col">
      <span id={nameId} className={`text-sm font-medium break-words ${isDisabled ? "text-muted" : "text-foreground"}`}>
        {name}
      </span>
      <span id={metaId} className="text-xs font-normal break-words text-muted">
        {meta}
      </span>
    </span>
  );
  const control = (
    <Switch.Control className="shrink-0">
      <Switch.Thumb />
    </Switch.Control>
  );
  if (isDisabled) {
    return (
      <li className="flex items-center gap-3 py-2.5">
        {tile}
        {text}
        <Switch aria-labelledby={nameId} aria-describedby={metaId} isSelected={false} isDisabled className="shrink-0">
          <Switch.Content>{control}</Switch.Content>
        </Switch>
      </li>
    );
  }
  return (
    <li className="py-2.5">
      <Switch aria-labelledby={nameId} aria-describedby={metaId} isSelected={isSelected} onChange={onChange} className="w-full">
        <Switch.Content className="flex w-full items-center gap-3">
          {tile}
          {text}
          {control}
        </Switch.Content>
      </Switch>
    </li>
  );
}

function SystemPrompt({ value, onCommit }: { value: string; onCommit: (value: string) => void }) {
  const t = useTranslations("Chat.tools");
  const [draft, setDraft] = useState(value);
  const latest = useRef({ draft, value, onCommit });

  useEffect(() => {
    latest.current = { draft, value, onCommit };
  });

  useEffect(
    () => () => {
      const pending = latest.current;
      if (pending.draft !== pending.value) pending.onCommit(pending.draft);
    },
    [],
  );

  return (
    <TextField
      fullWidth
      value={draft}
      onChange={setDraft}
      maxLength={CHAT_MAX_SYSTEM_CHARS}
      onBlur={() => {
        if (draft === value) return;
        latest.current = { draft, value: draft, onCommit };
        onCommit(draft);
      }}
    >
      <Label className="sr-only">{t("systemTitle")}</Label>
      <TextArea rows={5} placeholder={t("systemPlaceholder")} />
      <Description>{t("systemHint")}</Description>
    </TextField>
  );
}

function SheetBody({
  setup,
  settings,
  model,
  onChange,
}: {
  setup: ChatSetup;
  settings: ChatSettingsResolved;
  model: ChatModel | null;
  onChange: (change: ChatSettings) => void;
}) {
  const t = useTranslations("Chat.tools");
  const servers = new Set(settings.serverIds);
  const knowledge = new Set(settings.knowledgeIds);
  const activeServers = setup.servers.filter((server) => !server.needsSignIn && servers.has(server.id)).length;
  const activeKnowledge = setup.knowledge.filter((base) => knowledge.has(base.id)).length;

  function toggle(list: "serverIds" | "knowledgeIds", id: string, selected: boolean) {
    const current = settings[list].filter((item) => item !== id);
    onChange({ [list]: selected ? [...current, id] : current });
  }

  return (
    <div className="flex flex-col gap-6">
      <Section title={t("mcpTitle")} description={t("mcpDescription")} count={activeServers}>
        {setup.servers.length ? (
          <ul className="flex flex-col divide-y divide-border">
            {setup.servers.map((server) => (
              <ToggleRow
                key={server.id}
                icon={KIND_ICONS[server.kind] ?? Blocks}
                active={!server.needsSignIn && servers.has(server.id)}
                name={server.name}
                isSelected={!server.needsSignIn && servers.has(server.id)}
                isDisabled={server.needsSignIn}
                onChange={(selected) => toggle("serverIds", server.id, selected)}
                meta={
                  server.needsSignIn
                    ? t.rich("needsSignIn", {
                        link: (chunks) => (
                          <Link href="/mcp" className="text-accent">
                            {chunks}
                          </Link>
                        ),
                      })
                    : t("serverMeta", { tools: server.tools, hasInstance: String(Boolean(server.instance)), instance: server.instance ?? "" })
                }
              />
            ))}
          </ul>
        ) : (
          <Empty>{t("mcpEmpty")}</Empty>
        )}
      </Section>
      <Separator />
      <Section title={t("knowledgeTitle")} description={t("knowledgeDescription")} count={activeKnowledge}>
        {setup.knowledge.length ? (
          <ul className="flex flex-col divide-y divide-border">
            {setup.knowledge.map((base) => (
              <ToggleRow
                key={base.id}
                icon={LibraryBig}
                active={knowledge.has(base.id)}
                name={base.name}
                isSelected={knowledge.has(base.id)}
                onChange={(selected) => toggle("knowledgeIds", base.id, selected)}
                meta={t("documents", { count: base.documents })}
              />
            ))}
          </ul>
        ) : (
          <Empty>{t("knowledgeEmpty")}</Empty>
        )}
      </Section>
      <Separator />
      <Section title={t("imageTitle")} description={t("imageDescription")}>
        {setup.imageGeneration.available ? (
          <ul>
            <ToggleRow
              icon={ImagePlus}
              active={settings.imageGeneration}
              name={t("imageSwitch")}
              isSelected={settings.imageGeneration}
              onChange={(imageGeneration) => onChange({ imageGeneration })}
              meta={setup.imageGeneration.model ? t("imageModel", { model: setup.imageGeneration.model }) : t("imageReady")}
            />
          </ul>
        ) : (
          <Empty>{t("imageEmpty")}</Empty>
        )}
      </Section>
      <Separator />
      <Section title={t("reasoningTitle")} description={t("reasoningDescription")}>
        <ToggleButtonGroup
          size="sm"
          fullWidth
          selectionMode="single"
          disallowEmptySelection
          aria-label={t("reasoningTitle")}
          selectedKeys={[settings.reasoning]}
          onSelectionChange={(keys) => {
            const next = CHAT_REASONING_LEVELS.find((level) => keys.has(level));
            if (next && next !== settings.reasoning) onChange({ reasoning: next });
          }}
        >
          {CHAT_REASONING_LEVELS.map((level, position) => (
            <ToggleButton key={level} id={level}>
              {position > 0 ? <ToggleButtonGroup.Separator /> : null}
              {t("reasoningLevel", { level })}
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
        {model?.reasoning === false && settings.reasoning !== "off" ? (
          <p className="flex items-start gap-2 text-xs text-muted">
            <Brain size={14} aria-hidden className="mt-px shrink-0" />
            {t("reasoningIgnored", { model: model.label })}
          </p>
        ) : null}
      </Section>
      <Separator />
      <Section title={t("systemTitle")} description={t("systemDescription")}>
        <SystemPrompt value={settings.system} onCommit={(system) => onChange({ system })} />
      </Section>
    </div>
  );
}

export default function ToolSheet({
  open,
  onOpenChange,
  setup,
  settings,
  model,
  isNew,
  onChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  setup: ChatSetup;
  settings: ChatSettingsResolved;
  model: ChatModel | null;
  isNew: boolean;
  onChange: (change: ChatSettings) => void;
}) {
  const t = useTranslations("Chat.tools");
  const tCommon = useTranslations("Common");
  const bottom = useMediaQuery(BELOW_MD);

  return (
    <Drawer.Backdrop variant="blur" isOpen={open} onOpenChange={onOpenChange}>
      <Drawer.Content placement={bottom ? "bottom" : "right"}>
        <Drawer.Dialog className={bottom ? "" : "sm:w-md"}>
          {bottom ? <Drawer.Handle /> : null}
          <Drawer.CloseTrigger aria-label={tCommon("close")} />
          <Drawer.Header className="pr-10">
            <Drawer.Heading>{t("title")}</Drawer.Heading>
            <p className="text-sm text-muted">{t("description", { isNew: String(isNew) })}</p>
          </Drawer.Header>
          <Drawer.Body>
            <SheetBody setup={setup} settings={settings} model={model} onChange={onChange} />
          </Drawer.Body>
        </Drawer.Dialog>
      </Drawer.Content>
    </Drawer.Backdrop>
  );
}
