"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert, Button, Card, Chip, Disclosure, Separator } from "@heroui/react";
import {
  ArrowDown,
  Bot,
  Brain,
  FileText,
  LifeBuoy,
  MessagesSquare,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import EmptyState from "@/components/console/empty-state";
import { LoadError, SectionLoading } from "@/components/console/page-status";
import { useActionData } from "@/lib/hooks/use-action-data";
import { isActionFail } from "@/lib/http/action-result";
import { cacheHitRate } from "@/lib/usage/usage-stats";
import type { LogChatRequest, LogChatThread, LogChatTurn, LogSessionRef, TranscriptEntry } from "@/types/logs";
import { loadLogSessionChatAction } from "../_action";
import AttachmentTile from "./attachment-tile";
import Markdown from "../../_components/markdown";
import { PiiCode } from "../../_components/pii-placeholder";
import IconTile from "@/components/console/icon-tile";
import RunningRequests from "./running-requests";
import { agentIcon, useCompactTokens } from "./session-cells";
import { useLiveReload } from "./use-live-reload";
import type { LogStream } from "./use-log-stream";
import { WindowedList } from "./windowed-list";

const CLIENT_CLOSED = 499;
const FOLLOW_SLACK_PX = 240;
const PREVIEW_CHARS = 80;
const ROW_ESTIMATE_PX = 120;
const OVERSCAN_PX = 720;

type TranscriptItem =
  | { type: "restart"; key: string }
  | { type: "resent"; key: string; request: LogChatRequest }
  | { type: "entry"; key: string; entry: TranscriptEntry; avatar: boolean }
  | { type: "error"; key: string; request: LogChatRequest }
  | { type: "footer"; key: string; request: LogChatRequest }
  | { type: "thread"; key: string; thread: LogChatThread };

function fromUser(entry: TranscriptEntry): boolean {
  return entry.role === "user" && entry.kind !== "tool_result";
}

function failed(request: LogChatRequest): boolean {
  return request.status >= 400 && request.status !== CLIENT_CLOSED;
}

function unrootedHelper(thread: LogChatThread): boolean {
  return thread.kind === "helper" && thread.parent === null;
}

function threadTitle(thread: LogChatThread, untitled: string): string {
  const title = thread.title.trim();
  if (title) return title;
  for (const turn of thread.turns) {
    for (const entry of [...turn.input, ...turn.output]) {
      if (!fromUser(entry)) continue;
      const line = entry.text.replace(/\s+/g, " ").trim();
      if (!line) continue;
      return line.length > PREVIEW_CHARS ? `${line.slice(0, PREVIEW_CHARS)}…` : line;
    }
  }
  return untitled;
}

type ThreadAnchor = { threadId: string; requestId: string };

function anchorsOf(threads: readonly LogChatThread[]): Map<string, ThreadAnchor> {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const anchors = new Map<string, ThreadAnchor>();
  const claim = (id: string, anchor: ThreadAnchor) => {
    if (!id || anchors.has(id) || id === anchor.threadId) return;
    const child = byId.get(id);
    if (!child || unrootedHelper(child)) return;
    const host = byId.get(anchor.threadId);
    if (!host?.turns.some((turn) => turn.request.id === anchor.requestId)) return;
    anchors.set(id, anchor);
  };
  for (const thread of threads) {
    for (const turn of thread.turns) {
      const anchor = { threadId: thread.id, requestId: turn.request.id };
      for (const id of turn.children) claim(id, anchor);
    }
  }
  for (const thread of threads) {
    const parent = thread.parent;
    if (!parent) continue;
    claim(thread.id, { threadId: parent.threadId, requestId: parent.requestId });
  }
  return anchors;
}

function sideThreads(threads: readonly LogChatThread[], main: LogChatThread): LogChatThread[] {
  const anchors = anchorsOf(threads);
  return threads.filter((thread) => thread.id !== main.id && (unrootedHelper(thread) || !anchors.has(thread.id)));
}

function childrenOnTurn(
  thread: LogChatThread,
  turn: LogChatTurn,
  threads: readonly LogChatThread[],
  byId: ReadonlyMap<string, LogChatThread>,
  anchors: ReadonlyMap<string, ThreadAnchor>,
  blocked: ReadonlySet<string>,
): LogChatThread[] {
  const found: LogChatThread[] = [];
  const seen = new Set<string>();
  const push = (id: string) => {
    if (seen.has(id) || blocked.has(id)) return;
    const anchor = anchors.get(id);
    if (!anchor || anchor.threadId !== thread.id || anchor.requestId !== turn.request.id) return;
    const candidate = byId.get(id);
    if (!candidate) return;
    seen.add(id);
    found.push(candidate);
  };
  for (const id of turn.children) push(id);
  for (const candidate of threads) push(candidate.id);
  return found;
}

function transcriptItems(thread: LogChatThread, threads: readonly LogChatThread[], blocked: ReadonlySet<string>): TranscriptItem[] {
  const anchors = anchorsOf(threads);
  const byId = new Map(threads.map((item) => [item.id, item]));
  const items: TranscriptItem[] = [];
  let agentSpeaking = false;
  for (const turn of thread.turns) {
    const { request } = turn;
    if (turn.restart) items.push({ type: "restart", key: `${request.id}:restart` });
    if (request.resent > 0) items.push({ type: "resent", key: `${request.id}:resent`, request });
    const entries = [...turn.input, ...turn.output];
    const turnChildren = childrenOnTurn(thread, turn, threads, byId, anchors, blocked);
    const byCall = new Map<string, LogChatThread[]>();
    const trailingChildren: LogChatThread[] = [];
    for (const child of turnChildren) {
      const callId = child.parent?.callId ?? "";
      const hasMatchingCall = callId !== "" && entries.some((entry) => entry.kind === "tool_call" && entry.callId === callId);
      if (hasMatchingCall) {
        const list = byCall.get(callId) ?? [];
        list.push(child);
        byCall.set(callId, list);
      } else {
        trailingChildren.push(child);
      }
    }
    entries.forEach((entry, index) => {
      const agent = !fromUser(entry);
      items.push({ type: "entry", key: `${request.id}:${index}`, entry, avatar: agent && !agentSpeaking });
      agentSpeaking = agent;
      if (entry.kind === "tool_call" && entry.callId) {
        const attached = byCall.get(entry.callId);
        if (attached) {
          byCall.delete(entry.callId);
          for (const child of attached) {
            items.push({ type: "thread", key: `${request.id}:thread:${child.id}`, thread: child });
          }
        }
      }
    });
    if (failed(request)) items.push({ type: "error", key: `${request.id}:error`, request });
    items.push({ type: "footer", key: `${request.id}:footer`, request });
    for (const child of trailingChildren) {
      items.push({ type: "thread", key: `${request.id}:thread:${child.id}`, thread: child });
    }
  }
  return items;
}

function nearEnd(node: HTMLElement | null): boolean {
  if (!node) return false;
  const { bottom } = node.getBoundingClientRect();
  return bottom >= -FOLLOW_SLACK_PX && bottom <= window.innerHeight + FOLLOW_SLACK_PX;
}

function Row({ avatar, agent, children }: { avatar: boolean; agent: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-3">
      <div className="w-7 shrink-0">{avatar ? <IconTile icon={agentIcon(agent)} tone="accent" size="sm" /> : null}</div>
      <div className="min-w-0 flex-1 space-y-2">{children}</div>
    </div>
  );
}

function Fold({
  icon: Icon,
  label,
  chip,
  preview,
  children,
}: {
  icon: LucideIcon;
  label: string;
  chip?: string;
  preview?: string;
  children: ReactNode;
}) {
  return (
    <Card variant="tertiary" className="gap-0 px-3 py-2">
      <Disclosure>
        <Disclosure.Heading>
          <Disclosure.Trigger className="flex w-full min-w-0 items-center gap-2 text-left text-xs text-muted">
            <Icon size={14} aria-hidden className="shrink-0" />
            <span className="shrink-0 font-medium text-foreground">{label}</span>
            {chip ? (
              <Chip size="sm" variant="soft" className="max-w-48 truncate font-mono">
                {chip}
              </Chip>
            ) : null}
            {preview ? <span className="min-w-0 flex-1 truncate font-mono">{preview}</span> : <span className="flex-1" />}
            <Disclosure.Indicator />
          </Disclosure.Trigger>
        </Disclosure.Heading>
        <Disclosure.Content>
          <Disclosure.Body className="pt-2">{children}</Disclosure.Body>
        </Disclosure.Content>
      </Disclosure>
    </Card>
  );
}

function EntryView({ entry }: { entry: TranscriptEntry }) {
  const t = useTranslations("Logs.detail");
  const tChat = useTranslations("Logs.chat");
  if (entry.kind === "media") return <AttachmentTile entry={entry} />;
  if (entry.kind === "tool_call") {
    return (
      <Fold icon={Wrench} label={tChat("toolCall")} chip={entry.name || undefined}>
        <PiiCode text={entry.text} />
      </Fold>
    );
  }
  if (entry.kind === "tool_result") {
    return (
      <Fold icon={ScrollText} label={t("toolResult")} preview={entry.text.slice(0, PREVIEW_CHARS).replace(/\s+/g, " ")}>
        <PiiCode text={entry.text} />
      </Fold>
    );
  }
  if (entry.kind === "reasoning") {
    return (
      <Fold icon={Brain} label={t("reasoning")} preview={entry.text.slice(0, PREVIEW_CHARS).replace(/\s+/g, " ")}>
        <Markdown text={entry.text} pii muted />
      </Fold>
    );
  }
  return (
    <Card variant={entry.role === "assistant" ? "default" : "secondary"} className="w-fit max-w-full gap-0 px-4 py-3">
      <Markdown text={entry.text} pii />
    </Card>
  );
}

function Resent({ request }: { request: LogChatRequest }) {
  const t = useTranslations("Logs.chat");
  const rate = Math.min(1, cacheHitRate(request.cacheReadTokens, request.promptTokens));
  return (
    <div className="flex items-center gap-3 py-1">
      <Separator className="flex-1" />
      <Chip size="sm" variant="soft" className="max-w-full">
        <RefreshCw size={12} aria-hidden />
        {t("resent", { count: request.resent, cached: String(rate > 0), rate })}
      </Chip>
      <Separator className="flex-1" />
    </div>
  );
}

function Restart() {
  const t = useTranslations("Logs.chat");
  return (
    <div className="flex items-center gap-3 py-1">
      <Separator className="flex-1" />
      <Chip size="sm" variant="soft" className="max-w-full">
        <RotateCcw size={12} aria-hidden />
        {t("restart")}
      </Chip>
      <Separator className="flex-1" />
    </div>
  );
}

function Footer({ request, onOpen }: { request: LogChatRequest; onOpen: (id: string) => void }) {
  const t = useTranslations("Logs");
  const tChat = useTranslations("Logs.chat");
  const format = useFormatter();
  const tokens = useCompactTokens();
  const rate = Math.min(1, cacheHitRate(request.cacheReadTokens, request.promptTokens));
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pl-10 text-xs text-muted">
      <time dateTime={request.createdAt} title={format.dateTime(new Date(request.createdAt), "zoned")}>
        {format.dateTime(new Date(request.createdAt), "time")}
      </time>
      <span className="font-mono">{request.model}</span>
      <span>{t("latencyMs", { value: request.latencyMs })}</span>
      <span>{tokens(request.promptTokens, request.completionTokens)}</span>
      <span>{format.number(request.cost, "money")}</span>
      {rate > 0 ? (
        <Chip size="sm" variant="soft" color="success">
          {tChat("cached", { rate })}
        </Chip>
      ) : null}
      {request.outcome === "cache_hit" ? (
        <Chip size="sm" variant="soft" color="accent">
          {tChat("cacheHit")}
        </Chip>
      ) : null}
      {request.repeated ? (
        <Chip size="sm" variant="soft">
          {tChat("repeated")}
        </Chip>
      ) : null}
      <Button
        isIconOnly
        size="sm"
        variant="ghost"
        aria-label={t("openDetails", { model: request.model })}
        onPress={() => onOpen(request.id)}
      >
        <FileText size={14} aria-hidden />
      </Button>
    </div>
  );
}

