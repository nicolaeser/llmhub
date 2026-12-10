"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "@heroui/react";
import { useTranslations } from "next-intl";
import { useErrorToast } from "@/components/console/use-error-toast";
import { useActionData } from "@/lib/hooks/use-action-data";
import { setSearchParams, useSearchParam } from "@/lib/hooks/use-search-param";
import { isActionFail, settleAction } from "@/lib/http/action-result";
import type {
  ChatAttachment,
  ChatConversation,
  ChatConversationSummary,
  ChatMessage,
  ChatSendBody,
  ChatSettings,
  ChatSettingsResolved,
  ChatStreamEvent,
} from "@/types/chat";
import {
  createConversationAction,
  deleteConversationAction,
  listConversationsAction,
  loadChatSetupAction,
  loadConversationAction,
  stopChatAction,
  updateConversationAction,
} from "../_action";
import {
  closeRun,
  createSseParser,
  EMPTY_RUN,
  reduceRunEvents,
  runMessages,
  startedAssistant,
  type ChatRun,
} from "./chat-stream";
import {
  activeToolCount,
  attachmentFromUpload,
  attachmentKind,
  checkFiles,
  defaultSettings,
  fileType,
  mergeConversationPage,
  messagesBefore,
  messagesHref,
  optimisticUser,
  patchConversation,
  previewText,
  problemOf,
  sendErrorCode,
  summaryOf,
  upsertConversation,
  usableSettings,
  userAttachments,
  userMessageBefore,
  withConversation,
  type ChatProblem,
  type FileRejection,
} from "./chat-view";

export const NEW_CHAT = "";

const SEARCH_DELAY_MS = 300;
const STOP_GRACE_MS = 5_000;
const RECONCILE_MS = 1_500;
const RUNNING_POLL_MS = 4_000;
const UPLOAD_ROUTE = "/internal-api/chat/attachments";

export type UploadStatus = "uploading" | "ready" | "failed";

export type PendingUpload = {
  key: string;
  attachment: ChatAttachment;
  status: UploadStatus;
  progress: number;
  preview: string | null;
};

export type ChatDraft = { text: string; uploads: PendingUpload[] };

export type ChatView = "booting" | "new" | "loading" | "failed" | "ready";

type LiveRun = {
  base: ChatMessage[];
  pendingUser: ChatMessage | null;
  waiting: ChatMessage;
  run: ChatRun;
  stopping: boolean;
};

type Opening = { user: ChatMessage; waiting: ChatMessage; stopping: boolean };

type Fresh = { model: string | null; settings: ChatSettingsResolved | null };

type SendInput = { text: string; retryOf?: string; editOf?: string };

const EMPTY_DRAFT: ChatDraft = { text: "", uploads: [] };

const listFirstPage = () => listConversationsAction({});