function ThreadView({
  thread,
  threads,
  blockKey,
  agent,
  onOpen,
  follow,
}: {
  thread: LogChatThread;
  threads: readonly LogChatThread[];
  blockKey: string;
  agent: string;
  onOpen: (id: string) => void;
  follow: boolean;
}) {
  const t = useTranslations("Logs.chat");
  const items = useMemo(() => {
    const blocked = new Set(blockKey.split("\0").filter(Boolean));
    blocked.add(thread.id);
    return transcriptItems(thread, threads, blocked);
  }, [thread, threads, blockKey]);
  const childKey = blockKey ? `${blockKey}\0${thread.id}` : thread.id;
  return (
    <div className="space-y-3">
      {thread.system.length ? (
        <Fold icon={ScrollText} label={t("systemPrompt")}>
          <div className="space-y-3">
            {thread.system.map((entry, index) => (
              <Markdown key={index} text={entry.text} pii muted />
            ))}
          </div>
        </Fold>
      ) : null}
      <WindowedList
        items={items}
        itemKey={(item) => item.key}
        estimatePx={ROW_ESTIMATE_PX}
        overscanPx={OVERSCAN_PX}
        follow={follow}
        className="flex flex-col gap-3"
        render={(item) => <TranscriptRow item={item} agent={agent} threads={threads} blockKey={childKey} onOpen={onOpen} />}
      />
    </div>
  );
}

function TranscriptRow({
  item,
  agent,
  threads,
  blockKey,
  onOpen,
}: {
  item: TranscriptItem;
  agent: string;
  threads: readonly LogChatThread[];
  blockKey: string;
  onOpen: (id: string) => void;
}) {
  if (item.type === "restart") return <Restart />;
  if (item.type === "resent") return <Resent request={item.request} />;
  if (item.type === "footer") return <Footer request={item.request} onOpen={onOpen} />;
  if (item.type === "error") {
    return (
      <Alert status="danger">
        <Alert.Indicator />
        <Alert.Content>
          <Alert.Description>{item.request.error || String(item.request.status)}</Alert.Description>
        </Alert.Content>
      </Alert>
    );
  }
  if (item.type === "thread") {
    return (
      <div className="ml-10">
        <ThreadSummary thread={item.thread} threads={threads} blockKey={blockKey} agent={agent} onOpen={onOpen} />
      </div>
    );
  }
  if (fromUser(item.entry)) {
    return (
      <div className="flex justify-end">
        <div className="min-w-0 max-w-[85%] space-y-2">
          <EntryView entry={item.entry} />
        </div>
      </div>
    );
  }
  return (
    <Row avatar={item.avatar} agent={agent}>
      <EntryView entry={item.entry} />
    </Row>
  );
}