function subscribeOnline(onChange: () => void) {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

function showConversation(id: string | null) {
  window.history.pushState(null, "", id ? `?c=${encodeURIComponent(id)}` : window.location.pathname);
  setSearchParams({});
}

function readUploadBody(xhr: XMLHttpRequest): unknown {
  try {
    return JSON.parse(xhr.responseText) as unknown;
  } catch {
    return null;
  }
}

export function useChat() {
  const t = useTranslations("Chat");
  const showError = useErrorToast();
  const openId = useSearchParam("c");
  const setup = useActionData(loadChatSetupAction);
  const list = useActionData(listFirstPage);
  const { reloadWith: reloadList, setData: setList } = list;
  const online = useSyncExternalStore(subscribeOnline, () => navigator.onLine, () => true);
  const [query, setQuery] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const [conversations, setConversations] = useState<Record<string, ChatConversation>>({});
  const [failures, setFailures] = useState<Record<string, string>>({});
  const [runs, setRuns] = useState<Record<string, LiveRun>>({});
  const [drafts, setDrafts] = useState<Record<string, ChatDraft>>({});
  const [fresh, setFresh] = useState<Fresh>({ model: null, settings: null });
  const [opening, setOpening] = useState<Opening | null>(null);
  const cancelOpening = useRef(false);
  const controllers = useRef(new Map<string, AbortController>());
  const stopTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const stopped = useRef(new Set<string>());
  const requests = useRef(new Map<string, XMLHttpRequest>());
  const previews = useRef(new Set<string>());
  const sequence = useRef(0);
  const patches = useRef(new Map<string, number>());
  const searched = useRef("");

  const key = openId ?? NEW_CHAT;
  const conversation = openId ? conversations[openId] : undefined;
  const live = openId ? runs[openId] : undefined;
  const failure = openId ? (failures[openId] ?? null) : null;
  const hasRun = Boolean(live);
  const remoteRunning = Boolean(conversation?.running) && !hasRun;
  const draft = drafts[key] ?? EMPTY_DRAFT;
  const data = setup.data;

  const view: ChatView =
    openId === undefined ? "booting" : openId === null ? "new" : failure ? "failed" : conversation || live ? "ready" : "loading";
  const model = conversation?.model ?? fresh.model ?? data?.defaultModel ?? null;
  const settings: ChatSettingsResolved | null = data
    ? (conversation?.settings ?? fresh.settings ?? defaultSettings(data))
    : null;
  const starting = openId === null ? opening : null;
  const messages = live
    ? [...live.base, ...runMessages(live.run, live.pendingUser, live.waiting)]
    : starting
      ? [starting.user, starting.waiting]
      : (conversation?.messages ?? []);
  const streaming = Boolean(live && !live.run.ended) || Boolean(starting);
  const streamingId = live && !live.run.ended ? (live.run.assistant?.id ?? live.waiting.id) : (starting?.waiting.id ?? null);
  const runningIds = new Set([
    ...Object.entries(runs)
      .filter(([, run]) => !run.run.ended)
      .map(([id]) => id),
    ...Object.values(conversations)
      .filter((item) => item.running)
      .map((item) => item.id),
  ]);
  const uploading = draft.uploads.some((upload) => upload.status === "uploading");
  const readyUploads = draft.uploads.filter((upload) => upload.status === "ready");
  const modelKnown = Boolean(model && data?.models.some((item) => item.id === model));
  const canCompose = Boolean(data && model && view !== "loading" && view !== "failed" && view !== "booting");
  const canSend =
    canCompose && online && !streaming && !remoteRunning && !uploading && (draft.text.trim().length > 0 || readyUploads.length > 0);

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed === searched.current) return;
    const timer = setTimeout(() => {
      searched.current = trimmed;
      reloadList(() => listConversationsAction(trimmed ? { q: trimmed } : {}));
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [query, reloadList]);

  useEffect(() => {
    if (!openId || hasRun || failure) return;
    let cancelled = false;
    void (async () => {
      const result = await settleAction(() => loadConversationAction(openId));
      if (cancelled) return;
      if (isActionFail(result)) {
        if (result.error === "NOT_FOUND") {
          toast.warning(t("notFound.title"), { description: t("notFound.description") });
          setList((current) => ({ ...current, rows: current.rows.filter((row) => row.id !== openId) }));
          setConversations((current) => without(current, openId));
          setSearchParams({ c: null });
          return;
        }
        setFailures((current) => ({ ...current, [openId]: result.error }));
        return;
      }
      setConversations((current) => ({ ...current, [result.id]: withConversation(current[result.id], result) }));
    })();
    return () => {
      cancelled = true;
    };
  }, [openId, hasRun, failure, setList, t]);

  useEffect(() => {
    if (!openId || !remoteRunning) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      const result = await settleAction(() => loadConversationAction(openId));
      if (cancelled || isActionFail(result)) return;
      setConversations((current) => ({ ...current, [result.id]: withConversation(current[result.id], result) }));
    }, RUNNING_POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [openId, remoteRunning, conversation]);

  useEffect(() => {
    const active = controllers.current;
    const timers = stopTimers.current;
    const pending = requests.current;
    const urls = previews.current;
    return () => {
      for (const controller of active.values()) controller.abort();
      for (const timer of timers.values()) clearTimeout(timer);
      for (const request of pending.values()) request.abort();
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, []);

  const updateDraft = useCallback((draftKey: string, update: (current: ChatDraft) => ChatDraft) => {
    setDrafts((current) => ({ ...current, [draftKey]: update(current[draftKey] ?? EMPTY_DRAFT) }));
  }, []);

  const updateUpload = useCallback(
    (draftKey: string, uploadKey: string, patch: Partial<PendingUpload>) => {
      updateDraft(draftKey, (current) => ({
        ...current,
        uploads: current.uploads.map((upload) => (upload.key === uploadKey ? { ...upload, ...patch } : upload)),
      }));
    },
    [updateDraft],
  );

  function releasePreview(url: string | null) {
    if (!url) return;
    URL.revokeObjectURL(url);
    previews.current.delete(url);
  }

  function setDraftText(text: string) {
    updateDraft(key, (current) => ({ ...current, text }));
  }

  function rejectFiles(rejected: { file: File; reason: FileRejection }[]) {
    if (!rejected.length || !data) return;
    const first = rejected[0];
    toast.warning(t("upload.rejected", { count: rejected.length, name: first.file.name }), {
      description: t("upload.reason", {
        reason: first.reason,
        limit: data.limits.maxAttachments,
        megabytes: Math.floor(data.limits.maxAttachmentBytes / (1024 * 1024)),
      }),
    });
  }

  function startUpload(draftKey: string, uploadKey: string, file: File) {
    const request = new XMLHttpRequest();
    requests.current.set(uploadKey, request);
    const finish = () => requests.current.delete(uploadKey);
    request.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable && event.total > 0) {
        updateUpload(draftKey, uploadKey, { progress: Math.min(0.99, event.loaded / event.total) });
      }
    });
    request.addEventListener("load", () => {
      finish();
      const body = readUploadBody(request);
      const attachment = request.status >= 200 && request.status < 300 ? attachmentFromUpload(body) : null;
      if (attachment) {
        updateUpload(draftKey, uploadKey, { attachment, status: "ready", progress: 1 });
        return;
      }
      updateUpload(draftKey, uploadKey, { status: "failed" });
      showUploadError(file.name, problemOf(body, request.status));
    });
    request.addEventListener("error", () => {
      finish();
      updateUpload(draftKey, uploadKey, { status: "failed" });
      showUploadError(file.name, { code: navigator.onLine ? "REQUEST_FAILED" : "OFFLINE", detail: "" });
    });
    const form = new FormData();
    form.append("file", file);
    request.open("POST", UPLOAD_ROUTE);
    request.send(form);
  }

  function showUploadError(name: string, problem: ChatProblem) {
    const code = sendErrorCode(problem.code);
    toast.danger(t("upload.failed", { name }), {
      description: code === "other" ? problem.detail || t("errors.hint", { code }) : t("errors.hint", { code }),
    });
  }

  function addFiles(files: readonly File[]) {
    if (!data || !files.length) return;
    const held = draft.uploads.filter((upload) => upload.status !== "failed").length;
    const { accepted, rejected } = checkFiles(files, data.limits, held);
    rejectFiles(rejected);
    if (!accepted.length) return;
    const draftKey = key;
    const added = accepted.map((file): { upload: PendingUpload; file: File } => {
      sequence.current += 1;
      const uploadKey = `upload-${sequence.current}`;
      const type = fileType(file.name, file.type);
      const kind = attachmentKind(type);
      const preview = kind === "image" ? URL.createObjectURL(file) : null;
      if (preview) previews.current.add(preview);
      return {
        file,
        upload: {
          key: uploadKey,
          attachment: { id: uploadKey, name: file.name, mimeType: type, size: file.size, kind, width: null, height: null },
          status: "uploading",
          progress: 0,
          preview,
        },
      };
    });
    updateDraft(draftKey, (current) => ({ ...current, uploads: [...current.uploads, ...added.map((item) => item.upload)] }));
    for (const item of added) startUpload(draftKey, item.upload.key, item.file);
  }

  function removeUpload(uploadKey: string) {
    requests.current.get(uploadKey)?.abort();
    requests.current.delete(uploadKey);
    const upload = draft.uploads.find((item) => item.key === uploadKey);
    releasePreview(upload?.preview ?? null);
    updateDraft(key, (current) => ({ ...current, uploads: current.uploads.filter((item) => item.key !== uploadKey) }));
  }

  function showSendError(problem: ChatProblem) {
    const code = sendErrorCode(problem.code);
    toast.danger(t("errors.title", { code }), {
      description: code === "other" ? problem.detail || t("errors.hint", { code }) : t("errors.hint", { code }),
    });
  }

  function touchList(id: string, patch: Partial<ChatConversationSummary>, fallback: ChatConversationSummary) {
    setList((current) => {
      const row = current.rows.find((item) => item.id === id) ?? summaryOf(fallback);
      return { ...current, rows: upsertConversation(current.rows, { ...row, ...patch }) };
    });
  }

  function scheduleReconcile(id: string) {
    setTimeout(async () => {
      const result = await settleAction(() => loadConversationAction(id));
      if (isActionFail(result)) return;
      setConversations((current) => ({ ...current, [result.id]: withConversation(current[result.id], result) }));
    }, RECONCILE_MS);
  }

  async function ensureConversation(): Promise<{ conversation: ChatConversation; created: boolean } | null> {
    if (conversation) return { conversation, created: false };
    if (!data || !model || !settings) return null;
    const created = await settleAction(() =>
      createConversationAction({ model, settings: usableSettings(settings, data) }),
    );
    if (isActionFail(created)) {
      showError(created.error);
      return null;
    }
    const opened: ChatConversation = { ...created, messages: [] };
    setConversations((current) => ({ ...current, [created.id]: opened }));
    touchList(created.id, {}, created);
    setFresh((current) => ({ model: current.model, settings: null }));
    return { conversation: opened, created: true };
  }

  async function send(input: SendInput) {
    if (!data || streaming || remoteRunning) return;
    if (!navigator.onLine) {
      showSendError({ code: "OFFLINE", detail: "" });
      return;
    }
    const plain = !input.retryOf && !input.editOf;
    const draftKey = key;
    const sentDraft = draft;
    const attachments = plain ? readyUploads.map((upload) => upload.attachment) : [];
    const text = input.text.trim();
    if (plain && (uploading || (!text && !attachments.length))) return;
    if (input.editOf && !text) return;

    if (plain) {
      updateDraft(draftKey, () => EMPTY_DRAFT);
    }
    const restoreDraft = () => {
      if (plain) updateDraft(draftKey, (current) => (current.text || current.uploads.length ? current : sentDraft));
    };

    const now = new Date().toISOString();
    if (!conversation && model) {
      cancelOpening.current = false;
      setOpening({
        user: optimisticUser("pending-new", text, attachments, now),
        waiting: startedAssistant({ id: "pending-new-assistant", model, createdAt: now }),
        stopping: false,
      });
    }
    const ensured = await ensureConversation();
    if (!ensured) {
      setOpening(null);
      restoreDraft();
      return;
    }
    const { conversation: target, created } = ensured;
    const id = target.id;
    if (created && cancelOpening.current) {
      cancelOpening.current = false;
      setOpening(null);
      restoreDraft();
      setSearchParams({ c: id });
      return;
    }
    const stored = target.messages ?? [];
    let base: ChatMessage[] = stored;
    let pendingUser: ChatMessage | null = optimisticUser(`pending-${id}`, text, attachments, now);
    if (input.retryOf) {
      const user = userMessageBefore(stored, input.retryOf);
      base = user ? messagesBefore(stored, user.id) : messagesBefore(stored, input.retryOf);
      pendingUser = user;
    } else if (input.editOf) {
      const original = stored.find((message) => message.id === input.editOf);
      base = messagesBefore(stored, input.editOf);
      pendingUser = optimisticUser(`pending-${id}`, text, original ? userAttachments(original) : [], now);
    }

    const controller = new AbortController();
    controllers.current.set(id, controller);
    stopped.current.delete(id);
    const waiting = startedAssistant({ id: `pending-${id}-assistant`, model: target.model, createdAt: now });
    setRuns((current) => ({ ...current, [id]: { base, pendingUser, waiting, run: EMPTY_RUN, stopping: false } }));
    if (created) {
      setSearchParams({ c: id });
      setOpening(null);
    }

    const body: ChatSendBody = input.retryOf
      ? { text: "", retryOf: input.retryOf }
      : input.editOf
        ? { text, editOf: input.editOf }
        : { text, ...(attachments.length ? { attachmentIds: attachments.map((item) => item.id) } : {}) };

    let state: ChatRun = EMPTY_RUN;
    const apply = (events: ChatStreamEvent[]) => {
      if (!events.length) return;
      const before = state;
      state = reduceRunEvents(state, events);
      const next = state;
      setRuns((current) => (current[id] ? { ...current, [id]: { ...current[id], run: next } } : current));
      if (!before.user && next.user) {
        touchList(
          id,
          {
            updatedAt: next.assistant?.createdAt ?? now,
            messageCount: base.length + 2,
            preview: previewText(next.user) ?? target.preview,
          },
          target,
        );
      }
      if (next.title && next.title !== before.title) {
        const title = next.title;
        setList((current) => ({ ...current, rows: patchConversation(current.rows, id, { title }) }));
        setConversations((current) => (current[id] ? { ...current, [id]: { ...current[id], title } } : current));
      }
    };

    const finish = (final: ChatRun, reconcile: boolean) => {
      controllers.current.delete(id);
      const timer = stopTimers.current.get(id);
      if (timer) clearTimeout(timer);
      stopTimers.current.delete(id);
      const user = final.user ?? pendingUser;
      const settled = [...base, ...(user ? [user] : []), ...(final.assistant ? [final.assistant] : [])];
      setConversations((current) => ({
        ...current,
        [id]: {
          ...(current[id] ?? target),
          running: false,
          title: final.title ?? current[id]?.title ?? target.title,
          messageCount: settled.length,
          messages: settled,
        },
      }));
      setRuns((current) => without(current, id));
      const preview = previewText(final.assistant);
      if (preview) setList((current) => ({ ...current, rows: patchConversation(current.rows, id, { preview }) }));
      if (reconcile) scheduleReconcile(id);
    };

    let response: Response;
    try {
      response = await fetch(messagesHref(id), {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch {
      controllers.current.delete(id);
      setRuns((current) => without(current, id));
      if (stopped.current.has(id)) {
        scheduleReconcile(id);
        return;
      }
      restoreDraft();
      showSendError({ code: navigator.onLine ? "REQUEST_FAILED" : "OFFLINE", detail: "" });
      return;
    }

    if (!response.ok || !response.body) {
      controllers.current.delete(id);
      setRuns((current) => without(current, id));
      const problem = problemOf(await response.json().catch(() => null), response.status);
      restoreDraft();
      showSendError(problem);
      if (problem.code === "CHAT_BUSY") scheduleReconcile(id);
      return;
    }

    const parser = createSseParser();
    const reader = response.body.getReader();
    let broken = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        apply(parser.push(value));
      }
      apply(parser.flush());
    } catch {
      broken = true;
    }
    for (const upload of sentDraft.uploads) releasePreview(upload.preview);
    if (state.ended) {
      finish(state, false);
      return;
    }
    const wasStopped = stopped.current.has(id);
    finish(closeRun(state, wasStopped ? "stopped" : "interrupted"), true);
    if (!wasStopped && (broken || !state.ended)) {
      showSendError({ code: navigator.onLine ? "INTERRUPTED" : "OFFLINE", detail: "" });
    }
  }

  function stop() {
    if (starting) {
      cancelOpening.current = true;
      setOpening((current) => (current ? { ...current, stopping: true } : current));
      return;
    }
    if (!openId || !live || live.run.ended) return;
    const id = openId;
    const controller = controllers.current.get(id);
    stopped.current.add(id);
    setRuns((current) => (current[id] ? { ...current, [id]: { ...current[id], stopping: true } } : current));
    if (!live.run.assistant) {
      controller?.abort();
      return;
    }
    stopTimers.current.set(
      id,
      setTimeout(() => controller?.abort(), STOP_GRACE_MS),
    );
    void settleAction(() => stopChatAction(id)).then((result) => {
      if (isActionFail(result)) controller?.abort();
    });
  }

  function openConversation(id: string) {
    if (id === openId) return;
    if (failures[id]) setFailures((current) => without(current, id));
    showConversation(id);
  }

  function startNew() {
    setFresh((current) => ({ model: conversation?.model ?? current.model, settings: null }));
    if (openId) showConversation(null);
  }

  function retryOpen() {
    if (openId) setFailures((current) => without(current, openId));
  }

  async function patch(id: string, body: { title?: string; pinned?: boolean; model?: string; settings?: ChatSettings }) {
    const ticket = (patches.current.get(id) ?? 0) + 1;
    patches.current.set(id, ticket);
    const result = await settleAction(() => updateConversationAction(id, body));
    if (isActionFail(result)) {
      showError(result.error);
      return null;
    }
    if (patches.current.get(id) === ticket) {
      setConversations((current) => (current[id] ? { ...current, [id]: withConversation(current[id], result) } : current));
    }
    setList((current) => ({
      ...current,
      rows: patchConversation(current.rows, id, { title: result.title, pinned: result.pinned, model: result.model }),
    }));
    return result;
  }

  function chooseModel(next: string) {
    if (!conversation) {
      setFresh((current) => ({ ...current, model: next }));
      return;
    }
    const id = conversation.id;
    const previous = conversation.model;
    setConversations((current) => (current[id] ? { ...current, [id]: { ...current[id], model: next } } : current));
    void patch(id, { model: next }).then((result) => {
      if (!result) {
        setConversations((current) => (current[id] ? { ...current, [id]: { ...current[id], model: previous } } : current));
      }
    });
  }

  function changeSettings(change: ChatSettings) {
    if (!settings) return;
    const merged: ChatSettingsResolved = { ...settings, ...change };
    if (!conversation) {
      setFresh((current) => ({ ...current, settings: merged }));
      return;
    }
    const id = conversation.id;
    const previous = conversation.settings;
    setConversations((current) => (current[id] ? { ...current, [id]: { ...current[id], settings: merged } } : current));
    void patch(id, { settings: change }).then((result) => {
      if (!result) {
        setConversations((current) => (current[id] ? { ...current, [id]: { ...current[id], settings: previous } } : current));
      }
    });
  }

  async function rename(id: string, title: string): Promise<boolean> {
    const result = await patch(id, { title });
    if (!result) return false;
    setConversations((current) => (current[id] ? { ...current, [id]: { ...current[id], title: result.title } } : current));
    return true;
  }

  async function setPinned(id: string, pinned: boolean): Promise<boolean> {
    return Boolean(await patch(id, { pinned }));
  }

  async function remove(id: string): Promise<boolean> {
    const result = await settleAction(() => deleteConversationAction(id));
    if (isActionFail(result)) {
      showError(result.error);
      return false;
    }
    controllers.current.get(id)?.abort();
    setList((current) => ({ ...current, rows: current.rows.filter((row) => row.id !== id) }));
    setConversations((current) => without(current, id));
    setRuns((current) => without(current, id));
    setDrafts((current) => without(current, id));
    if (openId === id) setSearchParams({ c: null });
    return true;
  }

  async function loadMore() {
    const cursor = list.data?.nextCursor;
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    const trimmed = searched.current;
    const result = await settleAction(() => listConversationsAction(trimmed ? { q: trimmed, cursor } : { cursor }));
    setLoadingMore(false);
    if (isActionFail(result)) {
      showError(result.error);
      return;
    }
    setList((current) => ({ rows: mergeConversationPage(current.rows, result.rows), nextCursor: result.nextCursor }));
  }

  return {
    setup,
    openId,
    view,
    conversation,
    failure,
    retryOpen,
    messages,
    streamingId,
    streaming,
    stopping: Boolean(live?.stopping || starting?.stopping),
    remoteRunning,
    model,
    modelKnown,
    settings,
    toolCount: data && settings ? activeToolCount(settings, data) : 0,
    list,
    query,
    setQuery,
    loadMore,
    loadingMore,
    runningIds,
    draft,
    setDraftText,
    addFiles,
    removeUpload,
    uploading,
    online,
    canCompose,
    canSend,
    send: () => send({ text: draft.text }),
    retry: (assistantId: string) => send({ text: "", retryOf: assistantId }),
    edit: (userId: string, text: string) => send({ text, editOf: userId }),
    stop,
    openConversation,
    startNew,
    chooseModel,
    changeSettings,
    rename,
    setPinned,
    remove,
  };
}

export type ChatStore = ReturnType<typeof useChat>;