function ThreadSummary({
  thread,
  threads,
  blockKey,
  agent,
  onOpen,
  quiet = false,
}: {
  thread: LogChatThread;
  threads: readonly LogChatThread[];
  blockKey: string;
  agent: string;
  onOpen: (id: string) => void;
  quiet?: boolean;
}) {
  const t = useTranslations("Logs.chat");
  const format = useFormatter();
  const [open, setOpen] = useState(false);
  const title = threadTitle(thread, t("untitled"));
  const kind = thread.kind === "subagent" ? t("kindSubagent") : thread.kind === "helper" ? t("kindHelper") : t("kindMain");
  const models = thread.models.filter(Boolean).join(", ");
  const errors = thread.stats.errors;
  return (
    <Card variant={quiet ? "tertiary" : "secondary"} className="gap-0 px-3 py-2">
      <Disclosure isExpanded={open} onExpandedChange={setOpen}>
        <Disclosure.Heading>
          <Disclosure.Trigger className="flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-left text-sm">
            {thread.kind === "subagent" ? (
              <Bot size={14} aria-hidden className="shrink-0 text-muted" />
            ) : thread.kind === "helper" ? (
              <LifeBuoy size={14} aria-hidden className="shrink-0 text-muted" />
            ) : (
              <MessagesSquare size={14} aria-hidden className="shrink-0 text-muted" />
            )}
            <span className="min-w-0 max-w-full truncate font-medium text-foreground sm:max-w-md">{title}</span>
            <Chip size="sm" variant="soft">
              {kind}
            </Chip>
            <span className="text-xs text-muted">{t("requests", { count: thread.stats.requests })}</span>
            {errors > 0 ? (
              <Chip size="sm" variant="soft" color="danger">
                {t("errors", { count: errors })}
              </Chip>
            ) : (
              <span className="text-xs text-muted">{t("errors", { count: errors })}</span>
            )}
            <span className="text-xs text-muted">{format.number(thread.stats.cost, "money")}</span>
            {models ? <span className="max-w-48 truncate font-mono text-xs text-muted">{models}</span> : null}
            <span className="ml-auto shrink-0">
              <Disclosure.Indicator />
            </span>
          </Disclosure.Trigger>
        </Disclosure.Heading>
        <Disclosure.Content>
          <Disclosure.Body className="py-3">
            {open ? (
              <ThreadView thread={thread} threads={threads} blockKey={blockKey} agent={agent} onOpen={onOpen} follow={false} />
            ) : null}
          </Disclosure.Body>
        </Disclosure.Content>
      </Disclosure>
    </Card>
  );
}

export default function SessionChat({
  sessionRef,
  agent,
  active,
  stream,
  onOpenRequest,
}: {
  sessionRef: LogSessionRef;
  agent: string;
  active: boolean;
  stream: LogStream;
  onOpenRequest: (id: string) => void;
}) {
  const t = useTranslations("Logs.chat");
  const tDetail = useTranslations("Logs.detail");
  const tSessions = useTranslations("Logs.sessions");
  const endRef = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(false);
  const state = useActionData(() => loadLogSessionChatAction({ ref: sessionRef }));
  const { data, pending, setData } = state;

  const refresh = useCallback(() => {
    loadLogSessionChatAction({ ref: sessionRef }).then((res) => {
      if (isActionFail(res)) return;
      setFollow(nearEnd(endRef.current));
      setData(res);
    });
  }, [sessionRef, setData]);
  useLiveReload(!pending, stream, refresh, active);

  useEffect(() => {
    const onScroll = () => setFollow(nearEnd(endRef.current));
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => document.removeEventListener("scroll", onScroll, true);
  }, []);

  useEffect(() => {
    if (!follow) return;
    endRef.current?.scrollIntoView({ block: "end" });
  }, [data, follow, stream.running, stream.output]);

  const jumpToLatest = useCallback(() => {
    setFollow(true);
    endRef.current?.scrollIntoView({ block: "end" });
  }, []);

  if (!data) {
    return state.error ? <LoadError state={state} /> : <SectionLoading shape="details" />;
  }

  if (!data.canViewContent) {
    return (
      <Alert status="default">
        <Alert.Indicator />
        <Alert.Content>
          <Alert.Description>{tDetail("noPermission")}</Alert.Description>
        </Alert.Content>
      </Alert>
    );
  }

  if (!data.threads.length) {
    return (
      <div className="space-y-4">
        <RunningRequests items={stream.running} outputById={stream.output} />
        <EmptyState icon={MessagesSquare} title={t("empty")} description={t("emptyHint")} />
      </div>
    );
  }

  const main = (data.mainId ? data.threads.find((thread) => thread.id === data.mainId) : undefined) ?? data.threads[0];
  if (!main) {
    return (
      <div className="space-y-4">
        <RunningRequests items={stream.running} outputById={stream.output} />
        <EmptyState icon={MessagesSquare} title={t("empty")} description={t("emptyHint")} />
      </div>
    );
  }
  const others = sideThreads(data.threads, main);
  const heading = main.title.trim();

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <LoadError state={state} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted">{tSessions("requestCount", { count: data.scanned })}</p>
        <Button size="sm" variant="secondary" onPress={jumpToLatest}>
          <ArrowDown size={14} aria-hidden />
          {t("jump")}
        </Button>
      </div>
      {data.scanned < data.total ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>{t("partial", { scanned: data.scanned, total: data.total })}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      {heading || others.length ? (
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="min-w-0 truncate text-sm font-semibold">{heading || t("mainTitle")}</h2>
          <Chip size="sm" variant="soft">
            {t("kindMain")}
          </Chip>
        </div>
      ) : null}
      <div ref={endRef} className="space-y-6">
        <ThreadView thread={main} threads={data.threads} blockKey="" agent={agent} onOpen={onOpenRequest} follow={follow} />
        <RunningRequests items={stream.running} outputById={stream.output} />
      </div>
      {others.length ? (
        <section className="space-y-3" aria-label={t("othersTitle", { count: others.length })}>
          <Separator />
          <h2 className="text-sm font-medium text-muted">{t("othersTitle", { count: others.length })}</h2>
          {others.map((thread) => (
            <ThreadSummary
              key={thread.id}
              thread={thread}
              threads={data.threads}
              blockKey={main.id}
              agent={agent}
              onOpen={onOpenRequest}
              quiet
            />
          ))}
        </section>
      ) : null}
    </div>
  );
}
